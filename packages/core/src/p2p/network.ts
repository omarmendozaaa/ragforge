import type { StorageAdapter } from '../storage/adapter.js';
import type { Collection, Peer } from '../types.js';
import { signRequest, type PeerIdentity } from './identity.js';

/** Entrada del catálogo que un peer publica de cada colección compartida. */
export interface CatalogEntry {
  slug: string;
  name: string;
  embeddingModel: string;
  embeddingDim: number;
  docCount: number;
}

export interface HelloInfo {
  peerId: string;
  name: string;
  url: string;
  peers: { peerId: string; name: string; url: string }[];
  catalog: CatalogEntry[];
}

export interface P2PConfig {
  identity: PeerIdentity;
  name: string;
  /** URL propia accesible en la VPN (http://ip:7331). */
  selfUrl: string;
  networkKey: string;
  /** URLs semilla de arranque. */
  seeds: string[];
  gossipIntervalMs?: number;
}

/**
 * Motor P2P: gossip de membresía (estilo introducer de Syncthing) + anti-entropía
 * por pull. Todo sobre HTTP autenticado con HMAC del secreto de red. Lo local es
 * la fuente de verdad; la sincronización es unión grow-only por content_hash.
 */
export class P2PNetwork {
  private timer?: ReturnType<typeof setInterval>;
  private syncing = false;

  constructor(
    private readonly storage: StorageAdapter,
    private readonly cfg: P2PConfig,
    private readonly importDocs: (slug: string, meta: CatalogEntry, docs: unknown[]) => void,
  ) {}

  get peerId(): string {
    return this.cfg.identity.peerId;
  }

  /** Estado que se devuelve en /p2p/hello y se intercambia en el gossip. */
  helloInfo(): HelloInfo {
    return {
      peerId: this.cfg.identity.peerId,
      name: this.cfg.name,
      url: this.cfg.selfUrl,
      peers: this.storage.listPeers().map((p) => ({ peerId: p.peerId, name: p.name, url: p.url })),
      catalog: this.catalog(),
    };
  }

  catalog(): CatalogEntry[] {
    return this.storage
      .listCollections()
      .filter((c) => c.shared)
      .map((c) => ({
        slug: c.slug,
        name: c.name,
        embeddingModel: c.embeddingModel,
        embeddingDim: c.embeddingDim,
        docCount: this.storage.listDocumentHashes(c.id).length,
      }));
  }

  start(): void {
    if (this.timer) return;
    for (const url of this.cfg.seeds) this.seedPeer(url);
    const interval = this.cfg.gossipIntervalMs ?? 30_000;
    this.timer = setInterval(() => void this.tick(), interval);
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private seedPeer(url: string): void {
    const clean = url.replace(/\/+$/, '');
    if (clean === this.cfg.selfUrl) return;
    if (this.storage.listPeers().some((p) => p.url === clean)) return;
    this.storage.upsertPeer({ peerId: `seed:${clean}`, name: clean, url: clean, status: 'unknown' });
  }

  /** GET/POST autenticado a un peer. */
  private async call<T>(url: string, path: string, body?: unknown): Promise<T> {
    const method = body === undefined ? 'GET' : 'POST';
    const payload = body === undefined ? '' : JSON.stringify(body);
    const sig = signRequest(this.cfg.networkKey, method, path, payload);
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-ragforge-peer': this.cfg.identity.peerId, 'x-ragforge-sig': sig },
      body: body === undefined ? undefined : payload,
    });
    if (!res.ok) throw new Error(`${path} → ${res.status}`);
    return res.json() as Promise<T>;
  }

  /** Un ciclo: saluda a cada peer conocido (gossip bidireccional) y sincroniza. */
  async tick(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      for (const peer of this.storage.listPeers()) {
        try {
          // POST con mi propia info: el otro lado me aprende y yo aprendo de él.
          const info = await this.call<HelloInfo>(peer.url, '/p2p/hello', this.helloInfo());
          if (peer.peerId.startsWith('seed:')) this.storage.deletePeer(peer.peerId);
          this.ingestHello(info);
        } catch {
          if (peer.peerId.startsWith('seed:')) continue;
          this.storage.upsertPeer({ ...peer, status: 'offline' });
        }
      }
      await this.syncShared();
    } finally {
      this.syncing = false;
    }
  }

  /** Incorpora la membresía recibida (introducer): descubrimiento transitivo. Público: lo llama el endpoint /p2p/hello con la info del que saluda. */
  ingestHello(info: HelloInfo): void {
    if (info.peerId === this.cfg.identity.peerId) return;
    this.storage.upsertPeer({ peerId: info.peerId, name: info.name, url: info.url, lastSeen: new Date().toISOString(), status: 'online' });
    for (const p of info.peers) {
      if (p.peerId === this.cfg.identity.peerId || p.url === this.cfg.selfUrl) continue;
      if (this.storage.listPeers().some((e) => e.peerId === p.peerId)) continue;
      this.storage.upsertPeer({ peerId: p.peerId, name: p.name, url: p.url, status: 'unknown' });
    }
  }

  /** Pull bidireccional: por cada colección compartida descarga de cada peer lo que falte. */
  private async syncShared(): Promise<void> {
    const peers = this.storage.listPeers().filter((p) => !p.peerId.startsWith('seed:'));
    for (const peer of peers) {
      let catalog: CatalogEntry[];
      try {
        catalog = await this.call<CatalogEntry[]>(peer.url, '/p2p/catalog');
      } catch {
        continue;
      }
      for (const entry of catalog) {
        const local = this.storage.getCollection(entry.slug);
        // solo sincronizamos colecciones que nosotros también compartimos
        if (!local?.shared) continue;
        if (local.embeddingModel !== entry.embeddingModel || local.embeddingDim !== entry.embeddingDim) continue;
        await this.pullCollection(peer, local, entry);
      }
    }
  }

  private async pullCollection(peer: Peer, local: Collection, entry: CatalogEntry): Promise<void> {
    const remote = await this.call<string[]>(peer.url, `/p2p/collections/${entry.slug}/manifest`);
    const localHashes = new Set(this.storage.listDocumentHashes(local.id));
    const missing = remote.filter((h) => !localHashes.has(h));
    if (missing.length === 0) return;
    const BATCH = 10;
    for (let i = 0; i < missing.length; i += BATCH) {
      const docs = await this.call<unknown[]>(peer.url, `/p2p/collections/${entry.slug}/docs`, {
        hashes: missing.slice(i, i + BATCH),
      });
      this.importDocs(entry.slug, entry, docs);
    }
  }
}
