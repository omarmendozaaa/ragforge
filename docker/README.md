# Harness P2P con Docker

Levanta un **pool de 3 peers RAGForge** en una red bridge que simula la VPN y
ejecuta una batería de pruebas de la comunicación P2P (descubrimiento por gossip
y sincronización grow-only bidireccional) entre contenedores reales.

## Uso

```bash
# Todo en uno: build + up + pruebas + teardown
node docker/run-p2p-test.mjs
# o:
npm run test:p2p:docker

# Dejar el pool en marcha tras las pruebas (para inspeccionarlo):
node docker/run-p2p-test.mjs --keep
```

Manual:

```bash
docker compose -f docker/docker-compose.yml up -d --build
docker compose -f docker/docker-compose.yml logs -f
docker compose -f docker/docker-compose.yml down -v
```

## Qué verifica

1. Los 3 peers arrancan y responden `/healthz`.
2. Un documento ingestado en **peer-a** se propaga a **peer-b** y **peer-c**.
3. El documento sincronizado es consultable sin re-vectorizar (los vectores viajan ya calculados).
4. Aporte **bidireccional**: un documento creado en peer-c llega a A y B.
5. **Gossip transitivo**: peer-c (que solo conoce a A como semilla) descubre a peer-b.

## Topología

- Red `vpn` (bridge); cada peer se resuelve por su nombre de servicio.
- `peer-a` sin semillas; `peer-b` y `peer-c` con semilla `peer-a` → el resto se
  descubre por gossip (introducer).
- Puertos host: peer-a `7331`, peer-b `7332`, peer-c `7333`.
- `RAGFORGE_EMBEDDINGS=fake` (sin descargar modelo, determinista) y
  `RAGFORGE_GOSSIP_MS=3000` (convergencia en segundos).
- `RAGFORGE_NETWORK_KEY` compartida (default `clave-prueba-p2p`; override con la
  variable de entorno del mismo nombre).

## Notas

- Requiere Docker con Compose v2.
- Cada peer comparte la colección de forma explícita (`shared`): el sync actúa
  solo sobre colecciones que ambos lados marcan como compartidas.
- Los datos son efímeros (sin volúmenes): `down -v` deja todo limpio.
