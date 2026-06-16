# RAGForge — Resumen de proyecto (handoff a Claude Code)

Fecha: 2026-06-12. Estado: **Fase 4 (Red P2P) completada y verificada**. Sobre el modelo sin tenants/keys, los peers en una VPN forman una malla P2P para compartir RAGs sin cloud: identidad ed25519, gossip de membresía (introducer), sync grow-only bidireccional por content_hash con vectores ya calculados, y HMAC de secreto de red. La **antigua distribución push de la Fase 3 (targets + publish_policy) fue retirada** (esquema v6): la compartición es ahora exclusivamente vía P2P (marcar colección como `shared`). Acumula: parsers docx/xlsx, jobs, retrieval híbrido (FTS5+RRF), MCP (stdio+HTTP). Las colecciones siguen siendo la entidad de primer nivel. Siguiente: Fase 5 (Postgres/pgvector, reranker, OCR, watch de carpetas).
Documento de arquitectura completo: `../arquitectura-rag-multitenant.md` (carpeta padre) — OJO: ese doc describe el diseño multitenant original que ya NO aplica (ver §3 para el modelo vigente).

## 1. Qué es

Componente local multiplataforma (Windows/Linux/macOS) para crear y administrar RAGs (colecciones) y exponerlos a agentes vía API REST (MCP en fase 3). Todo corre en local: parsing, vectorización (modelos Hugging Face vía transformers.js/ONNX, sin Python), búsqueda y API. **Sin tenants ni API keys**: un proceso = un conjunto de colecciones locales; cada colección es un RAG con su propio endpoint de consulta.

Concepto clave de distribución (decisión del usuario, NO olvidar): **no es un esquema master(cloud)/slave(local)**. El conocimiento se construye y vectoriza en local; la compartición es **exclusivamente vía la red P2P** (Fase 4): cada colección decide si se marca como `shared` y se sincroniza con los peers de la VPN, o permanece solo local (default). Lo local es siempre la fuente de verdad. La antigua distribución push a "targets" (Fase 3) fue **retirada** en favor del P2P.

Decisión de diseño del usuario (2026-06-12, NO olvidar): **se descartó la multitenancy y las API keys**. La idea es tener colecciones nombradas (BBVA HOST, BBVA APX, BBVA CELLS) donde cada una almacena archivos y expone una API REST de consulta para la comunicación multiagente. Nada de tenants, nada de llaves al iniciar.

## 2. Arquitectura

Monorepo npm workspaces, proceso único:

```
packages/core/      dominio puro, sin HTTP. Usable como librería embebida.
  src/types.ts              StdDocument/StdBlock, Collection, JobRecord, QueryResult
  src/storage/adapter.ts    interfaz StorageAdapter — colecciones de primer nivel (sin tenantId)
  src/storage/sqlite/       better-sqlite3 + sqlite-vec, WAL, migraciones por pragma user_version (v3 actual)
  src/ingestion/parsers/    md.ts (propio), pdf.ts (unpdf + headers/footers), docx.ts (mammoth), xlsx.ts (exceljs)
  src/ingestion/normalizer.ts  estandarización → StdDocument + detección de idioma (franc-min, ISO 639-3)
  src/ingestion/chunker.ts     chunking estructural con heading paths
  src/ingestion/pipeline.ts    detectar → parsear → normalizar → chunkear → embed (por lotes con onProgress) → persistir
  src/embeddings/provider.ts   interfaz EmbeddingProvider + FakeEmbeddingProvider (tests sin red)
  src/embeddings/hf-local.ts   transformers.js, default Xenova/multilingual-e5-small (384d, q8)
  src/jobs.ts                  JobQueue: cola FIFO in-process serializada, estado en tabla jobs
  src/retrieval/hybrid.ts      rrfFuse: Reciprocal Rank Fusion (K=60) de rankings vector+keyword
  src/index.ts                 facade RagForge: createCollection/ingest/query(mode)/getJob + P2P (startP2P, setShared, importCollection)
  src/p2p/                      identity.ts (ed25519 + HMAC), network.ts (gossip + sync grow-only)
packages/mcp/       servidor MCP sobre el core (@modelcontextprotocol/sdk):
  src/index.ts                 buildMcpServer: tools rag_list_collections, rag_query (mode), rag_get_document
  src/stdio.ts                 runStdio: transporte stdio para clientes MCP (Claude Desktop/Cowork)
packages/server/    Fastify SIN auth: rutas /api/v1/collections/*, 202+job en ingesta, POST /mcp (Streamable HTTP),
                    endpoints /p2p/* (HMAC) y /network para la red P2P, sirve la UI estática desde ./public
packages/web/       SPA React+Vite (sin Tailwind, CSS propio): SIN login. Lista de colecciones, panel de API por colección,
                    panel "Red P2P" (peers+catálogo) y toggle "compartir en red", drag&drop con progreso, playground con selector de modo
apps/cli/           bin `ragforge`: start | mcp | collections | create | ingest | query
scripts/smoke.mjs        e2e sin red (provider fake): pipeline + varias colecciones independientes + jobs
scripts/test-parsers.mjs parsers docx/xlsx + idioma con archivos generados al vuelo
scripts/test-hybrid.mjs  retrieval vector/keyword/hybrid + publicación entre dos instancias (HTTP local) + incremental
scripts/test-mcp.mjs     cliente MCP oficial contra stdio y Streamable HTTP
scripts/e2e-rest.mjs     e2e REST contra servidor real: colección, 202+poll, query en 3 modos, std_document, UI
```

