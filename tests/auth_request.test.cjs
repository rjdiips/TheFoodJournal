/* Shared authenticated request boundary (sendJson) and journal-store hooks,
   run by tests/test_auth_browser.py with Node. No browser framework is used:
   fetch and storage are injected doubles. */

const test = require('node:test');
const assert = require('node:assert/strict');

const REQUEST = '../web/js/auth/request.js';
const STORE = '../web/js/journal-store.js';

const loadRequest = () => import(REQUEST);
const loadStore = () => import(STORE);

const ID_A = 'a'.repeat(32);
const ID_B = 'b'.repeat(32);

function response(body, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

// --------------------------------------------------------------- sendJson

test('401 refreshes the token once and never falls back to anonymous', async () => {
  const { sendJson } = await loadRequest();
  const refreshCalls = [];
  let anonymousRetryCount = 0;
  let fetchCount = 0;
  const getToken = async (force) => {
    refreshCalls.push(force);
    return force ? 'fresh-token' : 'cached-token';
  };
  const fetchImpl = async (_path, options) => {
    fetchCount += 1;
    if (!options.headers.Authorization) anonymousRetryCount += 1;
    return response({ error: 'invalid' }, false, 401);
  };

  await assert.rejects(
    () => sendJson({
      method: 'GET', path: '/api/journal', deviceId: ID_A,
      getToken, fetchImpl,
    }),
    (error) => error.status === 401,
  );
  assert.deepEqual(refreshCalls, [false, true]);
  assert.equal(anonymousRetryCount, 0);
  assert.equal(fetchCount, 2); // exactly one refresh retry, no third attempt
});

test('a 401 retry that cannot refresh rejects 401 without an anonymous request', async () => {
  const { sendJson } = await loadRequest();
  const refreshCalls = [];
  let anonymousRetryCount = 0;
  const fetchImpl = async (_path, options) => {
    if (!options.headers.Authorization) anonymousRetryCount += 1;
    return response({ error: 'invalid' }, false, 401);
  };
  await assert.rejects(
    () => sendJson({
      method: 'GET', path: '/api/journal', deviceId: ID_A,
      getToken: async (force) => {
        refreshCalls.push(force);
        return force ? null : 'cached-token'; // second call yields no token
      },
      fetchImpl,
    }),
    (error) => error.status === 401,
  );
  assert.deepEqual(refreshCalls, [false, true]);
  assert.equal(anonymousRetryCount, 0); // never retried anonymously
});

test('Authorization is attached only for a resolved token and the 401 retry uses the fresh one', async () => {
  const { sendJson } = await loadRequest();
  const headers = [];
  const fetchImpl = async (_path, options) => {
    headers.push(options.headers.Authorization || null);
    return headers.length === 1
      ? response({ error: 'expired' }, false, 401)
      : response({ ok: true });
  };
  const payload = await sendJson({
    method: 'GET', path: '/api/journal', deviceId: ID_A,
    getToken: async (force) => (force ? 'fresh' : 'cached'),
    fetchImpl,
  });
  assert.deepEqual(headers, ['Bearer cached', 'Bearer fresh']);
  assert.deepEqual(payload, { ok: true });
});

test('no Authorization header when the provider has no token', async () => {
  const { sendJson } = await loadRequest();
  let seen = null;
  const fetchImpl = async (_path, options) => {
    seen = options.headers;
    return response({ calorie_goal: 2000, entries: [] });
  };
  await sendJson({
    method: 'GET', path: '/api/journal', deviceId: ID_A,
    getToken: async () => null, fetchImpl,
  });
  assert.equal(seen.Authorization, undefined);
  assert.equal(seen['X-Journal-Id'], ID_A);
});

// A thrown token provider is NOT a signed-out browser. It must reject before
// any fetch (a tokenless authenticated read/write would silently hit the
// device journal), while a null/empty provider must still send the anonymous
// request. These two tests pin both halves of that rule.
test('a thrown token provider rejects before any fetch (no anonymous fallback)', async () => {
  const { sendJson } = await loadRequest();
  for (const method of ['GET', 'POST']) {
    let fetchCount = 0;
    const fetchImpl = async () => {
      fetchCount += 1;
      return response({ calorie_goal: 2000, entries: [] });
    };
    await assert.rejects(
      () => sendJson({
        method, path: '/api/journal/entries', deviceId: ID_A,
        body: method === 'POST' ? { entries: [] } : undefined,
        getToken: async () => { throw new Error('sensitive-provider-detail'); },
        fetchImpl,
      }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.status, undefined, 'the rejection is status-less');
        assert.equal(error.payload, undefined, 'the rejection carries no payload');
        assert.doesNotMatch(error.message, /sensitive-provider-detail/,
          'no provider detail may leak into the message');
        assert.ok(error.message.length > 0, 'a safe message is still provided');
        return true;
      },
    );
    assert.equal(fetchCount, 0, `${method} must not send an anonymous request`);
  }
});

