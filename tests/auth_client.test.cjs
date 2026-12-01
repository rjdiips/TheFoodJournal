/* Browser Firebase adapter behaviour, run by tests/test_auth_browser.py with Node.

   The adapter never talks to the real CDN here: every test injects a small fake
   SDK through ``loadSdk``. The fake mirrors only the modular Firebase surface
   the adapter is allowed to use, so an accidental bundler-style import or an
   extra Google scope shows up as a missing/extra call. */

const test = require('node:test');
const assert = require('node:assert/strict');

const ADAPTER = '../web/js/auth/firebase-client.js';
const ERRORS = '../web/js/auth/errors.js';

const publicConfig = {
  apiKey: 'test-api-key',
  authDomain: 'example.firebaseapp.com',
  projectId: 'example-project',
  appId: '1:1234567890:web:abcdef',
};

function loadAdapter() {
  return import(ADAPTER);
}

function loadErrors() {
  return import(ERRORS);
}

function fakeUser(uid) {
  const tokenCalls = [];
  return {
    uid,
    displayName: `User ${uid}`,
    email: `${uid}@example.com`,
    tokenCalls,
    async getIdToken(forceRefresh = false) {
      tokenCalls.push(forceRefresh);
      return forceRefresh ? `${uid}-fresh-token` : `${uid}-cached-token`;
    },
  };
}

function makeFakeSdk(options = {}) {
  const calls = [];
  const auth = { currentUser: options.user || null };
  const signInCalls = [];
  const emailSignInCalls = [];
  const createCalls = [];
  let notify = null;
  let unsubscribeCount = 0;

  class GoogleAuthProvider {
    constructor() {
      calls.push('GoogleAuthProvider');
      this.scopes = [];
    }

    addScope(scope) {
      calls.push('addScope');
      this.scopes.push(scope);
    }
  }

  function setUser(user) {
    auth.currentUser = user;
    if (notify) notify(user);
  }

  const sdk = {
    calls,
    auth,
    signInCalls,
    emailSignInCalls,
    createCalls,
    stallAuthState: Boolean(options.stallAuthState),
    stallRedirect: Boolean(options.stallRedirect),
    get unsubscribeCount() {
      return unsubscribeCount;
    },
    emitUser(user) {
      setUser(user);
    },
    initializeApp(config) {
      calls.push('initializeApp');
      if (options.initError) throw options.initError;
      return { config };
    },
    getAuth() {
      calls.push('getAuth');
      return auth;
    },
    async setPersistence(_auth, persistence) {
      calls.push('setPersistence');
      sdk.persistence = persistence;
    },
    browserLocalPersistence: { name: 'local' },
    async getRedirectResult() {
      calls.push('getRedirectResult');
      if (sdk.stallRedirect) return new Promise(() => {});
      if (options.redirectResultError) throw options.redirectResultError;
      return options.redirectResult === undefined ? null : options.redirectResult;
    },
    onAuthStateChanged(_auth, next, error) {
      calls.push('onAuthStateChanged');
      notify = next;
      if (!sdk.stallAuthState) {
        queueMicrotask(() => {
          if (!notify) return;
          if (options.authStateError) {
            if (error) error(options.authStateError);
            return;
          }
          next(auth.currentUser);
          if (options.afterFirstState) options.afterFirstState(setUser);
        });
      }
      return () => {
        calls.push('unsubscribe');
        unsubscribeCount += 1;
        notify = null;
      };
    },
    GoogleAuthProvider,
    async signInWithPopup(_auth, provider) {
      calls.push('signInWithPopup');
      signInCalls.push(provider);
      if (options.popupError) throw options.popupError;
      if (options.signInUser) setUser(options.signInUser);
      return { user: auth.currentUser };
    },
    async signInWithRedirect(_auth, provider) {
      calls.push('signInWithRedirect');
      signInCalls.push(provider);
      if (options.redirectSignInError) throw options.redirectSignInError;
      return undefined;
    },
    async signInWithEmailAndPassword(_auth, email, password) {
      calls.push('signInWithEmailAndPassword');
      emailSignInCalls.push({ email, password });
      if (options.emailSignInError) throw options.emailSignInError;
      if (options.signInUser) setUser(options.signInUser);
      return { user: auth.currentUser };
    },
    async createUserWithEmailAndPassword(_auth, email, password) {
      calls.push('createUserWithEmailAndPassword');
      createCalls.push({ email, password });
      if (options.createError) throw options.createError;
      if (options.signInUser) setUser(options.signInUser);
      return { user: auth.currentUser };
    },
    async sendPasswordResetEmail(_auth, email) {
      calls.push('sendPasswordResetEmail');
      sdk.resetEmail = email;
      if (options.resetError) throw options.resetError;
      return undefined;
    },
    async signOut() {
      calls.push('signOut');
      setUser(null);
    },
  };

  return sdk;
}

