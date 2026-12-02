/* Account session state machine, run by tests/test_auth_browser.py with Node.
   Every dependency is injected: a fake Firebase boundary, fake device-id
   helpers, a fake sendJson boundary, a fake storage, and a migration spy. No UI
   and no real network is involved. */

const test = require('node:test');
const assert = require('node:assert/strict');

const SESSION = '../web/js/auth/session.js';
const loadSession = () => import(SESSION);

const ID_A = 'a'.repeat(32);

function fakeUser(uid) {
  return { uid, email: `${uid}@example.com`, displayName: `User ${uid}` };
}

function preview(status, extra = {}) {
  return {
    status,
    device: { entries: 0, calorie_goal: 2000 },
    account: { entries: 0, calorie_goal: 2000 },
    return_to_device_on_signout: null,
    ...extra,
  };
}

function syncResult(resolution, returnToDevice, document) {
  return {
    document: document || { calorie_goal: 2000, entries: [{ id: 'e1' }] },
    resolution,
    return_to_device_on_signout: returnToDevice,
  };
}

/** A Storage double that can be switched off to prove failures are safe. */
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  let available = true;
  return {
    getItem(k) { if (!available) throw new Error('storage off'); return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { if (!available) throw new Error('storage off'); map.set(k, String(v)); },
    removeItem(k) { if (!available) throw new Error('storage off'); map.delete(k); },
    disable() { available = false; },
    read(k) { return map.get(k); },
  };
}

/** The Firebase boundary surface the session uses. */
function fakeFirebase(initialUser = null) {
  let currentUser = initialUser;
  const listeners = new Set();
  const calls = [];
  const signOutCalls = [];
  const api = {
    duplicate: false,
    calls,
    signOutCalls,
    get currentUser() { return currentUser; },
    onUserChanged(listener) {
      listeners.add(listener);
      listener(currentUser);                       // first auth state
      if (api.duplicate) listener(currentUser);    // duplicate notification
      return () => listeners.delete(listener);
    },
    ready() { return Promise.resolve(currentUser); },
    emit(user) { currentUser = user; for (const l of listeners) l(user); return Promise.resolve(); },
    async getIdToken(force) { calls.push(['getIdToken', force]); return currentUser ? `tok:${currentUser.uid}` : null; },
    async signOut() { signOutCalls.push('signOut'); api.emit(null); },
    async signInWithGoogle(...a) { calls.push(['signInWithGoogle', ...a]); },
    async signInWithEmail(...a) { calls.push(['signInWithEmail', ...a]); },
    async createWithEmail(...a) { calls.push(['createWithEmail', ...a]); },
    async resetPassword(...a) { calls.push(['resetPassword', ...a]); },
  };
  return api;
}

/** A sendJson-shaped fake that records calls and returns a planned payload. */
function fakeRequest(plan) {
  const calls = [];
  const impl = async (options) => {
    const deviceIdOption = options.deviceId;
    const deviceId = typeof deviceIdOption === 'function' ? deviceIdOption() : deviceIdOption;
    calls.push({ method: options.method, path: options.path, body: options.body, deviceId, deviceIdOption });
    const key = `${options.method} ${options.path}`;
    let handler = plan[key];
    if (handler === undefined) throw new Error('unexpected request ' + key);
    if (typeof handler === 'function') handler = handler(options, calls.length);
    if (handler && handler.__throw) {
      throw Object.assign(new Error(handler.message || 'error'), {
        status: handler.status, payload: handler.payload,
      });
    }
    return handler;
  };
  impl.calls = calls;
  return impl;
}

