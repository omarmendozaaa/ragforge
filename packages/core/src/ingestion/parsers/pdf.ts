import type { StdBlock } from '../../types.js';

/**
 * Parser PDF basado en unpdf (pdf.js sin DOM). Extrae texto por página y lo
 * segmenta en párrafos. Headers/footers repetidos entre páginas se detectan
 * por frecuencia y se eliminan. PDFs escaneados (sin capa de texto) devuelven
 * bloques vacíos: se detecta y se marca como fallo de ingesta (OCR: fase 4).
 */
export async function parsePdf(data: Uint8Array): Promise<{ blocks: StdBlock[]; pageCount: number }> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(data));
  const { totalPages, text } = await extractText(pdf, { mergePages: false });

  const pages = (Array.isArray(text) ? text : [text]).map(splitParagraphs);
  const repeated = findRepeatedLines(pages, totalPages);

  const blocks: StdBlock[] = [];
  pages.forEach((paras, idx) => {
    for (const para of paras) {
      if (repeated.has(fingerprint(para))) continue;
      blocks.push({ kind: 'paragraph', text: para, loc: { page: idx + 1 } });
    }
  });
  return { blocks, pageCount: totalPages };
}

function splitParagraphs(pageText: string): string[] {
  return pageText
    .replace(/-\n(?=\p{Ll})/gu, '') // des-guionado de cortes de línea
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 0);
}

/**
 * Headers/footers: párrafos cortos al inicio o final de página que se repiten
 * en ≥3 páginas y ≥60% del documento. Los números de página se normalizan
 * a '#' para que "Página 1" y "Página 2" cuenten como la misma línea.
 */
function findRepeatedLines(pages: string[][], totalPages: number): Set<string> {
  const repeated = new Set<string>();
  if (totalPages < 3) return repeated;

  const counts = new Map<string, number>();
  for (const paras of pages) {
    const candidates = new Set<string>();
    for (const p of [paras[0], paras[1], paras[paras.length - 2], paras[paras.length - 1]]) {
      if (p && p.length <= 120) candidates.add(fingerprint(p));
    }
    for (const c of candidates) counts.set(c, (counts.get(c) ?? 0) + 1);
  }

  const threshold = Math.max(3, Math.ceil(totalPages * 0.6));
  for (const [fp, n] of counts) {
    if (n >= threshold) repeated.add(fp);
  }
  return repeated;
}

function fingerprint(para: string): string {
  return para.replace(/\d+/g, '#').toLowerCase();
}
