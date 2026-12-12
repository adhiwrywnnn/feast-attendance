import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveRpcBackend } from '../src/services/backendSelection.ts';

test('Worker is selectable only in local, test, or staging Vite modes', () => {
  for (const mode of ['development', 'local', 'test', 'staging']) {
    assert.equal(resolveRpcBackend(mode, 'worker'), 'worker');
  }
  assert.equal(resolveRpcBackend('production', 'worker'), 'legacy');
  assert.equal(resolveRpcBackend('preview', 'worker'), 'legacy');
  assert.equal(resolveRpcBackend('staging', 'legacy'), 'legacy');
  assert.equal(resolveRpcBackend('development', 'unknown'), 'legacy');
});
