import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../js-pdf-payslip.html', import.meta.url), 'utf8');
const start = source.indexOf('function previewPayslip(id) {');
const end = source.indexOf('\n    }\n  </script>', start);
assert.notEqual(start, -1, 'previewPayslip exists');
assert.notEqual(end, -1, 'previewPayslip ends before the script tag');
const previewFunction = source.slice(start, end + 6);

function makeHarness({ prepare, popup = true }) {
  const events = [];
  const location = {};
  Object.defineProperty(location, 'href', {
    set(value) { events.push(`same-tab:${value}`); },
  });
  const context = vm.createContext({
    Blob,
    Toast: { show: (type, message) => events.push(`toast:${type}:${message}`) },
    URL: {
      createObjectURL: (blob) => {
        assert.equal(blob.type, 'application/pdf');
        events.push('create-url');
        return 'blob:synthetic-payslip';
      },
      revokeObjectURL: () => events.push('revoke-url'),
    },
    window: {
      location,
      open: (url, target) => {
        events.push(`open:${url}:${target}`);
        return popup ? { opener: {} } : null;
      },
    },
    preparePayslipPdf_: (id) => {
      events.push(`prepare:${id}`);
      return prepare();
    },
    pdfB64ToBytes_: (base64) => new Uint8Array([base64.length]),
    setTimeout: (_callback, delay) => {
      events.push(`revoke-scheduled:${delay}`);
      return 1;
    },
  });
  vm.runInContext(previewFunction, context);
  return { context, events };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('preview waits for PDF preparation before opening a new tab', async () => {
  const pending = deferred();
  const { context, events } = makeHarness({ prepare: () => pending.promise });
  const result = context.previewPayslip('SYNTHETIC-SLIP');

  await Promise.resolve();
  assert.ok(events.includes('prepare:SYNTHETIC-SLIP'));
  assert.equal(events.some((event) => event.startsWith('open:')), false);

  events.push('pdf-ready');
  pending.resolve({ bytes: new Uint8Array([1, 2, 3]) });
  await result;

  assert.ok(events.indexOf('pdf-ready') < events.findIndex((event) => event.startsWith('open:')));
  assert.ok(events.indexOf('create-url') < events.findIndex((event) => event.startsWith('open:')));
  assert.ok(events.includes('revoke-scheduled:60000'));
});

test('preview uses the current tab when an async popup is blocked', async () => {
  const { context, events } = makeHarness({
    popup: false,
    prepare: () => Promise.resolve({ bytes: new Uint8Array([1]) }),
  });

  await context.previewPayslip('SYNTHETIC-SLIP');

  const openIndex = events.findIndex((event) => event.startsWith('open:'));
  const sameTabIndex = events.findIndex((event) => event.startsWith('same-tab:'));
  assert.ok(openIndex >= 0);
  assert.ok(sameTabIndex > openIndex);
  assert.equal(events.some((event) => event.startsWith('open:about:blank')), false);
});

test('preview does not open a tab when PDF preparation fails', async () => {
  const { context, events } = makeHarness({
    prepare: () => Promise.reject(new Error('synthetic preparation failure')),
  });

  await context.previewPayslip('SYNTHETIC-SLIP');

  assert.equal(events.some((event) => event.startsWith('open:')), false);
  assert.ok(events.includes('toast:error:synthetic preparation failure'));
});
