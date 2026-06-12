import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { RagForge } from '@ragforge/core';
import { buildMcpServer } from './index.js';

/**
 * Arranca el MCP server por stdio: registrable directo en Claude Desktop /
 * Cowork / cualquier cliente MCP. No imprime nada en stdout (lo usa el protocolo);
 * los logs van a stderr.
 */
export async function runStdio(rag: RagForge): Promise<void> {
  const server = buildMcpServer(rag);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('RAGForge MCP (stdio) listo.\n');
}
