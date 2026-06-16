import type {
  ChunkDraft,
  Collection,
  ChunkConfig,
  DocumentRecord,
  JobRecord,
  Peer,
  QueryResult,
  StdDocument,
} from '../types.js';

/** Documento exportable para sincronización P2P: todo lo necesario para que el receptor NO re-vectorice. */
export interface DocumentExport {
  sourceType: string;
  filename: string;
  contentHash: string;
  stdDocument: StdDocument;
  chunks: ChunkDraft[];
  vectors: Float32Array[];
}

/**
 * Interfaz de almacenamiento. Implementaciones: SQLite+sqlite-vec (default).
 * Postgres+pgvector y publicación a targets externos llegan en fases 3-4
 * implementando esta misma interfaz.
 *
 * Las colecciones son la entidad de primer nivel: cada una es un RAG con sus
 * documentos y su propia API de consulta para agentes.
 */
export interface StorageAdapter {
  // ── Jobs ──
  createJob(input: { type: string; payload?: Record<string, unknown> }): JobRecord;
  updateJob(
    id: string,
    patch: Partial<Pick<JobRecord, 'status' | 'progress' | 'stage' | 'result' | 'error' | 'finishedAt'>>,
  ): void;
  getJob(id: string): JobRecord | undefined;
  listJobs(limit?: number): JobRecord[];

  // ── Colecciones ──
  createCollection(input: {
    name: string;
    slug: string;
    embeddingModel: string;
    embeddingDim: number;
    chunkConfig: ChunkConfig;
  }): Collection;
  getCollection(slug: string): Collection | undefined;
  listCollections(): Collection[];
  deleteCollection(slug: string): boolean;

  // ── Documentos ──
  findDocumentByHash(collectionId: string, contentHash: string): DocumentRecord | undefined;

  /** Inserta documento + chunks + vectores en una sola transacción. */
  insertDocumentWithChunks(input: {
    collection: Collection;
    sourceType: string;
    filename: string;
    contentHash: string;
    stdDocument: StdDocument;
    chunks: ChunkDraft[];
    vectors: Float32Array[];
  }): DocumentRecord;

  listDocuments(collectionId: string): DocumentRecord[];
  getStdDocument(documentId: string): StdDocument | undefined;
  deleteDocument(documentId: string): boolean;

  // ── Retrieval ──
  knnQuery(collection: Collection, queryVector: Float32Array, k: number): QueryResult[];
  /** Búsqueda por palabra clave (FTS5/BM25) dentro de una colección. */
  keywordQuery(collection: Collection, query: string, k: number): QueryResult[];

  /** content_hash de cada documento ready de la colección (para sync P2P incremental). */
  listDocumentHashes(collectionId: string): string[];
  /** Documento completo con chunks y vectores ya calculados (para enviar a un peer). */
  getDocumentExport(documentId: string): DocumentExport | undefined;
  /** Documento por content_hash (pull P2P). */
  getDocumentIdByHash(collectionId: string, contentHash: string): string | undefined;

  // ── Red P2P ──
  upsertPeer(peer: Peer): void;
  listPeers(): Peer[];
  deletePeer(peerId: string): boolean;
  setShared(slug: string, shared: boolean): boolean;

  close(): void;
}