Flujo de ingesta (determinista para todo formato):
archivo → parser específico → **normalizador** (NFC, soft hyphens, zero-width, espacios; título; filtrado de bloques vacíos) → `StdDocument` **persistido en `documents.std_document`** → chunker → embeddings → persistencia transaccional.

## 3. Decisiones técnicas y su porqué

- **Node.js/TypeScript** (elegido sobre Go): ecosistema de parsing de documentos y embeddings locales sin sidecar; un solo lenguaje para front+back. ESM puro, module NodeNext, Node ≥ 20.
- **SQLite + sqlite-vec como default**: cero instalación, un archivo. Postgres/pgvector llega en fase 3-4 implementando la misma interfaz `StorageAdapter`.
- **Multitenancy = colección/RAG** (elección del usuario): aislamiento lógico por tenant_id en las mismas tablas. Fase 1 corre con tenant único implícito; API keys con scopes en fase 2.
- **`StdDocument` persistido como fuente de verdad**: permite re-chunkear o re-vectorizar (cambio de modelo) sin re-parsear el archivo original.
- **Modelo de embeddings inmutable por colección** (`embedding_model` + `embedding_dim` fijados al crear): nunca se mezclan vectores de modelos distintos. Cambiar de modelo = nueva colección reprocesada desde `std_document`. El pipeline y `query()` validan que el provider activo coincida.
- **Una tabla vec0 por colección** (`vec_{collectionId}`, `distance_metric=cosine`): la dimensión es fija por tabla virtual; esto da dims distintas por colección. rowid del chunk = rowid en la tabla vec. score = 1 − distancia coseno.
- **Prefijos E5 encapsulados** en el provider (`passage:` / `query:`): el resto del sistema no sabe que existen.
- **heading_path antepuesto al texto al embedir** (no al almacenar): mejora retrieval; el texto limpio queda en `chunks.text`.
- **Tablas serializadas por fila** "Columna: valor; Columna: valor" (grupos de 10 filas, header repetido): filas de Excel/tablas recuperables semánticamente; la tabla íntegra sobrevive en `std_document`.
- **Dedupe por sha256** (`content_hash`, UNIQUE por colección): re-ingestas idénticas devuelven `deduplicated: true`; base del push incremental de distribución.
- **Chunking estructural**: nunca corta bloques; agrupa hermanos bajo el mismo heading hasta ~450 tokens (estimación chars/4), overlap ~60, sin arrastrar overlap entre secciones.
- **Persistencia transaccional**: documento + chunks + vectores en una transacción better-sqlite3; nunca queda un documento a medias consultable.
- **PDF escaneado sin capa de texto** → error explícito en ingesta (OCR planificado fase 4).
- Parser Markdown propio (~80 líneas) en vez de unified/remark: menos dependencias para fase 1.

Decisiones de fase 2 (parsers/jobs/UI — siguen vigentes):

