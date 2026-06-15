import { createHash, createHmac, generateKeyPairSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Identidad estable de un peer: keypair ed25519 persistido; peerId = sha256(pubkey). */
export interface PeerIdentity {
  peerId: string;
  publicKeyPem: string;
}

/** Carga (o crea al primer uso) la identidad ed25519 del peer en keyPath. */
export function loadOrCreateIdentity(keyPath: string): PeerIdentity {
  if (!existsSync(keyPath)) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    mkdirSync(dirname(keyPath), { recursive: true });
    writeFileSync(keyPath, `${publicKey}\n${privateKey}`, { encoding: 'utf8' });
  }
  const content = readFileSync(keyPath, 'utf8');
  const publicKeyPem = content.slice(0, content.indexOf('-----END PUBLIC KEY-----') + 24).trim() + '\n';
  return { peerId: peerIdFromPublicKey(publicKeyPem), publicKeyPem };
}

export function peerIdFromPublicKey(publicKeyPem: string): string {
  return createHash('sha256').update(publicKeyPem.trim()).digest('hex').slice(0, 32);
}

/**
 * Autenticación del plano P2P por secreto de red compartido (pre-shared key):
 * HMAC-SHA256 sobre `${method}\n${path}\n${body}`. Sin secreto, P2P deshabilitado.
 */
export function signRequest(networkKey: string, method: string, path: string, body: string): string {
  return createHmac('sha256', networkKey).update(`${method}\n${path}\n${body}`).digest('hex');
}

export function verifyRequest(networkKey: string, method: string, path: string, body: string, signature: string): boolean {
  const expected = signRequest(networkKey, method, path, body);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature ?? '');
  return a.length === b.length && timingSafeEqual(a, b);
}
