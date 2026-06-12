import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { customAlphabet } from 'nanoid';
import type { DocumentExport, StorageAdapter } from '../adapter.js';
import type {
  BlockLoc,
  ChunkConfig,
  ChunkDraft,
  Collection,
  DistributionTarget,
  DocumentRecord,
  JobRecord,
  JobStatus,
  Peer,
  PublishPolicy,
  QueryResult,
  StdDocument,
} from '../../types.js';

const newId = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 12);

interface CollectionRow {
  id: string;
  slug: string;
  name: string;
  embedding_model: string;
  embedding_dim: number;
  chunk_config: string;
  created_at: string;
  publish_policy: string;
  target_id: string | null;
  last_published_at: string | null;
  shared: number;
}

interface DocumentRow {
  id: string;
  collection_id: string;
  source_type: string;
  filename: string;
  content_hash: string;
  status: string;
  chunk_count: number;
  created_at: string;
}

interface JobRow {
  id: string;
  type: string;
  status: string;
  progress: number;
  stage: string | null;
  payload: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export class SqliteStorage implements StorageAdapter {
  private db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    sqliteVec.load(this.db);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  private hasColumn(table: string, column: string): boolean {
    const cols = this.db.pragma(`table_info(${table})`) as { name: string }[];
    return cols.some((c) => c.name === column);
  }

  private tableExists(name: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  }

  /**
   * Esquema sin multitenancy: las colecciones son la entidad de primer nivel.
   * - BD nueva (user_version 0): crea el esquema limpio.
   * - BD de fase 1/2 (con tenant_id / tablas tenants·api_keys): se migra
   *   conservando colecciones, documentos y chunks; se descartan tenants y keys.
   * El versionado salta a 3 para no chocar con las versiones 1/2 anteriores.
   */
  private migrate(): void {
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version < 3) this.migrateV3();
    if (version < 4) this.migrateV4();
    if (version < 5) this.migrateV5();
  }

  /** Fase 4: red P2P — tabla peers + flag shared por colección. */
  private migrateV5(): void {
    this.db.exec(`
      CREATE TABLE peers(
        peer_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        last_seen TEXT,
        status TEXT NOT NULL DEFAULT 'unknown'
      );
      ALTER TABLE collections ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
    `);
    this.db.pragma('user_version = 5');
  }

  /**
   * Fase 3: retrieval híbrido + distribución selectiva.
   * - chunks_fts: FTS5 propia (no external-content) con rowid = chunks.rowid;
   *   se puebla desde los chunks existentes y se mantiene en insert/delete.
   * - distribution_targets + publish_policy/target_id/last_published_at en collections.
   */
  private migrateV4(): void {
    this.db.transaction(() => {
      this.db.exec(`
        CREATE VIRTUAL TABLE chunks_fts USING fts5(text, heading_path, tokenize='unicode61 remove_diacritics 2');
        INSERT INTO chunks_fts(rowid, text, heading_path) SELECT rowid, text, heading_path FROM chunks;
        CREATE TABLE distribution_targets(
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          kind TEXT NOT NULL,
          dsn TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        ALTER TABLE collections ADD COLUMN publish_policy TEXT NOT NULL DEFAULT 'none';
        ALTER TABLE collections ADD COLUMN target_id TEXT;
        ALTER TABLE collections ADD COLUMN last_published_at TEXT;
      `);
    })();
    this.db.pragma('user_version = 4');
  }