- **JobQueue propia (~40 líneas) en vez de p-queue**: cola FIFO serializada con promise-chaining; estado/progreso en la tabla `jobs` (sobrevive al proceso para consulta). La UI hace polling cada 500 ms (se descartó SSE por simplicidad).
- **DOCX vía mammoth → HTML → node-html-parser** (convertToMarkdown está deprecado y pierde tablas). **XLSX vía exceljs**: cada hoja = heading + tabla con `loc.sheet`; fórmulas usan `result`, richText/hyperlinks se aplanan.
- **Headers/footers de PDF**: párrafos ≤120 chars al inicio/fin de página, repetidos en ≥3 páginas y ≥60% del documento, con dígitos normalizados a `#` ("Página 1" ≡ "Página 2") → se eliminan.
- **Idioma con franc-min** sobre muestra de 2000 chars de párrafos/headings; `und` → undefined. Se guarda ISO 639-3 en `meta.lang`.

Decisiones de fase 3 (híbrido + MCP + distribución):

- **Migración v4**: `chunks_fts` (FTS5, `tokenize='unicode61 remove_diacritics 2'`) NO external-content, con `rowid = chunks.rowid`; se puebla desde los chunks existentes y se mantiene en insert/delete junto a la tabla vec. Más `distribution_targets` y `publish_policy/target_id/last_published_at` en collections. Verificada sobre la BD real (docx de 155 chunks).
- **Retrieval híbrido = default**: `query(slug, q, k, mode)` con mode `hybrid|vector|keyword`. Híbrido toma `max(k*3,20)` candidatos de cada lado (kNN coseno y FTS5/BM25) y los fusiona con **RRF (K=60)**. Keyword usa `-bm25` como score (mayor=mejor); ese score solo es comparable dentro de su propio modo. La query FTS se arma como OR de tokens citados para tolerar términos sueltos.
- **MCP con @modelcontextprotocol/sdk 1.29**: `registerTool(name, { inputSchema: ZodRawShape }, cb)` — ojo: `inputSchema` es un **raw shape** (objeto de validadores zod), NO `z.object(...)`. Tools: rag_list_collections, rag_query (con mode), rag_get_document; devuelven `content` texto + `structuredContent`. Dos transportes: stdio (`ragforge mcp`) y Streamable HTTP (`POST /mcp`). En HTTP se usa modo **stateless** (un `McpServer`+`StreamableHTTPServerTransport` por request, `sessionIdGenerator: undefined`); en Fastify hay que llamar `reply.hijack()` y pasar `transport.handleRequest(req.raw, reply.raw, req.body)`.
- **Distribución selectiva** (la decisión clave del usuario): lo local es la fuente de verdad; cada colección elige `publishPolicy` (`none` default / `manual` / `on_ready`) hacia un `target` (`ragforge-remote`; `postgres` queda para fase 4). Publicar es un **job**: pide `/hashes` al destino, envía por lotes (de 10) solo los documentos cuyo `content_hash` falta, con **vectores en base64** — el destino NO re-vectoriza, solo inserta vía `importCollection` (que crea la colección si falta validando modelo+dim). `on_ready` re-publica tras cada ingesta nueva.
- **bodyLimit del server subido a 256 MB**: los payloads de `/import` traen documentos con vectores en base64.

Decisiones de la simplificación (2026-06-12 — modelo vigente, descarta multitenancy):

- **Sin tenants ni API keys**. Las colecciones son la entidad de primer nivel. El facade es un único `RagForge` con métodos directos (`createCollection/ingest/enqueueIngest/query/getJob`); se eliminó `TenantRag`, `authenticate`, scopes y el bootstrap de llaves.
- **Migración v3 (limpieza)**: `pragma user_version` 1=fase1, 2=multitenancy, **3=modelo sin tenant**. Al abrir, si detecta `collections.tenant_id` (BD de fase 2), reconstruye `collections` con `UNIQUE(slug)`, hace `DROP COLUMN tenant_id` en documents/chunks, dropea `tenants`/`api_keys`, recrea `jobs` sin tenant. Conserva colecciones y documentos. Verificado sobre la BD real (preservó un docx de 155 chunks).
- **Server sin auth**: rutas `/api/v1/collections/:slug/*` abiertas. Cada colección expone `POST /api/v1/collections/:slug/query` como su "API multiagente"; la UI muestra esa URL + un curl listo para copiar.
- `enqueueIngest` valida la colección antes de encolar.

