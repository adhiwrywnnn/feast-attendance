import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function injectVapidPublicKey(workerSource, publicKey) {
  const key = String(publicKey || '').trim();
  return key ? String(workerSource).split('__VAPID_PUBLIC_KEY__').join(key) : String(workerSource);
}

export function pwaBuildPlugin({ pushConfigPath }) {
  let outputDirectory = null;

  return {
    name: 'feast-pwa-assets',
    configResolved(config) {
      outputDirectory = resolve(config.build.outDir);
    },
    closeBundle() {
      if (!outputDirectory) throw new Error('Vite output directory is unavailable.');
      const workerPath = join(outputDirectory, 'sw.js');
      if (!existsSync(workerPath)) throw new Error('PWA service worker was not copied to the build output.');

      let publicKey = '';
      if (pushConfigPath && existsSync(pushConfigPath)) {
        const config = JSON.parse(readFileSync(pushConfigPath, 'utf8'));
        publicKey = String(config.vapidPublicKey || '').trim();
      }

      const worker = readFileSync(workerPath, 'utf8');
      writeFileSync(workerPath, injectVapidPublicKey(worker, publicKey), 'utf8');
    },
  };
}