async function makeHarness(options = {}) {
  const { createAuthSession } = await loadSession();
  const originalId = options.deviceId || ID_A;
  let currentDeviceId = originalId;
  let idSeq = 0;
  const setDeviceCalls = [];
  const resetDeviceCalls = [];
  const getDeviceId = () => currentDeviceId;
  const setDeviceId = (id) => { setDeviceCalls.push(id); currentDeviceId = id; };
  const resetDeviceId = () => {
    idSeq += 1;
    currentDeviceId = `c${String(idSeq).padStart(31, '0')}`;
    resetDeviceCalls.push(currentDeviceId);
    return currentDeviceId;
  };

  const storage = options.storage || fakeStorage(options.record
    ? { np_auth_resolution_v1: JSON.stringify(options.record) }
    : {});
  if (options.storageOff && typeof storage.disable === 'function') storage.disable();

  const firebase = options.firebase === null
    ? null
    : fakeFirebase(options.user !== undefined ? options.user : null);
  if (firebase && options.duplicateNotifications) firebase.duplicate = true;

  const plan = Object.assign({
    'POST /api/auth/sync-preview': options.preview || preview('empty'),
    'POST /api/auth/sync': options.sync || syncResult('account_selected', true),
    'GET /api/journal': options.accountRead || { calorie_goal: 2000, entries: [] },
  }, options.responses || {});
  const request = fakeRequest(plan);

  let migrateCalls = 0;
  const migrateDevice = async () => { migrateCalls += 1; return { moved: 0, skipped: 0, document: null }; };

  const session = createAuthSession({
    firebase, getDeviceId, setDeviceId, resetDeviceId, request, storage, migrateDevice,
  });

  return {
    session, firebase, request, storage,
    getDeviceId, setDeviceCalls, resetDeviceCalls,
    currentDeviceId: () => currentDeviceId,
    migrateCalls: () => migrateCalls,
    previewCalls: () => request.calls.filter((c) => c.path === '/api/auth/sync-preview').length,
    syncCalls: () => request.calls.filter((c) => c.path === '/api/auth/sync').length,
    accountReadCalls: () => request.calls.filter((c) => c.path === '/api/journal').length,
    record: () => storage.read('np_auth_resolution_v1'),
    originalId,
  };
}

// ------------------------------------------------------------------- reload

test('matching use_account resolution does not prompt again and sign-out restores device', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    record: { uid: 'user-1', device_journal_id: ID_A, resolution: 'account_selected', return_to_device_on_signout: true },
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'authenticated');
  assert.equal(h.previewCalls(), 0);
  assert.equal(h.accountReadCalls(), 1);
  await h.session.signOut();
  assert.equal(h.session.snapshot().status, 'anonymous');
  assert.equal(h.currentDeviceId(), h.originalId);
  assert.equal(h.record(), undefined);
  assert.equal(await h.session.getToken(), null);
});

test('a uid mismatch runs the server preview again', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    record: { uid: 'someone-else', device_journal_id: ID_A, resolution: 'account_selected', return_to_device_on_signout: true },
    preview: preview('use_account'),
    sync: syncResult('account_selected', true),
  });
  await h.session.start();
  assert.equal(h.previewCalls(), 1);
  assert.equal(h.session.snapshot().status, 'authenticated');
});

test('a device mismatch runs the server preview again', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    record: { uid: 'user-1', device_journal_id: 'f'.repeat(32), resolution: 'account_selected', return_to_device_on_signout: true },
    preview: preview('empty'),
    sync: syncResult('account_selected', true),
  });
  await h.session.start();
  assert.equal(h.previewCalls(), 1);
});

// -------------------------------------------------------- claim / combine

test('a claim resolution stores return=false and sign-out generates a fresh id', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('claim_device'),
    sync: syncResult('device_claimed', false),
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'authenticated');
  assert.equal(h.session.snapshot().resolution, 'device_claimed');
  assert.equal(h.session.snapshot().returnToDeviceOnSignout, false);
  assert.equal(h.previewCalls(), 1);
  assert.equal(h.syncCalls(), 1);
  assert.equal(h.request.calls.find((c) => c.path === '/api/auth/sync').body.action, 'claim_device');
  const stored = JSON.parse(h.record());
  assert.equal(stored.uid, 'user-1');
  assert.equal(stored.device_journal_id, ID_A);
  assert.equal(stored.resolution, 'device_claimed');
  assert.equal(stored.return_to_device_on_signout, false);
  await h.session.signOut();
  assert.notEqual(h.currentDeviceId(), ID_A);
  assert.equal(h.resetDeviceCalls.length, 1);
});