## 4. Problemas encontrados y resueltos

1. **Regex con caracteres invisibles corruptos** en `normalizer.ts` (clase de caracteres zero-width se escribió mal al guardar). Resuelto: reescrito con los caracteres correctos (soft hyphen U+00AD, zero-width U+200B/C/D, U+FEFF). Verificado con `cat -A`.
2. **Bug de heading stack en chunker**: `headingStack.length = level - 1` con stack corto crea huecos (`undefined`) en el array → paths tipo " >  > Título". Resuelto: truncar solo si es más largo, rellenar con '' y `filter(Boolean)` al hacer join.
3. **Slug con diacríticos**: el rango de combinantes se reescribió como `[̀-ͯ]` escapado (en `core/src/index.ts`) para evitar problemas de encoding.
4. **Sandbox de Cowork sin acceso a npm** (403 del registry por política de red): no se pudo compilar con dependencias reales. Verificación alternativa hecha: sintaxis de los 13 .ts con `node --experimental-strip-types --check` (OK) + test lógico real del pipeline parser→normalizador→chunker→fake embeddings (OK: heading paths correctos, tablas serializadas, similitud coherente, vectores normalizados).
5. **Desincronización del mount del sandbox** con la carpeta Windows (vista congelada de archivos editados). Los archivos reales del proyecto están completos; solo afectaba a la copia de prueba del sandbox.
6. **better-sqlite3 v11 sin prebuild para Node 24** (intentaba node-gyp sin Python). Resuelto: bump a `better-sqlite3 ^12.4.1` (prebuild ABI 137 OK). El primer intento de descarga del prebuild dio timeout transitorio; el retry funcionó.
7. **`number` de JS rechazado como rowid en vec0** ("Only integers are allows for primary key values"): better-sqlite3 ≥12 bindea los `number` como REAL; las tablas normales lo disimulan por afinidad de columna, pero las tablas virtuales no tienen afinidad y sqlite-vec exige INTEGER. Resuelto en `storage/sqlite/index.ts`: bindear con `BigInt()` el rowid en insert/delete de la tabla vec y el `k` del knn. Regla general: **todo entero bindeado hacia una tabla vec0 debe ir como BigInt**.
8. **`ALTER TABLE DROP COLUMN` con índice** (migración v3): SQLite falla al dropear una columna que tiene un índice encima. Resuelto dropeando primero `idx_documents_tenant` antes de `DROP COLUMN tenant_id`. SQLite 3.53 (la que trae better-sqlite3 12) sí soporta DROP COLUMN.

## 5. Verificación — Fase 3 COMPLETADA (2026-06-12)

Todo verificado end-to-end en la máquina del usuario (Node 24, embeddings reales y provider fake):

- `npm run build` OK en los **5 workspaces** (core, mcp, server, cli, web).
- `npm run smoke` OK: pipeline, colecciones independientes, jobs, delete.
- `node scripts/test-parsers.mjs` OK: docx/xlsx + idioma `spa`.
- `node scripts/test-hybrid.mjs` OK: keyword recupera código exacto (DB2QA01), vector la semántica, híbrido prioriza el chunk con el término; **publicación entre dos instancias** (origen→destino HTTP local) envió 1 doc con vectores ya calculados, el destino lo consulta sin re-vectorizar, y la **re-publicación incremental** envió 0 (ya presentes).
- `node scripts/test-mcp.mjs` OK: cliente MCP oficial por **stdio** (3 tools, list+query con structuredContent) y por **Streamable HTTP**.
- `node scripts/e2e-rest.mjs` OK contra servidor real: ingesta 202+poll, query en los **3 modos** (hybrid/keyword/vector), modo inválido→400, std_document, UI.
- **Migración v3→v4 verificada sobre la BD real** (FTS5 poblada desde los 155 chunks del docx). Híbrido real: "que tablas almacenan los movimientos" → top-1 `Tabla: KNDTMDS`; keyword "DB2" → BM25 6.4.
- **MCP HTTP contra el server real**: `rag_list_collections` y `rag_query` sobre la colección `bbva` real OK.
- UI verificada visualmente: panel de Distribución (policy + targets) y selector de modo en el playground.
- La UI se abre en http://localhost:7331 (sin credenciales).

### Verificación de fases anteriores (histórico)

