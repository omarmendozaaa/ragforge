// Prueba el MCP server por stdio y por HTTP con el cliente oficial del SDK.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { RagForge } from '@ragforge/core';
import { createServer } from '@ragforge/server';

const dir = mkdtempSync(join(tmpdir(), 'ragforge-mcp-'));
const dbPath = join(dir, 'data.db');

// Sembrar una colección con el core directo (provider fake)
const seed = await RagForge.open({ dbPath, embeddings: 'fake' });
seed.createCollection('BBVA CELLS', 'bbva-cells');
await seed.ingest('bbva-cells', {
  filename: 'cells.md',
  data: '# CELLS\n\n## Despliegue\n\nLos componentes web se publican en el registro privado npm y se versionan con SemVer.',
});
seed.close();

// ── 1. MCP por stdio ──
const stdio = new StdioClientTransport({
  command: process.execPath,
  args: [join(process.cwd(), 'apps/cli/dist/index.js'), 'mcp'],
  env: { ...process.env, RAGFORGE_DB: dbPath, RAGFORGE_EMBEDDINGS: 'fake' },
});
const c1 = new Client({ name: 'test', version: '1.0.0' });
await c1.connect(stdio);

const tools = await c1.listTools();
const names = tools.tools.map((t) => t.name).sort();
assert.deepEqual(names, ['rag_get_document', 'rag_list_collections', 'rag_query'], `tools: ${names}`);
console.log('stdio tools ok:', names.join(', '));

const list = await c1.callTool({ name: 'rag_list_collections', arguments: {} });
assert.ok(list.content[0].text.includes('bbva-cells'), 'lista la colección');
console.log('stdio rag_list_collections ok');

const q = await c1.callTool({ name: 'rag_query', arguments: { collection: 'bbva-cells', query: 'cómo se despliegan los componentes', top_k: 3 } });
assert.ok(/SemVer|registro|componentes/i.test(q.content[0].text), 'query devuelve el pasaje');
assert.ok(q.structuredContent?.results?.length > 0, 'structuredContent con results');
console.log('stdio rag_query ok:', q.structuredContent.results.length, 'resultados');
await c1.close();

// ── 2. MCP por HTTP (Streamable) ──
const rag = await RagForge.open({ dbPath, embeddings: 'fake' });
const app = await createServer(rag);
await app.listen({ port: 7801, host: '127.0.0.1' });

const http = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:7801/mcp'));
const c2 = new Client({ name: 'test-http', version: '1.0.0' });
await c2.connect(http);
const q2 = await c2.callTool({ name: 'rag_query', arguments: { collection: 'bbva-cells', query: 'registro npm privado', mode: 'keyword' } });
assert.ok(q2.content[0].text.length > 0, 'query HTTP keyword devuelve algo');
console.log('http rag_query (keyword) ok');
await c2.close();
await app.close();
rag.close();

rmSync(dir, { recursive: true, force: true });
console.log('\nTEST MCP (stdio + http) OK');
