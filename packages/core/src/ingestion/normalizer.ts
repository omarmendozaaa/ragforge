import { franc } from 'franc-min';
import type { StdBlock, StdDocument } from '../types.js';

/**
 * Algoritmo de estandarización: todo formato converge a StdDocument.
 * Pasos: limpieza Unicode/espacios → filtrado de bloques vacíos → título →
 * detección de idioma (ISO 639-3, por documento).
 */
export function normalize(
  blocks: StdBlock[],
  meta: { sourceType: string; filename: string; pageCount?: number },
): StdDocument {
  const cleaned = blocks
    .map(cleanBlock)
    .filter((b): b is StdBlock => b !== null);

  const firstHeading = cleaned.find((b) => b.kind === 'heading');
  const title =
    firstHeading && firstHeading.kind === 'heading'
      ? firstHeading.text
      : meta.filename.replace(/\.[^.]+$/, '');

  return {
    meta: { title, lang: detectLang(cleaned), sourceType: meta.sourceType, pageCount: meta.pageCount, extra: {} },
    blocks: cleaned,
  };
}

/** Idioma por documento sobre una muestra de texto corrido (tablas/código aportan poco). */
function detectLang(blocks: StdBlock[]): string | undefined {
  const sample = blocks
    .filter((b): b is Extract<StdBlock, { kind: 'paragraph' | 'heading' }> => b.kind === 'paragraph' || b.kind === 'heading')
    .map((b) => b.text)
    .join(' ')
    .slice(0, 2000);
  if (sample.length < 30) return undefined;
  const lang = franc(sample);
  return lang === 'und' ? undefined : lang;
}

function cleanText(s: string): string {
  return s
    .normalize('NFC')
    .replace(/­/g, '') // soft hyphen
    .replace(/[​‌‍﻿]/g, '') // zero-width
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function cleanBlock(b: StdBlock): StdBlock | null {
  switch (b.kind) {
    case 'heading':
    case 'paragraph': {
      const text = cleanText(b.text);
      return text ? { ...b, text } : null;
    }
    case 'code':
      return b.text.trim() ? b : null;
    case 'list': {
      const items = b.items.map(cleanText).filter(Boolean);
      return items.length ? { ...b, items } : null;
    }
    case 'table': {
      const header = b.header.map(cleanText);
      const rows = b.rows
        .map((r) => r.map(cleanText))
        .filter((r) => r.some((c) => c.length > 0));
      return rows.length || header.some(Boolean) ? { ...b, header, rows } : null;
    }
  }
}
