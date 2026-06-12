// Prueba funcional de los parsers docx/xlsx + idioma + pipeline completo (provider fake).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { RagForge } from '@ragforge/core';

const dir = mkdtempSync(join(tmpdir(), 'ragforge-parsers-'));

// ── XLSX de prueba ──
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet('Inventario');
ws.addRow(['Producto', 'Stock', 'Precio']);
ws.addRow(['Teclado mecánico', 42, 89.9]);
ws.addRow(['Mouse inalámbrico', 130, 25.5]);
ws.addRow(['Monitor 27 pulgadas', 7, 310]);
const ws2 = wb.addWorksheet('Proveedores');
ws2.addRow(['Nombre', 'País']);
ws2.addRow(['TechSupply SA', 'México']);
const xlsxPath = join(dir, 'inventario.xlsx');
await wb.xlsx.writeFile(xlsxPath);

// ── DOCX de prueba (mínimo válido: zip con document.xml) ──
const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Política de vacaciones</w:t></w:r></w:p>
    <w:p><w:r><w:t>Los empleados tienen veinte días hábiles de vacaciones al año, acumulables hasta dos años.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Solicitud</w:t></w:r></w:p>
    <w:p><w:r><w:t>Las vacaciones se solicitan en el portal de recursos humanos con dos semanas de antelación.</w:t></w:r></w:p>
  </w:body>
</w:document>`;
const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
const zip = new JSZip();
zip.file('[Content_Types].xml', contentTypes);
zip.file('_rels/.rels', rels);
zip.file('word/document.xml', docXml);
const docxPath = join(dir, 'politica.docx');
writeFileSync(docxPath, await zip.generateAsync({ type: 'nodebuffer' }));

// ── Pipeline completo con provider fake ──
const rag = await RagForge.open({ dbPath: join(dir, 'test.db'), embeddings: 'fake' });
rag.createCollection('Pruebas', 'pruebas');

const { readFileSync } = await import('node:fs');

const rXlsx = await rag.ingest('pruebas', { filename: 'inventario.xlsx', data: readFileSync(xlsxPath) });
assert.ok(rXlsx.document.chunkCount > 0, 'xlsx debe generar chunks');
const stdXlsx = rag.getStdDocument(rXlsx.document.id);
assert.ok(stdXlsx.blocks.some((b) => b.kind === 'table' && b.loc?.sheet === 'Inventario'), 'tabla de hoja Inventario');
assert.ok(stdXlsx.blocks.some((b) => b.kind === 'table' && b.loc?.sheet === 'Proveedores'), 'tabla de hoja Proveedores');
console.log('xlsx ok:', rXlsx.document.chunkCount, 'chunks,', stdXlsx.blocks.length, 'bloques');

const rDocx = await rag.ingest('pruebas', { filename: 'politica.docx', data: readFileSync(docxPath) });
assert.ok(rDocx.document.chunkCount > 0, 'docx debe generar chunks');
const stdDocx = rag.getStdDocument(rDocx.document.id);
assert.ok(stdDocx.blocks.some((b) => b.kind === 'heading' && b.text === 'Política de vacaciones'), 'heading h1 del docx');
assert.equal(stdDocx.meta.lang, 'spa', `idioma detectado debe ser spa, fue ${stdDocx.meta.lang}`);
console.log('docx ok:', rDocx.document.chunkCount, 'chunks, lang =', stdDocx.meta.lang);

// query sobre la fila del excel
const res = await rag.query('pruebas', 'stock de teclado mecánico', 3);
assert.ok(res.some((r) => r.text.includes('Teclado mecánico')), 'la fila del excel debe ser recuperable');
console.log('query xlsx ok:', `[${res[0].score.toFixed(3)}]`, res[0].text.slice(0, 60));

rag.close();
rmSync(dir, { recursive: true, force: true });
console.log('\nTEST PARSERS OK');
