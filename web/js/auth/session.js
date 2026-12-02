/* Account session state for the optional sign-in.

   This module owns *state*, never UI: start() may resolve to ``conflict``, but
   it only publishes a snapshot (Task 8/9 own the dialog and page rendering).
   Firebase owns the user and its ID tokens; this module stores only a small
   resolution record in localStorage, never a token or profile secret.

   Both the Food Journal and Compose create one of these sessions and inject
   the journal-store device-id helpers and the shared sendJson boundary. All
   state transitions run on one serialized chain; duplicate Firebase auth
   notifications for the same user share a single resolution promise so a
   claim/combine can never run twice. */

import { setAuthTokenProvider } from '../journal-store.js';

const RESOLUTION_KEY = 'np_auth_resolution_v1';

/** @typedef {'disabled'|'anonymous'|'resolving'|'conflict'|'authenticated'|'unavailable'} Status */
/** @typedef {{status: Status, user: {uid: string, email: string|null,
 *   displayName: string|null}|null, document: any|null, preview: any|null,
 *   resolution: string|null, returnToDeviceOnSignout: boolean|null}} Snapshot */
/** @typedef {{firebase: any, getDeviceId: () => string,
 *   setDeviceId: (id: string) => void, resetDeviceId: () => string,
 *   request: (options: any) => Promise<any>, storage: any,
 *   migrateDevice: () => Promise<any>}} SessionDeps */

/** @param {any} user */
function publicUser(user) {
  if (!user) return null;
  return {
    uid: user.uid,
    email: user.email == null ? null : user.email,
    displayName: user.displayName == null ? null : user.displayName,
  };
}

/** Mirror the journal-store document shape (goal + entries only). @param {any} document */
function asDocument(document) {
  return {
    calorie_goal: Math.max(0, Number(document && document.calorie_goal) || 0) || 2000,
    entries: document && Array.isArray(document.entries) ? document.entries : [],
  };
}

/**
 * @param {SessionDeps} deps
 */
