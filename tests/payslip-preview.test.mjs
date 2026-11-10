import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../js-pdf-payslip.html', import.meta.url), 'utf8');
const helperStart = source.indexOf('    let activePayslipInlinePreview_ = null;');
const start = source.indexOf('function previewPayslip(id) {');
const end = source.indexOf('\n  </script>', start);
assert.notEqual(helperStart, -1, 'inline preview helper exists');
assert.notEqual(start, -1, 'previewPayslip exists');
assert.notEqual(end, -1, 'previewPayslip ends before the script tag');
const previewFunctions = source.slice(helperStart, end);

function makeHarness({ prepare, popup = true }) {
  const events = [];
  const windowListeners = new Map();
  const documentListeners = new Map();
  const overlays = [];
  const location = { href: 'https://example.test/#/payroll' };
  const history = {
    state: null,
    previousState: null,
    pushState(state) {
      this.previousState = this.state;
      this.state = state;
      events.push('push-state');
    },
    back() {
      events.push('history-back');
      this.state = this.previousState;
      for (const listener of windowListeners.get('popstate') || []) listener();
    },
  };
  function makeElement(tagName) {
    return {
      tagName,
      style: {},
      children: [],
      isConnected: false,
      setAttribute(name, value) { this[name] = value; },
      append(...children) { this.children.push(...children); },
      remove() { this.isConnected = false; events.push(`remove:${this.tagName}`); },
    };
  }
  const document = {
    body: {
      appendChild(element) {
        element.isConnected = true;
        overlays.push(element);
        events.push('show-inline-preview');
        return element;
      },
    },
    createElement: makeElement,
    addEventListener(type, listener) {
      const listeners = documentListeners.get(type) || [];
      listeners.push(listener);
      documentListeners.set(type, listeners);
    },
    removeEventListener(type, listener) {
      documentListeners.set(type, (documentListeners.get(type) || []).filter(item => item !== listener));
    },
  };
  Object.defineProperty(location, 'href', {
    get() { return 'https://example.test/#/payroll'; },
    set(value) { events.push(`same-tab:${value}`); },
  });
  const context = vm.createContext({
    Blob,
    document,
    history,
    location,
    uid: (prefix) => `${prefix}-synthetic`,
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
      addEventListener(type, listener) {
        const listeners = windowListeners.get(type) || [];
        listeners.push(listener);
        windowListeners.set(type, listeners);
      },
      removeEventListener(type, listener) {
        windowListeners.set(type, (windowListeners.get(type) || []).filter(item => item !== listener));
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
  vm.runInContext(previewFunctions, context);
  return { context, events, overlays, history };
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

test('blocked popup keeps the app open and returns to payroll', async () => {
  const { context, events, overlays, history } = makeHarness({
    popup: false,
    prepare: () => Promise.resolve({ bytes: new Uint8Array([1]) }),
  });

  await context.previewPayslip('SYNTHETIC-SLIP');

  const openIndex = events.findIndex((event) => event.startsWith('open:'));
  assert.ok(openIndex >= 0);
  assert.ok(events.includes('show-inline-preview'));
  assert.equal(events.some((event) => event.startsWith('same-tab:')), false);
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0].children[1].src, 'blob:synthetic-payslip');
  assert.ok(history.state.__feastPayslipPreview);

  overlays[0].children[0].children[1].onclick();
  assert.ok(events.includes('history-back'));
  assert.equal(overlays[0].isConnected, false);
});

test('preview does not open a tab when PDF preparation fails', async () => {
  const { context, events } = makeHarness({
    prepare: () => Promise.reject(new Error('synthetic preparation failure')),
  });

  await context.previewPayslip('SYNTHETIC-SLIP');

  assert.equal(events.some((event) => event.startsWith('open:')), false);
  assert.ok(events.includes('toast:error:synthetic preparation failure'));
});