Fase 2 + simplificación: migración v2→v3 conservó la colección `bbva` con su docx de 155 chunks; modelo sin tenants/keys verificado por REST y UI.

### Verificación original de Fase 1

Entorno: Windows 11, Node 24.16.0 LTS (instalado via winget en esta sesión; antes no había Node en la máquina). Resultados:

- `npm install` OK (con bump de better-sqlite3 a ^12, ver §4.6). Resto de versiones pinneadas resolvieron bien: sqlite-vec 0.1.9, transformers.js 3.x, fastify 5.8.5.
- `npm run build` OK en los 3 workspaces, cero errores de tipos.
- `npm run smoke` OK (tras fix BigInt, §4.7): ingesta 3 chunks, dedupe, query relevante, std_document con tabla, delete.
- Servidor real OK: descarga del modelo `Xenova/multilingual-e5-small` (primera vez) y `/healthz` respondiendo en :7331.
- E2E REST con embeddings reales OK (`scripts/e2e-rest.mjs`, requiere servidor corriendo): crear colección → ingestar md en español → 2 queries semánticas; el pasaje correcto quedó primero en ambas (scores 0.913 y 0.904) → borrado.
- `distance_metric=cosine` en vec0 funcionó sin problemas con sqlite-vec 0.1.9.

Comandos de referencia: `npm run build` · `npm run smoke` · `node apps/cli/dist/index.js start` · `node scripts/e2e-rest.mjs`.

## 6. Siguientes pasos (roadmap)

- **Fase 3 (HECHA)**: retrieval híbrido FTS5+RRF, MCP server (stdio + Streamable HTTP). (La distribución push de esta fase fue retirada en Fase 4: ver migración v6; la compartición es vía P2P.)

### Fase 4 (HECHA, 2026-06-12): Red P2P de RAGs en VPN

Implementado y verificado con 3 nodos (`scripts/test-p2p.mjs`) y demo de 2 instancias en la UI:
- Identidad ed25519 en `~/.ragforge/peer.key` (`peerId`=sha256 pubkey); `packages/core/src/p2p/identity.ts`.
- Esquema v5: tabla `peers` + columna `shared` en collections. **v6**: retira la distribución push (dropea `distribution_targets` y las columnas `publish_policy/target_id/last_published_at`); la compartición pasa a ser solo P2P. Verificada sobre la BD real (esquema queda limpio, colecciones conservadas).
- Motor `packages/core/src/p2p/network.ts`: gossip bidireccional vía `POST /p2p/hello` (cada lado hace `ingestHello` del otro → descubrimiento transitivo), y `syncShared` que por cada colección compartida y modelo compatible hace pull grow-only (`manifest` → diff por hash → `docs` con vectores base64 → `importCollection`). Tick cada 30s.
- Endpoints `/p2p/*` en el server, todos tras HMAC del secreto de red (`verifyRequest`); raw body conservado con un content-type parser para firmar/verificar el JSON exacto. Sin `RAGFORGE_NETWORK_KEY` el plano P2P responde 404 (deshabilitado, no abierto).
- CLI: `ragforge start` activa P2P si hay `RAGFORGE_NETWORK_KEY`; env `RAGFORGE_PEERS` (semillas), `RAGFORGE_SELF_URL`, `RAGFORGE_PEER_NAME`, `RAGFORGE_GOSSIP_MS` (intervalo gossip+sync, default 30s; se baja en pruebas).
- Harness Docker en `docker/` (`npm run test:p2p:docker`): 3 peers en una red bridge (VPN simulada), descubrimiento transitivo por gossip y sync grow-only bidireccional verificados entre contenedores reales. Dockerfile sin la UI web (solo core+mcp+server+cli), embeddings fake. Ver `docker/README.md`.
- UI: panel "Red P2P" (peers online/offline + catálogo de la red) y toggle "compartir en red" por colección.
- Verificado: gossip transitivo (C descubre a B vía A), sync bidireccional (A recibe doc aportado por C), HMAC inválido→401, y en vivo dos instancias se descubren y A sincroniza un doc de B.

Diseño de referencia abajo (decisiones tomadas):

### Diseño Red P2P (referencia)

