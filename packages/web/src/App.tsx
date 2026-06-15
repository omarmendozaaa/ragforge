import { useCallback, useEffect, useRef, useState } from 'react';

// ── Tipos espejo de la API ──
type PublishPolicy = 'none' | 'manual' | 'on_ready';
type QueryMode = 'hybrid' | 'vector' | 'keyword';
interface Collection { id: string; slug: string; name: string; embeddingModel: string; embeddingDim: number; createdAt: string; publishPolicy: PublishPolicy; targetId?: string; lastPublishedAt?: string; shared: boolean }
interface Peer { peerId: string; name: string; url: string; status: string; lastSeen?: string }
interface CatalogEntry { slug: string; name: string; embeddingModel: string; embeddingDim: number; docCount: number }
interface NetworkInfo { enabled: boolean; peerId: string | null; peers: Peer[]; catalog: CatalogEntry[] }
interface Doc { id: string; filename: string; sourceType: string; status: string; chunkCount?: number; createdAt: string }
interface Job { id: string; status: string; progress: number; stage?: string; error?: string; result?: Record<string, unknown>; payload?: { filename?: string } }
interface QueryHit { text: string; score: number; headingPath: string; filename: string }
interface Target { id: string; name: string; kind: string; dsn: string }

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    ...init,
    headers: { ...(init?.body && typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}), ...init?.headers },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export function App() {
  const [collections, setCollections] = useState<Collection[]>([]);
  const [selected, setSelected] = useState<Collection | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');

  const reload = useCallback(() => {
    api<Collection[]>('/collections')
      .then((cols) => { setCollections(cols); setSelected((s) => cols.find((c) => c.id === s?.id) ?? null); setError(''); })
      .catch((e) => setError(e.message));
  }, []);
  useEffect(reload, [reload]);

  const create = async () => {
    if (!name.trim()) return;
    try { await api('/collections', { method: 'POST', body: JSON.stringify({ name }) }); setName(''); reload(); }
    catch (e) { setError((e as Error).message); }
  };

  return (
    <div className="app">
      <header>
        <h1>⚒ RAGForge</h1>
        <span className="muted sm">RAGs locales · una API por colección para tus agentes</span>
      </header>
      <NetworkPanel />
      <div className="columns wide">
        <section>
          <h2>Colecciones</h2>
          <div className="row">
            <input placeholder="Nueva colección (ej: BBVA HOST)" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} />
            <button onClick={create}>Crear</button>
          </div>
          <ul className="list">
            {collections.map((c) => (
              <li key={c.id} className={selected?.id === c.id ? 'selected' : ''} onClick={() => setSelected(c)}>
                <div className="li-main">
                  <strong>{c.name}</strong> <code>{c.slug}</code>
                  <div className="muted sm">{c.embeddingModel.split('/').pop()} · {c.embeddingDim}d</div>
                </div>
                <button className="danger sm" onClick={async (e) => {
                  e.stopPropagation();
                  if (!confirm(`¿Borrar la colección '${c.slug}' y todos sus documentos?`)) return;
                  try { await api(`/collections/${c.slug}`, { method: 'DELETE' }); reload(); }
                  catch (err) { setError((err as Error).message); }
                }}>borrar</button>
              </li>
            ))}
            {collections.length === 0 && <li className="muted">Sin colecciones todavía. Crea la primera.</li>}
          </ul>
          {error && <p className="error">{error}</p>}
        </section>
        {selected
          ? <Detail key={selected.id} collection={selected} />
          : <section><p className="muted">Selecciona una colección para ver documentos, su API y probar queries.</p></section>}
      </div>
    </div>
  );
}

