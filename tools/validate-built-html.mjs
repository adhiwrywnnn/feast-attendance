import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const RAW_TEXT_ELEMENTS = new Set([
  'script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'
]);

const BUILDER_SCRIPT_PATTERN = /^\s*if\s*\(\s*(['"])serviceWorker\1\s+in\s+navigator\s*&&\s*location\.protocol\s*===\s*(['"])https:\2\s*\)\s*\{\s*window\.addEventListener\(\s*(['"])load\3\s*,\s*\(\s*\)\s*=>\s*\{\s*navigator\.serviceWorker\.register\(\s*(['"])\.\/sw\.js\4\s*\)\s*\.then\(\s*reg\s*=>\s*reg\.update\(\s*\)\s*\)\s*\.catch\(\s*err\s*=>\s*console\.warn\(\s*(['"])SW register failed:\5\s*,\s*err\s*\)\s*\)\s*;\s*\}\s*\)\s*;\s*\}\s*$/;

function findTagEnd(html, start) {
  let quote = '';
  for (let index = start + 1; index < html.length; index++) {
    const character = html[index];
    if (quote) {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return index + 1;
    }
  }
  return -1;
}

function parseTagAt(html, start) {
  const match = /^<\s*(\/?)\s*([a-z][a-z0-9:-]*)/i.exec(html.slice(start));
  if (!match) return null;

  const afterName = html[start + match[0].length];
  if (afterName && !/[\s/>]/.test(afterName)) return null;

  const end = findTagEnd(html, start);
  if (end < 0) throw new Error(`Unterminated <${match[2].toLowerCase()}> tag.`);

  return {
    name: match[2].toLowerCase(),
    closing: match[1] === '/',
    start,
    end,
    attributes: html.slice(start + match[0].length, end - 1)
  };
}

function findRawTextClose(html, tagName, start) {
  const closePattern = new RegExp(`</${tagName}\\s*>`, 'ig');
  closePattern.lastIndex = start;
  return closePattern.exec(html);
}

function scanHtmlStructure(html) {
  const scripts = [];
  const tags = [];
  const bodyOpenings = [];
  const bodyClosings = [];
  let cursor = 0;

  while (cursor < html.length) {
    const nextTag = html.indexOf('<', cursor);
    if (nextTag < 0) break;
    cursor = nextTag;

    if (html.startsWith('<!--', cursor)) {
      const commentEnd = html.indexOf('-->', cursor + 4);
      if (commentEnd < 0) throw new Error('Unterminated HTML comment.');
      cursor = commentEnd + 3;
      continue;
    }

    const tag = parseTagAt(html, cursor);
    if (!tag) {
      cursor++;
      continue;
    }
    tags.push(tag);

    if (tag.name === 'body') {
      (tag.closing ? bodyClosings : bodyOpenings).push(tag);
    }

    if (!tag.closing && RAW_TEXT_ELEMENTS.has(tag.name)) {
      const rawTextClose = findRawTextClose(html, tag.name, tag.end);
      if (!rawTextClose) {
        if (tag.name === 'script') {
          throw new Error(`Unclosed <script> tag at line ${lineAt(html, tag.start)}.`);
        }
        break;
      }

      if (tag.name === 'script') {
        scripts.push({
          ...tag,
          contentStart: tag.end,
          contentEnd: rawTextClose.index,
          closeStart: rawTextClose.index,
          end: rawTextClose.index + rawTextClose[0].length
        });
      }
      cursor = rawTextClose.index + rawTextClose[0].length;
      continue;
    }

    cursor = tag.end;
  }

  return { scripts, tags, bodyOpenings, bodyClosings };
}

function attributeValue(attributes, name) {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*(?:=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+)))?(?=\\s|$)`,
    'i'
  );
  const match = pattern.exec(attributes);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : null;
}

function scriptType(attributes) {
  return (attributeValue(attributes, 'type') ?? '').split(';', 1)[0].trim().toLowerCase();
}

function isExecutableJavaScript(script) {
  if (attributeValue(script.attributes, 'src') !== null) return false;
  const type = scriptType(script.attributes);
  return !type || type === 'module' || [
    'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript',
    'text/jscript', 'text/livescript'
  ].includes(type);
}

function assertInlineScriptsParseable(html, scripts) {
  let count = 0;

  for (const script of scripts) {
    if (!isExecutableJavaScript(script)) continue;
    const source = html.slice(script.contentStart, script.contentEnd);
    if (!source.trim()) continue;

    const line = lineAt(html, script.contentStart);
    const type = scriptType(script.attributes);
    try {
      if (type === 'module') {
        const result = spawnSync(process.execPath, ['--check', '--input-type=module'], {
          input: source,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 1024 * 1024
        });
        if (result.error) throw result.error;
        if (result.status !== 0) {
          throw new Error((result.stderr || 'Node module syntax check failed.').trim().split(/\r?\n/, 1)[0]);
        }
      } else {
        new vm.Script(source, { filename: `dist/index.html:inline-script@${line}` });
      }
    } catch (error) {
      const detail = String(error.message || error).split(/\r?\n/, 1)[0];
      throw new Error(`Inline script at line ${line} is not parseable: ${detail}`);
    }
    count++;
  }

  return count;
}

function lineAt(source, index) {
  return source.slice(0, index).split(/\r?\n/).length;
}

function isBuilderRegistrationScript(scriptBody) {
  return BUILDER_SCRIPT_PATTERN.test(scriptBody);
}

export function validateBuiltHtml(html) {
  if (typeof html !== 'string') throw new TypeError('HTML input must be a string.');

  const structure = scanHtmlStructure(html);
  if (structure.bodyOpenings.length !== 1) {
    throw new Error(`Expected one structural <body> opening tag, found ${structure.bodyOpenings.length}.`);
  }
  if (structure.bodyClosings.length !== 1) {
    throw new Error(`Expected one structural </body> closing tag, found ${structure.bodyClosings.length}.`);
  }

  const bodyOpen = structure.bodyOpenings[0];
  const bodyClose = structure.bodyClosings[0];
  if (bodyClose.start <= bodyOpen.end) throw new Error('The structural </body> closes before the body content.');

  const builderBlocks = structure.scripts.filter((script) => {
    if (attributeValue(script.attributes, 'src') !== null) return false;
    const source = html.slice(script.contentStart, script.contentEnd).trim();
    return isBuilderRegistrationScript(source);
  });
  if (builderBlocks.length !== 1) {
    throw new Error(`Expected exactly one builder registration block, found ${builderBlocks.length}.`);
  }

  const builderBlock = builderBlocks[0];
  if (builderBlock.start <= bodyOpen.end || builderBlock.end > bodyClose.start) {
    throw new Error('The builder registration block is outside the main document body.');
  }

  const appMarkupBeforeBuilder = structure.tags.some((tag) =>
    !tag.closing && !['html', 'head', 'body', 'script'].includes(tag.name) &&
    tag.start >= bodyOpen.end && tag.end <= builderBlock.start
  );
  if (!appMarkupBeforeBuilder) {
    throw new Error('No application markup appears before the builder registration block.');
  }

  if (html.slice(builderBlock.end, bodyClose.start).trim() !== '') {
    throw new Error('The builder registration block is not immediately before the structural </body>.');
  }

  const inlineScriptCount = assertInlineScriptsParseable(html, structure.scripts);
  return {
    inlineScriptCount,
    builderRegistrationLine: lineAt(html, builderBlock.start),
    structuralBodyCloseLine: lineAt(html, bodyClose.start)
  };
}

function runCli() {
  const inputPath = process.argv[2]
    ? resolve(process.argv[2])
    : fileURLToPath(new URL('../dist/index.html', import.meta.url));

  try {
    const result = validateBuiltHtml(readFileSync(inputPath, 'utf8'));
    console.log(
      `Built HTML valid: ${result.inlineScriptCount} inline scripts parsed; ` +
      `builder registration at line ${result.builderRegistrationLine}, ` +
      `structural </body> at line ${result.structuralBodyCloseLine}.`
    );
  } catch (error) {
    console.error(`Built HTML validation failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
