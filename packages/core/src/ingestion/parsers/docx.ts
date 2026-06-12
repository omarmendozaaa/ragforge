import type { StdBlock } from '../../types.js';

/**
 * Parser DOCX: mammoth convierte a HTML semántico (h1-h6, p, ul/ol, table)
 * y de ahí se mapea 1:1 a StdBlocks con node-html-parser.
 */
export async function parseDocx(data: Buffer): Promise<StdBlock[]> {
  const mammoth = await import('mammoth');
  const { parse } = await import('node-html-parser');
  const { value: html } = await mammoth.convertToHtml({ buffer: data });

  const root = parse(html);
  const blocks: StdBlock[] = [];

  for (const node of root.childNodes) {
    if (node.nodeType !== 1) continue; // solo elementos
    const el = node as unknown as {
      rawTagName: string;
      text: string;
      querySelectorAll: (sel: string) => { text: string; querySelectorAll: (s: string) => { text: string }[] }[];
    };
    const tag = el.rawTagName?.toLowerCase();
    if (!tag) continue;

    const headingMatch = /^h([1-6])$/.exec(tag);
    if (headingMatch) {
      blocks.push({
        kind: 'heading',
        level: Number(headingMatch[1]) as 1 | 2 | 3 | 4 | 5 | 6,
        text: el.text,
      });
      continue;
    }

    switch (tag) {
      case 'p':
      case 'blockquote':
        if (el.text.trim()) blocks.push({ kind: 'paragraph', text: el.text });
        break;
      case 'ul':
      case 'ol': {
        const items = el.querySelectorAll('li').map((li) => li.text);
        if (items.length) blocks.push({ kind: 'list', ordered: tag === 'ol', items });
        break;
      }
      case 'pre':
        if (el.text.trim()) blocks.push({ kind: 'code', text: el.text });
        break;
      case 'table': {
        const rows = el.querySelectorAll('tr').map((tr) =>
          tr.querySelectorAll('td, th').map((cell) => cell.text),
        );
        if (rows.length) {
          const [header = [], ...rest] = rows;
          blocks.push({ kind: 'table', header, rows: rest });
        }
        break;
      }
      default:
        // contenedores u otros: tratar el texto como párrafo si lo hay
        if (el.text.trim()) blocks.push({ kind: 'paragraph', text: el.text });
    }
  }

  return blocks;
}
