// Verifica la red P2P: 3 instancias en VPN simulada (localhost:puertos), gossip de
// membresía (introducer) y sync grow-only por content_hash. Provider fake.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import { RagForge } from '@ragforge/core';
import { createServer } from '@ragforge/server';

process.env.RAGFORGE_NETWORK_KEY = 'secreto-de-prueba';
const KEY = 'secreto-de-prueba';
const dir = mkdtempSync(join(tmpdir(), 'ragforge-p2p-'));

async function makeNode(n, port, seeds) {
  const rag = await RagForge.open({ dbPath: join(dir, `n${n}.db`), embeddings: 'fake' });
  const app = await createServer(rag);
  await app.listen({ port, host: '127.0.0.1' });
  rag.startP2P({ name: `n${n}`, selfUrl: `http://127.0.0.1:${port}`, networkKey: KEY, keyPath: join(dir, `n${n}.key`), seeds });
  return { rag, app, port };
}

// A es semilla; B y C la conocen. C no conoce a B (debe descubrirlo por gossip).
const A = await makeNode('A', 7811, []);
const B = await makeNode('B', 7812, ['http://127.0.0.1:7811']);
const C = await makeNode('C', 7813, ['http://127.0.0.1:7811']);

// A crea y comparte una colección con un documento
A.rag.createCollection('BBVA HOST', 'bbva-host');
A.rag.setShared('bbva-host', true);
await A.rag.ingest('bbva-host', { filename: 'host.md', data: '# Host\n\nEl mainframe procesa lotes nocturnos en COBOL. Tabla DB2QA01.' });

// B y C crean la MISMA colección compartida (vacía) para participar del sync
for (const node of [B, C]) {
  node.rag.createCollection('BBVA HOST', 'bbva-host');
  node.rag.setShared('bbva-host', true);
}

// Dispara varios ticks de gossip+sync en todos
async function settle(rounds) {
  for (let i = 0; i < rounds; i++) {
    await A.rag.p2p.tick(); await B.rag.p2p.tick(); await C.rag.p2p.tick();
    await new Promise((r) => setTimeout(r, 50));
  }
}
await settle(6);

// 1. Gossip: C debe haber descubierto a B (transitivo vía A), aunque no era su semilla
const cPeers = C.rag.listPeers().filter((p) => !p.peerId.startsWith('seed:')).map((p) => p.name).sort();
assert.ok(cPeers.includes('n1') === false, ''); // nombres son nA/nB/nC
assert.ok(cPeers.includes('nB'), `C descubrió a B por gossip; ve: ${cPeers}`);
console.log('gossip ok: C ve a', cPeers.join(', '));

// 2. Sync: B y C recibieron el documento de A (grow-only por content_hash)
assert.equal(B.rag.listDocumentHashes('bbva-host').length, 1, 'B sincronizó el doc de A');
assert.equal(C.rag.listDocumentHashes('bbva-host').length, 1, 'C sincronizó el doc de A');
const bHits = await B.rag.query('bbva-host', 'DB2QA01', 3, 'keyword');
assert.ok(bHits.some((h) => h.text.includes('DB2QA01')), 'B puede consultar lo sincronizado sin re-vectorizar');
console.log('sync ok: B y C tienen 1 doc; B consulta DB2QA01');

// 3. Bidireccional: C aporta un doc propio y A/B lo reciben
await C.rag.ingest('bbva-host', { filename: 'cobol.md', data: '# COBOL\n\nLos programas batch se compilan con el compilador Enterprise COBOL.' });
await settle(6);
assert.equal(A.rag.listDocumentHashes('bbva-host').length, 2, 'A recibió el doc aportado por C');
console.log('bidireccional ok: A ahora tiene 2 docs');

// 4. HMAC: una petición sin firma válida es rechazada
const bad = await fetch('http://127.0.0.1:7811/p2p/catalog', { headers: { 'x-ragforge-sig': 'mala' } });
assert.equal(bad.status, 401, 'firma inválida → 401');
console.log('hmac ok: firma inválida rechazada (401)');

for (const node of [A, B, C]) { await node.app.close(); node.rag.close(); }
rmSync(dir, { recursive: true, force: true });
console.log('\nTEST P2P OK');