  private migrateV3(): void {
    const legacyTenant = this.tableExists('collections') && this.hasColumn('collections', 'tenant_id');

    this.db.pragma('foreign_keys = OFF');
    this.db.transaction(() => {
      // Tablas que ya no existen en el modelo nuevo.
      this.db.exec('DROP TABLE IF EXISTS tenants;');
      this.db.exec('DROP TABLE IF EXISTS api_keys;');

      if (legacyTenant) {
        // Reconstruir collections sin tenant_id (UNIQUE(tenant_id, slug) → UNIQUE(slug)).
        // Si hubiese slugs repetidos entre tenants, gana el más antiguo.
        this.db.exec(`
          CREATE TABLE collections_clean(
            id TEXT PRIMARY KEY,
            slug TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            embedding_model TEXT NOT NULL,
            embedding_dim INTEGER NOT NULL,
            chunk_config TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          INSERT OR IGNORE INTO collections_clean(id, slug, name, embedding_model, embedding_dim, chunk_config, created_at)
            SELECT id, slug, name, embedding_model, embedding_dim, chunk_config, created_at
            FROM collections ORDER BY created_at;
          DROP TABLE collections;
          ALTER TABLE collections_clean RENAME TO collections;
        `);
        // Quitar tenant_id e índices asociados de documents/chunks.
        this.db.exec('DROP INDEX IF EXISTS idx_documents_tenant;');
        if (this.hasColumn('documents', 'tenant_id')) this.db.exec('ALTER TABLE documents DROP COLUMN tenant_id;');
        if (this.hasColumn('chunks', 'tenant_id')) this.db.exec('ALTER TABLE chunks DROP COLUMN tenant_id;');
        // jobs de fase 2 tenían tenant_id; recrear limpio (los jobs son efímeros).
        this.db.exec('DROP TABLE IF EXISTS jobs;');
      }

      // Esquema base (idempotente para BD nuevas).
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS collections(
          id TEXT PRIMARY KEY,
          slug TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          embedding_model TEXT NOT NULL,
          embedding_dim INTEGER NOT NULL,
          chunk_config TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS documents(
          id TEXT PRIMARY KEY,
          collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
          source_type TEXT NOT NULL,
          filename TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          std_document TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          chunk_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          UNIQUE(collection_id, content_hash)
        );
        CREATE TABLE IF NOT EXISTS chunks(
          id TEXT PRIMARY KEY,
          document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
          collection_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          text TEXT NOT NULL,
          heading_path TEXT NOT NULL DEFAULT '',
          token_count INTEGER NOT NULL DEFAULT 0,
          meta TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id);
        CREATE INDEX IF NOT EXISTS idx_chunks_collection ON chunks(collection_id);
        CREATE TABLE IF NOT EXISTS jobs(
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          progress REAL NOT NULL DEFAULT 0,
          stage TEXT,
          payload TEXT,
          result TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);
      `);
    })();
    this.db.pragma('user_version = 3');
    this.db.pragma('foreign_keys = ON');
  }

  private vecTable(collectionId: string): string {
    if (!/^[a-z0-9]+$/.test(collectionId)) throw new Error('collection id inválido');
    return `vec_${collectionId}`;
  }

  // ── Jobs ───────────────────────────────────────────────────────

  createJob(input: { type: string; payload?: Record<string, unknown> }): JobRecord {
    const id = newId();
    const createdAt = new Date().toISOString();
    this.db
      .prepare("INSERT INTO jobs(id, type, status, payload, created_at) VALUES (?, ?, 'pending', ?, ?)")
      .run(id, input.type, input.payload ? JSON.stringify(input.payload) : null, createdAt);
    return { id, type: input.type, status: 'pending', progress: 0, payload: input.payload, createdAt };
  }

  updateJob(
    id: string,
    patch: Partial<Pick<JobRecord, 'status' | 'progress' | 'stage' | 'result' | 'error' | 'finishedAt'>>,
  ): void {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.status !== undefined) { sets.push('status = ?'); args.push(patch.status); }
    if (patch.progress !== undefined) { sets.push('progress = ?'); args.push(patch.progress); }
    if (patch.stage !== undefined) { sets.push('stage = ?'); args.push(patch.stage); }
    if (patch.result !== undefined) { sets.push('result = ?'); args.push(JSON.stringify(patch.result)); }
    if (patch.error !== undefined) { sets.push('error = ?'); args.push(patch.error); }
    if (patch.finishedAt !== undefined) { sets.push('finished_at = ?'); args.push(patch.finishedAt); }
    if (!sets.length) return;
    args.push(id);
    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...(args as never[]));
  }

  getJob(id: string): JobRecord | undefined {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    return row ? this.toJob(row) : undefined;
  }

  listJobs(limit = 50): JobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?')
      .all(BigInt(limit)) as JobRow[];
    return rows.map((r) => this.toJob(r));
  }

  private toJob(row: JobRow): JobRecord {
    return {
      id: row.id,
      type: row.type,
      status: row.status as JobStatus,
      progress: row.progress,
      stage: row.stage ?? undefined,
      payload: row.payload ? (JSON.parse(row.payload) as Record<string, unknown>) : undefined,
      result: row.result ? (JSON.parse(row.result) as Record<string, unknown>) : undefined,
      error: row.error ?? undefined,
      createdAt: row.created_at,
      finishedAt: row.finished_at ?? undefined,
    };
  }

  // ── Colecciones ────────────────────────────────────────────────

  createCollection(input: {
    name: string;
    slug: string;
    embeddingModel: string;
    embeddingDim: number;
    chunkConfig: ChunkConfig;
  }): Collection {
    const id = newId();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO collections(id, slug, name, embedding_model, embedding_dim, chunk_config, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.slug, input.name, input.embeddingModel, input.embeddingDim, JSON.stringify(input.chunkConfig), createdAt);
    this.db.exec(
      `CREATE VIRTUAL TABLE ${this.vecTable(id)} USING vec0(embedding float[${input.embeddingDim}] distance_metric=cosine)`,
    );
    return {
      id,
      slug: input.slug,
      name: input.name,
      embeddingModel: input.embeddingModel,
      embeddingDim: input.embeddingDim,
      chunkConfig: input.chunkConfig,
      createdAt,
      publishPolicy: 'none',
      shared: false,
    };
  }

  getCollection(slug: string): Collection | undefined {
    const row = this.db.prepare('SELECT * FROM collections WHERE slug = ?').get(slug) as CollectionRow | undefined;
    return row ? this.toCollection(row) : undefined;
  }

  listCollections(): Collection[] {
    const rows = this.db.prepare('SELECT * FROM collections ORDER BY created_at').all() as CollectionRow[];
    return rows.map((r) => this.toCollection(r));
  }

  deleteCollection(slug: string): boolean {
    const col = this.getCollection(slug);
    if (!col) return false;
    this.db.exec(`DROP TABLE IF EXISTS ${this.vecTable(col.id)}`);
    this.db.prepare('DELETE FROM chunks_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE collection_id = ?)').run(col.id);
    this.db.prepare('DELETE FROM chunks WHERE collection_id = ?').run(col.id);
    this.db.prepare('DELETE FROM documents WHERE collection_id = ?').run(col.id);
    this.db.prepare('DELETE FROM collections WHERE id = ?').run(col.id);
    return true;
  }

  private toCollection(row: CollectionRow): Collection {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      embeddingModel: row.embedding_model,
      embeddingDim: row.embedding_dim,
      chunkConfig: JSON.parse(row.chunk_config) as ChunkConfig,
      createdAt: row.created_at,
      publishPolicy: (row.publish_policy ?? 'none') as PublishPolicy,
      targetId: row.target_id ?? undefined,
      lastPublishedAt: row.last_published_at ?? undefined,
      shared: !!row.shared,
    };
  }

  // ── Documentos ─────────────────────────────────────────────────

  findDocumentByHash(collectionId: string, contentHash: string): DocumentRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM documents WHERE collection_id = ? AND content_hash = ?')
      .get(collectionId, contentHash) as DocumentRow | undefined;
    return row ? this.toDocument(row) : undefined;
  }

  insertDocumentWithChunks(input: {
    collection: Collection;
    sourceType: string;
    filename: string;
    contentHash: string;
    stdDocument: StdDocument;
    chunks: ChunkDraft[];
    vectors: Float32Array[];
  }): DocumentRecord {
    if (input.chunks.length !== input.vectors.length) {
      throw new Error('chunks y vectores no coinciden');
    }
    const docId = newId();
    const createdAt = new Date().toISOString();
    const vecTable = this.vecTable(input.collection.id);

    const insertDoc = this.db.prepare(
      `INSERT INTO documents(id, collection_id, source_type, filename, content_hash, std_document, status, chunk_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
    );
    const insertChunk = this.db.prepare(
      `INSERT INTO chunks(id, document_id, collection_id, seq, text, heading_path, token_count, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertVec = this.db.prepare(`INSERT INTO ${vecTable}(rowid, embedding) VALUES (?, ?)`);
    const insertFts = this.db.prepare('INSERT INTO chunks_fts(rowid, text, heading_path) VALUES (?, ?, ?)');

    const tx = this.db.transaction(() => {
      insertDoc.run(
        docId,
        input.collection.id,
        input.sourceType,
        input.filename,
        input.contentHash,
        JSON.stringify(input.stdDocument),
        input.chunks.length,
        createdAt,
      );
      input.chunks.forEach((chunk, i) => {
        const res = insertChunk.run(
          newId(),
          docId,
          input.collection.id,
          chunk.seq,
          chunk.text,
          chunk.headingPath,
          chunk.tokenCount,
          chunk.loc ? JSON.stringify(chunk.loc) : null,
        );
        // BigInt: better-sqlite3 ≥12 bindea los number como REAL y vec0 (sin afinidad de columna) exige INTEGER en rowid
        const rowid = BigInt(res.lastInsertRowid);
        insertVec.run(rowid, Buffer.from(input.vectors[i].buffer, input.vectors[i].byteOffset, input.vectors[i].byteLength));
        insertFts.run(rowid, chunk.text, chunk.headingPath);
      });
    });
    tx();

    return {
      id: docId,
      collectionId: input.collection.id,
      sourceType: input.sourceType,
      filename: input.filename,
      contentHash: input.contentHash,
      status: 'ready',
      chunkCount: input.chunks.length,
      createdAt,
    };
  }

  listDocuments(collectionId: string): DocumentRecord[] {
    const rows = this.db
      .prepare(
        'SELECT id, collection_id, source_type, filename, content_hash, status, chunk_count, created_at FROM documents WHERE collection_id = ? ORDER BY created_at',
      )
      .all(collectionId) as DocumentRow[];
    return rows.map((r) => this.toDocument(r));
  }

  getStdDocument(documentId: string): StdDocument | undefined {
    const row = this.db.prepare('SELECT std_document FROM documents WHERE id = ?').get(documentId) as
      | { std_document: string }
      | undefined;
    return row ? (JSON.parse(row.std_document) as StdDocument) : undefined;
  }

  deleteDocument(documentId: string): boolean {
    const doc = this.db.prepare('SELECT collection_id FROM documents WHERE id = ?').get(documentId) as
      | { collection_id: string }
      | undefined;
    if (!doc) return false;
    const vecTable = this.vecTable(doc.collection_id);
    const rowids = this.db.prepare('SELECT rowid FROM chunks WHERE document_id = ?').all(documentId) as {
      rowid: number;
    }[];
    const delVec = this.db.prepare(`DELETE FROM ${vecTable} WHERE rowid = ?`);
    const delFts = this.db.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
    const tx = this.db.transaction(() => {
      for (const { rowid } of rowids) {
        delVec.run(BigInt(rowid));
        delFts.run(BigInt(rowid));
      }
      this.db.prepare('DELETE FROM documents WHERE id = ?').run(documentId);
    });
    tx();
    return true;
  }

  private toDocument(row: DocumentRow): DocumentRecord {
    return {
      id: row.id,
      collectionId: row.collection_id,
      sourceType: row.source_type,
      filename: row.filename,
      contentHash: row.content_hash,
      status: row.status as DocumentRecord['status'],
      chunkCount: row.chunk_count,
      createdAt: row.created_at,
    };
  }

  // ── Retrieval ──────────────────────────────────────────────────

  knnQuery(collection: Collection, queryVector: Float32Array, k: number): QueryResult[] {
    const vecTable = this.vecTable(collection.id);
    const rows = this.db
      .prepare(
        `SELECT c.id AS chunk_id, c.document_id, c.text, c.heading_path, c.seq, d.filename, v.distance
         FROM (SELECT rowid, distance FROM ${vecTable} WHERE embedding MATCH ? AND k = ?) v
         JOIN chunks c ON c.rowid = v.rowid
         JOIN documents d ON d.id = c.document_id
         ORDER BY v.distance ASC`,
      )
      .all(Buffer.from(queryVector.buffer, queryVector.byteOffset, queryVector.byteLength), BigInt(k)) as {
      chunk_id: string;
      document_id: string;
      text: string;
      heading_path: string;
      seq: number;
      filename: string;
      distance: number;
    }[];

    return rows.map((r) => ({
      chunkId: r.chunk_id,
      documentId: r.document_id,
      filename: r.filename,
      text: r.text,
      headingPath: r.heading_path,
      seq: r.seq,
      score: 1 - r.distance, // distancia coseno → similitud
    }));
  }

  /** Keyword search FTS5/BM25. El score es -bm25 (mayor = mejor) — solo comparable dentro del modo keyword. */
  keywordQuery(collection: Collection, query: string, k: number): QueryResult[] {
    const tokens = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (tokens.length === 0) return [];
    const match = tokens.map((t) => `"${t.replaceAll('"', '')}"`).join(' OR ');
    const rows = this.db
      .prepare(
        `SELECT c.id AS chunk_id, c.document_id, c.text, c.heading_path, c.seq, d.filename, f.rank
         FROM chunks_fts f
         JOIN chunks c ON c.rowid = f.rowid
         JOIN documents d ON d.id = c.document_id
         WHERE chunks_fts MATCH ? AND c.collection_id = ?
         ORDER BY f.rank LIMIT ?`,
      )
      .all(match, collection.id, BigInt(k)) as {
      chunk_id: string;
      document_id: string;
      text: string;
      heading_path: string;
      seq: number;
      filename: string;
      rank: number;
    }[];

    return rows.map((r) => ({
      chunkId: r.chunk_id,
      documentId: r.document_id,
      filename: r.filename,
      text: r.text,
      headingPath: r.heading_path,
      seq: r.seq,
      score: -r.rank, // bm25: menor es mejor → se invierte el signo
    }));
  }

  // ── Distribución selectiva ─────────────────────────────────────

  createTarget(input: { name: string; kind: DistributionTarget['kind']; dsn: string }): DistributionTarget {
    const id = newId();
    const createdAt = new Date().toISOString();
    this.db
      .prepare('INSERT INTO distribution_targets(id, name, kind, dsn, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, input.name, input.kind, input.dsn, createdAt);
    return { id, name: input.name, kind: input.kind, dsn: input.dsn, createdAt };
  }

  listTargets(): DistributionTarget[] {
    return (this.db.prepare('SELECT * FROM distribution_targets ORDER BY created_at').all() as {
      id: string; name: string; kind: string; dsn: string; created_at: string;
    }[]).map((r) => ({ id: r.id, name: r.name, kind: r.kind as DistributionTarget['kind'], dsn: r.dsn, createdAt: r.created_at }));
  }

  getTarget(id: string): DistributionTarget | undefined {
    const r = this.db.prepare('SELECT * FROM distribution_targets WHERE id = ?').get(id) as
      | { id: string; name: string; kind: string; dsn: string; created_at: string }
      | undefined;
    return r ? { id: r.id, name: r.name, kind: r.kind as DistributionTarget['kind'], dsn: r.dsn, createdAt: r.created_at } : undefined;
  }

  deleteTarget(id: string): boolean {
    // las colecciones que apuntaban aquí vuelven a 'none'
    this.db.prepare("UPDATE collections SET target_id = NULL, publish_policy = 'none' WHERE target_id = ?").run(id);
    return this.db.prepare('DELETE FROM distribution_targets WHERE id = ?').run(id).changes > 0;
  }

  setCollectionDistribution(slug: string, policy: PublishPolicy, targetId: string | null): boolean {
    return (
      this.db
        .prepare('UPDATE collections SET publish_policy = ?, target_id = ? WHERE slug = ?')
        .run(policy, targetId, slug).changes > 0
    );
  }

  setLastPublished(slug: string, when: string): void {
    this.db.prepare('UPDATE collections SET last_published_at = ? WHERE slug = ?').run(when, slug);
  }

  listDocumentHashes(collectionId: string): string[] {
    return (
      this.db
        .prepare("SELECT content_hash FROM documents WHERE collection_id = ? AND status = 'ready'")
        .all(collectionId) as { content_hash: string }[]
    ).map((r) => r.content_hash);
  }

  getDocumentExport(documentId: string): DocumentExport | undefined {
    const doc = this.db
      .prepare('SELECT * FROM documents WHERE id = ?')
      .get(documentId) as (DocumentRow & { std_document: string }) | undefined;
    if (!doc) return undefined;
    const vecTable = this.vecTable(doc.collection_id);
    const rows = this.db
      .prepare(
        `SELECT c.seq, c.text, c.heading_path, c.token_count, c.meta, v.embedding
         FROM chunks c JOIN ${vecTable} v ON v.rowid = c.rowid
         WHERE c.document_id = ? ORDER BY c.seq`,
      )
      .all(documentId) as { seq: number; text: string; heading_path: string; token_count: number; meta: string | null; embedding: Buffer }[];

    return {
      sourceType: doc.source_type,
      filename: doc.filename,
      contentHash: doc.content_hash,
      stdDocument: JSON.parse(doc.std_document) as StdDocument,
      chunks: rows.map((r) => ({
        seq: r.seq,
        text: r.text,
        headingPath: r.heading_path,
        tokenCount: r.token_count,
        loc: r.meta ? (JSON.parse(r.meta) as BlockLoc) : undefined,
      })),
      vectors: rows.map((r) => new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4)),
    };
  }

  getDocumentIdByHash(collectionId: string, contentHash: string): string | undefined {
    const r = this.db
      .prepare('SELECT id FROM documents WHERE collection_id = ? AND content_hash = ?')
      .get(collectionId, contentHash) as { id: string } | undefined;
    return r?.id;
  }

  // ── Red P2P ────────────────────────────────────────────────────

  upsertPeer(peer: Peer): void {
    this.db
      .prepare(
        `INSERT INTO peers(peer_id, name, url, last_seen, status) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET name = excluded.name, url = excluded.url,
           last_seen = COALESCE(excluded.last_seen, peers.last_seen), status = excluded.status`,
      )
      .run(peer.peerId, peer.name, peer.url, peer.lastSeen ?? null, peer.status);
  }

  listPeers(): Peer[] {
    return (this.db.prepare('SELECT * FROM peers ORDER BY name').all() as {
      peer_id: string; name: string; url: string; last_seen: string | null; status: string;
    }[]).map((r) => ({ peerId: r.peer_id, name: r.name, url: r.url, lastSeen: r.last_seen ?? undefined, status: r.status as Peer['status'] }));
  }

  deletePeer(peerId: string): boolean {
    return this.db.prepare('DELETE FROM peers WHERE peer_id = ?').run(peerId).changes > 0;
  }

  setShared(slug: string, shared: boolean): boolean {
    return this.db.prepare('UPDATE collections SET shared = ? WHERE slug = ?').run(shared ? 1 : 0, slug).changes > 0;
  }

  close(): void {
    this.db.close();
  }
}
