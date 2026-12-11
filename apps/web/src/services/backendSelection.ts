import type { RpcBackend } from './rpcClient.ts';

const WORKER_ALLOWED_MODES = new Set(['development', 'local', 'test', 'staging']);

/** Production builds always stay on the established GAS compatibility path. */
export function resolveRpcBackend(mode: string, requested: string | undefined): RpcBackend {
  if (requested === 'worker' && WORKER_ALLOWED_MODES.has(mode.toLowerCase())) return 'worker';
  return 'legacy';
}
