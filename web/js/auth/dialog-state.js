/* Pure dialog state for the shared sign-in / account dialog.

   Nothing here touches the DOM or calls the session: the same reducer runs in
   Node tests and in the browser. The dialog module maps user events onto these
   events and performs the side effects. Passwords are deliberately not stored
   in this state; only whether a password field exists and how it behaves. */

/** @typedef {'closed'|'signin'|'signup'|'reset'|'resetSent'|'busy'|'conflict'} DialogMode */
/** @typedef {{entries: number, calorie_goal: number}} ConflictSide */
/** @typedef {{device: ConflictSide, account: ConflictSide}} ConflictState */
/** @typedef {'signin'|'signup'|'google'|'reset'|'combine'|'use_account'|'not_now'} DialogAction */
/** @typedef {{
 *   mode: DialogMode,
 *   resume: DialogMode,
 *   pendingAction: DialogAction|null,
 *   error: string|null,
 *   email: string,
 *   showPassword: boolean,
 *   conflict: ConflictState|null,
 *   passwordFieldCount: number,
 *   confirmPasswordField: boolean,
 *   passwordMinLength: number,
 *   canShowPassword: boolean,
 * }} DialogState */

export const PASSWORD_MIN_LENGTH = 8;
export const GENERIC_DIALOG_ERROR = 'Sign-in failed. Try again.';

/**
 * Merge freshly read form values into the dialog-local record. A field that is
 * absent keeps its previous value; an explicit empty string clears it. This
 * helper is pure so the Show/Hide and screen-switch preservation rules can be
 * tested without a DOM.
 *
 * @param {any} current
 * @param {{email?: string, password?: string}} fields
 * @returns {{email: string, password: string}}
 */
export function mergeFieldValues(current, fields) {
  const previous = current && typeof current === 'object' ? current : {};
  const next = fields && typeof fields === 'object' ? fields : {};
  return {
    email: typeof next.email === 'string' ? next.email
      : typeof previous.email === 'string' ? previous.email : '',
    password: typeof next.password === 'string' ? next.password
      : typeof previous.password === 'string' ? previous.password : '',
  };
}

const MODES = new Set(['closed', 'signin', 'signup', 'reset', 'resetSent', 'busy', 'conflict']);
const RESUME_MODES = new Set(['signin', 'signup', 'reset', 'conflict']);
const ACTIONS = new Set(['signin', 'signup', 'google', 'reset', 'combine', 'use_account', 'not_now']);

/** Approved copy. Values are used verbatim by the DOM renderer. */
export const DIALOG_COPY = Object.freeze({
  kicker: 'Your record, everywhere',
  kickerReset: 'Password reset',
  kickerConflict: 'One account, two records',
  welcomeBack: 'Welcome back',
  createTitle: 'Create your account',
  resetTitle: 'Reset your password',
  resetSentTitle: 'Check your email',
  conflictTitle: 'Two journals found',
  signInCopy: 'Sign in to open your journal on any device. New here? You can create an account below.',
  createCopy: 'Create an account to open this journal on any device. You can keep logging without one.',
  resetCopy: 'Enter your account email and we\u2019ll send a link to choose a new password.',
  resetSentCopy: 'If that address has an account, the next step is in its inbox.',
  busyCopy: 'Finishing the handoff between this device and your journal.',
  google: 'Continue with Google',
  divider: 'or continue with email',
  emailLabel: 'Email',
  accountEmailLabel: 'Account email',
  passwordLabel: 'Password',
  forgotPassword: 'Forgot password?',
  forgotInsidePasswordLabel: true,
  passwordHint: 'At least 8 characters. Use Show to check it.',
  showPassword: 'Show',
  hidePassword: 'Hide',
  signInSubmit: 'Sign in with email',
  createSubmit: 'Create account with email',
  resetSubmit: 'Send reset link',
  resetSentBody: 'If an account exists for that email, a password reset link is on its way.',
  resetSentDone: 'Done',
  switchToSignup: 'Create an account',
  switchToSignin: 'Sign in',
  backToSignin: 'Back to sign in',
  notNow: 'Not now',
  close: 'Close sign in',
  busyTitle: 'Just a moment',
  busySignin: 'Signing you in\u2026',
  busySignup: 'Creating your account\u2026',
  busyGoogle: 'Opening Google\u2026',
  busyReset: 'Sending the reset link\u2026',
  busyConflict: 'Finishing sign-in\u2026',
  syncUnavailable: 'Could not finish signing in. Try again.',
});