function clientWith(sdk, options = {}) {
  return loadAdapter().then(({ createFirebaseClient }) => createFirebaseClient(publicConfig, {
    loadSdk: options.loadSdk || (async () => sdk),
    startupTimeoutMs: options.startupTimeoutMs,
  }));
}

function authError(code) {
  return Object.assign(new Error(`fake ${code}`), { code });
}

test('ready resolves the first auth state after local persistence and redirect processing', async () => {
  const user = fakeUser('user-1');
  const sdk = makeFakeSdk({ user });
  const client = await clientWith(sdk);

  assert.equal(await client.ready(), user);

  const ordered = sdk.calls.filter((name) => (
    name === 'setPersistence' || name === 'getRedirectResult' || name === 'onAuthStateChanged'
  ));
  assert.deepEqual(ordered, ['setPersistence', 'getRedirectResult', 'onAuthStateChanged']);
  assert.equal(sdk.persistence.name, 'local');
  assert.equal(sdk.calls.filter((name) => name === 'getRedirectResult').length, 1);

  // A second ready call reuses the same delivery instead of subscribing twice.
  assert.equal(await client.ready(), user);
  assert.equal(sdk.calls.filter((name) => name === 'onAuthStateChanged').length, 1);
});

test('redirect completion is processed during startup even when it returns null', async () => {
  const sdk = makeFakeSdk({ redirectResult: null });
  const client = await clientWith(sdk);

  await client.ready();

  assert.ok(sdk.calls.indexOf('getRedirectResult') < sdk.calls.indexOf('onAuthStateChanged'));
});

test('a redirect failure keeps safe mapped copy and can be retried', async () => {
  const raw = Object.assign(
    new Error('Firebase: Error (auth/network-request-failed): project example-project'),
    { code: 'auth/network-request-failed' },
  );
  const sdk = makeFakeSdk({ redirectResultError: raw });
  const client = await clientWith(sdk);

  await assert.rejects(
    () => client.ready(),
    (error) => {
      assert.equal(error.name, 'AuthError');
      assert.equal(error.code, 'auth/network-request-failed');
      assert.equal(error.message, 'Could not reach sign-in. Check your connection and try again.');
      assert.doesNotMatch(error.message, /example-project|Firebase:/);
      assert.equal(error.retryable, true);
      return true;
    },
  );

  // The rejection clears the memo, so the next ready() asks the SDK again.
  await assert.rejects(() => client.ready());
  assert.equal(sdk.calls.filter((name) => name === 'getRedirectResult').length, 2);
});

test('the default startup wait is ten seconds', async () => {
  const { STARTUP_TIMEOUT_MS } = await loadAdapter();
  assert.equal(STARTUP_TIMEOUT_MS, 10000);
});

test('a stalled first auth state resolves signed out and can retry', async () => {
  const user = fakeUser('user-1');
  const sdk = makeFakeSdk({ user, stallAuthState: true });
  const client = await clientWith(sdk, { startupTimeoutMs: 25 });

  assert.equal(await client.ready(), null);
  assert.equal(sdk.unsubscribeCount, 1);

  sdk.stallAuthState = false;
  assert.equal(await client.ready(), user);
  assert.equal(sdk.calls.filter((name) => name === 'onAuthStateChanged').length, 2);
  // The resolved SDK is reused rather than re-initialized on retry.
  assert.equal(sdk.calls.filter((name) => name === 'initializeApp').length, 1);
});

test('a hung SDK load resolves signed out and a later ready retries the import', async () => {
  const user = fakeUser('user-1');
  const sdk = makeFakeSdk({ user });
  let attempts = 0;
  const { createFirebaseClient } = await loadAdapter();
  const client = createFirebaseClient(publicConfig, {
    startupTimeoutMs: 25,
    loadSdk: () => {
      attempts += 1;
      return attempts === 1 ? new Promise(() => {}) : Promise.resolve(sdk);
    },
  });

  assert.equal(await client.ready(), null);
  assert.equal(attempts, 1);

  assert.equal(await client.ready(), user);
  assert.equal(attempts, 2);
});

