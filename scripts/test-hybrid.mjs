// Verifica retrieval híbrido (vector/keyword/hybrid) y publicación entre dos
// instancias RAGForge locales (provider fake), sin red externa salvo HTTP local.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import { RagForge } from '@ragforge/core';
import { createServer } from '@ragforge/server';

const dir = mkdtempSync(join(tmpdir(), 'ragforge-hybrid-'));

// ── Instancia ORIGEN ──
const origin = await RagForge.open({ dbPath: join(dir, 'origin.db'), embeddings: 'fake' });
origin.createCollection('BBVA HOST', 'bbva-host');
await origin.ingest('bbva-host', {
  filename: 'ast.md',
  data: `# Diccionario AST

## Tabla DB2

El objeto DB2QA01 almacena los movimientos del mainframe. Campo IMPORTE en formato decimal.

## Procesos

Los lotes nocturnos procesan las transacciones acumuladas durante el día.`,
});

// 1. Keyword: término exacto poco "semántico" (código de tabla)
const kw = await origin.query('bbva-host', 'DB2QA01', 5, 'keyword');
assert.ok(kw.length > 0 && kw[0].text.includes('DB2QA01'), 'keyword encuentra el código exacto');
console.log(`keyword ok: [${kw[0].score.toFixed(3)}] ${kw[0].headingPath}`);

// 2. Vector: pregunta semántica
const vec = await origin.query('bbva-host', 'cómo se procesan las transacciones de noche', 5, 'vector');
assert.ok(vec.length > 0, 'vector devuelve resultados');
console.log(`vector ok: [${vec[0].score.toFixed(3)}] ${vec[0].headingPath}`);

// 3. Híbrido: fusiona ambos (default)
const hyb = await origin.query('bbva-host', 'IMPORTE del objeto DB2QA01', 5);
assert.ok(hyb.length > 0 && hyb[0].text.includes('DB2QA01'), 'híbrido prioriza el chunk con el término exacto');
console.log(`hybrid ok: [${hyb[0].score.toFixed(3)}] ${hyb[0].headingPath}`);

// ── Instancia DESTINO (servidor HTTP local) ──
const dest = await RagForge.open({ dbPath: join(dir, 'dest.db'), embeddings: 'fake' });
const app = await createServer(dest);
await app.listen({ port: 7799, host: '127.0.0.1' });

// 4. Configurar target y publicar (manual)
const target = origin.createTarget('Destino local', 'http://127.0.0.1:7799');
origin.setDistribution('bbva-host', 'manual', target.id);
const job = origin.publishCollection('bbva-host');
await origin.jobs.drain();
const done = origin.getJob(job.id);
assert.equal(done.status, 'done', `publish status: ${done.status} ${done.error ?? ''}`);
assert.equal(done.result.sent, 1, 'se envió 1 documento');
console.log(`publish ok: enviados=${done.result.sent}`);

// 5. El destino tiene la colección con vectores ya calculados (sin re-vectorizar)
const destHost = dest.getCollection('bbva-host');
assert.ok(destHost, 'el destino creó la colección');
const destDocs = dest.listDocuments('bbva-host');
assert.equal(destDocs.length, 1, 'el destino tiene 1 documento');
const destQuery = await dest.query('bbva-host', 'DB2QA01', 5, 'keyword');
assert.ok(destQuery.length > 0 && destQuery[0].text.includes('DB2QA01'), 'el destino puede consultar lo importado');
console.log(`destino ok: ${destDocs.length} doc, query keyword recupera el chunk`);

// 6. Publicación incremental: re-publicar no reenvía lo que ya está
const job2 = origin.publishCollection('bbva-host');
await origin.jobs.drain();
const done2 = origin.getJob(job2.id);
assert.equal(done2.result.sent, 0, 'la segunda publicación no reenvía nada (incremental)');
console.log(`incremental ok: enviados=${done2.result.sent}, ya presentes=${done2.result.skipped}`);

await app.close();
origin.close();
dest.close();
rmSync(dir, { recursive: true, force: true });
console.log('\nTEST HYBRID + DISTRIBUCIÓN OK');