test('a null token provider still sends the anonymous request', async () => {
  const { sendJson } = await loadRequest();
  let fetchCount = 0;
  let seen = null;
  const fetchImpl = async (_path, options) => {
    fetchCount += 1;
    seen = options.headers;
    return response({ calorie_goal: 2000, entries: [] });
  };
  const payload = await sendJson({
    method: 'GET', path: '/api/journal', deviceId: ID_A,
    getToken: async () => null, fetchImpl,
  });
  assert.equal(fetchCount, 1, 'a signed-out browser must still reach the server');
  assert.equal(seen.Authorization, undefined);
  assert.equal(seen['X-Journal-Id'], ID_A);
  assert.equal(payload.calorie_goal, 2000);
});

test('an anonymous GET 410 rotates once and replays with the fresh device id', async () => {
  const { sendJson } = await loadRequest();
  let currentId = ID_A;
  const consumed = [];
  const ids = [];
  const fetchImpl = async (_path, options) => {
    ids.push(options.headers['X-Journal-Id']);
    if (options.headers['X-Journal-Id'] === ID_A) {
      return response({ error: 'consumed' }, false, 410);
    }
    return response({ calorie_goal: 2000, entries: [] });
  };
  const payload = await sendJson({
    method: 'GET', path: '/api/journal',
    deviceId: () => currentId,
    getToken: async () => null,
    onConsumed: () => { consumed.push('rotated'); currentId = ID_B; },
    fetchImpl,
  });
  assert.deepEqual(consumed, ['rotated']);
  assert.deepEqual(ids, [ID_A, ID_B]);
  assert.equal(payload.calorie_goal, 2000);
});

test('a non-GET 410 rotates but never replays the write', async () => {
  const { sendJson } = await loadRequest();
  let currentId = ID_A;
  let writes = 0;
  const consumed = [];
  const fetchImpl = async () => {
    writes += 1;
    return response({ error: 'consumed' }, false, 410);
  };
  await assert.rejects(
    () => sendJson({
      method: 'POST', path: '/api/journal/entries', body: { entries: [] },
      deviceId: () => currentId,
      getToken: async () => null,
      onConsumed: () => { consumed.push('rotated'); currentId = ID_B; },
      fetchImpl,
    }),
    (error) => error.status === 410,
  );
  assert.equal(writes, 1);
  assert.deepEqual(consumed, ['rotated']);
});

test('410 with a token never rotates (a resolved account keeps using the account)', async () => {
  const { sendJson } = await loadRequest();
  let consumed = 0;
  const fetchImpl = async () => response({ error: 'consumed' }, false, 410);
  await assert.rejects(
    () => sendJson({
      method: 'GET', path: '/api/journal', deviceId: ID_A,
      getToken: async () => 'token',
      onConsumed: () => { consumed += 1; },
      fetchImpl,
    }),
    (error) => error.status === 410,
  );
  assert.equal(consumed, 0);
});

test('never rotates on 401, 403, 409, 500, or 503', async () => {
  const { sendJson } = await loadRequest();
  for (const status of [401, 403, 409, 500, 503]) {
    let consumed = 0;
    const fetchImpl = async () => response({ error: 'x' }, false, status);
    await assert.rejects(
      () => sendJson({
        method: 'GET', path: '/api/journal', deviceId: ID_A,
        getToken: async () => null,
        onConsumed: () => { consumed += 1; },
        fetchImpl,
      }),
      (error) => error.status === status,
    );
    assert.equal(consumed, 0, `rotated on ${status}`);
  }
});

test('a 409 stale sync exposes the fresh preview on the error payload', async () => {
  const { sendJson } = await loadRequest();
  const preview = { status: 'combine_required', device: {}, account: {}, return_to_device_on_signout: null };
  const fetchImpl = async () => response({ error: 'choose again', preview }, false, 409);
  await assert.rejects(
    () => sendJson({
      method: 'POST', path: '/api/auth/sync', body: { action: 'claim_device' },
      deviceId: ID_A, getToken: async () => 'token', fetchImpl,
    }),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.payload.preview.status, 'combine_required');
      return true;
    },
  );
});

