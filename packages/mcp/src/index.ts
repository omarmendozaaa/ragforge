import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { RagForge } from '@ragforge/core';

/**
 * Construye un servidor MCP sobre el core de RAGForge. Mismo core que la API
 * REST: las colecciones son la unidad consultable y cada agente las ve como
 * herramientas. Sin auth (servicio local).
 *
 * Tools:
 *   rag_list_collections()                       → colecciones disponibles
 *   rag_query({ collection, query, top_k?, mode? }) → pasajes con citas
 *   rag_get_document({ document_id })            → documento estandarizado
 */
export function buildMcpServer(rag: RagForge): McpServer {
  const server = new McpServer({ name: 'ragforge', version: '0.3.0' });

  server.registerTool(
    'rag_list_collections',
    {
      title: 'Listar colecciones',
      description: 'Lista las colecciones (RAGs) disponibles, con su modelo de embeddings y dimensión.',
      inputSchema: {},
    },
    async () => {
      const cols = rag.listCollections();
      const text = cols.length
        ? cols.map((c) => `- ${c.slug}: ${c.name} (${c.embeddingModel}, ${c.embeddingDim}d)`).join('\n')
        : 'No hay colecciones.';
      return { content: [{ type: 'text', text }] };
    },
  );

  server.registerTool(
    'rag_query',
    {
      title: 'Consultar una colección',
      description:
        'Busca pasajes relevantes en una colección. mode: "hybrid" (default, vector+keyword con RRF), ' +
        '"vector" (semántico) o "keyword" (términos exactos). Devuelve los pasajes con su cita (heading_path).',
      inputSchema: {
        collection: z.string().describe('slug de la colección (ej: bbva-host)'),
        query: z.string().describe('la consulta en lenguaje natural o términos'),
        top_k: z.number().int().min(1).max(50).optional().describe('número de pasajes (default 8)'),
        mode: z.enum(['hybrid', 'vector', 'keyword']).optional().describe('modo de retrieval (default hybrid)'),
      },
    },
    async ({ collection, query, top_k, mode }) => {
      try {
        const results = await rag.query(collection, query, top_k ?? 8, mode ?? 'hybrid');
        if (results.length === 0) return { content: [{ type: 'text', text: 'Sin resultados.' }] };
        const text = results
          .map(
            (r, i) =>
              `[${i + 1}] (${r.score.toFixed(3)}) ${r.filename}${r.headingPath ? ` — ${r.headingPath}` : ''}\n${r.text}`,
          )
          .join('\n\n');
        return {
          content: [{ type: 'text', text }],
          structuredContent: { results },
        };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.registerTool(
    'rag_get_document',
    {
      title: 'Obtener documento estandarizado',
      description: 'Devuelve el documento estandarizado completo (bloques) por su id, para leerlo entero.',
      inputSchema: {
        document_id: z.string().describe('id del documento (aparece en los resultados de rag_query)'),
      },
    },
    async ({ document_id }) => {
      const std = rag.getStdDocument(document_id);
      if (!std) return { content: [{ type: 'text', text: 'Documento no encontrado.' }], isError: true };
      return {
        content: [{ type: 'text', text: JSON.stringify(std, null, 2) }],
        structuredContent: std as unknown as Record<string, unknown>,
      };
    },
  );

  return server;
}

export { runStdio } from './stdio.js';