test('an empty preview auto-selects the account and restores the device id on sign-out', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('empty'),
    sync: syncResult('account_selected', true),
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'authenticated');
  assert.equal(h.request.calls.find((c) => c.path === '/api/auth/sync').body.action, 'use_account');
  assert.equal(h.session.snapshot().returnToDeviceOnSignout, true);
  await h.session.signOut();
  assert.equal(h.currentDeviceId(), ID_A);
});

test('sign-out after a combine leaves the consumed device id inactive', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    record: { uid: 'user-1', device_journal_id: ID_A, resolution: 'combined', return_to_device_on_signout: false },
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'authenticated');
  await h.session.signOut();
  assert.notEqual(h.currentDeviceId(), ID_A);
  assert.equal(h.resetDeviceCalls.length, 1);
});

// -------------------------------------------------------- conflict / cancel

test('start may return conflict with a preview but opens no UI and mutates nothing', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('combine_required', {
      device: { entries: 2, calorie_goal: 2200 },
      account: { entries: 3, calorie_goal: 2000 },
    }),
  });
  await h.session.start();
  const snap = h.session.snapshot();
  assert.equal(snap.status, 'conflict');
  assert.equal(snap.preview.status, 'combine_required');
  assert.equal(snap.preview.device.entries, 2);
  assert.equal(snap.document, null);
  assert.equal(h.syncCalls(), 0);
});

test('cancel signs out the unresolved Firebase user and keeps the device journal', async () => {
  const h = await makeHarness({ user: fakeUser('user-1'), preview: preview('combine_required') });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'conflict');
  await h.session.cancel();
  assert.equal(h.session.snapshot().status, 'anonymous');
  assert.equal(h.firebase.signOutCalls.length, 1);
  assert.equal(h.currentDeviceId(), h.originalId);
  assert.equal(h.record(), undefined);
  assert.equal(await h.session.getToken(), null);
});

test('a late provider completion after cancel cannot claim the device journal', async () => {
  let previewNumber = 0;
  const h = await makeHarness({
    user: fakeUser('user-1'),
    sync: syncResult('device_claimed', false),
    responses: {
      'POST /api/auth/sync-preview': () => {
        previewNumber += 1;
        return previewNumber === 1 ? preview('combine_required') : preview('claim_device');
      },
    },
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'conflict');
  await h.session.cancel();
  assert.equal(h.session.snapshot().status, 'anonymous');
  const previewsBeforeLateCallback = h.previewCalls();

  await h.firebase.emit(fakeUser('user-1'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.session.snapshot().status, 'anonymous');
  assert.equal(h.previewCalls(), previewsBeforeLateCallback);
  assert.equal(h.syncCalls(), 0);
  assert.equal(h.firebase.signOutCalls.length, 1);
});

test('a deliberate new sign-in after cancel is still allowed', async () => {
  let previewNumber = 0;
  const h = await makeHarness({
    user: fakeUser('user-1'),
    sync: syncResult('device_claimed', false),
    responses: {
      'POST /api/auth/sync-preview': () => {
        previewNumber += 1;
        return previewNumber === 1 ? preview('combine_required') : preview('claim_device');
      },
    },
  });
  await h.session.start();
  await h.session.cancel();
  assert.equal(h.session.snapshot().status, 'anonymous');

  await h.session.signInWithEmail('user-1@example.com', 'password');
  await h.firebase.emit(fakeUser('user-1'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.session.snapshot().status, 'authenticated');
  assert.equal(h.session.snapshot().resolution, 'device_claimed');
  assert.equal(h.previewCalls(), 2);
  assert.equal(h.syncCalls(), 1);
});

test('resolveConflict applies the chosen combine action', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('combine_required'),
    sync: syncResult('combined', false),
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'conflict');
  await h.session.resolveConflict('combine');
  assert.equal(h.session.snapshot().status, 'authenticated');
  assert.equal(h.session.snapshot().resolution, 'combined');
  assert.equal(h.request.calls.find((c) => c.path === '/api/auth/sync').body.action, 'combine');
});

// ------------------------------------------------------------- dedupe/serial

test('duplicate auth notifications share one resolution promise (no double merge)', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    duplicateNotifications: true,
    preview: preview('claim_device'),
    sync: syncResult('device_claimed', false),
  });
  await h.session.start();
  assert.equal(h.previewCalls(), 1);
  assert.equal(h.syncCalls(), 1);
  assert.equal(h.session.snapshot().status, 'authenticated');
  // A late notification for the same user is coalesced too.
  await h.firebase.emit(h.firebase.currentUser);
  assert.equal(h.syncCalls(), 1);
});

