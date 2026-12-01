/* Browser Firebase boundary for optional accounts.

   The modular SDK is fetched at runtime from one pinned official CDN version;
   no bundler or npm dependency is involved. ``import()`` receives a runtime
   expression so the JavaScript type-check graph does not try to resolve a
   https URL as a local module. Every failure here is a rejection from a method
   (never an uncaught throw at module load), which keeps anonymous startup
   working when the CDN or Firebase configuration is unavailable.

   Firebase's own user object owns the session and its ID tokens. This module
   never writes a token to localStorage or anywhere else. */

import { mapAuthError, toAuthError } from './errors.js';

export const SDK_BASE = 'https://www.gstatic.com/firebasejs/13.4.0/';

/** @typedef {{apiKey: string, authDomain: string, projectId: string, appId: string}} FirebasePublicConfig */
/** @typedef {{
 *   uid: string,
 *   displayName?: string|null,
 *   email?: string|null,
 *   photoURL?: string|null,
 *   getIdToken(forceRefresh?: boolean): Promise<string>,
 * }} FirebaseUser */
/** @typedef {{currentUser: FirebaseUser|null}} FirebaseAuth */
/** @typedef {{
 *   initializeApp(config: FirebasePublicConfig): unknown,
 *   getAuth(app?: unknown): FirebaseAuth,
 *   setPersistence(auth: FirebaseAuth, persistence: unknown): Promise<void>,
 *   browserLocalPersistence: unknown,
 *   onAuthStateChanged(
 *     auth: FirebaseAuth,
 *     next: (user: FirebaseUser|null) => void,
 *     error?: (error: unknown) => void,
 *   ): () => void,
 *   getRedirectResult(auth: FirebaseAuth): Promise<unknown>,
 *   GoogleAuthProvider: new () => object,
 *   signInWithPopup(auth: FirebaseAuth, provider: object): Promise<unknown>,
 *   signInWithRedirect(auth: FirebaseAuth, provider: object): Promise<void>,
 *   signInWithEmailAndPassword(auth: FirebaseAuth, email: string, password: string): Promise<unknown>,
 *   createUserWithEmailAndPassword(
 *     auth: FirebaseAuth,
 *     email: string,
 *     password: string,
 *   ): Promise<unknown>,
 *   sendPasswordResetEmail(auth: FirebaseAuth, email: string): Promise<void>,
 *   signOut(auth: FirebaseAuth): Promise<void>,
 * }} FirebaseSdk */
/** @typedef {{loadSdk?: () => Promise<FirebaseSdk>}} FirebaseClientOptions */

const REQUIRED_CONFIG = ['apiKey', 'authDomain', 'projectId', 'appId'];

/**
 * Load only the two modular entry points this adapter uses, both from the
 * pinned official directory. The two imports run in parallel.
 *
 * @returns {Promise<FirebaseSdk>}
 */
async function loadPinnedSdk() {
  const [appSdk, authSdk] = await Promise.all([
    import(`${SDK_BASE}firebase-app.js`),
    import(`${SDK_BASE}firebase-auth.js`),
  ]);

  return {
    initializeApp: appSdk.initializeApp,
    getAuth: authSdk.getAuth,
    setPersistence: authSdk.setPersistence,
    browserLocalPersistence: authSdk.browserLocalPersistence,
    onAuthStateChanged: authSdk.onAuthStateChanged,
    getRedirectResult: authSdk.getRedirectResult,
    GoogleAuthProvider: authSdk.GoogleAuthProvider,
    signInWithPopup: authSdk.signInWithPopup,
    signInWithRedirect: authSdk.signInWithRedirect,
    signInWithEmailAndPassword: authSdk.signInWithEmailAndPassword,
    createUserWithEmailAndPassword: authSdk.createUserWithEmailAndPassword,
    sendPasswordResetEmail: authSdk.sendPasswordResetEmail,
    signOut: authSdk.signOut,
  };
}

/**
 * @param {unknown} config
 * @returns {asserts config is FirebasePublicConfig}
 */
function assertConfig(config) {
  const record = config && typeof config === 'object'
    ? /** @type {Record<string, unknown>} */ (config)
    : null;
  const incomplete = !record || REQUIRED_CONFIG.some((key) => (
    typeof record[key] !== 'string' || record[key].length === 0
  ));
  if (incomplete) throw toAuthError({ code: 'auth/config-unavailable' });
}

function isMissingAccount(error) {
  return Boolean(
    error
    && typeof error === 'object'
    && /** @type {{code?: unknown}} */ (error).code === 'auth/user-not-found',
  );
}

/**
 * Create the browser Firebase boundary. Creating the client never loads the
 * SDK and never throws: all environment failures surface from the methods.
 *
 * @param {FirebasePublicConfig} config
 * @param {FirebaseClientOptions} [options]
 */
