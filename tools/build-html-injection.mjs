/**
 * Add markup before the main document's closing body tag.
 *
 * Inlined scripts can contain popup HTML strings with their own `</body>` text.
 * The assembled main document's closing tag follows those partials, so target
 * the final body-close token instead of the first textual occurrence.
 */
export function injectBeforeMainDocumentBodyClose(html, markup) {
  const bodyClosePattern = /<\/body\s*>/gi;
  let bodyClose;

  for (const match of html.matchAll(bodyClosePattern)) {
    bodyClose = match;
  }

  if (!bodyClose) {
    throw new Error('Cannot inject markup: main document has no closing </body> tag.');
  }

  const index = bodyClose.index;
  return `${html.slice(0, index)}${markup}\n${html.slice(index)}`;
}
