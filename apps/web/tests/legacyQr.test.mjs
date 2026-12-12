import test from 'node:test';
import assert from 'node:assert/strict';

import { extractQrScript, legacyQrModule, legacyQrPlugin } from '../tools/legacyQr.mjs';

test('legacy QR extraction keeps the complete script body and removes only script tags', () => {
  const source = '<script>var qrcode = function () { return 1; };</script>';
  assert.equal(extractQrScript(source), 'var qrcode = function () { return 1; };');
});

test('legacy QR extraction rejects missing or ambiguous script tags', () => {
  assert.throws(() => extractQrScript('var qrcode = 1;'), /exactly one script tag/);
  assert.throws(() => extractQrScript('<script>a</script><script>b</script>'), /exactly one script tag/);
});

test('Vite QR virtual module exports the existing qrcode function', () => {
  const plugin = legacyQrPlugin({ filename: 'js-qr.html' });
  const resolved = plugin.resolveId('virtual:feast-legacy-qrcode');
  assert.equal(resolved, '\0virtual:feast-legacy-qrcode');
  assert.match(legacyQrModule('<script>var qrcode = 1;</script>'), /export default qrcode/);
});
