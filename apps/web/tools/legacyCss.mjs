import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VIRTUAL_ID = 'virtual:feast-legacy-css';
const RESOLVED_ID = '\0virtual:feast-legacy-css';

export function extractLegacyCss(partial) {
  const blocks = [...String(partial).matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)];
  if (blocks.length !== 1) throw new Error('Expected exactly one style block in css.html.');
  return blocks[0][1];
}

export function legacyCssPlugin({ filename }) {
  const cssPath = filename instanceof URL ? fileURLToPath(filename) : String(filename);

  return {
    name: 'feast-legacy-css',
    resolveId(source) {
      return source === VIRTUAL_ID ? RESOLVED_ID : null;
    },
    load(id) {
      if (id !== RESOLVED_ID) return null;
      const partial = readFileSync(cssPath, 'utf8');
      return `export default ${JSON.stringify(extractLegacyCss(partial))};`;
    },
  };
}
