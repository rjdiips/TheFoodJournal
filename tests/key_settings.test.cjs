/* Key settings account mode, run by tests/test_openrouter_models_browser.py
   with Node. The module imports the journal store, so the browser globals it
   needs are stubbed before the dynamic import. The panel mount uses a tiny
   element stub with no children: paint() guards every missing element. */

const test = require('node:test');
const assert = require('node:assert/strict');

function storage(initial = {}) {
  const data = { ...initial };
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value); },
    removeItem: (key) => { delete data[key]; },
  };
}

/** One element stub, enough for the panel and the model picker. */
function element() {
  return {
    textContent: '',
    className: '',
    hidden: false,
    disabled: false,
    value: '',
    selectedIndex: -1,
    label: '',
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    append() {},
    replaceChildren() {},
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    querySelector: () => null,
  };
}

/** Enough of an element for mountKeySettings to paint into, with named nodes
    so a test can fire the handlers the module attached. */
function fakePanel() {
  const nodes = {
    form: element(),
    input: element(),
    '.npkey-tries': element(),
    '.npkey-note': element(),
    '.npkey-keyhint': element(),
    '.npkey-forget': element(),
    '.npkey-save': element(),
    '.npkey-adopt': element(),
    '.npkey-model': element(),
    '.npkey-model-name': element(),
    '.npkey-model-id': element(),
    '.npkey-model-badge': element(),
    '.npkey-model-why': element(),
    '.npkey-model-open': element(),
    '.npkey-sheet': element(),
    '.npkey-model-search': element(),
    '.npkey-model-list': element(),
    '.npkey-model-refresh': element(),
    '.npkey-sheet__close': element(),
    '.npkey-sheet__backdrop': element(),
  };
  return {
    className: '',
    innerHTML: '',
    nodes,
    replaceChildren() {},
    append() {},
    addEventListener() {},
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    querySelector: (selector) => nodes[selector] || null,
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

globalThis.sessionStorage = storage({ np_openrouter_key: 'sk-or-v1-tab' });
globalThis.localStorage = storage();
globalThis.location = { search: '', href: 'http://localhost/' };
globalThis.history = { replaceState() {} };
/** The panel mounted by the first test that needs the DOM. */
let ui = null;

globalThis.document = {
  createElement: (tag) => (tag === 'section' && ui ? ui : fakePanel()),
};
const probe = { present: true, hint: '…tab1', model: 'account/model', unreadable: false };
let response = probe;
/** @type {null | ((request: {path: string, method: string, body: any,
 *   headers: Record<string, string>}) => void)} */
let requestHook = null;
globalThis.fetch = async (path, init = {}) => {
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
  if (requestHook) {
    requestHook({
      path,
      method: String(init.method || '').toUpperCase(),
      body,
      headers: /** @type {Record<string, string>} */ (init.headers || {}),
    });
  }
  return {
    ok: true, status: 200,
    json: async () => response,
  };
};

const loading = import('../web/js/openrouter-key.js');

test('account mode hides the tab key and sign-out clears it', async () => {
  const key = await loading;
  key.setAccount('authenticated', 'user-1');
  await key.whenKeyReady();
  assert.deepEqual(key.aiHeaders(), { 'X-OpenRouter-Model': 'account/model' });
  key.setAccount('anonymous', null);
  assert.equal(key.getKey(), '');
  assert.deepEqual(key.aiHeaders(), {});
});

test('the module exports the account surface', async () => {
  const key = await loading;
  assert.equal(typeof key.setAccount, 'function');
  assert.equal(typeof key.whenKeyReady, 'function');
  assert.equal(typeof key.getModel, 'function');
});

test('an unreadable account row makes hasKey false and needsKey true', async () => {
  const key = await loading;
  ui = fakePanel();
  key.mountKeySettings(
    { replaceChildren() {} },
    { provider: 'openrouter', keyRequired: true },
  );
  sessionStorage.removeItem('np_openrouter_key');
  sessionStorage.removeItem('np_openrouter_model');
  response = { present: true, hint: '…tab1', model: 'account/model', unreadable: true };

  key.setAccount('authenticated', 'user-3');
  await key.whenKeyReady();

  assert.equal(key.getKey(), '');
  assert.equal(key.hasKey(), false);
  assert.equal(key.needsKey(), true);
});

test('a new authenticated uid clears the tab key and tab model', async () => {
  const key = await loading;
  key.setAccount('anonymous', null);
  response = probe;
  sessionStorage.setItem('np_openrouter_key', 'sk-or-v1-tab');
  sessionStorage.setItem('np_openrouter_model', 'tab/model');

  key.setAccount('authenticated', 'user-1');
  await key.whenKeyReady();
  assert.equal(key.getKey(), 'sk-or-v1-tab', 'the first sign-in keeps the tab key');

  key.setAccount('authenticated', 'user-2');
  assert.equal(key.getKey(), '');
  assert.equal(sessionStorage.getItem('np_openrouter_model'), null);
  await key.whenKeyReady();
});

test('a full key save sends a null model so the old choice cannot block it', async () => {
  const key = await loading;
  key.setAccount('anonymous', null);
  response = probe;
  key.setAccount('authenticated', 'user-7');
  await key.whenKeyReady();

  /** @type {any} */
  let putBody = null;
  /** @type {() => void} */
  let seen = () => {};
  const put = new Promise((resolve) => { seen = resolve; });
  requestHook = (request) => {
    if (request.method !== 'PUT') return;
    putBody = request.body;
    seen();
  };
  ui.nodes.input.value = 'sk-or-v1-new';
  ui.nodes.form.listeners.submit({ preventDefault() {} });
  await put;
  await tick();
  requestHook = null;

  assert.deepEqual(putBody, { key: 'sk-or-v1-new', model: null });
});

test('Remove key clears a tab key that has no account row', async () => {
  const key = await loading;
  key.setAccount('anonymous', null);
  sessionStorage.setItem('np_openrouter_key', 'sk-or-v1-tab-only');
  sessionStorage.setItem('np_openrouter_model', 'tab/model');
  response = { present: false, hint: null, model: null, unreadable: false };
  key.setAccount('authenticated', 'user-8');
  await key.whenKeyReady();
  assert.equal(key.getKey(), 'sk-or-v1-tab-only');
  assert.equal(key.aiHeaders()['X-OpenRouter-Key'], 'sk-or-v1-tab-only');

  /** @type {() => void} */
  let seen = () => {};
  const deleted = new Promise((resolve) => { seen = resolve; });
  requestHook = (request) => {
    if (request.method === 'DELETE') seen();
  };
  ui.nodes['.npkey-forget'].listeners.click();
  await deleted;
  await tick();
  requestHook = null;

  assert.equal(key.getKey(), '');
  assert.deepEqual(key.aiHeaders(), {});
});

test('an unreadable account key lets the tab key serve the call', async () => {
  const key = await loading;
  key.setAccount('anonymous', null);
  sessionStorage.setItem('np_openrouter_key', 'sk-or-v1-fallback');
  response = { present: true, hint: '…tab1', model: 'account/model', unreadable: true };
  key.setAccount('authenticated', 'user-9');
  await key.whenKeyReady();

  const headers = key.aiHeaders();
  assert.equal(headers['X-OpenRouter-Key'], 'sk-or-v1-fallback');
  assert.equal(headers['X-OpenRouter-Model'], undefined);
});

test('opening the Key tab loads models for a restored tab key', async () => {
  const key = await loading;
  response = {
    models: [{ id: 'free/model', name: 'Free Model', free: true }],
  };
  /** @type {Record<string, string>} */
  let headers = {};
  let path = '';
  /** @type {() => void} */
  let seen = () => {};
  const loaded = new Promise((resolve) => { seen = resolve; });
  requestHook = (request) => {
    if (request.method !== 'GET' || !request.path.endsWith('/models')) return;
    path = request.path;
    headers = request.headers;
    seen();
  };

  await key.noteKeyPanelOpen();
  await loaded;
  requestHook = null;

  assert.equal(path, '/api/keys/openrouter/models');
  assert.equal(headers['X-OpenRouter-Key'], 'sk-or-v1-fallback');
});
