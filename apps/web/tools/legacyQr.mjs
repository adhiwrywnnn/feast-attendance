import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VIRTUAL_ID = 'virtual:feast-legacy-qrcode';
const RESOLVED_ID = '\0virtual:feast-legacy-qrcode';

export function extractQrScript(partial) {
  const blocks = [...String(partial).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  if (blocks.length !== 1) throw new Error('Expected exactly one script tag in js-qr.html.');
  return blocks[0][1];
}

export function legacyQrModule(partial) {
  return `${extractQrScript(partial)}\nexport default qrcode;`;
}

export function legacyQrPlugin({ filename }) {
  const sourcePath = filename instanceof URL ? fileURLToPath(filename) : String(filename);

  return {
    name: 'feast-legacy-qrcode',
    resolveId(source) {
      return source === VIRTUAL_ID ? RESOLVED_ID : null;
    },
    load(id) {
      if (id !== RESOLVED_ID) return null;
      return legacyQrModule(readFileSync(sourcePath, 'utf8'));
    },
  };
}