test('a stalled redirect result resolves signed out without a listener', async () => {
  const user = fakeUser('user-1');
  const sdk = makeFakeSdk({ user, stallRedirect: true });
  const client = await clientWith(sdk, { startupTimeoutMs: 25 });

  assert.equal(await client.ready(), null);
  assert.equal(sdk.calls.filter((name) => name === 'onAuthStateChanged').length, 0);

  sdk.stallRedirect = false;
  assert.equal(await client.ready(), user);
  assert.equal(sdk.calls.filter((name) => name === 'initializeApp').length, 1);
});

test('onUserChanged reports later auth states until unsubscribed', async () => {
  const first = fakeUser('user-1');
  const second = fakeUser('user-2');
  const sdk = makeFakeSdk({ user: first });
  const client = await clientWith(sdk);

  const seen = [];
  const unsubscribe = client.onUserChanged((user) => seen.push(user));
  await client.ready();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.at(-1), first);

  sdk.emitUser(second);
  assert.equal(seen.at(-1), second);

  unsubscribe();
  sdk.emitUser(null);
  assert.equal(seen.at(-1), second);
});

test('email sign-in and account creation pass the typed credentials once', async () => {
  const user = fakeUser('user-1');
  const sdk = makeFakeSdk({ signInUser: user });
  const client = await clientWith(sdk);
  await client.ready();

  await client.signInWithEmail('person@example.com', 'correct horse');
  await client.createWithEmail('new@example.com', 'battery staple');

  assert.deepEqual(sdk.emailSignInCalls, [{ email: 'person@example.com', password: 'correct horse' }]);
  assert.deepEqual(sdk.createCalls, [{ email: 'new@example.com', password: 'battery staple' }]);
});

test('google sign-in uses a popup with no extra scopes', async () => {
  const user = fakeUser('user-1');
  const sdk = makeFakeSdk({ signInUser: user });
  const client = await clientWith(sdk);
  await client.ready();

  sdk.calls.length = 0;
  await client.signInWithGoogle();

  assert.deepEqual(sdk.calls, ['GoogleAuthProvider', 'signInWithPopup']);
  assert.equal(sdk.signInCalls[0].scopes.length, 0);
  assert.ok(!sdk.calls.includes('addScope'));
});

test('popup-blocked Google sign-in falls back to redirect', async () => {
  const sdk = makeFakeSdk({ popupError: authError('auth/popup-blocked') });
  const client = await clientWith(sdk);
  await client.ready();

  sdk.calls.length = 0;
  await client.signInWithGoogle();

  assert.deepEqual(
    sdk.calls.filter((name) => name === 'signInWithPopup' || name === 'signInWithRedirect'),
    ['signInWithPopup', 'signInWithRedirect'],
  );
});

test('an environment that cannot popup also falls back to redirect', async () => {
  const sdk = makeFakeSdk({ popupError: authError('auth/operation-not-supported-in-this-environment') });
  const client = await clientWith(sdk);
  await client.ready();

  sdk.calls.length = 0;
  await client.signInWithGoogle();

  assert.deepEqual(
    sdk.calls.filter((name) => name === 'signInWithPopup' || name === 'signInWithRedirect'),
    ['signInWithPopup', 'signInWithRedirect'],
  );
});

test('a user-cancelled popup stays an ordinary dismissible error', async () => {
  const sdk = makeFakeSdk({ popupError: authError('auth/popup-closed-by-user') });
  const client = await clientWith(sdk);
  await client.ready();

  await assert.rejects(
    () => client.signInWithGoogle(),
    (error) => {
      assert.equal(error.code, 'auth/popup-closed-by-user');
      assert.match(error.message, /cancel/i);
      assert.equal(error.dismissible, true);
      assert.equal(error.fallbackToRedirect, false);
      return true;
    },
  );
  assert.ok(!sdk.calls.includes('signInWithRedirect'));
});

test('reset does not disclose a missing email account', async () => {
  const sdk = makeFakeSdk({ resetError: authError('auth/user-not-found') });
  const client = await clientWith(sdk);
  await client.ready();

  await assert.doesNotReject(() => client.resetPassword('missing@example.com'));
  assert.equal(sdk.resetEmail, 'missing@example.com');
});

test('reset still reports a genuine service failure', async () => {
  const sdk = makeFakeSdk({ resetError: authError('auth/network-request-failed') });
  const client = await clientWith(sdk);
  await client.ready();

  await assert.rejects(
    () => client.resetPassword('person@example.com'),
    (error) => error.code === 'auth/network-request-failed',
  );
});