test('the device id is passed as a live getter so rotation never leaves a stale closure', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('claim_device'),
    sync: syncResult('device_claimed', false),
  });
  await h.session.start();
  const syncCalls = h.request.calls.filter((c) => c.path === '/api/auth/sync');
  assert.ok(syncCalls.length >= 1);
  for (const call of syncCalls) {
    assert.equal(typeof call.deviceIdOption, 'function');
    assert.equal(call.deviceId, h.currentDeviceId());
  }
});

// ------------------------------------------------------------- failure modes

test('a failed account read leaves unavailable, never authenticated with a stale document', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    record: { uid: 'user-1', device_journal_id: ID_A, resolution: 'account_selected', return_to_device_on_signout: true },
    responses: { 'GET /api/journal': { __throw: true, status: 503, message: 'unavailable' } },
  });
  await h.session.start();
  const snap = h.session.snapshot();
  assert.equal(snap.status, 'unavailable');
  assert.equal(snap.document, null);
  assert.equal(snap.user.uid, 'user-1');
  assert.equal(await h.session.getToken(), null);
});

test('a 409 stale sync reads the fresh preview off the error payload', async () => {
  const fresh = preview('combine_required');
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('claim_device'),
    responses: {
      'POST /api/auth/sync': { __throw: true, status: 409, payload: { error: 'choose again', preview: fresh } },
    },
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'conflict');
  assert.equal(h.session.snapshot().preview.status, 'combine_required');
});

test('storage failure is safe and never duplicates resolution data', async () => {
  const options = {
    user: fakeUser('user-1'), storageOff: true,
    preview: preview('claim_device'),
    sync: syncResult('device_claimed', false, { calorie_goal: 2000, entries: [{ id: 'e1' }] }),
  };
  const h = await makeHarness(options);
  await assert.doesNotReject(() => h.session.start());
  assert.equal(h.session.snapshot().status, 'authenticated');
  assert.equal(h.session.snapshot().document.entries.length, 1);
  assert.equal(h.syncCalls(), 1);
  // No record could be stored: a reload re-previews (acceptable) and the
  // server resolution stays idempotent (no duplicated rows, no crash).
  const h2 = await makeHarness(options);
  await assert.doesNotReject(() => h2.session.start());
  assert.equal(h2.previewCalls(), 1);
  assert.equal(h2.session.snapshot().document.entries.length, 1);
  // Even with no stored record, the live snapshot knows a claim consumed the
  // device, so sign-out still abandons that consumed id (no stale active id).
  await assert.doesNotReject(() => h.session.signOut());
  assert.notEqual(h.currentDeviceId(), ID_A);
  assert.equal(h.resetDeviceCalls.length, 1);
});

test('auth disabled resolves to disabled with no provider token or requests', async () => {
  const h = await makeHarness({ firebase: null });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'disabled');
  assert.equal(await h.session.getToken(), null);
  assert.equal(h.previewCalls(), 0);
});