// ------------------------------------------------- options: headers, signal, retry

test('custom headers are sent with the request', async () => {
  const { sendJson } = await loadRequest();
  let seen = null;
  const fetchImpl = async (_path, options) => {
    seen = options.headers;
    return response({ ok: true });
  };
  await sendJson({
    method: 'POST', path: '/api/ai/analyze', deviceId: ID_A,
    body: { text: 'toast' },
    headers: { 'X-OpenRouter-Model': 'a/b' },
    getToken: async () => 'token',
    fetchImpl,
  });
  assert.equal(seen['X-OpenRouter-Model'], 'a/b');
});

// The token is the account identity: a caller-supplied Authorization header
// must never replace it, or one page could read as another account.
test('a caller cannot override Authorization', async () => {
  const { sendJson } = await loadRequest();
  let seen = null;
  const fetchImpl = async (_path, options) => {
    seen = options.headers;
    return response({ ok: true });
  };
  await sendJson({
    method: 'POST', path: '/api/ai/analyze', deviceId: ID_A,
    body: { text: 'toast' },
    headers: { Authorization: 'Bearer caller-token' },
    getToken: async () => 'account-token',
    fetchImpl,
  });
  assert.equal(seen.Authorization, 'Bearer account-token');
});

// The header is owned by the boundary, not only when a token exists: with no
// token the request must be anonymous, never whatever the caller supplied.
// Header names are case-insensitive, so every spelling is removed.
test('a caller cannot supply Authorization when no token resolves', async () => {
  const { sendJson } = await loadRequest();
  for (const name of ['Authorization', 'authorization', 'AUTHORIZATION']) {
    let seen = null;
    const fetchImpl = async (_path, options) => {
      seen = options.headers;
      return response({ ok: true });
    };
    await sendJson({
      method: 'POST', path: '/api/ai/analyze', deviceId: ID_A,
      body: { text: 'toast' },
      headers: { [name]: 'Bearer caller-token', 'X-OpenRouter-Model': 'a/b' },
      getToken: async () => null,
      fetchImpl,
    });
    assert.equal(seen['Authorization'], undefined, `${name} leaked as Authorization`);
    assert.equal(seen['authorization'], undefined, `${name} leaked as authorization`);
    assert.equal(seen['X-OpenRouter-Model'], 'a/b', 'other caller headers still pass');
  }
});

test('the abort signal reaches fetch', async () => {
  const { sendJson } = await loadRequest();
  const controller = new AbortController();
  let seen = null;
  const fetchImpl = async (_path, options) => {
    seen = options.signal;
    return response({ ok: true });
  };
  await sendJson({
    method: 'POST', path: '/api/ai/analyze', deviceId: ID_A,
    body: { text: 'toast' },
    signal: controller.signal,
    getToken: async () => 'token',
    fetchImpl,
  });
  assert.equal(seen, controller.signal);
});

test('retryOn401 false reports the first 401 without a second call', async () => {
  const { sendJson } = await loadRequest();
  let fetchCount = 0;
  const refreshCalls = [];
  const fetchImpl = async () => {
    fetchCount += 1;
    return response({ error: 'invalid' }, false, 401);
  };
  await assert.rejects(
    () => sendJson({
      method: 'GET', path: '/api/journal', deviceId: ID_A,
      getToken: async (force) => {
        refreshCalls.push(force);
        return 'token';
      },
      retryOn401: false,
      fetchImpl,
    }),
    (error) => error.status === 401,
  );
  assert.equal(fetchCount, 1);
  assert.deepEqual(refreshCalls, [false]);
});

test('the default still refreshes once on 401', async () => {
  const { sendJson } = await loadRequest();
  const refreshCalls = [];
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return fetchCount === 1
      ? response({ error: 'expired' }, false, 401)
      : response({ ok: true });
  };
  const payload = await sendJson({
    method: 'GET', path: '/api/journal', deviceId: ID_A,
    getToken: async (force) => {
      refreshCalls.push(force);
      return 'token';
    },
    fetchImpl,
  });
  assert.equal(fetchCount, 2);
  assert.deepEqual(refreshCalls, [false, true]);
  assert.deepEqual(payload, { ok: true });
});

// --------------------------------------------------------------- journal-store

