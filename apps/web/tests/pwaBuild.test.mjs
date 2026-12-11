import test from 'node:test';
import assert from 'node:assert/strict';

import { injectVapidPublicKey } from '../tools/pwaBuild.mjs';

test('VAPID public key replaces only the service worker placeholder', () => {
  const source = "const key = '__VAPID_PUBLIC_KEY__';";
  assert.equal(injectVapidPublicKey(source, 'public-test-key'), "const key = 'public-test-key';");
});

test('an unset VAPID public key leaves push disabled in the service worker', () => {
  const source = "const key = '__VAPID_PUBLIC_KEY__';";
  assert.equal(injectVapidPublicKey(source, ''), source);
});
