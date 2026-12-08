/* ---------- boot ---------- */

/* Compose's single module entry point. Importing request.js registers the
   composer, parse, retry, and sample listeners; the named imports below cover
   everything else this entry uses. */

import {
  el, COPY, state, setMode, setView, updateCount, announce,
} from '../nutriparse.js';
import { Config } from '../config-module.js';
import { mountKeySettings, setAccount } from '../openrouter-key.js';
import { sendJson } from '../auth/request.js';
import { createAuthSession } from '../auth/session.js';
import { createFirebaseClient } from '../auth/firebase-client.js';
import { createAuthDialog } from '../auth/dialog.js';
import {
  ensureJournalId, setJournalId, resetJournalId,
} from '../journal-store.js';
import { showSample } from './samples.js';
import {
  applyJournalDocument, journalEntryCount, loadJournal, migrateLegacyJournal, renderJournal,
} from './journal.js';
import { loadComposeJournal, mountComposeAuth } from './auth.js';
import { repaintStepsOverflow } from './recipes.js';
import './request.js';

el.resultTitle.tabIndex = -1;
el.cookTitle.tabIndex = -1;

// Card widths change with the grid, which changes how far the step lists
// scroll, so recheck the overflow fade whenever the layout reflows.
let stepsReflowFrame = 0;
window.addEventListener('resize', () => {
  if (stepsReflowFrame) return;
  stepsReflowFrame = requestAnimationFrame(() => {
    stepsReflowFrame = 0;
    repaintStepsOverflow();
  });
});

/* ---------- optional accounts ---------- */

const AUTH_CONFIG_TIMEOUT_MS = 5000;

function authStorage() {
  try { return localStorage; } catch { return null; }
}

/* Every request the account session makes (sync preview/resolution and its
   account journal read) is meaningless without a Bearer token. sendJson lets a
   token-provider *result* of null degrade to an anonymous request; for an
   account read that would return the DEVICE journal and the session could
   publish it as a successfully synced account document ("Synced" on device
   data). Requiring the header here makes such a read fail, so the session
   surfaces `unavailable` and the entry shows "Sync unavailable" instead. */
/** @param {any} options */
function sessionRequest(options) {
  return sendJson({
    ...options,
    fetchImpl: (path, init) => {
      const headers = /** @type {any} */ (init.headers || {});
      if (!headers.Authorization) throw new Error('Account session token is unavailable.');
      return fetch(path, init);
    },
  });
}

async function fetchAuthConfig() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AUTH_CONFIG_TIMEOUT_MS);
  try {
    const response = await fetch('/api/auth/config', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null; // auth disabled or unavailable: anonymous startup continues
  } finally {
    clearTimeout(timer);
  }
}

/* Build the session but do not start it: loadComposeJournal owns the ordering
   so auth resolution (and any device migration) finishes before the read. */
async function startAuth() {
  const config = await fetchAuthConfig();
  const enabled = Boolean(config && config.enabled === true);
  const firebase = enabled ? createFirebaseClient({
    apiKey: config.apiKey,
    authDomain: config.authDomain,
    projectId: config.projectId,
    appId: config.appId,
  }) : null;

  return createAuthSession({
    firebase,
    getDeviceId: ensureJournalId,
    setDeviceId: setJournalId,
    resetDeviceId: resetJournalId,
    request: sessionRequest,
    storage: authStorage(),
    migrateDevice: () => migrateLegacyJournal(),
  });
}

/* Apply an account document, or reread the active journal for null (sign-out,
   cancel, conflict, or a failed account read). The device reread uses the
   token provider the session just cleared or kept, so it can never label the
   device journal as the account journal. */
/** @param {any|null} document */
async function onAuthDocument(document) {
  if (document) {
    applyJournalDocument(document);
    return;
  }
  await loadJournal({ migrate: false });
}

/** @param {any} _error */
function onAuthError(_error) {
  announce('Account sync is unavailable. Your device journal is still here.');
}

async function boot() {
  const params = new URLSearchParams(location.search);
  const initialMode = params.get('sample') === 'cook'
    ? 'cook'
    : (COPY[params.get('mode')] ? params.get('mode') : 'estimate');
  setMode(initialMode);
  if (params.has('sample')) {
    showSample(params.get('sample') === 'cook' ? 'cook' : 'estimate');
  }
  const requestedView = params.get('view');
  setView(requestedView === 'journal' || requestedView === 'settings' ? requestedView : 'compose');
  updateCount();

  // The journal does not depend on the model settings, so it renders at once;
  // the request timeouts arrive a moment later from the server.
  state.configReady = Config.load().then((config) => {
    state.config = config;
    if (config.source === 'fallback') {
      el.configNoticeMsg.textContent = Config.describeFallback(config);
      el.configNotice.hidden = false;
    }
    mountKeySettings(el.keySlot, {
      provider: config.provider,
      keyRequired: config.keyRequired,
      freeTries: config.freeTries,
      modelDefault: config.model,
      open: () => setView('settings'),
    });
  });

  const session = await startAuth();
  /* The key module follows the account: an account key lives on the server,
     so it only reads the account state the session publishes. */
  const applyKeyAccount = (snap) => setAccount(snap.status, snap.user ? snap.user.uid : null);
  session.onChange(applyKeyAccount);
  applyKeyAccount(session.snapshot());
  const loaded = await loadComposeJournal({
    session, loadJournal, applyDocument: applyJournalDocument,
  });
  // An enabled session's migrateDevice hook has already moved legacy rows. A
  // disabled session has no Firebase lifecycle, so Compose performs the same
  // one-shot migration here; neither path runs it twice.
  if (session.snapshot().status === 'disabled') {
    await migrateLegacyJournal(loaded);
  }

  const dialog = createAuthDialog(session, { getDeviceEntries: journalEntryCount });
  const mount = mountComposeAuth({
    session,
    dialog,
    onDocument: onAuthDocument,
    onRender: renderJournal,
    onError: onAuthError,
  });
  mount.render(session.snapshot()); // paint only; never auto-opens the dialog

  renderJournal();
  await state.configReady;
}

boot();
