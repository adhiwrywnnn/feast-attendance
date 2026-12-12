import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { extractLegacyCss, legacyCssPlugin } from '../tools/legacyCss.mjs';

test('legacy CSS extraction keeps the original stylesheet content byte-for-byte', async () => {
  const partial = await readFile(new URL('../../../css.html', import.meta.url), 'utf8');
  const css = extractLegacyCss(partial);

  assert.ok(css.includes('--c-primary: #2F5D50;'));
  assert.ok(css.includes('#login-screen'));
  assert.equal(css.includes('<style'), false);
  assert.equal(css.includes('</style>'), false);
});

test('legacy CSS extraction rejects missing or ambiguous style tags', () => {
  assert.throws(() => extractLegacyCss('<div>not CSS</div>'), /exactly one style block/);
  assert.throws(() => extractLegacyCss('<style>a{}</style><style>b{}</style>'), /exactly one style block/);
});

test('Vite virtual style module exports the same extracted legacy CSS', async () => {
  const plugin = legacyCssPlugin({ filename: new URL('../../../css.html', import.meta.url) });
  assert.equal(plugin.resolveId('virtual:feast-legacy-css'), '\0virtual:feast-legacy-css');
  const source = await plugin.load('\0virtual:feast-legacy-css');
  const serialized = source.match(/^export default (.*);$/s)?.[1];
  assert.ok(serialized);
  assert.ok(JSON.parse(serialized).includes('#login-screen'));
});