test('wrong credentials share one non-enumerating message', async () => {
  const { mapAuthError } = await loadErrors();
  const codes = ['auth/wrong-password', 'auth/user-not-found', 'auth/invalid-credential'];
  const messages = codes.map((code) => mapAuthError(authError(code)).message);

  assert.equal(new Set(messages).size, 1);
  assert.match(messages[0], /email or password is incorrect/i);
  assert.doesNotMatch(messages[0], /not found|no account|does not exist/i);

  const sdk = makeFakeSdk({ emailSignInError: authError('auth/wrong-password') });
  const client = await clientWith(sdk);
  await client.ready();
  await assert.rejects(
    () => client.signInWithEmail('person@example.com', 'wrong'),
    (error) => {
      assert.equal(error.message, messages[0]);
      assert.equal(error.retryable, false);
      return true;
    },
  );
});

test('weak-password copy names the eight-character minimum', async () => {
  const sdk = makeFakeSdk({ createError: authError('auth/weak-password') });
  const client = await clientWith(sdk);
  await client.ready();

  await assert.rejects(
    () => client.createWithEmail('new@example.com', 'short'),
    (error) => {
      assert.equal(error.code, 'auth/weak-password');
      assert.match(error.message, /8 characters/);
      assert.equal(error.retryable, false);
      return true;
    },
  );
});

test('network-failure copy is retryable', async () => {
  const sdk = makeFakeSdk({ emailSignInError: authError('auth/network-request-failed') });
  const client = await clientWith(sdk);
  await client.ready();

  await assert.rejects(
    () => client.signInWithEmail('person@example.com', 'secret'),
    (error) => {
      assert.match(error.message, /connection/i);
      assert.equal(error.retryable, true);
      return true;
    },
  );
});

test('an existing credential method is a clear error and never creates another account', async () => {
  const sdk = makeFakeSdk({ popupError: authError('auth/account-exists-with-different-credential') });
  const client = await clientWith(sdk);
  await client.ready();

  await assert.rejects(
    () => client.signInWithGoogle(),
    (error) => {
      assert.equal(error.code, 'auth/account-exists-with-different-credential');
      assert.match(error.message, /different sign-in method/i);
      assert.match(error.message, /use that method instead/i);
      assert.equal(error.existingMethod, true);
      return true;
    },
  );

  assert.ok(!sdk.calls.includes('createUserWithEmailAndPassword'));
  assert.ok(!sdk.calls.includes('signInWithRedirect'));
});

test('a rejected SDK load is a catchable Sign-in is unavailable rejection', async () => {
  const sdk = makeFakeSdk();
  let attempts = 0;
  const client = await clientWith(sdk, {
    loadSdk: async () => {
      attempts += 1;
      throw new Error('cdn offline');
    },
  });

  await assert.rejects(
    () => client.ready(),
    (error) => {
      assert.equal(error.code, 'auth/sdk-unavailable');
      assert.match(error.message, /sign-in is unavailable/i);
      assert.equal(error.retryable, true);
      assert.equal(error.name, 'AuthError');
      return true;
    },
  );
  assert.equal(attempts, 1);
});

test('a missing Firebase configuration rejects ready instead of throwing at import', async () => {
  const { createFirebaseClient } = await loadAdapter();
  let loaded = false;
  const incomplete = createFirebaseClient({}, {
    loadSdk: async () => {
      loaded = true;
      return makeFakeSdk();
    },
  });

  await assert.rejects(
    () => incomplete.ready(),
    (error) => {
      assert.equal(error.code, 'auth/config-unavailable');
      assert.match(error.message, /sign-in is unavailable/i);
      return true;
    },
  );
  assert.equal(loaded, false);
});

test('getIdToken returns null when signed out and forwards the force-refresh flag', async () => {
  const user = fakeUser('user-1');
  const sdk = makeFakeSdk({ user });
  const client = await clientWith(sdk);
  await client.ready();

  assert.equal(await client.getIdToken(), 'user-1-cached-token');
  assert.equal(await client.getIdToken(true), 'user-1-fresh-token');
  assert.deepEqual(user.tokenCalls, [false, true]);

  sdk.emitUser(null);
  assert.equal(await client.getIdToken(), null);
  assert.deepEqual(user.tokenCalls, [false, true]);
});

test('signOut asks the SDK to end the session', async () => {
  const user = fakeUser('user-1');
  const sdk = makeFakeSdk({ user });
  const client = await clientWith(sdk);
  await client.ready();

  await client.signOut();

  assert.ok(sdk.calls.includes('signOut'));
});
