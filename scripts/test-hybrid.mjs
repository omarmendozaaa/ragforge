// Verifica el retrieval híbrido (vector/keyword/hybrid) con provider fake.
// (La compartición entre instancias se prueba en test-p2p.mjs.)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import { RagForge } from '@ragforge/core';

const dir = mkdtempSync(join(tmpdir(), 'ragforge-hybrid-'));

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

origin.close();
rmSync(dir, { recursive: true, force: true });
console.log('\nTEST HYBRID OK');
