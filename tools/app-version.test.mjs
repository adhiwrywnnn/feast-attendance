import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { injectAppVersion, readAppVersion } from './app-version.mjs';

test('reads the product version as SemVer', () => {
  assert.match(readAppVersion(), /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
});

test('injects the product version into the legacy HTML template', () => {
  const template = readFileSync(new URL('../Index.html', import.meta.url), 'utf8');
  const html = injectAppVersion(template);
  const version = readAppVersion();

  assert.equal(html.split(`v${version}<!-- x-release-please-version -->`).length - 1, 2);
  assert.ok(!html.includes('__APP_VERSION__'));
});

test('keeps both checked-in Pages labels aligned with the product version', () => {
  const artifact = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
  const version = readAppVersion();

  assert.equal(artifact.split(`v${version}<!-- x-release-please-version -->`).length - 1, 2);
});
