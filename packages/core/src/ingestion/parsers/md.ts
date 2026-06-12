import type { StdBlock } from '../../types.js';

const LIST_RE = /^\s*([-*+]|\d+[.)])\s+/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;

/** Parser Markdown ligero: headings, código, listas, tablas, párrafos. */
export function parseMarkdown(text: string): StdBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: StdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const h = HEADING_RE.exec(line);
    if (h) {
      blocks.push({ kind: 'heading', level: h[1].length as 1 | 2 | 3 | 4 | 5 | 6, text: h[2].trim() });
      i++;
      continue;
    }

    if (line.trimStart().startsWith('```')) {
      const lang = line.trim().slice(3).trim() || undefined;
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        buf.push(lines[i]);
        i++;
      }
      i++; // cierre ```
      blocks.push({ kind: 'code', lang, text: buf.join('\n') });
      continue;
    }

    if (LIST_RE.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      while (i < lines.length && LIST_RE.test(lines[i])) {
        items.push(lines[i].replace(LIST_RE, '').trim());
        i++;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }

    if (line.trimStart().startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trimStart().startsWith('|')) {
        const cells = lines[i]
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
        const isSeparator = cells.every((c) => /^:?-{2,}:?$/.test(c));
        if (!isSeparator) rows.push(cells);
        i++;
      }
      const [header = [], ...rest] = rows;
      blocks.push({ kind: 'table', header, rows: rest });
      continue;
    }

    // Párrafo: acumular hasta línea en blanco u otro tipo de bloque
    const buf: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !HEADING_RE.test(lines[i]) &&
      !lines[i].trimStart().startsWith('```') &&
      !LIST_RE.test(lines[i]) &&
      !lines[i].trimStart().startsWith('|')
    ) {
      buf.push(lines[i].trim());
      i++;
    }
    blocks.push({ kind: 'paragraph', text: buf.join(' ') });
  }

  return blocks;
}
