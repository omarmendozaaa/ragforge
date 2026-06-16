#!/usr/bin/env node
import { Command } from 'commander';
import { readFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { RagForge } from '@ragforge/core';
import { createServer } from '@ragforge/server';
import { runStdio } from '@ragforge/mcp';

function ragforgeHome(): string {
  const dir = process.env.RAGFORGE_HOME ?? join(homedir(), '.ragforge');
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function openRag(): Promise<RagForge> {
  return RagForge.open({
    dbPath: process.env.RAGFORGE_DB ?? join(ragforgeHome(), 'data.db'),
    embeddings: process.env.RAGFORGE_EMBEDDINGS === 'fake' ? 'fake' : 'local',
    model: process.env.RAGFORGE_MODEL,
  });
}

const program = new Command()
  .name('ragforge')
  .description('RAGForge — RAGs locales con vectorización Hugging Face')
  .version('0.3.0');

program
  .command('start')
  .description('Levanta la API REST + UI web (y descarga el modelo si es la primera vez)')
  .option('-p, --port <port>', 'puerto', process.env.RAGFORGE_PORT ?? '7331')
  .action(async (opts: { port: string }) => {
    const rag = await openRag();
    const app = await createServer(rag);
    await app.listen({ port: Number(opts.port), host: '0.0.0.0' });
    console.log(`RAGForge escuchando en http://localhost:${opts.port} (modelo: ${rag.provider.model})`);

    // Red P2P: se activa solo si hay secreto de red configurado.
    const networkKey = process.env.RAGFORGE_NETWORK_KEY;
    if (networkKey) {
      const selfUrl = process.env.RAGFORGE_SELF_URL ?? `http://localhost:${opts.port}`;
      const seeds = (process.env.RAGFORGE_PEERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const net = rag.startP2P({
        name: process.env.RAGFORGE_PEER_NAME ?? `peer-${opts.port}`,
        selfUrl,
        networkKey,
        keyPath: join(ragforgeHome(), 'peer.key'),
        seeds,
        gossipIntervalMs: process.env.RAGFORGE_GOSSIP_MS ? Number(process.env.RAGFORGE_GOSSIP_MS) : undefined,
      });
      console.log(`Red P2P activa — peerId ${net.peerId}, self ${selfUrl}, semillas: ${seeds.length || 'ninguna'}`);
    }
  });

program
  .command('mcp')
  .description('Arranca el servidor MCP por stdio (para registrar en Claude Desktop / Cowork)')
  .action(async () => {
    const rag = await openRag();
    await runStdio(rag);
    // no cerrar: el proceso vive mientras el cliente MCP mantenga la conexión stdio
  });

program
  .command('collections')
  .description('Lista las colecciones')
  .action(async () => {
    const rag = await openRag();
    for (const c of rag.listCollections()) {
      console.log(`${c.slug}\t${c.name}\t${c.embeddingModel} (${c.embeddingDim}d)`);
    }
    rag.close();
  });

program
  .command('create <name>')
  .description('Crea una colección (RAG)')
  .option('-s, --slug <slug>')
  .action(async (name: string, opts: { slug?: string }) => {
    const rag = await openRag();
    const col = rag.createCollection(name, opts.slug);
    console.log(`Colección creada: ${col.slug} (${col.embeddingModel}, ${col.embeddingDim}d)`);
    rag.close();
  });

program
  .command('ingest <files...>')
  .description('Ingesta archivos (pdf, docx, xlsx, md, txt) en una colección')
  .requiredOption('-c, --collection <slug>')
  .action(async (files: string[], opts: { collection: string }) => {
    const rag = await openRag();
    for (const file of files) {
      const data = readFileSync(file);
      const { document, deduplicated } = await rag.ingest(opts.collection, { filename: basename(file), data });
      console.log(
        deduplicated
          ? `= ${document.filename} ya existía (hash idéntico)`
          : `+ ${document.filename}: ${document.chunkCount} chunks indexados`,
      );
    }
    rag.close();
  });

program
  .command('query <text>')
  .description('Consulta una colección')
  .requiredOption('-c, --collection <slug>')
  .option('-k, --top-k <n>', 'resultados', '5')
  .action(async (text: string, opts: { collection: string; topK: string }) => {
    const rag = await openRag();
    const results = await rag.query(opts.collection, text, Number(opts.topK));
    for (const r of results) {
      console.log(`\n[${r.score.toFixed(3)}] ${r.filename}${r.headingPath ? ' — ' + r.headingPath : ''}`);
      console.log(r.text.length > 300 ? r.text.slice(0, 300) + '…' : r.text);
    }
    rag.close();
  });

program.parseAsync().catch((err) => {
  console.error('Error:', (err as Error).message);
  process.exit(1);
});
