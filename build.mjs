/* Build the static Cloudflare Pages dist/ from the GAS-style partials.
   - Index.html uses GAS template directives `<?!= include('X.html'); ?>`; this
     inlines each partial (css.html / js-*.html) at build time.
   - Injects the PWA head links + service-worker registration + build stamp.
   - Copies manifest.json, sw.js, favicon.svg and the generated icons into dist/.
   - Injects the VAPID public key from push-config.json into js-pwa.html and sw.js.
   Run: node build.mjs  (icons first: python tools/gen-icons.py) */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { injectBeforeMainDocumentBodyClose } from './tools/build-html-injection.mjs';
import { injectAppVersion } from './tools/app-version.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');

const PARTIALS = ['css.html', 'js-core.html', 'js-pwa.html', 'js-services.html', 'js-qr.html', 'js-pages-a.html', 'js-pages-b.html', 'js-pages-c.html', 'js-pdf-payslip.html', 'js-routes.html', 'js-boot.html'];
const COPY = [
  ['manifest.json', 'manifest.json'],
  ['sw.js', 'sw.js'],
  ['favicon.svg', 'favicon.svg'],
  ['assets/icon-32.png', 'icons/icon-32.png'],
  ['assets/icon-192.png', 'icons/icon-192.png'],
  ['assets/icon-512.png', 'icons/icon-512.png'],
  ['assets/icon-maskable-512.png', 'icons/icon-maskable-512.png'],
  ['assets/vendor/pdf-lib.min.js', 'vendor/pdf-lib.min.js'],
  ['assets/vendor/fontkit.umd.min.js', 'vendor/fontkit.umd.min.js'],
  ['assets/fonts/Montserrat-Regular.ttf', 'fonts/Montserrat-Regular.ttf'],
  ['assets/fonts/Montserrat-Medium.ttf', 'fonts/Montserrat-Medium.ttf'],
  ['assets/fonts/Montserrat-SemiBold.ttf', 'fonts/Montserrat-SemiBold.ttf'],
  ['assets/fonts/Montserrat-Bold.ttf', 'fonts/Montserrat-Bold.ttf']
];

for (const [src] of COPY) {
  if (!existsSync(join(root, src))) {
    console.error('Missing source (run python tools/gen-icons.py first?):', src);
    process.exit(1);
  }
}

const pushConfig = JSON.parse(readFileSync(join(root, 'push-config.json'), 'utf8'));
const vapidKey = String(pushConfig.vapidPublicKey || '').trim();

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);

let html = readFileSync(join(root, 'Index.html'), 'utf8');
html = injectAppVersion(html);

const includeRe = /<\?!= include\('([^']+)'\); \?\>/g;
let count = 0;
html = html.replace(includeRe, (m, name) => {
  if (!PARTIALS.includes(name)) {
    console.error('Unknown include:', name);
    process.exit(1);
  }
  count++;
  return readFileSync(join(root, name), 'utf8');
});
console.log('inlined', count, 'partials');

const pwaHead = [
  '  <link rel="manifest" href="manifest.json">',
  '  <link rel="icon" type="image/png" href="icons/icon-32.png">',
  '  <link rel="apple-touch-icon" href="icons/icon-192.png">',
  '  <meta name="generator" content="build.mjs ' + stamp + '">'
].join('\n');
html = html.replace('</head>', pwaHead + '\n</head>');

if (vapidKey) {
  html = html.split('__VAPID_PUBLIC_KEY__').join(vapidKey);
} else {
  console.warn('push-config.json: vapidPublicKey kosong — push dinonaktifkan di build.');
}

const swReg = [
  '<script>',
  "  if ('serviceWorker' in navigator && location.protocol === 'https:') {",
  "    window.addEventListener('load', () => {",
  "      navigator.serviceWorker.register('./sw.js').then(reg => reg.update()).catch(err => console.warn('SW register failed:', err));",
  '    });',
  '  }',
  '</script>'
].join('\n');
html = injectBeforeMainDocumentBodyClose(html, swReg);

mkdirSync(join(dist, 'icons'), { recursive: true });
mkdirSync(join(dist, 'vendor'), { recursive: true });
mkdirSync(join(dist, 'fonts'), { recursive: true });
writeFileSync(join(dist, 'index.html'), html, 'utf8');

for (const [src, dst] of COPY) {
  if (src === 'sw.js') {
    let content = readFileSync(join(root, src), 'utf8');
    if (vapidKey) content = content.split('__VAPID_PUBLIC_KEY__').join(vapidKey);
    writeFileSync(join(dist, dst), content, 'utf8');
  } else {
    copyFileSync(join(root, src), join(dist, dst));
  }
}

console.log('Built dist/ @' + stamp + '  (index.html ' + (html.length / 1024).toFixed(1) + ' KB)');
