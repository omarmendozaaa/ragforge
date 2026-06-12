/**
 * Smoke test end-to-end sin red: provider 'fake' (hashing determinista).
 * Verifica: crear colección → ingestar md → query → dedupe → delete.
 *   node scripts/smoke.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import { RagForge } from '@ragforge/core';

const dir = mkdtempSync(join(tmpdir(), 'ragforge-'));
const rag = await RagForge.open({ dbPath: join(dir, 'test.db'), embeddings: 'fake' });

// 1. Colección
const col = rag.createCollection('Manual de Producto', 'manual');
assert.equal(col.slug, 'manual');

// 2. Ingesta markdown
const md = `# Manual RAGForge

## Instalación

Para instalar RAGForge ejecuta npm install -g ragforge. Funciona en Windows, Linux y macOS.

## Embeddings

La vectorización usa modelos de Hugging Face ejecutados en local con transformers.js.

| Modelo | Dimensión |
| --- | --- |
| multilingual-e5-small | 384 |
| bge-m3 | 1024 |

## Distribución

Cada colección decide si se publica a una base de datos externa o permanece local.
`;

const r1 = await rag.ingest('manual', { filename: 'manual.md', data: md });
assert.equal(r1.deduplicated, false);
assert.ok(r1.document.chunkCount > 0, 'debe generar chunks');
console.log(`ingesta ok: ${r1.document.chunkCount} chunks`);

// 3. Dedupe por content_hash
const r2 = await rag.ingest('manual', { filename: 'manual-copia.md', data: md });
assert.equal(r2.deduplicated, true);
console.log('dedupe ok');

// 4. Query
const results = await rag.query('manual', 'cómo instalar en Windows', 3);
assert.ok(results.length > 0, 'la query debe devolver resultados');
assert.ok(results[0].score > 0, 'score positivo');
console.log(`query ok: top1 [${results[0].score.toFixed(3)}] ${results[0].headingPath}`);
assert.ok(
  results.some((r) => /instalar|Instalación/i.test(r.headingPath + r.text)),
  'el resultado relevante debe mencionar instalación',
);

// 5. StdDocument persistido
const std = rag.getStdDocument(r1.document.id);
assert.ok(std && std.blocks.length > 0, 'std_document persistido');
assert.ok(std.blocks.some((b) => b.kind === 'table'), 'la tabla debe sobrevivir la estandarización');
console.log('std_document ok');

// 6. Varias colecciones independientes (modelo BBVA HOST / APX / CELLS)
rag.createCollection('BBVA HOST', 'bbva-host');
rag.createCollection('BBVA APX', 'bbva-apx');
await rag.ingest('bbva-host', { filename: 'host.md', data: '# Host\n\nEl mainframe procesa los lotes nocturnos en COBOL.' });
await rag.ingest('bbva-apx', { filename: 'apx.md', data: '# APX\n\nLa plataforma de pagos expone servicios REST en tiempo real.' });
// Cada colección consulta solo sus documentos
const hostHits = await rag.query('bbva-host', 'lotes nocturnos', 3);
assert.ok(hostHits.length > 0 && hostHits[0].text.includes('mainframe'), 'host recupera lo suyo');
const apxHits = await rag.query('bbva-apx', 'lotes nocturnos', 3);
assert.ok(!apxHits.some((h) => h.text.includes('mainframe')), 'apx no contiene documentos de host');
assert.equal(rag.listCollections().length, 3, 'manual + bbva-host + bbva-apx');
console.log('colecciones independientes ok');

// 7. Jobs asíncronos: encolar ingesta, progreso y resultado
const job = rag.enqueueIngest('bbva-host', {
  filename: 'manual-jobs.md',
  data: '# Jobs\n\nLas ingestas asíncronas reportan progreso por etapas.',
});
assert.equal(job.status, 'pending');
await rag.jobs.drain();
const done = rag.getJob(job.id);
assert.equal(done.status, 'done');
assert.equal(done.progress, 1);
assert.ok(done.result.chunkCount > 0, 'el job reporta chunkCount');
console.log(`jobs ok: ${done.stage} (${done.result.chunkCount} chunks)`);

// 8. Delete documento + colección
assert.equal(rag.deleteDocument(r1.document.id), true);
assert.equal((await rag.query('manual', 'instalar', 3)).length, 0, 'sin chunks tras borrar');
assert.equal(rag.deleteCollection('manual'), true);
assert.equal(rag.deleteCollection('bbva-host'), true);
assert.equal(rag.deleteCollection('bbva-apx'), true);
console.log('delete ok');

rag.close();
rmSync(dir, { recursive: true, force: true });
console.log('\nSMOKE TEST OK');
