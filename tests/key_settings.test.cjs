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

/** Enough of an element for mountKeySettings to paint into. */
function fakePanel() {
  return {
    className: '',
    innerHTML: '',
    querySelector: () => null,
    addEventListener: () => {},
  };
}

globalThis.sessionStorage = storage({ np_openrouter_key: 'sk-or-v1-tab' });
globalThis.localStorage = storage();
globalThis.location = { search: '', href: 'http://localhost/' };
globalThis.history = { replaceState() {} };
globalThis.document = { createElement: () => fakePanel() };
const probe = { present: true, hint: '…tab1', model: 'account/model', unreadable: false };
let response = probe;
globalThis.fetch = async () => ({
  ok: true, status: 200,
  json: async () => response,
});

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
