# RAGForge — Fase 1 (MVP)

RAGs locales con vectorización Hugging Face 100% local, SQLite + sqlite-vec, API REST y CLI. Ver diseño completo en `../arquitectura-rag-multitenant.md`.

## Requisitos

Node.js ≥ 20.

## Instalación y build

```bash
npm install
npm run build
npm run smoke        # test end-to-end sin red (provider fake)
```

## Uso por CLI

```bash
node apps/cli/dist/index.js create "Manual de Producto" -s manual
node apps/cli/dist/index.js ingest docs/manual.pdf notas.md -c manual
node apps/cli/dist/index.js query "cómo configurar el puerto" -c manual
node apps/cli/dist/index.js start            # API en http://localhost:7331
```

La primera ingesta/consulta descarga el modelo (`Xenova/multilingual-e5-small`, ~120 MB) al cache local; después funciona offline.

## API REST

```bash
curl -X POST localhost:7331/api/v1/collections -H 'content-type: application/json' -d '{"name":"Manual"}'
curl -X POST localhost:7331/api/v1/collections/manual/documents -F file=@manual.pdf
curl -X POST localhost:7331/api/v1/collections/manual/documents -H 'content-type: application/json' -d '{"filename":"nota.md","text":"# Hola\nContenido..."}'
curl -X POST localhost:7331/api/v1/collections/manual/query -H 'content-type: application/json' -d '{"query":"cómo instalar","top_k":5}'
```

## Variables de entorno

| Variable | Default | Descripción |
|---|---|---|
| `RAGFORGE_HOME` | `~/.ragforge` | carpeta de datos |
| `RAGFORGE_DB` | `$RAGFORGE_HOME/data.db` | ruta del SQLite |
| `RAGFORGE_PORT` | `7331` | puerto API |
| `RAGFORGE_MODEL` | `Xenova/multilingual-e5-small` | modelo HF de embeddings |
| `RAGFORGE_MODELS_DIR` | cache HF default | cache de modelos |
| `RAGFORGE_EMBEDDINGS` | `local` | `local` \| `fake` (tests) |

## Estructura

```
packages/core/      dominio: storage (sqlite-vec), ingesta (parsers md+pdf,
                    normalizador StdDocument, chunker), embeddings (transformers.js)
packages/server/    API REST Fastify
apps/cli/           comando ragforge (start | create | ingest | query | collections)
scripts/smoke.mjs   test end-to-end sin red
```

## Alcance fase 1 y siguientes

Incluido: md/pdf/txt, colección = RAG, dedupe por hash, chunking estructural, query vectorial coseno.
Fase 2: docx/xlsx, multitenancy + API keys, jobs asíncronos, UI web.
Fase 3: MCP server, retrieval híbrido, **publicación selectiva a BD externa** (distribution targets).
Fase 4: adapter Postgres/pgvector completo, OCR, reranker.
