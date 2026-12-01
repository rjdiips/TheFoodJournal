/* The shared native <dialog> for optional accounts.

   One dialog serves both pages and every state: Welcome back, account
   creation, password reset, the neutral reset confirmation, a busy screen, and
   the two-count collision choice. It is created lazily from createAuthDialog;
   importing this module in Node does not touch the DOM.

   Accessibility notes:
   - showModal() supplies the modal boundary and background inertness.
   - The first heading receives focus, Tab is wrapped as a fallback, Escape is
     handled through the native cancel event, and focus returns to the invoker.
   - Dynamic values (errors) are written with textContent, never HTML. */

import {
  DIALOG_COPY,
  PASSWORD_MIN_LENGTH,
  conflictCopy,
  dismissalNeedsCancel,
  initialDialogState,
  mergeFieldValues,
  reduceDialog,
} from './dialog-state.js';
import { mapAuthError } from './errors.js';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** @param {string} value @returns {string} */
function attribute(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** @param {unknown} action @returns {string} */
function busyMessage(action) {
  switch (action) {
    case 'google': return DIALOG_COPY.busyGoogle;
    case 'signup': return DIALOG_COPY.busySignup;
    case 'reset': return DIALOG_COPY.busyReset;
    case 'combine':
    case 'use_account': return DIALOG_COPY.busyConflict;
    default: return DIALOG_COPY.busySignin;
  }
}

/** @param {any} state @returns {string} */
function titleFor(state) {
  switch (state.mode) {
    case 'signup': return DIALOG_COPY.createTitle;
    case 'reset': return DIALOG_COPY.resetTitle;
    case 'resetSent': return DIALOG_COPY.resetSentTitle;
    case 'conflict': return DIALOG_COPY.conflictTitle;
    case 'busy': return DIALOG_COPY.busyTitle;
    default: return DIALOG_COPY.welcomeBack;
  }
}

/** @param {any} state @returns {string} */
function passwordField(state) {
  const pressed = state.showPassword ? 'true' : 'false';
  const toggleLabel = state.showPassword ? DIALOG_COPY.hidePassword : DIALOG_COPY.showPassword;
  const forgot = state.mode === 'signin'
    ? `<button type="button" class="auth-forgot" data-auth-action="forgot"
        data-auth-key="forgot">${DIALOG_COPY.forgotPassword}</button>`
    : '';
  return `
    <div class="auth-field">
      <div class="auth-field__row">
        <label class="auth-field__label" for="auth-password"
          aria-label="${attribute(DIALOG_COPY.passwordLabel)}">${DIALOG_COPY.passwordLabel}
          ${forgot}
        </label>
      </div>
      <div class="auth-password">
        <input id="auth-password" data-auth-password class="auth-input" type="password"
          name="password" autocomplete="${state.mode === 'signup' ? 'new-password' : 'current-password'}"
          ${state.mode === 'signup' ? `minlength="${PASSWORD_MIN_LENGTH}" aria-describedby="auth-password-hint"` : ''}
          required />
        <button type="button" class="auth-show" data-auth-action="toggle-password"
          data-auth-key="toggle-password" aria-pressed="${pressed}"
          aria-controls="auth-password">${toggleLabel}</button>
      </div>
      ${state.mode === 'signup' ? `<p class="auth-hint" id="auth-password-hint">${DIALOG_COPY.passwordHint}</p>` : ''}
    </div>`;
}

/** @returns {string} */
function emailField() {
  return `
    <label class="auth-field" for="auth-email">
      <span class="auth-field__label">${DIALOG_COPY.emailLabel}</span>
      <input id="auth-email" data-auth-email class="auth-input" type="email" name="email"
        autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required />
    </label>`;
}

/** @param {any} state @returns {string} */
function signinBody(state) {
  return `
    <div class="auth-stack">
      <button type="button" class="auth-btn auth-btn--google" data-auth-action="google"
        data-auth-key="google">
        <span class="auth-google-mark" aria-hidden="true">G</span>
        <span>${DIALOG_COPY.google}</span>
      </button>
      <p class="auth-divider"><span>${DIALOG_COPY.divider}</span></p>
      <form class="auth-form" data-auth-form="signin" novalidate>
        ${emailField()}
        ${passwordField(state)}
        <button type="submit" class="auth-btn auth-btn--ink" data-auth-key="submit">
          ${DIALOG_COPY.signInSubmit}
        </button>
      </form>
      <p class="auth-switch">New here?
        <button type="button" class="auth-link" data-auth-action="signup"
          data-auth-key="switch-signup">${DIALOG_COPY.switchToSignup}</button>
      </p>
    </div>`;
}

/** @param {any} state @returns {string} */
function signupBody(state) {
  return `
    <div class="auth-stack">
      <p class="auth-sub">One password, eight characters or more. No confirmation field to retype.</p>
      <form class="auth-form" data-auth-form="signup" novalidate>
        ${emailField()}
        ${passwordField(state)}
        <button type="submit" class="auth-btn auth-btn--ink" data-auth-key="submit">
          ${DIALOG_COPY.createSubmit}
        </button>
      </form>
      <p class="auth-switch">Already have an account?
        <button type="button" class="auth-link" data-auth-action="signin"
          data-auth-key="switch-signin">${DIALOG_COPY.switchToSignin}</button>
      </p>
    </div>`;
}

/** @param {any} state @returns {string} */
function resetBody(state) {
  return `
    <div class="auth-stack">
      <p class="auth-sub">Enter the email for your account. If it exists, a reset link will be sent.</p>
      <form class="auth-form" data-auth-form="reset" novalidate>
        ${emailField()}
        <button type="submit" class="auth-btn auth-btn--ink" data-auth-key="submit">
          ${DIALOG_COPY.resetSubmit}
        </button>
      </form>
      <p class="auth-switch">
        <button type="button" class="auth-link" data-auth-action="signin"
          data-auth-key="switch-signin">${DIALOG_COPY.backToSignin}</button>
      </p>
    </div>`;
}

function resetSentBody() {
  return `
    <div class="auth-stack">
      <p class="auth-confirm" role="status">${DIALOG_COPY.resetSentBody}</p>
      <button type="button" class="auth-btn auth-btn--ink" data-auth-action="close"
        data-auth-key="close">${DIALOG_COPY.resetSentDone}</button>
    </div>`;
}

/** @param {any} state @returns {string} */
function busyBody(state) {
  return `
    <div class="auth-stack">
      <div class="auth-busy" role="status" aria-live="polite">
        <span class="auth-spinner" aria-hidden="true"></span>
        <p>${busyMessage(state.pendingAction)}</p>
      </div>
      <button type="button" class="auth-btn auth-btn--quiet" data-auth-action="close"
        data-auth-key="close">${DIALOG_COPY.notNow}</button>
    </div>`;
}

/** @param {any} state @returns {string} */
function conflictBody(state) {
  const copy = conflictCopy(state.conflict);
  return `
    <div class="auth-stack auth-stack--conflict">
      <p class="auth-sub">${copy.intro}</p>
      <dl class="auth-conflict-grid">
        <div class="auth-conflict-side">
          <dt>${copy.deviceLabel}</dt>
          <dd class="auth-conflict-count">${copy.deviceEntries}</dd>
          <dd class="auth-conflict-target">${copy.deviceTarget}</dd>
        </div>
        <div class="auth-conflict-side">
          <dt>${copy.accountLabel}</dt>
          <dd class="auth-conflict-count">${copy.accountEntries}</dd>
          <dd class="auth-conflict-target">${copy.accountTarget}</dd>
        </div>
      </dl>
      <p class="auth-note">${copy.note}</p>
      <div class="auth-actions">
        <button type="button" class="auth-btn auth-btn--ink" data-auth-action="combine"
          data-auth-key="combine">${copy.combineLabel}</button>
        <p class="auth-action-note">${copy.combineNote}</p>
        <button type="button" class="auth-btn auth-btn--line" data-auth-action="use-account"
          data-auth-key="use-account">${copy.useAccountLabel}</button>
        <p class="auth-action-note">${copy.useAccountNote}</p>
        <button type="button" class="auth-btn auth-btn--quiet" data-auth-action="close"
          data-auth-key="not-now">${copy.notNowLabel}</button>
      </div>
    </div>`;
}

/** @param {any} state @returns {string} */
function bodyFor(state) {
  switch (state.mode) {
    case 'signup': return signupBody(state);
    case 'reset': return resetBody(state);
    case 'resetSent': return resetSentBody();
    case 'busy': return busyBody(state);
    case 'conflict': return conflictBody(state);
    default: return signinBody(state);
  }
}

/** @param {any} state @returns {string} */
function markup(state) {
  return `
    <div class="auth-dialog__head">
      <span class="auth-dialog__kicker">${DIALOG_COPY.kicker}</span>
      <h2 class="auth-dialog__title" id="auth-dialog-title" tabindex="-1"
        data-auth-focus-default>${titleFor(state)}</h2>
      <button type="button" class="auth-dialog__close" data-auth-action="close"
        data-auth-key="close" aria-label="${attribute(DIALOG_COPY.close)}">&times;</button>
    </div>
    <p class="auth-dialog__error" data-auth-error role="alert" hidden></p>
    <div class="auth-dialog__body">${bodyFor(state)}</div>`;
}

/**
 * Create the shared dialog. `open` is only ever called from a user action.
 *
 * @param {any} session a createAuthSession result
 * @returns {{open: (options?: any) => boolean, close: () => void,
 *   render: (snapshot?: any) => void, destroy: () => void}}
 */
export function createAuthDialog(session) {
  if (typeof document === 'undefined') {
    throw new Error('createAuthDialog needs a browser document.');
  }

  /** @type {any} */
  let state = initialDialogState();
  /** @type {any} */
  let lastSnapshot = session && typeof session.snapshot === 'function'
    ? session.snapshot()
    : null;
  /** @type {HTMLElement|null} */
  let invoker = null;
  /** @type {{email: string, password: string}} */
  let formValues = { email: '', password: '' };
  let attempting = false;
  let destroyed = false;

  const dialog = document.createElement('dialog');
  dialog.className = 'auth-dialog';
  dialog.setAttribute('aria-labelledby', 'auth-dialog-title');
  dialog.setAttribute('aria-modal', 'true');
  document.body.appendChild(dialog);

  const unsubscribe = session && typeof session.onChange === 'function'
    ? session.onChange(handleSnapshot)
    : () => {};

  function currentSnapshot() {
    if (session && typeof session.snapshot === 'function') {
      lastSnapshot = session.snapshot();
    }
    try { return lastSnapshot; } catch { return null; }
  }

  /** @returns {HTMLElement[]} */
  function focusable() {
    return /** @type {HTMLElement[]} */ (Array.from(dialog.querySelectorAll(FOCUSABLE))
      .filter((node) => node instanceof HTMLElement && !node.closest('[hidden]')));
  }

  function focusDefault() {
    const target = /** @type {HTMLElement|null} */ (
      dialog.querySelector('[data-auth-focus-default]')
    ) || focusable()[0];
    if (target) target.focus();
  }

  function focusInvoker() {
    if (invoker && typeof invoker.focus === 'function') {
      try { invoker.focus(); } catch { /* the trigger may have left the page */ }
    }
  }

  /**
   * Capture what the user has typed before the next full re-render. A dialog
   * that is currently on a field-less screen (busy, conflict, reset sent)
   * simply keeps the last record.
   */
  function readFormValues() {
    const email = /** @type {HTMLInputElement|null} */ (
      dialog.querySelector('[data-auth-email]')
    );
    const password = /** @type {HTMLInputElement|null} */ (
      dialog.querySelector('[data-auth-password]')
    );
    /** @type {{email?: string, password?: string}} */
    const fields = {};
    if (email) fields.email = email.value;
    if (password) fields.password = password.value;
    formValues = mergeFieldValues(formValues, fields);
    return formValues;
  }

  function renderFromState() {
    if (state.mode === 'closed') {
      if (dialog.open) dialog.close();
      dialog.innerHTML = '';
      return;
    }
    const active = document.activeElement;
    const key = active instanceof HTMLElement ? active.getAttribute('data-auth-key') : null;
    if (dialog.open) readFormValues();

    dialog.innerHTML = markup(state);

    const error = /** @type {HTMLElement|null} */ (dialog.querySelector('[data-auth-error]'));
    if (error) {
      error.textContent = state.error || '';
      error.hidden = !state.error;
    }

    const email = /** @type {HTMLInputElement|null} */ (dialog.querySelector('[data-auth-email]'));
    if (email) email.value = formValues.email;

    const passwordInput = /** @type {HTMLInputElement|null} */ (
      dialog.querySelector('[data-auth-password]')
    );
    const toggle = /** @type {HTMLButtonElement|null} */ (
      dialog.querySelector('[data-auth-action="toggle-password"]')
    );
    if (passwordInput) {
      passwordInput.type = state.showPassword ? 'text' : 'password';
      passwordInput.value = formValues.password;
    }
    if (toggle) {
      toggle.textContent = state.showPassword ? DIALOG_COPY.hidePassword : DIALOG_COPY.showPassword;
      toggle.setAttribute('aria-pressed', state.showPassword ? 'true' : 'false');
    }

    if (!dialog.open) return;
    const restored = key
      ? /** @type {HTMLElement|null} */ (dialog.querySelector(`[data-auth-key="${key}"]`))
      : null;
    if (restored) restored.focus();
    else focusDefault();
  }

  /** @param {any} event */
  function dispatch(event) {
    state = reduceDialog(state, event);
    renderFromState();
  }

  function completeAndClose() {
    attempting = false;
    formValues = { email: '', password: '' };
    state = initialDialogState();
    renderFromState();
    if (dialog.open) dialog.close();
    focusInvoker();
  }

  function dismiss() {
    if (destroyed) return;
    const needsCancel = dismissalNeedsCancel(state, currentSnapshot());
    attempting = false;
    formValues = { email: '', password: '' };
    state = initialDialogState();
    renderFromState();
    if (dialog.open) dialog.close();
    focusInvoker();
    if (needsCancel && session && typeof session.cancel === 'function') {
      try {
        Promise.resolve(session.cancel()).catch(() => {});
      } catch { /* cancellation is best effort */ }
    }
  }

  /** @param {any} next */
  function handleSnapshot(next) {
    if (next) lastSnapshot = next;
    if (destroyed || !dialog.open) return;

    const status = lastSnapshot && lastSnapshot.status;
    const pending = attempting || state.mode === 'busy' || state.mode === 'conflict';

    if (status === 'conflict' && pending) {
      dispatch({ type: 'conflict', preview: lastSnapshot.preview });
      return;
    }
    if (status === 'authenticated' && pending) {
      completeAndClose();
      return;
    }
    if (status === 'resolving' && pending) {
      if (state.mode !== 'busy') {
        const action = state.pendingAction
          || (state.mode === 'conflict' ? 'combine' : 'signin');
        dispatch({ type: 'busy', action });
      }
      return;
    }
    if (status === 'unavailable' && pending) {
      attempting = false;
      dispatch({ type: 'fail', message: DIALOG_COPY.syncUnavailable });
    }
  }

  async function startGoogle() {
    attempting = true;
    dispatch({ type: 'busy', action: 'google' });
    try {
      await session.signInWithGoogle();
    } catch (error) {
      attempting = false;
      dispatch({ type: 'fail', message: mapAuthError(error).message });
    }
  }

  /** @param {DialogActionLike} action */
  async function chooseConflict(action) {
    attempting = true;
    dispatch({ type: 'choose', action });
    try {
      await session.resolveConflict(action);
    } catch {
      attempting = false;
      dispatch({ type: 'fail', message: DIALOG_COPY.syncUnavailable });
    }
  }

  /**
   * @param {HTMLFormElement} form
   * @param {string} kind
   */
  async function submit(form, kind) {
    const emailInput = /** @type {HTMLInputElement|null} */ (
      form.querySelector('[data-auth-email]')
    );
    const passwordInput = /** @type {HTMLInputElement|null} */ (
      form.querySelector('[data-auth-password]')
    );
    const email = emailInput ? emailInput.value.trim() : '';
    const passwordValue = passwordInput ? passwordInput.value : '';

    if (!email) {
      dispatch({ type: 'fail', message: mapAuthError({ code: 'auth/invalid-email' }).message });
      return;
    }
    if (kind === 'signup' && passwordValue.length < PASSWORD_MIN_LENGTH) {
      dispatch({ type: 'fail', message: mapAuthError({ code: 'auth/weak-password' }).message });
      return;
    }
    if (kind === 'signin' && !passwordValue) {
      dispatch({ type: 'fail', message: mapAuthError({ code: 'auth/invalid-credential' }).message });
      return;
    }

    state = reduceDialog(state, { type: 'field', action: 'email', value: email });
    attempting = kind !== 'reset';
    dispatch({ type: 'busy', action: kind });

    try {
      if (kind === 'signup') {
        await session.createAccount(email, passwordValue);
      } else if (kind === 'reset') {
        await session.resetPassword(email);
        dispatch({ type: 'resetSent' });
      } else {
        await session.signInWithEmail(email, passwordValue);
      }
    } catch (error) {
      attempting = false;
      dispatch({ type: 'fail', message: mapAuthError(error).message });
      return;
    }

    if (kind !== 'reset') {
      // The session's own notification normally drives the next state; this
      // also covers a session that has already resolved before the await ended.
      handleSnapshot(currentSnapshot());
    }
  }

  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });

  dialog.addEventListener('close', () => {
    if (state.mode === 'closed') focusInvoker();
  });

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      dismiss();
      return;
    }
    const target = event.target instanceof Element
      ? event.target.closest('[data-auth-action]')
      : null;
    if (!(target instanceof HTMLElement) || !dialog.contains(target)) return;
    const action = target.getAttribute('data-auth-action');

    switch (action) {
      case 'close':
        dismiss();
        return;
      case 'forgot':
        // The link sits inside the Password label; keep the label from also
        // focusing or toggling the password input.
        event.preventDefault();
        dispatch({ type: 'forgot' });
        return;
      case 'toggle-password':
        event.preventDefault();
        dispatch({ type: 'togglePassword' });
        return;
      case 'signup':
        dispatch({ type: 'signup' });
        return;
      case 'signin':
        dispatch({ type: 'signin' });
        return;
      case 'google':
        startGoogle();
        return;
      case 'combine':
        chooseConflict('combine');
        return;
      case 'use-account':
        chooseConflict('use_account');
        return;
      default:
        return;
    }
  });

  dialog.addEventListener('submit', (event) => {
    event.preventDefault();
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const kind = form.getAttribute('data-auth-form') || '';
    if (kind === 'signin' || kind === 'signup' || kind === 'reset') submit(form, kind);
  });

  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const nodes = focusable();
    if (!nodes.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;

    if (event.shiftKey) {
      if (active === first || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  });

  return {
    /** @param {any} [options] */
    open(options = {}) {
      if (destroyed || dialog.open) return false;
      const snapshot = options.snapshot || currentSnapshot();
      if (snapshot && snapshot.status === 'authenticated') return false;

      invoker = options.invoker instanceof HTMLElement ? options.invoker : (
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      );
      attempting = false;
      formValues = {
        email: typeof options.email === 'string' ? options.email : '',
        password: '',
      };

      if (snapshot && snapshot.status === 'conflict' && snapshot.preview) {
        dispatch({ type: 'conflict', preview: snapshot.preview });
      } else if (snapshot && snapshot.status === 'unavailable') {
        dispatch({ type: 'open' });
        dispatch({ type: 'fail', message: DIALOG_COPY.syncUnavailable });
      } else {
        dispatch({ type: 'open', mode: options.mode });
      }

      if (!dialog.open) dialog.showModal();
      focusDefault();
      return true;
    },

    close() {
      dismiss();
    },

    /** @param {any} [snapshot] */
    render(snapshot) {
      if (snapshot) handleSnapshot(snapshot);
      else renderFromState();
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      try { unsubscribe(); } catch { /* already gone */ }
      if (dialog.open) dialog.close();
      dialog.remove();
    },
  };
}

/** @typedef {'combine'|'use_account'} DialogActionLike */
