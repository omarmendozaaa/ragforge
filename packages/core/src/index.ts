import { SqliteStorage } from './storage/sqlite/index.js';
import type { StorageAdapter } from './storage/adapter.js';
import type { EmbeddingProvider } from './embeddings/provider.js';
import { FakeEmbeddingProvider } from './embeddings/provider.js';
import { ingest, type IngestInput, type IngestProgress, type IngestResult } from './ingestion/pipeline.js';
import { JobQueue } from './jobs.js';
import { rrfFuse } from './retrieval/hybrid.js';
import { loadOrCreateIdentity } from './p2p/identity.js';
import { P2PNetwork, type CatalogEntry, type HelloInfo, type P2PConfig } from './p2p/network.js';
import {
  DEFAULT_CHUNK_CONFIG,
  type ChunkConfig,
  type ChunkDraft,
  type Collection,
  type DocumentRecord,
  type JobRecord,
  type Peer,
  type QueryMode,
  type QueryResult,
  type StdDocument,
} from './types.js';

export * from './types.js';
export type { StorageAdapter } from './storage/adapter.js';
export { SqliteStorage } from './storage/sqlite/index.js';
export type { EmbeddingProvider, EmbedType } from './embeddings/provider.js';
export { FakeEmbeddingProvider } from './embeddings/provider.js';
export { HfLocalEmbeddingProvider, DEFAULT_MODEL } from './embeddings/hf-local.js';
export { normalize } from './ingestion/normalizer.js';
export { chunkDocument } from './ingestion/chunker.js';
export { JobQueue } from './jobs.js';
export { rrfFuse } from './retrieval/hybrid.js';
export { verifyRequest, signRequest, loadOrCreateIdentity } from './p2p/identity.js';
export type { CatalogEntry, HelloInfo } from './p2p/network.js';
export type { IngestInput, IngestProgress, IngestResult } from './ingestion/pipeline.js';
export type { DocumentExport } from './storage/adapter.js';

export interface P2POptions {
  name: string;
  selfUrl: string;
  networkKey: string;
  keyPath: string;
  seeds?: string[];
  /** Intervalo del ciclo gossip+sync en ms (default 30s). Bajar para pruebas. */
  gossipIntervalMs?: number;
}

/** Documento serializado para viajar entre instancias (vectores en base64). */
export interface SerializedDocument {
  sourceType: string;
  filename: string;
  contentHash: string;
  stdDocument: StdDocument;
  chunks: ChunkDraft[];
  vectors: string[];
}

/** Payload del endpoint /import: metadatos de la colección + documentos con vectores. */
export interface ImportPayload {
  collection: {
    name: string;
    slug: string;
    embeddingModel: string;
    embeddingDim: number;
    chunkConfig: ChunkConfig;
  };
  documents: SerializedDocument[];
}

export interface RagForgeOptions {
  dbPath: string;
  /** 'local' = transformers.js (HF). 'fake' = hashing determinista para tests. */
  embeddings?: 'local' | 'fake';
  model?: string;
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Fachada del componente. Las colecciones son la entidad de primer nivel:
 * cada una es un RAG con sus documentos y su propia API de consulta para
 * agentes. Sin multitenancy ni autenticación: un proceso = un conjunto de
 * colecciones locales.
 */
export class RagForge {
  readonly jobs: JobQueue;
  p2p?: P2PNetwork;

  private constructor(
    readonly storage: StorageAdapter,
    readonly provider: EmbeddingProvider,
  ) {
    this.jobs = new JobQueue(storage);
  }

  static async open(opts: RagForgeOptions): Promise<RagForge> {
    const storage = new SqliteStorage(opts.dbPath);
    let provider: EmbeddingProvider;
    if (opts.embeddings === 'fake') {
      provider = new FakeEmbeddingProvider();
    } else {
      const { HfLocalEmbeddingProvider } = await import('./embeddings/hf-local.js');
      provider = await HfLocalEmbeddingProvider.create(opts.model);
    }
    return new RagForge(storage, provider);
  }

