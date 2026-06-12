export type EmbedType = 'document' | 'query';

export interface EmbeddingProvider {
  readonly model: string;
  readonly dim: number;
  embed(texts: string[], type: EmbedType): Promise<Float32Array[]>;
}

/**
 * Provider determinista sin red ni modelo: bag-of-words con hashing.
 * Solo para tests/smoke; NO usar en producción.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model = 'fake-hash-bow';
  readonly dim = 384;

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => {
      const v = new Float32Array(this.dim);
      for (const word of t.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
        if (!word) continue;
        let h = 2166136261;
        for (let i = 0; i < word.length; i++) {
          h ^= word.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        v[Math.abs(h) % this.dim] += 1;
      }
      let norm = 0;
      for (const x of v) norm += x * x;
      norm = Math.sqrt(norm) || 1;
      for (let i = 0; i < v.length; i++) v[i] /= norm;
      return v;
    });
  }
}
