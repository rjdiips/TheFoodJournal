/* Pure view models shared by the Food Journal and Compose.

   Both pages have their own markup, but the masthead account entry and the
   History restore/delete policy must agree. Keeping those decisions here means
   neither page can accidentally claim "Synced" after a failed account read, and
   neither page opens the dialog on startup. */

const STARTUP_STATUSES = new Set([
  'disabled', 'anonymous', 'resolving', 'conflict', 'authenticated', 'unavailable',
]);

/** @param {unknown} value @returns {string} */
function text(value) {
  return typeof value === 'string' ? value : '';
}

/** @param {any} snapshot @returns {string} */
function statusOf(snapshot) {
  const status = snapshot && snapshot.status;
  return STARTUP_STATUSES.has(status) ? status : 'anonymous';
}

/** @param {any} user */
function accountName(user) {
  if (!user || typeof user !== 'object') return 'Account';
  return text(user.displayName).trim() || text(user.email).trim() || 'Account';
}

/** @param {string} name @returns {string} */
function initialOf(name) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const initials = words.slice(0, 2)
    .map((word) => Array.from(word)[0].toUpperCase());
  return initials.length ? initials.join('') : 'A';
}

/**
 * The masthead account entry.
 *
 * Labels: no entry when disabled; Sign in when anonymous; Finish sign-in for
 * an unresolved conflict; Sync unavailable after a failed account read; the
 * initials avatar alone (no text label) for an authenticated session with a
 * successfully read document. The account menu reports the sync state.
 * `autoOpenDialog` is false for every startup status.
 *
 * @param {any} snapshot
 */
export function accountViewModel(snapshot) {
  const status = statusOf(snapshot);
  const user = snapshot && snapshot.user && typeof snapshot.user === 'object'
    ? snapshot.user
    : null;
  const hasDocument = Boolean(snapshot && snapshot.document && typeof snapshot.document === 'object');
  const authenticated = status === 'authenticated';
  const name = accountName(user);

  /** @type {'none'|'signin'|'finish'|'retry'|'menu'} */
  let action = 'signin';
  /** @type {string|null} */
  let label = 'Sign in';
  let synced = false;

  switch (status) {
    case 'disabled':
      action = 'none';
      label = null;
      break;
    case 'anonymous':
      action = 'signin';
      label = 'Sign in';
      break;
    case 'resolving':
      action = 'signin';
      label = 'Signing in\u2026';
      break;
    case 'conflict':
      action = 'finish';
      label = 'Finish sign-in';
      break;
    case 'unavailable':
      action = 'retry';
      label = 'Sync unavailable';
      break;
    case 'authenticated':
      if (hasDocument) {
        // Signed in: the masthead collapses to the initials bubble, so the
        // trigger carries no text label. Sync state lives in the account menu.
        action = 'menu';
        label = null;
        synced = true;
      } else {
        // A failed read must never look like a working account journal.
        action = 'retry';
        label = 'Sync unavailable';
        synced = false;
      }
      break;
    default:
      label = 'Sign in';
  }

  return {
    status,
    visible: status !== 'disabled',
    action,
    label,
    synced,
    finishSignIn: status === 'conflict',
    menuAvailable: status === 'authenticated' && hasDocument,
    name,
    email: text(user && user.email),
    initial: initialOf(name),
    user,
    autoOpenDialog: false,
  };
}

/**
 * History's restore/delete policy. Signed out keeps the device-ID restore
 * panel; an account session hides only that panel and keeps deletion.
 *
 * @param {any} snapshot
 */
export function historyViewModel(snapshot) {
  const status = statusOf(snapshot);
  const authenticated = status === 'authenticated';
  const deviceMode = !authenticated;

  return {
    status,
    deviceMode,
    restoreDeviceId: deviceMode,
    deleteEntries: true,
    deleteJournal: true,
    accountBacked: authenticated,
    note: authenticated
      ? 'This journal is stored in your account and is available on every device where you sign in.'
      : null,
    autoOpenDialog: false,
  };
}