Objetivo: que los colaboradores —ya conectados por una **VPN**— compartan colecciones (RAGs) entre sí **sin servidor cloud**, formando una malla P2P. Evolución natural de la distribución selectiva de la Fase 3: de *push a un target* a *sincronización entre pares*.

Modelo de referencia: **Syncthing** (P2P sync sin cloud) + **CRDT grow-only set** sobre `content_hash`. Todo sobre HTTP (reusa Fastify; en VPN no hace falta libp2p ni NAT traversal).

Piezas:

1. **Identidad de peer**: keypair ed25519 generado al primer arranque (en `~/.ragforge/peer.key`); `peerId` = hash de la pubkey. Estable, sin cloud.
2. **Descubrimiento**: direcciones semilla configurables (`RAGFORGE_PEERS` / UI con las URLs VPN de los colegas) + **gossip de membresía** estilo *introducer* (conoces 1 peer y descubres el resto transitivamente). Tabla `peers(peerId, name, url, lastSeen, status)`. mDNS queda como extra opcional (el multicast suele no cruzar la VPN).
3. **Catálogo compartido**: cada peer marca colecciones como `shared` y publica un manifiesto (slug, nombre, modelo+dim de embeddings, nº docs, hash agregado del set de `content_hash`). Los peers consultan catálogos ajenos para ver qué RAGs hay en la red.
4. **Sincronización (CRDT grow-only por `content_hash`)** [DECIDIDO: bidireccional grow-only]: el conjunto de documentos de una colección compartida es un grow-only set; el merge entre dos peers = unión + transferencia de los docs faltantes **con vectores ya calculados** (el destino no re-vectoriza, igual que hoy). Cualquier peer que comparta la colección puede aportar documentos. Anti-entropía por *pull* periódico bidireccional (robusto ante VPN intermitente). **Los borrados son locales y NO se propagan** (sin tombstones) — si un peer borra un doc, le vuelve en el siguiente sync si otro peer aún lo tiene; para retirar algo de la red se deja de compartir la colección.
5. **Endpoints P2P**: `/p2p/hello` (handshake), `/p2p/peers` (gossip de membresía), `/p2p/catalog`, `/p2p/collections/:slug/manifest` (lista de `content_hash`), `/p2p/collections/:slug/docs` (pull por lote de hashes). Reutilizan `getDocumentExport`/`importCollection` ya existentes.
6. **Seguridad del plano P2P** [DECIDIDO: secreto de red compartido]: una pre-shared key del grupo (config/`RAGFORGE_NETWORK_KEY`) firma las peticiones `/p2p/*` con HMAC. Es UN secreto de grupo que define "somos la misma red", no las API keys por usuario que se descartaron. Sin la key configurada, el plano P2P queda deshabilitado (no abierto) para no exponer las colecciones por error.
7. **UI**: pestaña "Red" — peers (online/offline), catálogo de la red, marcar colección local como compartida, replicar una colección remota, estado de sync por colección.

Decisiones tomadas (2026-06-12): (a) **bidireccional grow-only**, borrados locales sin propagar; (b) **semillas + gossip** (introducer); (c) **secreto de red compartido** (HMAC, requerido para habilitar P2P).

Reutiliza directamente de Fase 3: `content_hash`, `getDocumentExport`/`importCollection` (vectores base64), validación de modelo+dim, JobQueue, patrón `/hashes`+`/import`.

### Fase 5 (siguiente — backlog técnico)

Adapter Postgres/pgvector completo (incl. target de distribución `postgres`, hoy bloqueado en el core), reranker opcional (bge-reranker), OCR (tesseract.js), watch de carpetas, webhooks.

Mejoras menores pendientes: la UI hace polling de jobs (se podría usar SSE); el MCP HTTP es stateless; registrar `ragforge mcp` en un cliente real (Claude Desktop/Cowork) para validar la integración fuera de los tests.

## 7. Convenciones del código

Comentarios y mensajes de error en español. ESM con extensiones `.js` en imports (compila NodeNext). Strict TypeScript. El core no importa transformers.js estáticamente (dynamic import en `create()`) para que cargar la librería no arrastre ONNX. Variables de entorno: RAGFORGE_HOME, RAGFORGE_DB, RAGFORGE_PORT, RAGFORGE_MODEL, RAGFORGE_MODELS_DIR, RAGFORGE_EMBEDDINGS (local|fake).
