import { createHash } from 'node:crypto';
import type { StdBlock, StdDocument, Collection, DocumentRecord } from '../types.js';
import type { StorageAdapter } from '../storage/adapter.js';
import type { EmbeddingProvider } from '../embeddings/provider.js';
import { parseMarkdown } from './parsers/md.js';
import { parsePdf } from './parsers/pdf.js';
import { parseDocx } from './parsers/docx.js';
import { parseXlsx } from './parsers/xlsx.js';
import { normalize } from './normalizer.js';
import { chunkDocument } from './chunker.js';

export interface IngestInput {
  filename: string;
  /** Buffer para binarios (pdf, docx, xlsx), string o Buffer para texto (md, txt). */
  data: Buffer | string;
}

export interface IngestResult {
  document: DocumentRecord;
  deduplicated: boolean;
}

/** Callback de progreso para jobs: progress en 0..1, stage legible en español. */
export type IngestProgress = (progress: number, stage: string) => void;

/**
 * Pipeline: detectar formato → parser → normalizador → chunker → embeddings →
 * persistencia transaccional.
 */
export async function ingest(
  storage: StorageAdapter,
  provider: EmbeddingProvider,
  collection: Collection,
  input: IngestInput,
  onProgress: IngestProgress = () => {},
): Promise<IngestResult> {
  if (provider.model !== collection.embeddingModel) {
    throw new Error(
      `La colección '${collection.slug}' fue creada con el modelo '${collection.embeddingModel}' ` +
        `pero el provider activo es '${provider.model}'. Los vectores no son compatibles.`,
    );
  }

  const buf = typeof input.data === 'string' ? Buffer.from(input.data, 'utf8') : input.data;
  const contentHash = createHash('sha256').update(buf).digest('hex');

  const existing = storage.findDocumentByHash(collection.id, contentHash);
  if (existing) {
    onProgress(1, 'duplicado');
    return { document: existing, deduplicated: true };
  }

  // 1-2. Detección + parser específico
  onProgress(0.05, 'parseando');
  const ext = (input.filename.split('.').pop() ?? '').toLowerCase();
  let blocks: StdBlock[];
  let sourceType: string;
  let pageCount: number | undefined;

  switch (ext) {
    case 'pdf': {
      const parsed = await parsePdf(buf);
      blocks = parsed.blocks;
      pageCount = parsed.pageCount;
      sourceType = 'pdf';
      if (blocks.length === 0) {
        throw new Error(`'${input.filename}' no tiene capa de texto (¿PDF escaneado?). OCR llega en fase 4.`);
      }
      break;
    }
    case 'docx':
      blocks = await parseDocx(buf);
      sourceType = 'docx';
      break;
    case 'xlsx':
    case 'xlsm':
      blocks = await parseXlsx(buf);
      sourceType = 'xlsx';
      break;
    case 'md':
    case 'markdown':
      blocks = parseMarkdown(buf.toString('utf8'));
      sourceType = 'md';
      break;
    case 'txt':
    case '':
      blocks = buf
        .toString('utf8')
        .split(/\n\s*\n/)
        .map((p): StdBlock => ({ kind: 'paragraph', text: p }));
      sourceType = 'text';
      break;
    default:
      throw new Error(`Formato '.${ext}' no soportado (soportados: pdf, docx, xlsx, md, txt).`);
  }

  // 3. Normalizador (estandarización)
  onProgress(0.15, 'normalizando');
  const std: StdDocument = normalize(blocks, { sourceType, filename: input.filename, pageCount });

  // 4. Chunking estructural
  const chunks = chunkDocument(std, collection.chunkConfig);
  if (chunks.length === 0) throw new Error(`'${input.filename}' no produjo contenido indexable.`);

  // 5. Embeddings locales — el heading_path se antepone al texto del chunk.
  // Se embebe por lotes desde aquí para poder reportar progreso n/m.
  const embedTexts = chunks.map((c) => (c.headingPath ? `${c.headingPath}\n${c.text}` : c.text));
  const BATCH = 16;
  const vectors: Float32Array[] = [];
  for (let i = 0; i < embedTexts.length; i += BATCH) {
    const batch = embedTexts.slice(i, i + BATCH);
    vectors.push(...(await provider.embed(batch, 'document')));
    const done = Math.min(i + BATCH, embedTexts.length);
    onProgress(0.2 + 0.7 * (done / embedTexts.length), `vectorizando ${done}/${embedTexts.length}`);
  }

  // 6. Persistencia transaccional (nunca queda un documento a medias)
  onProgress(0.95, 'guardando');
  const document = storage.insertDocumentWithChunks({
    collection,
    sourceType,
    filename: input.filename,
    contentHash,
    stdDocument: std,
    chunks,
    vectors,
  });

  onProgress(1, 'listo');
  return { document, deduplicated: false };
}
