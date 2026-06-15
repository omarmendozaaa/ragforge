import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildMcpServer } from '@ragforge/mcp';
import { verifyRequest, type ImportPayload, type QueryMode, type RagForge } from '@ragforge/core';

/**
 * API REST — las colecciones son la entidad de primer nivel y cada una expone
 * su propia API de consulta para la comunicación multiagente. Sin tenants ni
 * API keys (servicio local).
 *
 *   GET    /healthz
 *   GET    /api/v1/collections                              lista de colecciones
 *   POST   /api/v1/collections                  { name, slug? }
 *   GET    /api/v1/collections/:slug                        detalle de una colección
 *   DELETE /api/v1/collections/:slug
 *   GET    /api/v1/collections/:slug/documents
 *   POST   /api/v1/collections/:slug/documents   multipart (file) o JSON { text } → 202 { job }
 *   DELETE /api/v1/collections/:slug/documents/:id
 *   GET    /api/v1/documents/:id/std
 *   POST   /api/v1/collections/:slug/query       { query, top_k?, mode? }   ← lo que usan los agentes
 *   GET    /api/v1/jobs/:id
 *   GET    /api/v1/jobs
 *
 *   Distribución selectiva (fase 3):
 *   GET/POST /api/v1/targets   ·   DELETE /api/v1/targets/:id
 *   PUT  /api/v1/collections/:slug/distribution   { policy, target_id }
 *   POST /api/v1/collections/:slug/publish        → 202 { job }
 *   GET  /api/v1/collections/:slug/hashes         (receptor)
 *   POST /api/v1/collections/:slug/import         (receptor; vectores ya calculados)
 *
 * La UI web (build de packages/web) se sirve estática desde ./public.
 */
