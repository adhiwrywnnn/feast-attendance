import { readFileSync } from 'node:fs';

export function readAppVersion() {
  const version = readFileSync(new URL('../VERSION', import.meta.url), 'utf8')
    .trim()
    .split(/\s+/, 1)[0];

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('VERSION must start with a valid SemVer version (x.y.z).');
  }

  return version;
}

export function injectAppVersion(html) {
  return html.replaceAll('__APP_VERSION__', readAppVersion());
}