function Detail({ collection }: { collection: Collection }) {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const pollRef = useRef<number | null>(null);

  const reloadDocs = useCallback(() => {
    api<Doc[]>(`/collections/${collection.slug}/documents`).then(setDocs).catch((e) => setError(e.message));
  }, [collection.slug]);
  useEffect(reloadDocs, [reloadDocs]);

  // polling de jobs activos (500 ms) hasta que terminen
  useEffect(() => {
    const active = jobs.some((j) => j.status === 'pending' || j.status === 'running');
    if (!active) { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } return; }
    if (pollRef.current) return;
    pollRef.current = window.setInterval(async () => {
      const updated = await Promise.all(
        jobs.map(async (j) =>
          j.status === 'pending' || j.status === 'running' ? api<Job>(`/jobs/${j.id}`).catch(() => j) : j,
        ),
      );
      setJobs(updated);
      if (updated.some((j, i) => j.status === 'done' && jobs[i]?.status !== 'done')) reloadDocs();
    }, 500);
    return () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };
  }, [jobs, reloadDocs]);

  const upload = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      const form = new FormData();
      form.append('file', file);
      try {
        const res = await fetch(`/api/v1/collections/${collection.slug}/documents`, { method: 'POST', body: form });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        setJobs((js) => [body.job, ...js]);
      } catch (e) { setError((e as Error).message); }
    }
  };

  return (
    <section
      className={drag ? 'dropzone drag' : 'dropzone'}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); upload(e.dataTransfer.files); }}
    >
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2>{collection.name}</h2>
        <SharedToggle collection={collection} />
      </div>
      <ApiPanel slug={collection.slug} />
      <DistributionPanel collection={collection} />

      <h3>Documentos</h3>
      <div className="row">
        <button onClick={() => fileRef.current?.click()}>Subir archivos…</button>
        <span className="muted sm">o arrástralos aquí (pdf, docx, xlsx, md, txt)</span>
        <input ref={fileRef} type="file" multiple hidden accept=".pdf,.docx,.xlsx,.xlsm,.md,.markdown,.txt"
          onChange={(e) => { if (e.target.files?.length) upload(e.target.files); e.target.value = ''; }} />
      </div>
      {jobs.filter((j) => j.status !== 'done').map((j) => (
        <div key={j.id} className={j.status === 'failed' ? 'job failed' : 'job'}>
          <span>{j.payload?.filename ?? j.id}</span>
          {j.status === 'failed'
            ? <span className="error">{j.error}</span>
            : <><progress value={j.progress} max={1} /><span className="muted sm">{j.stage ?? j.status}</span></>}
        </div>
      ))}
      <ul className="list">
        {docs.map((d) => (
          <li key={d.id}>
            <div className="li-main"><strong>{d.filename}</strong> <span className="muted sm">{d.sourceType} · {d.chunkCount} chunks</span></div>
            <button className="danger sm" onClick={async () => {
              try { await api(`/collections/${collection.slug}/documents/${d.id}`, { method: 'DELETE' }); reloadDocs(); }
              catch (e) { setError((e as Error).message); }
            }}>borrar</button>
          </li>
        ))}
        {docs.length === 0 && <li className="muted">Sin documentos. Sube el primero.</li>}
      </ul>
      {error && <p className="error">{error}</p>}
      <Playground slug={collection.slug} />
    </section>
  );
}

/** Muestra el endpoint que los agentes deben llamar para consultar esta colección. */
function ApiPanel({ slug }: { slug: string }) {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:7331';
  const url = `${origin}/api/v1/collections/${slug}/query`;
  const curl = `curl -X POST ${url} \\\n  -H 'content-type: application/json' \\\n  -d '{"query": "tu pregunta", "top_k": 8}'`;
  return (
    <div className="apibox">
      <div className="apibox-head">
        <span className="muted sm">API de consulta para agentes</span>
        <button className="sm" onClick={() => navigator.clipboard?.writeText(url)}>copiar URL</button>
      </div>
      <code className="endpoint">POST {url}</code>
      <pre onClick={() => navigator.clipboard?.writeText(curl)} title="Click para copiar">{curl}</pre>
    </div>
  );
}

