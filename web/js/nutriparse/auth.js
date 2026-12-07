/* Compose's optional-account wiring.

   This module owns only the top-bar account entry and the shared-journal
   startup order. It never reads or writes the journal itself: `onDocument`
   applies an account document (or rereads the device journal for null), and
   `onRender` repaints with Compose's existing renderer. All account/profile
   text is written with textContent, never HTML. No startup path opens the
   dialog; the only open call is inside the trigger's click handler.

   Importing this module does not touch the DOM: `globalThis.document` is read
   only when mountComposeAuth is called. `loadComposeJournal` is pure and takes
   the journal loader and document applier as injected dependencies so Node can
   test the order. */

import { accountViewModel } from '../auth/page-state.js';

/**
 * Resolve the session (including any device migration it performs) before the
 * active journal read. An authenticated session already read (and owns) its
 * account document during resolution, so applying that document directly avoids
 * a redundant second GET whose failure could paint a journal error under a top
 * bar that still says "Synced". Every other status still reads the active
 * journal with `migrate: false` (an enabled session already moved legacy rows).
 *
 * @param {{session: any, loadJournal: (options?: any) => Promise<any>,
 *   applyDocument?: (document: any) => any}} deps
 * @returns {Promise<any>}
 */
export async function loadComposeJournal({ session, loadJournal, applyDocument }) {
  await session.start(); // strictly before any journal load or document apply
  const snap = typeof session.snapshot === 'function' ? session.snapshot() : null;
  if (snap && snap.status === 'authenticated' && snap.document) {
    // Same path used on every later authenticated snapshot (onDocument ->
    // applyJournalDocument); no second server read can fail here.
    if (typeof applyDocument === 'function') return applyDocument(snap.document);
    return snap.document;
  }
  return loadJournal({ migrate: false });
}

/**
 * @param {{session: any, dialog: any,
 *   onDocument: (document: any|null) => any,
 *   onRender: () => void,
 *   onError: (error: any) => void}} deps
 * @returns {{render: (snapshot?: any) => void, destroy: () => void}}
 */
export function mountComposeAuth({ session, dialog, onDocument, onRender, onError }) {
  const doc = globalThis.document;
  const noop = () => {};
  const emitDocument = typeof onDocument === 'function' ? onDocument : noop;
  const emitRender = typeof onRender === 'function' ? onRender : noop;
  const emitError = typeof onError === 'function' ? onError : noop;

  const slot = doc.getElementById('authSlot');

  /** @param {string} tag @param {string} [className] @returns {any} */
  function make(tag, className) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  const trigger = make('button', 'auth-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const avatar = make('span', 'auth-avatar');
  const label = make('span', 'auth-trigger__label');
  trigger.appendChild(avatar);
  trigger.appendChild(label);

  const menu = make('div', 'auth-menu');
  const menuName = make('p', 'auth-menu__name');
  const menuEmail = make('p', 'auth-menu__email');
  const stateRow = make('div', 'auth-menu__state');
  const stateLabel = make('span', 'auth-status');
  const signOut = make('button', 'text-btn auth-menu__signout');
  signOut.type = 'button';
  signOut.textContent = 'Sign out';
  stateRow.appendChild(stateLabel);
  menu.appendChild(menuName);
  menu.appendChild(menuEmail);
  menu.appendChild(stateRow);
  menu.appendChild(signOut);
  menu.hidden = true;

  if (slot) slot.replaceChildren(trigger, menu);

  let destroyed = false;
  let menuOpen = false;

  function closeMenu() {
    menuOpen = false;
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
  }

  /** A click anywhere outside the account entry closes the open menu. */
  function handleOutsideClick(event) {
    if (!menuOpen) return;
    if (slot && event.target && slot.contains(event.target)) return;
    closeMenu();
  }
  doc.addEventListener('click', handleOutsideClick);

  /** @param {any} snap */
  function paint(snap) {
    const view = accountViewModel(snap);

    if (slot) slot.hidden = !view.visible;
    // Approved labels: none when disabled; Sign in; Signing in…; Finish
    // sign-in; Sync unavailable. Signed in, the entry collapses to the
    // initials bubble alone; the account menu carries the sync state.
    label.hidden = view.menuAvailable;
    label.textContent = view.menuAvailable ? '' : (view.label || '');
    avatar.hidden = !view.menuAvailable;
    avatar.textContent = view.menuAvailable ? view.initial : '';
    trigger.className = 'auth-trigger'
      + (view.menuAvailable ? ' auth-trigger--account' : '')
      + (view.action === 'signin' ? ' auth-trigger--signin' : '')
      + (view.action === 'retry' ? ' auth-trigger--unavailable' : '');
    trigger.setAttribute('aria-label', view.menuAvailable
      ? `Account: ${view.name}` : (view.label || 'Sign in'));

    // Profile text is textContent, so a display name/email can never become markup.
    menuName.textContent = view.name;
    menuEmail.textContent = view.email;
    stateLabel.textContent = view.synced ? 'Synced' : (view.label || '');
    stateLabel.className = 'auth-status'
      + (view.synced ? ' auth-status--synced' : '')
      + (view.action === 'retry' ? ' auth-status--unavailable' : '');

    if (!view.visible || !view.menuAvailable) closeMenu();
  }

  /** @param {any|null} document */
  function applyDocument(document) {
    let result;
    try {
      result = emitDocument(document);
    } catch (error) {
      emitError(error);
      return;
    }
    // The real onDocument is async (it rereads the device journal); render only
    // after that read settles so the repaint never shows stale data.
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).then(() => emitRender(), (error) => emitError(error));
    } else {
      emitRender();
    }
  }

  /** @param {any} snap */
  function handleSnapshot(snap) {
    if (destroyed || !snap) return;
    paint(snap);
    if (snap.status === 'authenticated' && snap.document) {
      closeMenu();
      applyDocument(snap.document);
    } else if (snap.status === 'unavailable') {
      // A failed account read must surface, not quietly look synced.
      emitError(new Error('Account sync is unavailable.'));
      applyDocument(null);
    } else if (snap.status === 'anonymous' || snap.status === 'disabled'
      || snap.status === 'conflict') {
      applyDocument(null);
    }
    // 'resolving' is transient: keep the current journal on screen.
  }

  trigger.addEventListener('click', () => {
    if (destroyed) return;
    const snap = session.snapshot();
    const view = accountViewModel(snap);
    if (view.action === 'menu') {
      menuOpen = !menuOpen;
      menu.hidden = !menuOpen;
      trigger.setAttribute('aria-expanded', String(menuOpen));
      return;
    }
    if (view.action === 'none') return;
    dialog.open({ invoker: trigger, snapshot: snap });
  });

  signOut.addEventListener('click', () => {
    if (destroyed) return;
    closeMenu();
    try {
      Promise.resolve(session.signOut()).catch((error) => emitError(error));
    } catch (error) {
      emitError(error);
    }
  });

  const unsubscribe = typeof session.onChange === 'function'
    ? session.onChange(handleSnapshot) : noop;

  return {
    /** @param {any} [snapshot] */
    render(snapshot) {
      if (destroyed) return;
      paint(snapshot || session.snapshot());
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      closeMenu();
      doc.removeEventListener('click', handleOutsideClick);
      try { unsubscribe(); } catch { /* already gone */ }
      if (slot) slot.replaceChildren();
    },
  };
}