export function createFirebaseClient(config, { loadSdk } = {}) {
  const load = loadSdk || loadPinnedSdk;

  /** @type {Promise<{sdk: FirebaseSdk, auth: FirebaseAuth}>|null} */
  let sdkPromise = null;
  /** @type {Promise<FirebaseUser|null>|null} */
  let readyPromise = null;
  /** @type {FirebaseAuth|null} */
  let auth = null;
  /** @type {FirebaseUser|null} */
  let currentUser = null;
  /** @type {Set<(user: FirebaseUser|null) => void>} */
  const listeners = new Set();

  /** Initialize the SDK once; a failed attempt may be retried later. */
  function ensureSdk() {
    if (!sdkPromise) {
      sdkPromise = (async () => {
        assertConfig(config);
        const sdk = await load();
        const app = sdk.initializeApp(config);
        const authInstance = sdk.getAuth(app);
        await sdk.setPersistence(authInstance, sdk.browserLocalPersistence);
        return { sdk, auth: authInstance };
      })().catch((error) => {
        sdkPromise = null;
        throw toAuthError(error, 'auth/sdk-unavailable');
      });
    }
    return sdkPromise;
  }

  /**
   * Resolve after Firebase processed any redirect result and delivered its
   * first auth state. Local persistence is set before either happens.
   *
   * @returns {Promise<FirebaseUser|null>}
   */
  function ready() {
    if (!readyPromise) {
      readyPromise = (async () => {
        const resolved = await ensureSdk();
        auth = resolved.auth;

        // Complete a redirect sign-in before the first state is reported.
        await resolved.sdk.getRedirectResult(auth);

        return new Promise((resolve, reject) => {
          let first = true;
          resolved.sdk.onAuthStateChanged(
            /** @type {FirebaseAuth} */ (auth),
            (user) => {
              currentUser = user;
              if (first) {
                first = false;
                resolve(user);
              }
              for (const listener of listeners) {
                try {
                  listener(user);
                } catch {
                  // One page listener must not break auth delivery for others.
                }
              }
            },
            (error) => {
              if (first) {
                first = false;
                reject(toAuthError(error));
              }
            },
          );
        });
      })().catch((error) => {
        readyPromise = null;
        throw error;
      });
    }
    return readyPromise;
  }

  /**
   * Subscribe to auth-state changes. Registering before ``ready`` starts the
   * subscription; the first delivery reaches the listener as well.
   *
   * @param {(user: FirebaseUser|null) => void} listener
   * @returns {() => void}
   */
  function onUserChanged(listener) {
    listeners.add(listener);
    if (!readyPromise) {
      // A caller awaiting ready() still receives the failure; this only keeps
      // an early listener from creating an unhandled rejection.
      ready().catch(() => {});
    }
    return () => {
      listeners.delete(listener);
    };
  }

  async function signInWithGoogle() {
    const resolved = await ensureSdk();
    const provider = new resolved.sdk.GoogleAuthProvider();

    try {
      await resolved.sdk.signInWithPopup(resolved.auth, provider);
    } catch (error) {
      const info = mapAuthError(error);
      if (info.fallbackToRedirect) {
        try {
          await resolved.sdk.signInWithRedirect(resolved.auth, provider);
          return;
        } catch (redirectError) {
          throw toAuthError(redirectError);
        }
      }
      throw toAuthError(error);
    }
  }

  /**
   * @param {string} email
   * @param {string} password
   */
  async function signInWithEmail(email, password) {
    const resolved = await ensureSdk();
    try {
      await resolved.sdk.signInWithEmailAndPassword(resolved.auth, email, password);
    } catch (error) {
      throw toAuthError(error);
    }
  }

  /**
   * @param {string} email
   * @param {string} password
   */
  async function createWithEmail(email, password) {
    const resolved = await ensureSdk();
    try {
      await resolved.sdk.createUserWithEmailAndPassword(resolved.auth, email, password);
    } catch (error) {
      throw toAuthError(error);
    }
  }

  /**
   * Neutral password reset: a missing account resolves exactly like a sent
   * email, so the dialog cannot be used to enumerate accounts.
   *
   * @param {string} email
   */
  async function resetPassword(email) {
    const resolved = await ensureSdk();
    try {
      await resolved.sdk.sendPasswordResetEmail(resolved.auth, email);
    } catch (error) {
      if (isMissingAccount(error)) return;
      throw toAuthError(error);
    }
  }

  async function signOut() {
    const resolved = await ensureSdk();
    try {
      await resolved.sdk.signOut(resolved.auth);
    } catch (error) {
      throw toAuthError(error);
    }
  }

  /**
   * The current ID token, or null when signed out. Tokens stay inside
   * Firebase's user object; only the caller's request header receives one.
   *
   * @param {boolean} [forceRefresh]
   * @returns {Promise<string|null>}
   */
  async function getIdToken(forceRefresh = false) {
    await ready();
    if (!currentUser) return null;
    return currentUser.getIdToken(forceRefresh === true);
  }

  return {
    ready,
    onUserChanged,
    signInWithGoogle,
    signInWithEmail,
    createWithEmail,
    resetPassword,
    signOut,
    getIdToken,
  };
}
