import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { injectBeforeMainDocumentBodyClose } from './build-html-injection.mjs';

test('injects service-worker registration before the main body close, not popup HTML in a script string', () => {
  const popupScript = [
    'const popupHtml = \'<!doctype html><html><body><p>Popup</p></body></html>\';',
    "window.open('about:blank');"
  ].join('\n');
  const fixture = [
    '<!doctype html>',
    '<html>',
    '<body>',
    `<script>\n${popupScript}\n</script>`,
    '<main>Application</main>',
    '</body>',
    '</html>'
  ].join('\n');
  const registrationScript = [
    "if ('serviceWorker' in navigator && location.protocol === 'https:') {",
    "  window.addEventListener('load', () => {",
    "    navigator.serviceWorker.register('./sw.js').then(reg => reg.update()).catch(err => console.warn('SW register failed:', err));",
    '  });',
    '}'
  ].join('\n');
  const registrationMarkup = `<script>\n${registrationScript}\n</script>`;

  const output = injectBeforeMainDocumentBodyClose(fixture, registrationMarkup);

  const registrationIndex = output.indexOf(registrationMarkup);
  const applicationIndex = output.indexOf('<main>Application</main>');
  const mainBodyCloseIndex = output.lastIndexOf('</body>');
  assert.ok(registrationIndex > applicationIndex, 'registration follows the application markup');
  assert.ok(registrationIndex < mainBodyCloseIndex, 'registration precedes the main document body close');
  assert.ok(output.includes('<body><p>Popup</p></body>'), 'popup HTML remains inside the original script string');

  const scriptBodies = [...output.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    .map((match) => match[1].trim());
  assert.deepEqual(scriptBodies, [popupScript, registrationScript]);
  for (const scriptBody of scriptBodies) {
    assert.doesNotThrow(() => new vm.Script(scriptBody), 'each inline script remains parseable');
  }
});

test('fails clearly when the main document has no closing body tag', () => {
  assert.throws(
    () => injectBeforeMainDocumentBodyClose('<html><main>Application</main></html>', '<script></script>'),
    /no closing <\/body> tag/
  );
});
