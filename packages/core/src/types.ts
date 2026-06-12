/** Modelo intermedio estandarizado: todo formato converge aquí antes de tocar la BD. */

export interface BlockLoc {
  page?: number;
  sheet?: string;
  row?: number;
}

export type StdBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string; loc?: BlockLoc }
  | { kind: 'paragraph'; text: string; loc?: BlockLoc }
  | { kind: 'list'; ordered: boolean; items: string[]; loc?: BlockLoc }
  | { kind: 'table'; caption?: string; header: string[]; rows: string[][]; loc?: BlockLoc }
  | { kind: 'code'; lang?: string; text: string; loc?: BlockLoc };

export interface StdDocument {
  meta: {
    title?: string;
    lang?: string;
    sourceType: string;
    pageCount?: number;
    extra?: Record<string, unknown>;
  };
  blocks: StdBlock[];
}

// ── Jobs ───────────────────────────────────────────────────────

export type JobStatus = 'pending' | 'running' | 'done' | 'failed';

export interface JobRecord {
  id: string;
  type: string;
  status: JobStatus;
  /** 0..1 */
  progress: number;
  /** Etapa legible: "parseando", "vectorizando 3/12", ... */
  stage?: string;
  payload?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

export interface ChunkConfig {
  maxTokens: number;
  overlapTokens: number;
}

export const DEFAULT_CHUNK_CONFIG: ChunkConfig = { maxTokens: 450, overlapTokens: 60 };

/** Política de publicación de una colección hacia su target de distribución. */
export type PublishPolicy = 'none' | 'manual' | 'on_ready';

export interface Collection {
  id: string;
  slug: string;
  name: string;
  embeddingModel: string;
  embeddingDim: number;
  chunkConfig: ChunkConfig;
  createdAt: string;
  /** 'none' (default): la colección jamás sale de la máquina. */
  publishPolicy: PublishPolicy;
  targetId?: string;
  lastPublishedAt?: string;
  /** true = visible y sincronizable en la red P2P. */
  shared: boolean;
}

/** Peer de la red P2P (VPN). */
export interface Peer {
  peerId: string;
  name: string;
  url: string;
  lastSeen?: string;
  status: 'online' | 'offline' | 'unknown';
}

/** Destino de publicación: otra instancia RAGForge (kind 'postgres' llega en fase 4). */
export interface DistributionTarget {
  id: string;
  name: string;
  kind: 'ragforge-remote' | 'postgres';
  /** URL base de la instancia remota (http://host:7331) o DSN postgres. */
  dsn: string;
  createdAt: string;
}

/** Modo de retrieval: híbrido (vector + keyword fusionados con RRF) es el default. */
export type QueryMode = 'hybrid' | 'vector' | 'keyword';

export type DocumentStatus = 'pending' | 'processing' | 'ready' | 'failed';

export interface DocumentRecord {
  id: string;
  collectionId: string;
  sourceType: string;
  filename: string;
  contentHash: string;
  status: DocumentStatus;
  chunkCount?: number;
  createdAt: string;
}

export interface ChunkDraft {
  seq: number;
  text: string;
  headingPath: string;
  tokenCount: number;
  loc?: BlockLoc;
}

export interface QueryResult {
  chunkId: string;
  documentId: string;
  filename: string;
  text: string;
  headingPath: string;
  seq: number;
  score: number;
}

/** Aproximación barata de tokens (~4 chars/token). Suficiente para presupuestar chunks. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
