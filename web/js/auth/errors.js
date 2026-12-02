/* Firebase error codes mapped to safe, non-enumerating sign-in copy.

   The dialog never shows Firebase's own message: it can include provider
   details, a project identifier, or whether an email exists. Later page code
   only needs ``mapAuthError`` (for decisions such as redirect fallback and
   retryability) and ``toAuthError`` (for a throwable with the safe message).

   No tokens, passwords, or request bodies pass through this module. */

/** @typedef {{
 *   code: string,
 *   message: string,
 *   retryable: boolean,
 *   fallbackToRedirect: boolean,
 *   dismissible: boolean,
 *   existingMethod: boolean,
 *   cancelled: boolean,
 *   cause?: unknown,
 * }} AuthErrorInfo */

export class AuthError extends Error {
  /** @param {AuthErrorInfo} info */
  constructor(info) {
    super(info.message);
    this.name = 'AuthError';
    this.code = info.code;
    /** @type {boolean} */
    this.retryable = info.retryable;
    /** @type {boolean} */
    this.fallbackToRedirect = info.fallbackToRedirect;
    /** @type {boolean} */
    this.dismissible = info.dismissible;
    /** @type {boolean} */
    this.existingMethod = info.existingMethod;
    /** @type {boolean} */
    this.cancelled = info.cancelled;
    if (info.cause !== undefined) this.cause = info.cause;
  }
}

/** User-facing copy. Wrong-credential codes deliberately share one sentence. */
export const AUTH_ERROR_COPY = {
  'auth/invalid-credential': 'Email or password is incorrect.',
  'auth/invalid-login-credentials': 'Email or password is incorrect.',
  'auth/wrong-password': 'Email or password is incorrect.',
  'auth/user-not-found': 'Email or password is incorrect.',
  'auth/invalid-email': 'Enter a valid email address.',
  'auth/weak-password': 'Use at least 8 characters for your password.',
  'auth/email-already-in-use': 'This email already has an account. Sign in instead.',
  'auth/account-exists-with-different-credential':
    'This email is already linked to a different sign-in method. Use that method instead.',
  'auth/popup-closed-by-user': 'Sign-in was cancelled.',
  'auth/cancelled-popup-request': 'Sign-in was cancelled.',
  'auth/popup-blocked': 'Your browser blocked the sign-in window. Redirecting…',
  'auth/operation-not-supported-in-this-environment':
    'This browser cannot open a sign-in window. Redirecting…',
  'auth/network-request-failed': 'Could not reach sign-in. Check your connection and try again.',
  'auth/too-many-requests': 'Too many attempts. Wait a moment and try again.',
  'auth/user-disabled': 'This account is disabled.',
  'auth/operation-not-allowed': 'That sign-in method is not available.',
  'auth/internal-error': 'Sign-in is unavailable right now. Try again.',
  'auth/sdk-unavailable': 'Sign-in is unavailable right now. Try again.',
  'auth/config-unavailable': 'Sign-in is unavailable right now. Try again.',
};

const GENERIC_MESSAGE = 'Sign-in failed. Try again.';

const RETRYABLE = new Set([
  'auth/network-request-failed',
  'auth/too-many-requests',
  'auth/internal-error',
  'auth/sdk-unavailable',
  'auth/config-unavailable',
]);

const REDIRECT_FALLBACK = new Set([
  'auth/popup-blocked',
  'auth/operation-not-supported-in-this-environment',
]);

const DISMISSIBLE = new Set([
  'auth/popup-closed-by-user',
  'auth/cancelled-popup-request',
]);

/**
 * Normalize a Firebase (or adapter) failure into safe copy and decisions.
 *
 * @param {unknown} error
 * @param {string} [fallbackCode] used when the error carries no recognized code
 * @returns {AuthErrorInfo}
 */
export function mapAuthError(error, fallbackCode = '') {
  const candidate = error && typeof error === 'object'
    ? /** @type {{code?: unknown}} */ (error).code
    : '';
  const rawCode = typeof candidate === 'string' ? candidate : '';
  const code = rawCode && (AUTH_ERROR_COPY[rawCode] || !fallbackCode)
    ? rawCode
    : (fallbackCode || rawCode);
  const known = Object.prototype.hasOwnProperty.call(AUTH_ERROR_COPY, code);
  const message = known
    ? AUTH_ERROR_COPY[code]
    : GENERIC_MESSAGE;

  return {
    code,
    message,
    retryable: RETRYABLE.has(code),
    fallbackToRedirect: REDIRECT_FALLBACK.has(code),
    dismissible: DISMISSIBLE.has(code),
    existingMethod: code === 'auth/account-exists-with-different-credential',
    cancelled: DISMISSIBLE.has(code),
  };
}

/**
 * A throwable error carrying the safe copy and the adapter's decisions.
 *
 * @param {unknown} error
 * @param {string} [fallbackCode]
 * @returns {AuthError}
 */
export function toAuthError(error, fallbackCode = '') {
  if (error instanceof AuthError) return error;
  return new AuthError({ ...mapAuthError(error, fallbackCode), cause: error });
}
