import type { EmbeddingProvider, EmbedType } from './provider.js';

export const DEFAULT_MODEL = 'Xenova/multilingual-e5-small';

/**
 * Embeddings 100% locales con transformers.js (ONNX).
 * Primera ejecución descarga el modelo desde Hugging Face al cache local
 * (~/.cache/huggingface o RAGFORGE_MODELS_DIR); después funciona offline.
 */
export class HfLocalEmbeddingProvider implements EmbeddingProvider {
  private constructor(
    private readonly extractor: (texts: string[], opts: object) => Promise<{ data: Float32Array }>,
    readonly model: string,
    readonly dim: number,
  ) {}

  static async create(model: string = DEFAULT_MODEL): Promise<HfLocalEmbeddingProvider> {
    const { pipeline, env } = await import('@huggingface/transformers');
    const modelsDir = process.env.RAGFORGE_MODELS_DIR;
    if (modelsDir) (env as { cacheDir?: string }).cacheDir = modelsDir;
    const extractor = (await pipeline('feature-extraction', model, { dtype: 'q8' })) as never as (
      texts: string[],
      opts: object,
    ) => Promise<{ data: Float32Array; dims: number[] }>;
    const probe = await extractor(['probe'], { pooling: 'mean', normalize: true });
    const dim = probe.dims[probe.dims.length - 1];
    return new HfLocalEmbeddingProvider(extractor, model, dim);
  }

  async embed(texts: string[], type: EmbedType = 'document'): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    // Los modelos E5 requieren prefijos query:/passage: — se encapsula aquí.
    const isE5 = /(^|\/| )e5|e5-/i.test(this.model) || this.model.toLowerCase().includes('e5');
    const inputs = isE5
      ? texts.map((t) => `${type === 'query' ? 'query' : 'passage'}: ${t}`)
      : texts;
    const out: Float32Array[] = [];
    const BATCH = 16;
    for (let i = 0; i < inputs.length; i += BATCH) {
      const batch = inputs.slice(i, i + BATCH);
      const res = await this.extractor(batch, { pooling: 'mean', normalize: true });
      const data = res.data;
      for (let j = 0; j < batch.length; j++) {
        out.push(new Float32Array(data.slice(j * this.dim, (j + 1) * this.dim)));
      }
    }
    return out;
  }
}