/** @returns {DialogState} */
export function initialDialogState() {
  return normalizeState({ mode: 'closed' });
}

/** @param {unknown} value @returns {number} */
function count(value) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

/** @param {number} value @returns {string} */
function grouped(value) {
  const safe = count(value);
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** @param {unknown} side @returns {ConflictSide} */
function normalizeSide(side) {
  const source = side && typeof side === 'object' ? /** @type {any} */ (side) : {};
  return {
    entries: count(source.entries),
    calorie_goal: count(source.calorie_goal),
  };
}

/** @param {unknown} preview @returns {ConflictState} */
function normalizeConflict(preview) {
  const source = preview && typeof preview === 'object' ? /** @type {any} */ (preview) : {};
  return {
    device: normalizeSide(source.device),
    account: normalizeSide(source.account),
  };
}

/** @param {unknown} action @returns {DialogAction|null} */
export function normalizeDialogAction(action) {
  const text = String(action == null ? '' : action).trim().toLowerCase();
  switch (text) {
    case 'signin':
    case 'sign-in':
    case 'email':
      return 'signin';
    case 'signup':
    case 'sign-up':
    case 'create':
      return 'signup';
    case 'google':
      return 'google';
    case 'reset':
    case 'forgot':
      return 'reset';
    case 'combine':
    case 'combine_required':
      return 'combine';
    case 'use_account':
    case 'use-account':
    case 'use account':
    case 'use account journal':
    case 'account':
      return 'use_account';
    case 'not_now':
    case 'not-now':
    case 'not now':
      return 'not_now';
    default:
      return null;
  }
}

/** @param {any} state @returns {DialogState} */
function normalizeState(state) {
  const source = state && typeof state === 'object' ? state : {};
  const mode = MODES.has(source.mode) ? source.mode : 'closed';
  const fallbackResume = mode === 'signup' ? 'signup'
    : mode === 'reset' || mode === 'resetSent' ? 'reset'
      : mode === 'conflict' ? 'conflict'
        : 'signin';
  const resume = RESUME_MODES.has(source.resume) ? source.resume : fallbackResume;
  const action = ACTIONS.has(source.pendingAction) ? source.pendingAction : null;
  const passwordMode = mode === 'signin' || mode === 'signup';

  return {
    mode,
    resume,
    pendingAction: action,
    error: typeof source.error === 'string' && source.error ? source.error : null,
    email: typeof source.email === 'string' ? source.email.slice(0, 254) : '',
    showPassword: source.showPassword === true,
    conflict: source.conflict && typeof source.conflict === 'object'
      ? normalizeConflict(source.conflict)
      : null,
    passwordFieldCount: passwordMode ? 1 : 0,
    confirmPasswordField: false,
    passwordMinLength: mode === 'signup' ? PASSWORD_MIN_LENGTH : 0,
    canShowPassword: passwordMode,
  };
}

/**
 * The dialog reducer. Pure: the same state and event always produce the same
 * new state, and the input state is never mutated.
 *
 * @param {any} state
 * @param {{type?: string, mode?: string, action?: string, message?: string,
 *   value?: string, preview?: any}} event
 * @returns {DialogState}
 */
export function reduceDialog(state, event) {
  const current = normalizeState(state);
  const type = event && typeof event.type === 'string' ? event.type : '';

  switch (type) {
    case 'open': {
      if (event.preview || event.mode === 'conflict') {
        return normalizeState({
          ...current,
          mode: 'conflict',
          resume: 'conflict',
          pendingAction: null,
          error: null,
          conflict: normalizeConflict(event.preview || current.conflict),
        });
      }
      const mode = event.mode === 'signup' ? 'signup' : event.mode === 'reset' ? 'reset' : 'signin';
      return normalizeState({
        ...initialDialogState(),
        mode,
        resume: mode,
        email: typeof event.value === 'string' ? event.value : '',
      });
    }

    case 'close':
    case 'cancel':
    case 'resolved':
      return normalizeState({ ...initialDialogState(), mode: 'closed' });

    case 'signin':
      return normalizeState({
        ...current,
        mode: 'signin',
        resume: 'signin',
        pendingAction: null,
        error: null,
        conflict: null,
        showPassword: false, // a revealed password must not survive a mode switch
      });

    case 'signup':
      return normalizeState({
        ...current,
        mode: 'signup',
        resume: 'signup',
        pendingAction: null,
        error: null,
        conflict: null,
        showPassword: false,
      });

    case 'forgot':
      return normalizeState({
        ...current,
        mode: 'reset',
        resume: 'reset',
        pendingAction: null,
        error: null,
        conflict: null,
        showPassword: false, // a revealed password must not survive a mode switch
      });

    case 'resetSent':
      return normalizeState({
        ...current,
        mode: 'resetSent',
        resume: 'reset',
        pendingAction: null,
        error: null,
        conflict: null,
      });

    case 'field':
      if (event.action === 'email' || event.mode === 'email') {
        return normalizeState({ ...current, email: typeof event.value === 'string' ? event.value : '' });
      }
      return current; // passwords never enter reducer state

    case 'togglePassword':
      if (!current.canShowPassword) return current;
      return normalizeState({ ...current, showPassword: !current.showPassword });

    case 'busy': {
      const resume = current.mode === 'busy' ? current.resume
        : RESUME_MODES.has(current.mode) ? current.mode : 'signin';
      const action = normalizeDialogAction(event.action)
        || current.pendingAction
        || (resume === 'conflict' ? 'combine' : resume === 'reset' ? 'reset' : resume);
      return normalizeState({
        ...current,
        mode: 'busy',
        resume,
        pendingAction: action,
        error: null,
      });
    }

    case 'fail': {
      const resume = current.mode === 'busy' ? current.resume
        : RESUME_MODES.has(current.mode) ? current.mode : 'signin';
      return normalizeState({
        ...current,
        mode: resume,
        resume,
        pendingAction: null,
        error: typeof event.message === 'string' && event.message
          ? event.message
          : GENERIC_DIALOG_ERROR,
      });
    }

    case 'conflict':
      return normalizeState({
        ...current,
        mode: 'conflict',
        resume: 'conflict',
        pendingAction: null,
        error: null,
        conflict: normalizeConflict(event.preview),
      });

    case 'choose': {
      const action = normalizeDialogAction(event.action);
      if (!action || action === 'not_now') {
        return normalizeState({ ...initialDialogState(), mode: 'closed' });
      }
      return normalizeState({
        ...current,
        mode: 'busy',
        resume: 'conflict',
        pendingAction: action,
        error: null,
      });
    }

    default:
      return current;
  }
}

/**
 * A dismissal cancels only an unresolved authentication. A plain visit to the
 * sign-in screen cancels nothing, and an authenticated session is left alone.
 *
 * @param {any} state
 * @param {any} snapshot
 * @returns {boolean}
 */
export function dismissalNeedsCancel(state, snapshot) {
  const mode = state && state.mode;
  if (!mode || mode === 'closed') return false;
  const status = snapshot && snapshot.status;
  if (status === 'authenticated' || status === 'disabled') return false;
  if (status === 'resolving' || status === 'conflict' || status === 'unavailable') return true;
  return mode === 'busy' || Boolean(state.pendingAction);
}

/**
 * Approved collision copy plus the raw counts and goals. Both sides are shown,
 * nothing is described as discarded, and similar rows are explicitly kept.
 *
 * @param {any} preview
 */
export function conflictCopy(preview) {
  const conflict = normalizeConflict(preview);
  const device = conflict.device;
  const account = conflict.account;
  const combined = device.entries + account.entries;
  return {
    title: DIALOG_COPY.conflictTitle,
    intro: 'This device and your account both have saved meals. Choose what belongs in your synced journal.',
    deviceLabel: 'This device',
    deviceCount: device.entries,
    deviceEntries: `${grouped(device.entries)} ${device.entries === 1 ? 'entry' : 'entries'}`,
    deviceGoal: device.calorie_goal,
    deviceTarget: `Daily target: ${grouped(device.calorie_goal)} calories`,
    accountLabel: 'Your account',
    accountCount: account.entries,
    accountEntries: `${grouped(account.entries)} ${account.entries === 1 ? 'entry' : 'entries'}`,
    accountGoal: account.calorie_goal,
    accountTarget: `Daily target: ${grouped(account.calorie_goal)} calories`,
    note: 'Nothing is deleted. Combining keeps every entry, even if two look the same.',
    combineLabel: 'Combine journals',
    combineNote: `Keep all ${grouped(combined)} entries \u00b7 use the account\u2019s ${grouped(account.calorie_goal)} kcal target`,
    useAccountLabel: 'Use account journal',
    useAccountNote: `Keep ${grouped(account.entries)} synced ${account.entries === 1 ? 'entry' : 'entries'} \u00b7 leave this device\u2019s ${grouped(device.entries)} ${device.entries === 1 ? 'entry' : 'entries'} here`,
    notNowLabel: 'Not now',
    actions: ['combine', 'use_account', 'not_now'],
  };
}
