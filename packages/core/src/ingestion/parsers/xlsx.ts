import type { StdBlock } from '../../types.js';

/**
 * Parser XLSX: cada hoja se convierte en una tabla (header = fila 1) con
 * loc.sheet para citas. Celdas de fórmula usan el resultado calculado;
 * fechas se serializan ISO. Hojas no tabulares (header vacío) caen a col1..colN
 * vía el serializador del chunker.
 */
export async function parseXlsx(data: Buffer): Promise<StdBlock[]> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(data as unknown as ArrayBuffer);

  const blocks: StdBlock[] = [];

  wb.eachSheet((sheet) => {
    const rows: string[][] = [];
    let maxCols = 0;

    sheet.eachRow({ includeEmpty: false }, (row) => {
      const cells: string[] = [];
      // row.values es 1-indexado (posición 0 vacía)
      const values = row.values as unknown[];
      for (let c = 1; c < values.length; c++) cells.push(cellToString(values[c]));
      // recortar vacíos al final
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      if (cells.some((c) => c.length > 0)) {
        rows.push(cells);
        maxCols = Math.max(maxCols, cells.length);
      }
    });

    if (rows.length === 0) return;
    const [header = [], ...rest] = rows.map((r) => {
      while (r.length < maxCols) r.push('');
      return r;
    });
    blocks.push({
      kind: 'heading',
      level: 2,
      text: sheet.name,
      loc: { sheet: sheet.name },
    });
    blocks.push({ kind: 'table', header, rows: rest, loc: { sheet: sheet.name } });
  });

  return blocks;
}

function cellToString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    const o = v as { result?: unknown; text?: unknown; richText?: { text: string }[]; hyperlink?: string };
    if (o.richText) return o.richText.map((r) => r.text).join('');
    if (o.result !== undefined) return cellToString(o.result); // fórmula → resultado
    if (o.text !== undefined) return String(o.text); // hyperlink
    if (o.hyperlink) return String(o.hyperlink);
    return '';
  }
  return String(v);
}
