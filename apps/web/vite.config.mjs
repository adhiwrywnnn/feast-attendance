import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { legacyCssPlugin } from './tools/legacyCss.mjs';
import { legacyQrPlugin } from './tools/legacyQr.mjs';
import { pwaBuildPlugin } from './tools/pwaBuild.mjs';
import { resolveRpcBackend } from './src/services/backendSelection.ts';
import { readAppVersion } from '../../tools/app-version.mjs';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'VITE_');
  const backend = resolveRpcBackend(mode, env.VITE_API_BACKEND);
  const apiTarget = env.VITE_API_TARGET || 'http://127.0.0.1:8787';

  return {
    base: './',
    define: { __APP_VERSION__: JSON.stringify(readAppVersion()) },
    plugins: [
      react(),
      legacyCssPlugin({ filename: new URL('../../css.html', import.meta.url) }),
      legacyQrPlugin({ filename: new URL('../../js-qr.html', import.meta.url) }),
      pwaBuildPlugin({ pushConfigPath: new URL('../../push-config.json', import.meta.url) }),
    ],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
    },
    server: backend === 'worker'
      ? {
          proxy: {
            '/api': { target: apiTarget, changeOrigin: false },
          },
        }
      : undefined,
  };
});
