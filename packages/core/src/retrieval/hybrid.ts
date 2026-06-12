import type { QueryResult } from '../types.js';

/**
 * Reciprocal Rank Fusion: fusiona rankings heterogéneos (vector + keyword)
 * sin necesidad de calibrar scores entre sí. score = Σ 1/(K + rank), con
 * K=60 (valor estándar del paper). El score resultante es de ranking, no
 * una similitud — útil para ordenar, no para umbrales absolutos.
 */
const RRF_K = 60;

export function rrfFuse(rankings: QueryResult[][], topK: number): QueryResult[] {
  const fused = new Map<string, { result: QueryResult; score: number }>();
  for (const ranking of rankings) {
    ranking.forEach((r, idx) => {
      const entry = fused.get(r.chunkId);
      const contribution = 1 / (RRF_K + idx + 1);
      if (entry) entry.score += contribution;
      else fused.set(r.chunkId, { result: r, score: contribution });
    });
  }
  return [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map(({ result, score }) => ({ ...result, score }));
}
