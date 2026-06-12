import type { ChunkConfig, ChunkDraft, StdBlock, StdDocument } from '../types.js';
import { estimateTokens } from '../types.js';

/**
 * Chunking estructural con presupuesto de tokens:
 * - nunca corta a mitad de un bloque;
 * - agrupa bloques hermanos bajo el mismo heading hasta maxTokens;
 * - tablas: grupos de filas serializadas "Col: valor; ..." repitiendo contexto;
 * - overlap: el último bloque del chunk anterior abre el siguiente si cabe.
 */
export function chunkDocument(doc: StdDocument, cfg: ChunkConfig): ChunkDraft[] {
  const chunks: ChunkDraft[] = [];
  const headingStack: string[] = [];
  let buffer: { text: string; tokens: number; loc?: StdBlock['loc'] }[] = [];
  let bufferTokens = 0;
  let seq = 0;

  const flush = (overlapNext: boolean) => {
    if (buffer.length === 0) return;
    const text = buffer.map((p) => p.text).join('\n\n');
    chunks.push({
      seq: seq++,
      text,
      headingPath: headingStack.filter(Boolean).join(' > '),
      tokenCount: bufferTokens,
      loc: buffer[0].loc,
    });
    const last = buffer[buffer.length - 1];
    buffer = [];
    bufferTokens = 0;
    if (overlapNext && last.tokens <= cfg.overlapTokens) {
      buffer.push(last);
      bufferTokens = last.tokens;
    }
  };

  const push = (text: string, loc?: StdBlock['loc']) => {
    const tokens = estimateTokens(text);
    if (bufferTokens + tokens > cfg.maxTokens && buffer.length > 0) flush(true);
    buffer.push({ text, tokens, loc });
    bufferTokens += tokens;
    if (bufferTokens >= cfg.maxTokens) flush(true);
  };

  for (const block of doc.blocks) {
    if (block.kind === 'heading') {
      flush(false); // cambio de sección: no arrastrar overlap entre secciones
      if (headingStack.length > block.level - 1) headingStack.length = block.level - 1;
      while (headingStack.length < block.level - 1) headingStack.push(''); // saltos h1→h3
      headingStack.push(block.text);
      continue;
    }
    for (const piece of serializeBlock(block)) push(piece, block.loc);
  }
  flush(false);

  return chunks.filter((c) => c.text.trim().length > 0);
}

function serializeBlock(b: StdBlock): string[] {
  switch (b.kind) {
    case 'paragraph':
      return [b.text];
    case 'list':
      return [b.items.map((it, i) => (b.ordered ? `${i + 1}. ${it}` : `- ${it}`)).join('\n')];
    case 'code':
      return ['```' + (b.lang ?? '') + '\n' + b.text + '\n```'];
    case 'table': {
      // Cada fila se serializa "Columna: valor; ..." → recuperable semánticamente.
      const ROWS_PER_PIECE = 10;
      const pieces: string[] = [];
      for (let i = 0; i < b.rows.length; i += ROWS_PER_PIECE) {
        const rows = b.rows.slice(i, i + ROWS_PER_PIECE).map((row) =>
          row.map((cell, j) => `${b.header[j] ?? `col${j + 1}`}: ${cell}`).join('; '),
        );
        const caption = b.caption ? `${b.caption}\n` : '';
        pieces.push(caption + rows.join('\n'));
      }
      return pieces.length ? pieces : b.header.length ? [b.header.join('; ')] : [];
    }
    default:
      return [];
  }
}
