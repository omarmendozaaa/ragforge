// E2E contra el servidor real vía REST: colecciones, jobs asíncronos y query.
// Sin auth: cada colección expone su API directamente.
// Requiere el servidor corriendo: node apps/cli/dist/index.js start
import assert from 'node:assert';

const base = 'http://localhost:7331/api/v1';

async function call(method, path, body, expect) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (expect !== undefined) assert.equal(res.status, expect, `${method} ${path} → ${res.status} ${JSON.stringify(json)}`);
  return { status: res.status, json };
}

// 1. Crear colección (limpiando restos de corridas anteriores)
await call('DELETE', '/collections/bbva-cells');
await call('POST', '/collections', { name: 'BBVA CELLS', slug: 'bbva-cells' }, 201);
console.log('colección bbva-cells creada');

// 2. Detalle de la colección
const { json: col } = await call('GET', '/collections/bbva-cells', undefined, 200);
assert.equal(col.slug, 'bbva-cells');
console.log('detalle de colección ok');

// 3. Ingesta asíncrona (202 + job)
const md = `# CELLS

## Componentes

CELLS es el framework de componentes web del banco basado en Web Components y Polymer.

## Despliegue

Los componentes se publican en el registro privado de npm y se versionan con SemVer.
`;
const { json: ingestRes } = await call('POST', '/collections/bbva-cells/documents', { filename: 'cells.md', text: md }, 202);
const jobId = ingestRes.job.id;
console.log('ingesta encolada: job', jobId);

// 4. Poll del job hasta done
let job;
for (let i = 0; i < 120; i++) {
  ({ json: job } = await call('GET', `/jobs/${jobId}`, undefined, 200));
  if (job.status === 'done' || job.status === 'failed') break;
  await new Promise((r) => setTimeout(r, 500));
}
assert.equal(job.status, 'done', `job terminó en ${job.status}: ${job.error ?? ''}`);
assert.ok(job.result.chunkCount > 0);
console.log(`job done: ${job.result.chunkCount} chunks`);

// 5. Query en los tres modos (la API que usan los agentes)
const { json: qRes } = await call('POST', '/collections/bbva-cells/query', { query: '¿cómo se despliegan los componentes?', top_k: 3 }, 200);
assert.equal(qRes.mode, 'hybrid', 'mode default es hybrid');
assert.ok(qRes.results.length > 0);
assert.ok(/despliegue/i.test(qRes.results[0].headingPath + qRes.results[0].text), 'el top-1 debe ser la sección de despliegue');
console.log(`query híbrido ok: [${qRes.results[0].score.toFixed(3)}] ${qRes.results[0].headingPath}`);

const { json: kwRes } = await call('POST', '/collections/bbva-cells/query', { query: 'SemVer', mode: 'keyword', top_k: 3 }, 200);
assert.ok(kwRes.results.some((r) => r.text.includes('SemVer')), 'keyword encuentra el término exacto');
console.log(`query keyword ok: ${kwRes.results.length} resultados`);

const { json: vecRes } = await call('POST', '/collections/bbva-cells/query', { query: 'versionado de paquetes', mode: 'vector', top_k: 3 }, 200);
assert.ok(vecRes.results.length > 0, 'vector devuelve resultados');
console.log(`query vector ok: [${vecRes.results[0].score.toFixed(3)}]`);

// modo inválido → 400
assert.equal((await call('POST', '/collections/bbva-cells/query', { query: 'x', mode: 'fuzzy' })).status, 400);
console.log('modo inválido rechazado ok');

// 6. std_document del documento (lang detectado)
const { json: docs } = await call('GET', '/collections/bbva-cells/documents', undefined, 200);
const { json: std } = await call('GET', `/documents/${docs[0].id}/std`, undefined, 200);
assert.ok(std.blocks.length > 0 && std.meta.lang === 'spa');
console.log('std_document ok (lang:', std.meta.lang + ')');

// 7. Limpieza
await call('DELETE', '/collections/bbva-cells', undefined, 200);
console.log('limpieza ok');

// 8. La UI estática responde
const ui = await fetch('http://localhost:7331/');
assert.equal(ui.status, 200);
assert.ok((await ui.text()).includes('<div id="root">'));
console.log('ui estática ok');

console.log('\nE2E REST OK');
