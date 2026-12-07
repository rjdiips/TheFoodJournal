/* Food Journal masthead/account/History wiring for optional accounts.

   This module owns only the account entry in the masthead, its menu, and the
   History restore/delete policy. It never reads or writes the journal itself:
   it delegates through onDocument / onRender / onError. All account/profile
   text is written with textContent, never HTML. No startup path opens the
   dialog; the only open call is inside the trigger's click handler.

   Importing this module does not touch the DOM: `globalThis.document` is read
   only when mountFoodJournalAuth is called. */

import { accountViewModel, historyViewModel } from './auth/page-state.js';

/**
 * @param {{session: any, dialog: any,
 *   onDocument: (document: any|null) => any,
 *   onRender: () => void,
 *   onError: (error: any) => void}} deps
 * @returns {{render: (snapshot?: any) => void, destroy: () => void}}
 */
export function mountFoodJournalAuth({ session, dialog, onDocument, onRender, onError }) {
  const doc = globalThis.document;
  const noop = () => {};
  const emitDocument = typeof onDocument === 'function' ? onDocument : noop;
  const emitRender = typeof onRender === 'function' ? onRender : noop;
  const emitError = typeof onError === 'function' ? onError : noop;

  const slot = doc.getElementById('authSlot');
  const journalIdField = doc.getElementById('journalIdField');
  const restoreIdBtn = doc.getElementById('restoreIdBtn');
  const restoreNote = doc.getElementById('restoreNote');
  const accountNote = doc.getElementById('accountNote');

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
    const history = historyViewModel(snap);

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

    // History: hide only the device-ID restore input and action for a resolved
    // account. Entry and journal deletion stay available; this module never
    // hides the delete control, and the signed-out layout is unchanged.
    if (journalIdField) journalIdField.hidden = !history.restoreDeviceId;
    if (restoreIdBtn) restoreIdBtn.hidden = !history.restoreDeviceId;
    if (restoreNote) restoreNote.hidden = history.accountBacked;
    if (accountNote) {
      accountNote.hidden = !history.accountBacked;
      accountNote.textContent = history.note || '';
    }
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
