/**
 * Batería de pruebas P2P sobre Docker: levanta 3 peers en una red bridge (VPN
 * simulada), verifica descubrimiento por gossip y sincronización grow-only
 * bidireccional entre contenedores reales, y al final destruye el pool.
 *
 *   node docker/run-p2p-test.mjs            # build + up + pruebas + down
 *   node docker/run-p2p-test.mjs --keep     # no destruye el pool al terminar
 *
 * Requiere Docker con Compose v2. Usa los puertos publicados 7331/7332/7333.
 */
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';

const here = dirname(fileURLToPath(import.meta.url));
const compose = ['docker', 'compose', '-f', `"${join(here, 'docker-compose.yml')}"`];
const keep = process.argv.includes('--keep');

const PEERS = {
  'peer-a': 'http://localhost:7331',
  'peer-b': 'http://localhost:7332',
  'peer-c': 'http://localhost:7333',
};

function sh(args, opts = {}) {
  return execSync(args.join(' '), { stdio: 'inherit',  shell: true, ...opts });
}

async function api(base, method, path, body) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Reintenta fn hasta que no lance o se agote el tiempo. */
async function until(label, fn, timeoutMs = 90_000, everyMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      await sleep(everyMs);
    }
  }
  throw new Error(`timeout esperando: ${label} — ${lastErr?.message ?? ''}`);
}

async function main() {
  console.log('▶ Levantando el pool de 3 peers (build + up)…');
  console.log(compose, '(usa --keep para no destruirlo al terminar)');
  sh([...compose, 'up', '-d', '--build']);

  console.log('▶ Esperando a que los 3 peers respondan /healthz…');
  for (const [name, base] of Object.entries(PEERS)) {
    await until(`${name} healthz`, async () => {
      const r = await fetch(`${base}/healthz`);
      if (!r.ok) throw new Error('no ok');
    });
    console.log(`  ✓ ${name} arriba`);
  }

  // Todos comparten la misma colección (opt-in) para participar del sync grow-only.
  console.log('▶ Creando y compartiendo la colección "red-test" en los 3 peers…');
  for (const base of Object.values(PEERS)) {
    await api(base, 'POST', '/collections', { name: 'Red Test', slug: 'red-test' });
    await api(base, 'PUT', '/collections/red-test/shared', { shared: true });
  }

  // 1. Ingesta en A → debe propagarse a B y C por gossip+sync.
  console.log('▶ Ingestando un documento en peer-a…');
  await api(PEERS['peer-a'], 'POST', '/collections/red-test/documents', {
    filename: 'host.md',
    text: '# Host\n\nEl mainframe procesa lotes nocturnos en COBOL. Tabla DB2QA01 con el campo IMPORTE.',
  });

  console.log('▶ Esperando convergencia en peer-b y peer-c…');
  for (const name of ['peer-b', 'peer-c']) {
    await until(`${name} recibe el doc de A`, async () => {
      const docs = await api(PEERS[name], 'GET', '/collections/red-test/documents');
      assert.equal(docs.length, 1, `${name} aún tiene ${docs.length} docs`);
    });
    console.log(`  ✓ ${name} sincronizó el documento de A`);
  }

  // 2. El doc es consultable sin re-vectorizar (keyword sobre el término exacto).
  const hit = await api(PEERS['peer-b'], 'POST', '/collections/red-test/query', { query: 'DB2QA01', mode: 'keyword', top_k: 3 });
  assert.ok(hit.results.some((r) => r.text.includes('DB2QA01')), 'peer-b no recupera el chunk importado');
  console.log('  ✓ peer-b consulta el documento sincronizado (sin re-vectorizar)');

  // 3. Bidireccional: peer-c aporta su propio doc → A y B lo reciben.
  console.log('▶ Ingestando un documento en peer-c (aporte bidireccional)…');
  await api(PEERS['peer-c'], 'POST', '/collections/red-test/documents', {
    filename: 'cobol.md',
    text: '# COBOL\n\nLos programas batch se compilan con Enterprise COBOL y se planifican con el scheduler.',
  });
  for (const name of ['peer-a', 'peer-b']) {
    await until(`${name} recibe el doc de C`, async () => {
      const docs = await api(PEERS[name], 'GET', '/collections/red-test/documents');
      assert.equal(docs.length, 2, `${name} tiene ${docs.length} docs`);
    });
    console.log(`  ✓ ${name} recibió el documento aportado por C`);
  }

  // 4. Gossip transitivo: peer-c (semilla solo A) debe ver a peer-b.
  const netC = await api(PEERS['peer-c'], 'GET', '/network');
  const seen = netC.peers.map((p) => p.name).sort();
  assert.ok(seen.includes('peer-b'), `peer-c no descubrió a peer-b por gossip; ve: ${seen}`);
  console.log(`  ✓ gossip transitivo: peer-c ve ${seen.join(', ')}`);

  console.log('\n✅ TEST P2P (Docker) OK');
}

main()
  .catch((err) => {
    console.error('\n❌ Falló:', err.message);
    process.exitCode = 1;
  })
  .finally(() => {
    if (keep) {
      console.log('\n(--keep) Pool en marcha. Logs: docker compose -f docker/docker-compose.yml logs -f');
      console.log('Para destruirlo: docker compose -f docker/docker-compose.yml down -v');
    } else {
      console.log('\n▶ Destruyendo el pool…');
      try { sh([...compose, 'down', '-v']); } catch { /* ignore */ }
    }
  });