export async function createServer(rag: RagForge): Promise<FastifyInstance> {
  // bodyLimit alto: los payloads de /import y /p2p traen documentos con vectores en base64.
  const app = Fastify({ logger: true, bodyLimit: 256 * 1024 * 1024 });
  await app.register(multipart, { limits: { fileSize: 200 * 1024 * 1024 } });

  // Conserva el JSON crudo (lo necesita la verificación HMAC del plano P2P).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as { rawBody?: string }).rawBody = body as string;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  const networkKey = process.env.RAGFORGE_NETWORK_KEY ?? '';

  // UI estática (si existe el build de packages/web)
  const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
  if (existsSync(publicDir)) {
    await app.register(fastifyStatic, { root: publicDir });
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.url?.startsWith('/api/')) return reply.code(404).send({ error: 'ruta no encontrada' });
      return reply.sendFile('index.html'); // fallback SPA
    });
  }

  app.get('/healthz', async () => ({ ok: true, model: rag.provider.model, dim: rag.provider.dim }));

  // ── MCP sobre Streamable HTTP (stateless): un server+transport por request ──
  app.post('/mcp', async (req, reply) => {
    reply.hijack(); // el transport escribe directo en reply.raw; Fastify no gestiona la respuesta
    const server = buildMcpServer(rag);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.raw.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  // ── Colecciones ──
  app.get('/api/v1/collections', async () => rag.listCollections());

  app.post('/api/v1/collections', async (req, reply) => {
    const { name, slug } = (req.body ?? {}) as { name?: string; slug?: string };
    if (!name) return reply.code(400).send({ error: "'name' es requerido" });
    try {
      return reply.code(201).send(rag.createCollection(name, slug));
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }
  });

  app.get('/api/v1/collections/:slug', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const col = rag.getCollection(slug);
    if (!col) return reply.code(404).send({ error: 'colección no encontrada' });
    return col;
  });

  app.delete('/api/v1/collections/:slug', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    if (!rag.deleteCollection(slug)) return reply.code(404).send({ error: 'colección no encontrada' });
    return { deleted: true };
  });

  // ── Documentos ──
  app.get('/api/v1/collections/:slug/documents', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    try {
      return rag.listDocuments(slug);
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
  });

  /** Ingesta asíncrona: responde 202 con el job; el progreso se consulta en /jobs/:id. */
  app.post('/api/v1/collections/:slug/documents', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    try {
      let filename: string;
      let data: Buffer | string;
      if (req.isMultipart()) {
        const file = await req.file();
        if (!file) return reply.code(400).send({ error: 'archivo requerido' });
        filename = file.filename;
        data = await file.toBuffer();
      } else {
        const body = (req.body ?? {}) as { filename?: string; text?: string };
        if (!body.text) return reply.code(400).send({ error: "multipart 'file' o JSON 'text' requerido" });
        filename = body.filename ?? 'documento.txt';
        data = body.text;
      }
      const job = rag.enqueueIngest(slug, { filename, data });
      return reply.code(202).send({ job });
    } catch (err) {
      const msg = (err as Error).message;
      return reply.code(msg.includes('no encontrada') ? 404 : 422).send({ error: msg });
    }
  });

  app.delete('/api/v1/collections/:slug/documents/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!rag.deleteDocument(id)) return reply.code(404).send({ error: 'documento no encontrado' });
    return { deleted: true };
  });

  app.get('/api/v1/documents/:id/std', async (req, reply) => {
    const { id } = req.params as { id: string };
    const std = rag.getStdDocument(id);
    if (!std) return reply.code(404).send({ error: 'documento no encontrado' });
    return std;
  });

  // ── Query (la API de cada colección para agentes) ──
  app.post('/api/v1/collections/:slug/query', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const { query, top_k, mode } = (req.body ?? {}) as { query?: string; top_k?: number; mode?: QueryMode };
    if (!query) return reply.code(400).send({ error: "'query' es requerido" });
    if (mode && !['hybrid', 'vector', 'keyword'].includes(mode)) {
      return reply.code(400).send({ error: "mode debe ser 'hybrid', 'vector' o 'keyword'" });
    }
    try {
      const results = await rag.query(slug, query, top_k ?? 8, mode ?? 'hybrid');
      return { results, mode: mode ?? 'hybrid' };
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
  });

  // ── Red P2P (autenticada con HMAC del secreto de red) ──
  function p2pOk(req: { method: string; url: string; headers: Record<string, unknown>; rawBody?: string }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }): boolean {
    if (!networkKey || !rag.p2p) { reply.code(404).send({ error: 'P2P deshabilitado' }); return false; }
    const path = req.url.split('?')[0];
    const body = req.method === 'GET' ? '' : (req.rawBody ?? '');
    const sig = String(req.headers['x-ragforge-sig'] ?? '');
    if (!verifyRequest(networkKey, req.method, path, body, sig)) {
      reply.code(401).send({ error: 'firma P2P inválida' });
      return false;
    }
    return true;
  }

  app.post('/p2p/hello', async (req, reply) => {
    if (!p2pOk(req as never, reply as never)) return;
    rag.p2p!.ingestHello(req.body as never); // aprendo del que saluda
    return rag.p2p!.helloInfo();
  });

  app.get('/p2p/catalog', async (req, reply) => {
    if (!p2pOk(req as never, reply as never)) return;
    return rag.p2p!.catalog();
  });

  app.get('/p2p/collections/:slug/manifest', async (req, reply) => {
    if (!p2pOk(req as never, reply as never)) return;
    const { slug } = req.params as { slug: string };
    return rag.listDocumentHashes(slug);
  });

  app.post('/p2p/collections/:slug/docs', async (req, reply) => {
    if (!p2pOk(req as never, reply as never)) return;
    const { slug } = req.params as { slug: string };
    const { hashes } = (req.body ?? {}) as { hashes?: string[] };
    return rag.serializeDocsByHashes(slug, Array.isArray(hashes) ? hashes : []);
  });

  // ── Distribución: endpoints del lado RECEPTOR (push incremental) ──
  app.get('/api/v1/collections/:slug/hashes', async (req) => {
    const { slug } = req.params as { slug: string };
    return rag.listDocumentHashes(slug); // [] si no existe aún
  });

  app.post('/api/v1/collections/:slug/import', async (req, reply) => {
    const payload = req.body as ImportPayload;
    if (!payload?.collection || !Array.isArray(payload.documents)) {
      return reply.code(400).send({ error: 'payload de import inválido' });
    }
    try {
      return rag.importCollection(payload);
    } catch (err) {
      return reply.code(422).send({ error: (err as Error).message });
    }
  });

  // ── Distribución: gestión local de targets y publicación ──
  app.get('/api/v1/targets', async () => rag.listTargets());

  app.post('/api/v1/targets', async (req, reply) => {
    const { name, dsn } = (req.body ?? {}) as { name?: string; dsn?: string };
    if (!name || !dsn) return reply.code(400).send({ error: "se requieren 'name' y 'dsn'" });
    try {
      return reply.code(201).send(rag.createTarget(name, dsn));
    } catch (err) {
      return reply.code(422).send({ error: (err as Error).message });
    }
  });

  app.delete('/api/v1/targets/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!rag.deleteTarget(id)) return reply.code(404).send({ error: 'target no encontrado' });
    return { deleted: true };
  });

  app.put('/api/v1/collections/:slug/distribution', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const { policy, target_id } = (req.body ?? {}) as { policy?: string; target_id?: string | null };
    if (!policy || !['none', 'manual', 'on_ready'].includes(policy)) {
      return reply.code(400).send({ error: "policy debe ser 'none', 'manual' o 'on_ready'" });
    }
    try {
      return rag.setDistribution(slug, policy as 'none' | 'manual' | 'on_ready', target_id ?? null);
    } catch (err) {
      return reply.code(422).send({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/collections/:slug/publish', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    try {
      return reply.code(202).send({ job: rag.publishCollection(slug) });
    } catch (err) {
      return reply.code(422).send({ error: (err as Error).message });
    }
  });

  // ── Gestión local de la red P2P (UI) ──
  app.get('/api/v1/network', async () => ({
    enabled: !!networkKey && !!rag.p2p,
    peerId: rag.p2p?.peerId ?? null,
    peers: rag.listPeers(),
    catalog: rag.p2p?.catalog() ?? [],
  }));

  app.put('/api/v1/collections/:slug/shared', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const { shared } = (req.body ?? {}) as { shared?: boolean };
    try {
      return rag.setShared(slug, !!shared);
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
  });

  // ── Jobs ──
  app.get('/api/v1/jobs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const job = rag.getJob(id);
    if (!job) return reply.code(404).send({ error: 'job no encontrado' });
    return job;
  });

  app.get('/api/v1/jobs', async (req) => {
    const { limit } = req.query as { limit?: string };
    return rag.listJobs(limit ? Number(limit) : undefined);
  });

  return app;
}
