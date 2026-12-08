/* Pure OpenRouter model helpers, run by tests/test_openrouter_models_browser.py
   with Node. The module has no DOM access and no imports, so every test here
   calls it directly. */

const test = require('node:test');
const assert = require('node:assert/strict');

const MODELS = '../web/js/openrouter-models.js';
const loadModels = () => import(MODELS);

const LIST = [
  { id: 'paid/zebra', name: 'Zebra', free: false },
  { id: 'free/cherry', name: 'Cherry', free: true },
  { id: 'paid/apple', name: 'apple', free: false },
  { id: 'free/banana', name: 'banana', free: true },
];

const ids = (models) => models.map((model) => model.id);

test('rankModels puts free models first then sorts by name', async () => {
  const { rankModels } = await loadModels();
  const before = structuredClone(LIST);

  const ranked = rankModels(LIST);

  assert.deepEqual(ids(ranked), [
    'free/banana',
    'free/cherry',
    'paid/apple',
    'paid/zebra',
  ]);
  assert.deepEqual(LIST, before, 'rankModels changed the input list');
  assert.notEqual(ranked, LIST, 'rankModels returned the input list');
});

test('filterModels matches id or name without case', async () => {
  const { filterModels } = await loadModels();

  assert.deepEqual(ids(filterModels(LIST, 'BANANA')), ['free/banana']);
  assert.deepEqual(ids(filterModels(LIST, 'paid/APP')), ['paid/apple']);
  assert.deepEqual(ids(filterModels(LIST, 'cher')), ['free/cherry']);
});

test('filterModels with an empty query returns ranked models', async () => {
  const { filterModels, rankModels } = await loadModels();

  assert.deepEqual(
    ids(filterModels(LIST, '')),
    ids(rankModels(LIST)),
  );
});

test('pickDefaultModel keeps a preferred model that is listed', async () => {
  const { pickDefaultModel } = await loadModels();
  const models = [
    { id: 'openrouter/free', name: 'Free', free: true },
    { id: 'anthropic/claude', name: 'Claude', free: false },
  ];

  assert.equal(pickDefaultModel(models, 'anthropic/claude'), 'anthropic/claude');
});

test('pickDefaultModel falls back to openrouter/free then the first free then the first', async () => {
  const { pickDefaultModel } = await loadModels();
  const withDefault = [
    { id: 'paid/zebra', name: 'Zebra', free: false },
    { id: 'openrouter/free', name: 'Free', free: true },
  ];
  const withFree = [
    { id: 'paid/zebra', name: 'Zebra', free: false },
    { id: 'free/banana', name: 'banana', free: true },
    { id: 'free/cherry', name: 'Cherry', free: true },
  ];
  const paidOnly = [
    { id: 'paid/zebra', name: 'Zebra', free: false },
    { id: 'paid/apple', name: 'apple', free: false },
  ];

  assert.equal(pickDefaultModel(withDefault, 'paid/missing'), 'openrouter/free');
  assert.equal(pickDefaultModel(withFree, 'paid/missing'), 'free/banana');
  assert.equal(pickDefaultModel(paidOnly, 'paid/missing'), 'paid/zebra');
});

test('pickDefaultModel returns an empty string for an empty list', async () => {
  const { pickDefaultModel } = await loadModels();

  assert.equal(pickDefaultModel([], 'openrouter/free'), '');
});

test('shouldSendTabKey is false for a signed-in user with an account key', async () => {
  const { shouldSendTabKey } = await loadModels();

  assert.equal(
    shouldSendTabKey({ signedIn: true, accountHasKey: true }),
    false,
  );
  assert.equal(
    shouldSendTabKey({ signedIn: true, accountHasKey: false }),
    true,
  );
  assert.equal(
    shouldSendTabKey({ signedIn: false, accountHasKey: false }),
    true,
  );
});

test('needsOwnKey is false for a local provider', async () => {
  const { needsOwnKey } = await loadModels();

  assert.equal(
    needsOwnKey({
      provider: 'local',
      keyRequired: true,
      signedIn: false,
      accountHasKey: false,
      tabKey: false,
    }),
    false,
  );
});

test('needsOwnKey is false when the account holds a key', async () => {
  const { needsOwnKey } = await loadModels();

  assert.equal(
    needsOwnKey({
      provider: 'openrouter',
      keyRequired: true,
      signedIn: true,
      accountHasKey: true,
      tabKey: false,
    }),
    false,
  );
});

test('needsOwnKey is true only when the deployment has no key and no key exists', async () => {
  const { needsOwnKey } = await loadModels();

  assert.equal(
    needsOwnKey({
      provider: 'openrouter',
      keyRequired: true,
      signedIn: false,
      accountHasKey: false,
      tabKey: false,
    }),
    true,
  );
  assert.equal(
    needsOwnKey({
      provider: 'openrouter',
      keyRequired: false,
      signedIn: false,
      accountHasKey: false,
      tabKey: false,
    }),
    false,
  );
  assert.equal(
    needsOwnKey({
      provider: 'openrouter',
      keyRequired: true,
      signedIn: false,
      accountHasKey: false,
      tabKey: true,
    }),
    false,
  );
  assert.equal(
    needsOwnKey({
      provider: 'openrouter',
      keyRequired: true,
      signedIn: true,
      accountHasKey: true,
      tabKey: false,
    }),
    false,
  );
});