  // ── Colecciones ────────────────────────────────────────────────

  createCollection(name: string, slug?: string, chunkConfig?: Partial<ChunkConfig>): Collection {
    const finalSlug = slugify(slug ?? name);
    if (!finalSlug) throw new Error('slug inválido');
    if (this.storage.getCollection(finalSlug)) throw new Error(`La colección '${finalSlug}' ya existe.`);
    return this.storage.createCollection({
      name,
      slug: finalSlug,
      embeddingModel: this.provider.model,
      embeddingDim: this.provider.dim,
      chunkConfig: { ...DEFAULT_CHUNK_CONFIG, ...chunkConfig },
    });
  }

  getCollection(slug: string): Collection | undefined {
    return this.storage.getCollection(slug);
  }

  listCollections(): Collection[] {
    return this.storage.listCollections();
  }

  deleteCollection(slug: string): boolean {
    return this.storage.deleteCollection(slug);
  }

  private mustGetCollection(slug: string): Collection {
    const col = this.storage.getCollection(slug);
    if (!col) throw new Error(`Colección '${slug}' no encontrada.`);
    return col;
  }

  // ── Ingesta ────────────────────────────────────────────────────

  /** Ingesta síncrona (CLI, librería embebida). */
  async ingest(collectionSlug: string, input: IngestInput, onProgress?: IngestProgress): Promise<IngestResult> {
    const col = this.mustGetCollection(collectionSlug);
    return ingest(this.storage, this.provider, col, input, onProgress);
  }

  /** Ingesta asíncrona: encola un job y responde de inmediato (API REST → 202). */
  enqueueIngest(collectionSlug: string, input: IngestInput): JobRecord {
    const col = this.mustGetCollection(collectionSlug); // valida antes de encolar
    return this.jobs.enqueue('ingest', { collection: col.slug, filename: input.filename }, async (report) => {
      const result = await ingest(this.storage, this.provider, col, input, report);
      return {
        documentId: result.document.id,
        deduplicated: result.deduplicated,
        chunkCount: result.document.chunkCount,
      };
    });
  }

  getJob(id: string): JobRecord | undefined {
    return this.storage.getJob(id);
  }

  listJobs(limit?: number): JobRecord[] {
    return this.storage.listJobs(limit);
  }

  // ── Documentos ─────────────────────────────────────────────────

  listDocuments(collectionSlug: string): DocumentRecord[] {
    return this.storage.listDocuments(this.mustGetCollection(collectionSlug).id);
  }

  getStdDocument(documentId: string): StdDocument | undefined {
    return this.storage.getStdDocument(documentId);
  }

  deleteDocument(documentId: string): boolean {
    return this.storage.deleteDocument(documentId);
  }

  // ── Consulta (lo que usan los agentes) ─────────────────────────

  /**
   * mode 'hybrid' (default): kNN vectorial + keyword FTS5 fusionados con RRF.
   * 'vector' y 'keyword' usan un solo ranking con su score nativo.
   */
  async query(collectionSlug: string, query: string, topK = 8, mode: QueryMode = 'hybrid'): Promise<QueryResult[]> {
    const col = this.mustGetCollection(collectionSlug);
    if (mode === 'keyword') return this.storage.keywordQuery(col, query, topK);
    if (this.provider.model !== col.embeddingModel) {
      throw new Error(
        `La colección usa '${col.embeddingModel}' pero el provider activo es '${this.provider.model}'.`,
      );
    }
    const [vec] = await this.provider.embed([query], 'query');
    if (mode === 'vector') return this.storage.knnQuery(col, vec, topK);
    const candidates = Math.max(topK * 3, 20);
    return rrfFuse(
      [this.storage.knnQuery(col, vec, candidates), this.storage.keywordQuery(col, query, candidates)],
      topK,
    );
  }

  // ── Serialización para sincronización P2P ──────────────────────