export function createAuthSession({
  firebase, getDeviceId, setDeviceId, resetDeviceId, request, storage, migrateDevice,
}) {
  /** @type {Set<(snapshot: Snapshot) => void>} */
  const listeners = new Set();
  /** @type {Snapshot} */
  let state = {
    status: 'resolving', user: null, document: null, preview: null,
    resolution: null, returnToDeviceOnSignout: null,
  };
  /** @type {(() => void)|null} */
  let unsubscribe = null;

  // One serialized chain of transitions. `epoch` invalidates a running
  // resolution when a newer transition (sign-out / cancel) is scheduled.
  let serial = Promise.resolve();
  let epoch = 0;

  // Coalescing for duplicate auth notifications, deliberately independent of
  // explicit actions (resolveConflict/signOut/cancel) so those never become a
  // fresh resolution for the same uid.
  let lastAuthSignal = '';
  let authResolutionPromise = /** @type {Promise<any>|null} */ (null);

  // Explicit provider attempts form a small generation boundary. Cancelling an
  // unresolved attempt closes that generation: its late Firebase callbacks are
  // ignored, while a deliberate new sign-in opens the next one.
  let authAttempt = 0;
  let cancelledAuthAttempt = -1;

  const isCurrent = (gen) => gen === epoch;

  /** @returns {Snapshot} */
  function snapshot() {
    return {
      status: state.status,
      user: state.user,
      document: state.document,
      preview: state.preview,
      resolution: state.resolution,
      returnToDeviceOnSignout: state.returnToDeviceOnSignout,
    };
  }

  /** @param {(snapshot: Snapshot) => void} listener */
  function onChange(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function notify() {
    const snap = snapshot();
    for (const listener of listeners) {
      try { listener(snap); } catch { /* one view must not break others */ }
    }
  }

  /** @param {Partial<Snapshot>} patch */
  function setState(patch) {
    state = { ...state, ...patch };
    notify();
  }

  /** @param {(gen: number) => any} job */
  function enqueue(job) {
    const gen = ++epoch;
    const promise = serial.then(() => job(gen));
    serial = promise.catch(() => {});
    return promise;
  }

  // Token for the session's own sync/account reads: the raw Firebase token.
  /** @param {boolean} [forceRefresh] */
  function rawToken(forceRefresh = false) {
    if (!firebase) return Promise.resolve(null);
    return Promise.resolve(firebase.getIdToken(forceRefresh === true));
  }

  // The provider registered with journal-store. Outside an authenticated
  // session it yields no token, so a conflict, an unavailable read, or an
  // anonymous session can never attach a header and show device data as
  // synced. While authenticated it MUST yield a non-empty token: a null
  // getIdToken RESULT would let sendJson treat a CRUD write as a genuine
  // anonymous request and silently hit the device journal. Throw instead —
  // request.js rejects before any fetch on a thrown provider.
  /** @param {boolean} [forceRefresh] */
  async function getToken(forceRefresh = false) {
    if (state.status !== 'authenticated') return null;
    const token = await rawToken(forceRefresh);
    if (!token) throw new Error('Account token is unavailable.');
    return token;
  }

  function readRecord() {
    try {
      const raw = storage && storage.getItem(RESOLUTION_KEY);
      if (!raw) return null;
      const record = JSON.parse(raw);
      if (!record || typeof record.uid !== 'string' || typeof record.device_journal_id !== 'string') {
        return null;
      }
      return record;
    } catch {
      return null; // storage off is safe: a repeated choice is acceptable
    }
  }

  /** @param {{uid: string, device_journal_id: string, resolution: string, return_to_device_on_signout: boolean}} record */
  function writeRecord(record) {
    try {
      if (storage) storage.setItem(RESOLUTION_KEY, JSON.stringify(record));
    } catch { /* storage off; claim/combine stay idempotent server-side */ }
  }

  function clearRecord() {
    try { if (storage) storage.removeItem(RESOLUTION_KEY); } catch { /* safe */ }
  }

  async function maybeMigrate() {
    if (typeof migrateDevice === 'function') await migrateDevice();
  }

  /** @param {string} method @param {string} path @param {any} body */
  function syncRequest(method, path, body) {
    return request({
      method, path, body,
      deviceId: getDeviceId, // function: sendJson reads the current id each attempt
      getToken: rawToken,    // sync endpoints always need the Bearer token
      onConsumed: () => {},  // authenticated: keep the account, never rotate
    });
  }

  function accountRead() {
    return request({
      method: 'GET', path: '/api/journal',
      deviceId: getDeviceId,
      getToken: rawToken,
      onConsumed: () => {},
    });
  }

  /** @param {any} user */
  function handleAuth(user) {
    if (user && authAttempt === cancelledAuthAttempt) {
      // The provider completed an attempt the user already cancelled. Do not
      // let its late success activate or claim a journal.
      return Promise.resolve(snapshot());
    }
    if (!user) {
      if (state.status === 'anonymous' || state.status === 'disabled') {
        // Echo of an explicit sign-out, or an already-anonymous late notice.
        return authResolutionPromise || Promise.resolve(snapshot());
      }
      lastAuthSignal = 'anon';
      const job = enqueue((gen) => leaveJob(gen));
      authResolutionPromise = job;
      return job;
    }
    const signal = 'user:' + user.uid;
    if (signal === lastAuthSignal && authResolutionPromise) {
      // Duplicate notification: share the one resolution promise.
      return authResolutionPromise;
    }
    lastAuthSignal = signal;
    const job = enqueue((gen) => runResolution(user, gen));
    authResolutionPromise = job;
    return job;
  }

  // Leave the account (or set up the initial anonymous mode). This is used for
  // both spontaneous Firebase sign-outs and the initial no-user startup.
  /** @param {number} gen */
  async function leaveJob(gen) {
    if (!isCurrent(gen)) return;
    deactivate(true);
    try { await maybeMigrate(); } catch { /* best-effort */ }
    return snapshot();
  }

  // Explicit sign-out / cancel. Sets the device-active state BEFORE calling
  // Firebase sign-out so its null echo is a no-op, then migrates legacy rows.
  /** @param {number} gen @param {boolean} applyReturn */
  async function finishSignOut(gen, applyReturn) {
    if (!isCurrent(gen)) return;
    cancelledAuthAttempt = authAttempt;
    deactivate(applyReturn);
    if (firebase) {
      try { await firebase.signOut(); } catch { /* best-effort */ }
    }
    if (!isCurrent(gen)) return;
    try { await maybeMigrate(); } catch { /* best-effort */ }
    return snapshot();
  }

  /** @param {boolean} applyReturn */
  function deactivate(applyReturn) {
    const record = readRecord();
    const wasAccount = state.user !== null;
    // Prefer the live snapshot (authoritative for the active session, and it
    // still works when storage is unavailable); fall back to the stored record.
    const returnToDevice = state.status === 'authenticated'
      ? state.returnToDeviceOnSignout
      : (record ? record.return_to_device_on_signout : null);
    const preservedId = record ? record.device_journal_id : getDeviceId();
    if (applyReturn && wasAccount) {
      if (returnToDevice === true) {
        setDeviceId(preservedId);         // use_account: restore preserved id
      } else if (returnToDevice === false) {
        resetDeviceId();                  // claim/combine: abandon consumed id
      }
    }
    clearRecord();
    setAuthTokenProvider(null);
    lastAuthSignal = '';
    authResolutionPromise = null;
    setState({
      status: 'anonymous', user: null, document: null, preview: null,
      resolution: null, returnToDeviceOnSignout: null,
    });
  }

  /** @param {any} user @param {number} gen */
  async function runResolution(user, gen) {
    if (!isCurrent(gen)) return;
    setAuthTokenProvider(getToken); // re-register for this account session
    const pub = publicUser(user);
    setState({
      status: 'resolving', user: pub, document: null, preview: null,
      resolution: null, returnToDeviceOnSignout: null,
    });

    const record = readRecord();
    const deviceId = getDeviceId();

    // A stored resolution matching both uid and device id selects the account
    // without another preview (and without repeating a use_account prompt).
    if (record && record.uid === user.uid && record.device_journal_id === deviceId) {
      return selectFromRecord(record, pub, gen);
    }

    // New, unclaimed flow: finish legacy migration into the device journal so
    // old rows participate in preview, then let the server recompute state.
    try { await maybeMigrate(); } catch { /* best-effort */ }
    if (!isCurrent(gen)) return;

    let preview;
    try {
      preview = await syncRequest('POST', '/api/auth/sync-preview', {});
    } catch (error) {
      return unavailable(pub, gen);
    }
    if (!isCurrent(gen)) return;
    return dispatchPreview(preview, pub, gen, 0);
  }

  /** @param {any} record @param {any} pub @param {number} gen */
  async function selectFromRecord(record, pub, gen) {
    let document;
    try {
      document = await accountRead();
    } catch (error) {
      return unavailable(pub, gen); // no false "Synced" on a failed account read
    }
    if (!isCurrent(gen)) return;
    setState({
      status: 'authenticated', user: pub, document: asDocument(document), preview: null,
      resolution: record.resolution != null ? record.resolution : null,
      returnToDeviceOnSignout: Boolean(record.return_to_device_on_signout),
    });
    return snapshot();
  }

  /** @param {any} preview @param {any} pub @param {number} gen @param {number} depth */
  function dispatchPreview(preview, pub, gen, depth) {
    if (!isCurrent(gen)) return;
    switch (preview && preview.status) {
      case 'claim_device':
        return applySync('claim_device', pub, gen, depth);
      case 'use_account':
      case 'empty':
        return applySync('use_account', pub, gen, depth);
      case 'combine_required':
        return conflict(preview, pub, gen);
      case 'already_completed':
        return completeFromPreview(pub, gen);
      default:
        return unavailable(pub, gen);
    }
  }

  /** @param {string} action @param {any} pub @param {number} gen @param {number} depth */
  async function applySync(action, pub, gen, depth) {
    if (!isCurrent(gen)) return;
    let result;
    try {
      result = await syncRequest('POST', '/api/auth/sync', { action });
    } catch (error) {
      if (!isCurrent(gen)) return;
      const fresh = error && error.payload && error.payload.preview;
      if (error && error.status === 409 && fresh && depth < 2) {
        // A stale action returns 409 with a fresh preview: choose again.
        return dispatchPreview(fresh, pub, gen, depth + 1);
      }
      return unavailable(pub, gen);
    }
    if (!isCurrent(gen)) return;
    writeRecord({
      uid: pub && pub.uid,
      device_journal_id: getDeviceId(),
      resolution: result.resolution,
      return_to_device_on_signout: Boolean(result.return_to_device_on_signout),
    });
    setState({
      status: 'authenticated', user: pub, document: asDocument(result.document),
      preview: null, resolution: result.resolution,
      returnToDeviceOnSignout: Boolean(result.return_to_device_on_signout),
    });
    return snapshot();
  }

  /** @param {any} preview @param {any} pub @param {number} gen */
  function conflict(preview, pub, gen) {
    if (!isCurrent(gen)) return;
    setState({
      status: 'conflict', user: pub, document: null, preview,
      resolution: null, returnToDeviceOnSignout: null,
    });
    return snapshot();
  }

  /** @param {any} pub @param {number} gen */
  async function completeFromPreview(pub, gen) {
    if (!isCurrent(gen)) return;
    let document;
    try {
      document = await accountRead();
    } catch (error) {
      return unavailable(pub, gen);
    }
    if (!isCurrent(gen)) return;
    // Persist the resolution only after a successful account read and a still-
    // current generation, so a failed read never leaves a stored shortcut that
    // would skip the preview on the next reload.
    writeRecord({
      uid: pub && pub.uid, device_journal_id: getDeviceId(),
      resolution: 'already_completed', return_to_device_on_signout: false,
    });
    setState({
      status: 'authenticated', user: pub, document: asDocument(document), preview: null,
      resolution: 'already_completed', returnToDeviceOnSignout: false,
    });
    return snapshot();
  }

  /** @param {any} pub @param {number} gen */
  function unavailable(pub, gen) {
    if (!isCurrent(gen)) return;
    // Clear any device document so a failed read never shows stale data as synced.
    setState({
      status: 'unavailable', user: pub, document: null, preview: null,
      resolution: null, returnToDeviceOnSignout: null,
    });
    return snapshot();
  }

  // --------------------------------------------------------------- public API

  async function start() {
    if (!firebase) {
      setState({
        status: 'disabled', user: null, document: null, preview: null,
        resolution: null, returnToDeviceOnSignout: null,
      });
      return snapshot();
    }
    setAuthTokenProvider(getToken);
    let firstJob = null;
    unsubscribe = firebase.onUserChanged((user) => {
      const job = handleAuth(user);
      if (!firstJob) firstJob = job;
    });
    try {
      const user = await firebase.ready();
      await (firstJob || handleAuth(user));
    } catch (error) {
      // A missing CDN / config must not break anonymous startup.
      if (!firstJob) await enqueue((gen) => leaveJob(gen));
    }
    return snapshot();
  }

  /** @param {string} action */
  function resolveConflict(action) {
    const normalized = (action === 'use_account' || action === 'account')
      ? 'use_account'
      : (action === 'combine' || action === 'combine_required' ? 'combine' : action);
    return enqueue((gen) => resolveConflictJob(normalized, gen));
  }

  /** @param {string} action @param {number} gen */
  async function resolveConflictJob(action, gen) {
    if (!isCurrent(gen)) return;
    if (state.status !== 'conflict') return snapshot();
    const pub = state.user;
    setState({
      status: 'resolving', user: pub, document: null, preview: state.preview,
      resolution: null, returnToDeviceOnSignout: null,
    });
    return applySync(action, pub, gen, 0);
  }

  function cancel() { return enqueue((gen) => finishSignOut(gen, false)); }
  function signOut() { return enqueue((gen) => finishSignOut(gen, true)); }

  function unavailableSignIn() {
    return Promise.reject(new Error('Sign-in is unavailable.'));
  }

  /** @param {string} method @param {any[]} args */
  function beginSignIn(method, args) {
    if (!firebase) return unavailableSignIn();
    authAttempt += 1;
    return firebase[method](...args);
  }

  return {
    start,
    snapshot,
    onChange,
    getToken,
    signInWithGoogle: () => beginSignIn('signInWithGoogle', []),
    signInWithEmail: (email, password) => beginSignIn('signInWithEmail', [email, password]),
    createAccount: (email, password) => beginSignIn('createWithEmail', [email, password]),
    resetPassword: (email) => (firebase ? firebase.resetPassword(email) : unavailableSignIn()),
    resolveConflict,
    cancel,
    signOut,
  };
}
