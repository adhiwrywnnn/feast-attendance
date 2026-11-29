import assert from 'node:assert/strict';
import test from 'node:test';
import { validateBuiltHtml } from './validate-built-html.mjs';

const builderRegistrationScript = [
  "if ('serviceWorker' in navigator && location.protocol === 'https:') {",
  "  window.addEventListener('load', () => {",
  "    navigator.serviceWorker.register('./sw.js').then(reg => reg.update()).catch(err => console.warn('SW register failed:', err));",
  '  });',
  '}'
].join('\n');

function fixture({
  builderBeforeApp = false,
  builderNotLast = false,
  duplicateBuilder = false,
  malformedAppScript = false
} = {}) {
  const pushAndPopupScript = [
    "async function registerPush() { await navigator.serviceWorker.register('./sw.js'); }",
    malformedAppScript ? 'const broken = ;' : "const popupHtml = '<!doctype html><html><body>Popup</body></html>';"
  ].join('\n');
  const builderTag = `<script>\n${builderRegistrationScript}\n</script>`;
  const appMarkup = '<main id="app">Application markup</main>';
  const bodyChildren = builderBeforeApp
    ? `${builderTag}\n${appMarkup}`
    : builderNotLast
      ? `${appMarkup}\n${builderTag}\n<footer>Additional application markup</footer>`
      : `${appMarkup}\n${builderTag}`;
  const duplicate = duplicateBuilder ? `\n${builderTag}` : '';

  return [
    '<!doctype html>',
    '<html>',
    '<body>',
    `<script>\n${pushAndPopupScript}\n</script>`,
    '<!-- A tag-shaped comment is not document structure: </body> -->',
    bodyChildren + duplicate,
    '</body>',
    '</html>'
  ].join('\n');
}

test('selects the builder block after application markup despite push registration and popup body text', () => {
  const result = validateBuiltHtml(fixture());

  assert.equal(result.inlineScriptCount, 2);
  assert.ok(result.builderRegistrationLine < result.structuralBodyCloseLine);
  assert.equal(result.structuralBodyCloseLine, 17);
});

test('rejects a builder block that appears before application markup', () => {
  assert.throws(
    () => validateBuiltHtml(fixture({ builderBeforeApp: true })),
    /No application markup appears before the builder registration block/
  );
});

test('rejects a builder block that is not the final body child', () => {
  assert.throws(
    () => validateBuiltHtml(fixture({ builderNotLast: true })),
    /not immediately before the structural <\/body>/
  );
});

test('rejects duplicate builder registration blocks without rejecting the push registration', () => {
  assert.throws(
    () => validateBuiltHtml(fixture({ duplicateBuilder: true })),
    /exactly one builder registration block, found 2/
  );
});

test('checks that inline JavaScript is parseable', () => {
  assert.throws(
    () => validateBuiltHtml(fixture({ malformedAppScript: true })),
    /Inline script at line .* is not parseable/
  );
});
