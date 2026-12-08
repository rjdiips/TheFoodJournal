/* Key settings account mode, run by tests/test_openrouter_models_browser.py
   with Node. The module imports the journal store, so the browser globals it
   needs are stubbed before the dynamic import. No DOM is involved: the panel
   is never mounted here, and the account probe only changes state. */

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

globalThis.sessionStorage = storage({ np_openrouter_key: 'sk-or-v1-tab' });
globalThis.localStorage = storage();
globalThis.location = { search: '', href: 'http://localhost/' };
globalThis.history = { replaceState() {} };
const probe = { present: true, hint: '…tab1', model: 'account/model', unreadable: false };
globalThis.fetch = async () => ({
  ok: true, status: 200,
  json: async () => probe,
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