  private serializeDocument(documentId: string): SerializedDocument {
    const exp = this.storage.getDocumentExport(documentId);
    if (!exp) throw new Error(`documento '${documentId}' no encontrado para exportar`);
    return {
      sourceType: exp.sourceType,
      filename: exp.filename,
      contentHash: exp.contentHash,
      stdDocument: exp.stdDocument,
      chunks: exp.chunks,
      vectors: exp.vectors.map((v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')),
    };
  }

  /** Lado receptor del push: crea la colección si falta (validando modelo) e inserta lo nuevo. */
  importCollection(payload: ImportPayload): { imported: number; skipped: number } {
    const meta = payload.collection;
    let col = this.storage.getCollection(meta.slug);
    if (!col) {
      col = this.storage.createCollection({
        name: meta.name,
        slug: meta.slug,
        embeddingModel: meta.embeddingModel,
        embeddingDim: meta.embeddingDim,
        chunkConfig: meta.chunkConfig,
      });
    } else if (col.embeddingModel !== meta.embeddingModel || col.embeddingDim !== meta.embeddingDim) {
      throw new Error(
        `la colección '${meta.slug}' existe con modelo '${col.embeddingModel}' (${col.embeddingDim}d) ` +
          `pero el origen envía '${meta.embeddingModel}' (${meta.embeddingDim}d)`,
      );
    }

    let imported = 0;
    let skipped = 0;
    for (const doc of payload.documents) {
      if (this.storage.findDocumentByHash(col.id, doc.contentHash)) {
        skipped++;
        continue;
      }
      this.storage.insertDocumentWithChunks({
        collection: col,
        sourceType: doc.sourceType,
        filename: doc.filename,
        contentHash: doc.contentHash,
        stdDocument: doc.stdDocument,
        chunks: doc.chunks,
        vectors: doc.vectors.map((b64) => {
          const buf = Buffer.from(b64, 'base64');
          return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
        }),
      });
      imported++;
    }
    return { imported, skipped };
  }

  /** Hashes de documentos listos (lado receptor del push incremental). */
  listDocumentHashes(collectionSlug: string): string[] {
    const col = this.storage.getCollection(collectionSlug);
    return col ? this.storage.listDocumentHashes(col.id) : [];
  }

  // ── Red P2P ────────────────────────────────────────────────────

  /** Arranca el motor P2P (gossip + sync). Requiere networkKey; si no, no se llama. */
  startP2P(opts: P2POptions): P2PNetwork {
    const identity = loadOrCreateIdentity(opts.keyPath);
    const cfg: P2PConfig = {
      identity,
      name: opts.name,
      selfUrl: opts.selfUrl.replace(/\/+$/, ''),
      networkKey: opts.networkKey,
      seeds: opts.seeds ?? [],
      gossipIntervalMs: opts.gossipIntervalMs,
    };
    this.p2p = new P2PNetwork(this.storage, cfg, (slug, meta, docs) => {
      this.importCollection({
        collection: { name: meta.name, slug: meta.slug, embeddingModel: meta.embeddingModel, embeddingDim: meta.embeddingDim, chunkConfig: DEFAULT_CHUNK_CONFIG },
        documents: docs as SerializedDocument[],
      });
    });
    this.p2p.start();
    return this.p2p;
  }

  setShared(collectionSlug: string, shared: boolean): Collection {
    this.mustGetCollection(collectionSlug);
    this.storage.setShared(collectionSlug, shared);
    return this.mustGetCollection(collectionSlug);
  }

  listPeers(): Peer[] {
    return this.storage.listPeers();
  }

  /** Documentos por content_hash, serializados con vectores (endpoint /p2p/.../docs). */
  serializeDocsByHashes(collectionSlug: string, hashes: string[]): SerializedDocument[] {
    const col = this.storage.getCollection(collectionSlug);
    if (!col?.shared) return [];
    const out: SerializedDocument[] = [];
    for (const h of hashes) {
      const id = this.storage.getDocumentIdByHash(col.id, h);
      if (id) out.push(this.serializeDocument(id));
    }
    return out;
  }

  close(): void {
    this.p2p?.stop();
    this.storage.close();
  }
}