/** A tiny Storage double. */
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function installGlobals(storage) {
  const saved = {
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    crypto: globalThis.crypto,
  };
  globalThis.localStorage = storage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  });
  // Deterministic id source so resetJournalId is reproducibly "fresh".
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { getRandomValues: (bytes) => {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + 7) & 0xff;
      return bytes;
    } },
  });
  return () => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: saved.localStorage });
    globalThis.fetch = saved.fetch;
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: saved.crypto });
  };
}

test('journal-store delegates through sendJson and attaches the provider token', async () => {
  const store = await loadStore();
  const restore = installGlobals(fakeStorage({ np_journal_id: ID_A }));
  const seen = [];
  globalThis.fetch = async (path, options) => {
    seen.push({ path, headers: options.headers });
    return response({ calorie_goal: 2100, entries: [{ id: 'x' }] });
  };
  try {
    store.setAuthTokenProvider(async (force) => (force ? 'fresh' : 'cached'));
    const document = await store.read();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].path, '/api/journal');
    assert.equal(seen[0].headers['Authorization'], 'Bearer cached');
    assert.equal(seen[0].headers['X-Journal-Id'], ID_A);
    assert.equal(document.calorie_goal, 2100);
    assert.equal(document.entries.length, 1);
  } finally {
    store.setAuthTokenProvider(null);
    restore();
  }
});

test('clearing the token provider leaves journal-store on the anonymous path', async () => {
  const store = await loadStore();
  const restore = installGlobals(fakeStorage({ np_journal_id: ID_A }));
  let headers = null;
  globalThis.fetch = async (_path, options) => {
    headers = options.headers;
    return response({ calorie_goal: 2000, entries: [] });
  };
  try {
    store.setAuthTokenProvider(null);
    await store.read();
    assert.equal(headers.Authorization, undefined);
    assert.equal(headers['X-Journal-Id'], ID_A);
  } finally {
    restore();
  }
});

test('sendAuthJson attaches the registered token', async () => {
  const store = await loadStore();
  const restore = installGlobals(fakeStorage({ np_journal_id: ID_A }));
  const seen = [];
  globalThis.fetch = async (path, options) => {
    seen.push({ path, headers: options.headers, body: options.body });
    return response({ ok: true });
  };
  try {
    store.setAuthTokenProvider(async (force) => (force ? 'fresh' : 'cached'));
    await store.sendAuthJson({
      method: 'POST',
      path: '/api/ai/analyze',
      body: { text: 'toast' },
      headers: { 'X-OpenRouter-Model': 'a/b' },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].path, '/api/ai/analyze');
    assert.equal(seen[0].headers['Authorization'], 'Bearer cached');
    assert.equal(seen[0].headers['X-Journal-Id'], ID_A);
    assert.equal(seen[0].headers['X-OpenRouter-Model'], 'a/b');
    assert.equal(seen[0].body, JSON.stringify({ text: 'toast' }));
  } finally {
    store.setAuthTokenProvider(null);
    restore();
  }
});

test('resetJournalId clears stored/current id and returns a fresh one', async () => {
  const store = await loadStore();
  const storage = fakeStorage({ np_journal_id: ID_A });
  const restore = installGlobals(storage);
  try {
    assert.equal(store.ensureJournalId(), ID_A);
    const fresh = store.resetJournalId();
    assert.match(fresh, /^[0-9a-f]{32}$/);
    assert.notEqual(fresh, ID_A);
    assert.equal(storage.getItem('np_journal_id'), fresh);
    assert.equal(store.ensureJournalId(), fresh);
  } finally {
    restore();
  }
});

test('an anonymous GET 410 rotates the store id and replays the read', async () => {
  const store = await loadStore();
  const storage = fakeStorage({ np_journal_id: ID_A });
  const restore = installGlobals(storage);
  const ids = [];
  globalThis.fetch = async (_path, options) => {
    ids.push(options.headers['X-Journal-Id']);
    if (ids.length === 1) return response({ error: 'consumed' }, false, 410);
    return response({ calorie_goal: 2000, entries: [] });
  };
  try {
    store.setAuthTokenProvider(null);
    const document = await store.read();
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ID_A);
    assert.notEqual(ids[1], ID_A); // rotated before the replay
    assert.equal(document.calorie_goal, 2000);
    assert.notEqual(storage.getItem('np_journal_id'), ID_A);
  } finally {
    store.setAuthTokenProvider(null);
    restore();
  }
});