/** Estado de la red P2P: peers y catálogo compartido en la VPN. */
function NetworkPanel() {
  const [net, setNet] = useState<NetworkInfo | null>(null);
  useEffect(() => {
    const load = () => api<NetworkInfo>('/network').then(setNet).catch(() => {});
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, []);
  if (!net) return null;
  if (!net.enabled) {
    return <details className="net"><summary>Red P2P — desactivada</summary>
      <p className="muted sm">Define <code>RAGFORGE_NETWORK_KEY</code> (secreto de red compartido) y arranca con <code>RAGFORGE_PEERS</code> apuntando a tus colegas en la VPN para formar la malla.</p>
    </details>;
  }
  const online = net.peers.filter((p) => p.status === 'online');
  return (
    <details className="net" open>
      <summary>Red P2P <span className="pill">{online.length} en línea</span></summary>
      <p className="muted sm">peerId <code>{net.peerId}</code></p>
      <div className="netcols">
        <div>
          <strong className="sm">Peers</strong>
          <ul className="list">
            {net.peers.map((p) => (
              <li key={p.peerId}><span className={p.status === 'online' ? 'dot on' : 'dot'} /> <strong>{p.name}</strong> <code>{p.url}</code></li>
            ))}
            {net.peers.length === 0 && <li className="muted sm">Sin peers todavía.</li>}
          </ul>
        </div>
        <div>
          <strong className="sm">Catálogo en la red</strong>
          <ul className="list">
            {net.catalog.map((c) => <li key={c.slug}><strong>{c.name}</strong> <span className="muted sm">{c.docCount} docs</span></li>)}
            {net.catalog.length === 0 && <li className="muted sm">Ninguna colección compartida visible.</li>}
          </ul>
        </div>
      </div>
    </details>
  );
}

/** Toggle para compartir una colección en la red P2P. */
function SharedToggle({ collection }: { collection: Collection }) {
  const [shared, setShared] = useState(collection.shared);
  const toggle = async () => {
    const next = !shared;
    setShared(next);
    try { await api(`/collections/${collection.slug}/shared`, { method: 'PUT', body: JSON.stringify({ shared: next }) }); }
    catch { setShared(!next); }
  };
  return (
    <label className="check" title="Compartir esta colección en la red P2P">
      <input type="checkbox" checked={shared} onChange={toggle} /> compartir en red
    </label>
  );
}

/** Distribución selectiva: targets globales + política de publicación de esta colección. */
function DistributionPanel({ collection }: { collection: Collection }) {
  const [targets, setTargets] = useState<Target[]>([]);
  const [policy, setPolicy] = useState<PublishPolicy>(collection.publishPolicy);
  const [targetId, setTargetId] = useState<string>(collection.targetId ?? '');
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState('');
  const [tName, setTName] = useState('');
  const [tDsn, setTDsn] = useState('');
  const pollRef = useRef<number | null>(null);

  const loadTargets = useCallback(() => { api<Target[]>('/targets').then(setTargets).catch(() => {}); }, []);
  useEffect(loadTargets, [loadTargets]);

  // poll del job de publicación
  useEffect(() => {
    if (!job || job.status === 'done' || job.status === 'failed') { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } return; }
    if (pollRef.current) return;
    pollRef.current = window.setInterval(async () => {
      try { setJob(await api<Job>(`/jobs/${job.id}`)); } catch { /* ignore */ }
    }, 500);
    return () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };
  }, [job]);

  const saveDistribution = async (nextPolicy: PublishPolicy, nextTarget: string) => {
    setPolicy(nextPolicy); setTargetId(nextTarget);
    try {
      await api(`/collections/${collection.slug}/distribution`, {
        method: 'PUT', body: JSON.stringify({ policy: nextPolicy, target_id: nextPolicy === 'none' ? null : nextTarget || null }),
      });
      setError('');
    } catch (e) { setError((e as Error).message); }
  };

  const createTarget = async () => {
    if (!tName.trim() || !tDsn.trim()) return;
    try { await api('/targets', { method: 'POST', body: JSON.stringify({ name: tName, dsn: tDsn }) }); setTName(''); setTDsn(''); loadTargets(); }
    catch (e) { setError((e as Error).message); }
  };

  const publish = async () => {
    try {
      const res = await api<{ job: Job }>(`/collections/${collection.slug}/publish`, { method: 'POST' });
      setJob(res.job); setError('');
    } catch (e) { setError((e as Error).message); }
  };

  return (
    <details className="dist">
      <summary>Distribución {policy !== 'none' && <span className="pill">{policy}</span>}</summary>
      <p className="muted sm">Publica esta colección a otra instancia RAGForge (con los vectores ya calculados; el destino no re-vectoriza). Lo local es siempre la fuente de verdad.</p>
      <div className="row">
        <label className="muted sm">Política</label>
        <select value={policy} onChange={(e) => saveDistribution(e.target.value as PublishPolicy, targetId)}>
          <option value="none">none — no sale de la máquina</option>
          <option value="manual">manual — publico a mano</option>
          <option value="on_ready">on_ready — al terminar cada ingesta</option>
        </select>
        {policy !== 'none' && (
          <select value={targetId} onChange={(e) => saveDistribution(policy, e.target.value)}>
            <option value="">— elige destino —</option>
            {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}
        {policy !== 'none' && targetId && <button onClick={publish}>Publicar ahora</button>}
      </div>
      {job && (
        <div className={job.status === 'failed' ? 'job failed' : 'job'}>
          <span className="sm">publicación</span>
          {job.status === 'failed'
            ? <span className="error">{job.error}</span>
            : job.status === 'done'
              ? <span className="muted sm">enviados {String(job.result?.sent ?? 0)} · ya presentes {String(job.result?.skipped ?? 0)}</span>
              : <><progress value={job.progress} max={1} /><span className="muted sm">{job.stage}</span></>}
        </div>
      )}
      <div className="row">
        <input placeholder="Nombre destino" value={tName} onChange={(e) => setTName(e.target.value)} />
        <input placeholder="http://otra-maquina:7331" value={tDsn} onChange={(e) => setTDsn(e.target.value)} />
        <button onClick={createTarget}>+ destino</button>
      </div>
      {error && <p className="error">{error}</p>}
    </details>
  );
}

function Playground({ slug }: { slug: string }) {
  const [q, setQ] = useState('');
  const [mode, setMode] = useState<QueryMode>('hybrid');
  const [hits, setHits] = useState<QueryHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async () => {
    if (!q.trim()) return;
    setBusy(true); setError('');
    try {
      const res = await api<{ results: QueryHit[] }>(`/collections/${slug}/query`, {
        method: 'POST', body: JSON.stringify({ query: q, top_k: 5, mode }),
      });
      setHits(res.results);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <div className="playground">
      <h3>Playground</h3>
      <div className="row">
        <input placeholder="Pregunta algo a esta colección…" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && run()} />
        <select value={mode} onChange={(e) => setMode(e.target.value as QueryMode)} title="Modo de retrieval">
          <option value="hybrid">híbrido</option>
          <option value="vector">vector</option>
          <option value="keyword">keyword</option>
        </select>
        <button onClick={run} disabled={busy}>{busy ? '…' : 'Buscar'}</button>
      </div>
      {error && <p className="error">{error}</p>}
      {hits && hits.length === 0 && <p className="muted">Sin resultados.</p>}
      {hits?.map((h, i) => (
        <div key={i} className="hit">
          <div className="hit-head">
            <span className="score">{h.score.toFixed(3)}</span>
            <span className="muted sm">{h.filename}{h.headingPath ? ` — ${h.headingPath}` : ''}</span>
          </div>
          <p>{h.text.length > 400 ? h.text.slice(0, 400) + '…' : h.text}</p>
        </div>
      ))}
    </div>
  );
}