test('anonymous startup activates the device journal and migrates legacy rows once', async () => {
  const h = await makeHarness({ user: null });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'anonymous');
  assert.equal(h.migrateCalls(), 1);
  assert.equal(h.previewCalls(), 0);
  assert.equal(await h.session.getToken(), null);
});

// --------------------------------------------------------------- misc wiring

test('getToken yields a token only once authenticated', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('combine_required'),
    sync: syncResult('account_selected', true),
  });
  assert.equal(await h.session.getToken(), null);
  await h.session.start();
  assert.equal(await h.session.getToken(), null); // conflict → device journal
  await h.session.resolveConflict('use_account');
  assert.equal(await h.session.getToken(), 'tok:user-1');
});

// ------------------------------------------------------- getToken hardening

test('getToken throws when authenticated but Firebase yields no token', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('empty'),
    sync: syncResult('account_selected', true),
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'authenticated');
  // getIdToken silently resolving null must NOT let journal-store send an
  // anonymous CRUD write (the device journal) under a "Synced" masthead.
  h.firebase.getIdToken = async () => null;
  await assert.rejects(
    () => h.session.getToken(),
    (error) => error instanceof Error
      && error.message === 'Account token is unavailable.'
      && error.status == null,
  );
});

test('getToken returns the raw token and forwards forceRefresh', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('empty'),
    sync: syncResult('account_selected', true),
  });
  await h.session.start();
  h.firebase.calls.length = 0;
  assert.equal(await h.session.getToken(true), 'tok:user-1');
  assert.deepEqual(h.firebase.calls, [['getIdToken', true]]);
  h.firebase.calls.length = 0;
  assert.equal(await h.session.getToken(), 'tok:user-1');
  assert.deepEqual(h.firebase.calls, [['getIdToken', false]]);
});

test('getToken stays null for an anonymous session', async () => {
  const h = await makeHarness({ user: null });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'anonymous');
  assert.equal(await h.session.getToken(), null);
});

// ------------------------------------------- already_completed record ordering

test('a failed already_completed account read leaves no record so a reload re-previews', async () => {
  const storage = fakeStorage();
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('already_completed'),
    responses: { 'GET /api/journal': { __throw: true, status: 503, message: 'unavailable' } },
    storage,
  });
  await h.session.start();
  assert.equal(h.session.snapshot().status, 'unavailable');
  assert.equal(storage.read('np_auth_resolution_v1'), undefined,
    'no resolution record may be written before a successful account read');

  // A reload with the same storage therefore re-runs the preview instead of
  // taking the stored-record shortcut that would skip it.
  const reload = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('already_completed'),
    responses: { 'GET /api/journal': { calorie_goal: 2000, entries: [] } },
    storage,
  });
  await reload.session.start();
  assert.equal(reload.previewCalls(), 1, 'a reload re-runs the preview');
});

test('onChange publishes transitions and can unsubscribe', async () => {
  const h = await makeHarness({
    user: fakeUser('user-1'),
    preview: preview('claim_device'),
    sync: syncResult('device_claimed', false),
  });
  const seen = [];
  const off = h.session.onChange((snap) => seen.push(snap.status));
  await h.session.start();
  off();
  assert.ok(seen.includes('resolving'));
  assert.equal(seen.at(-1), 'authenticated');
});

test('sign-in methods delegate to the Firebase boundary', async () => {
  const h = await makeHarness({ user: null });
  await h.session.signInWithGoogle();
  await h.session.signInWithEmail('a@b.c', 'pw');
  await h.session.createAccount('a@b.c', 'pw');
  await h.session.resetPassword('a@b.c');
  assert.deepEqual(
    h.firebase.calls.filter((c) => c[0] !== 'getIdToken').map((c) => c[0]),
    ['signInWithGoogle', 'signInWithEmail', 'createWithEmail', 'resetPassword'],
  );
});
