/* Bring-your-own OpenRouter key.
   One control shared by Compose and the Food Journal: a Key tab on each page.
   A signed-in account keeps its key on the server, so it follows the user to
   every device; otherwise the key lives in this tab's sessionStorage and is
   gone when the tab closes. The key text travels only on the AI calls (see
   aiHeaders); the model id travels as X-OpenRouter-Model. The server never
   reports or logs the key value.

   Pages mount it once their /api/config arrives, in parallel with the auth
   snapshot. The account probe changes state and network only, never the DOM, so
   it may run before mount; paint() is the only DOM writer. A key failure
   switches to the Key tab with the reason, so the page never grows a second key
   dialog. */

import { sendAuthJson } from './journal-store.js';
import {
  filterModels,
  needsOwnKey,
  pickDefaultModel,
  rankModels,
  shouldSendTabKey,
} from './openrouter-models.js';

const STORAGE_KEY = 'np_openrouter_key';
const STORAGE_MODEL_KEY = 'np_openrouter_model';
const HEADER = 'X-OpenRouter-Key';
const MODEL_HEADER = 'X-OpenRouter-Model';
const KEY_PATH = '/api/keys/openrouter';
const MODELS_PATH = '/api/keys/openrouter/models';
/* shortcut: sessionStorage is per tab but survives a browser session restore,
   so a restored tab can keep the key. Use memory-only storage if that matters. */
const PLACEHOLDER_EMPTY = 'sk-or-v1-…';
const PLACEHOLDER_SAVED = 'Paste a new key to replace the saved one';
const CHECKING = 'Checking key…';
const ACCOUNT_NOTE = 'Saved to your account. Use it on any device.';
const TAB_NOTE = 'Saved in this tab only. It clears when you close the tab.';
const UNREADABLE = 'Your saved key could not be read. Replace it.';
const KEY_FAILED = 'That key didn’t work. Check it and try again.';
const MODELS_FAILED = 'Could not load your models. Try again.';
const PROBE_FAILED = 'Could not check your saved key. Try again.';
const MODEL_REFRESH = 'Refresh list';
const MODEL_LOADING = 'Loading models…';
const MODEL_NOT_LOADED = 'No models loaded yet.';

const trimmed = (value) => String(value || '').trim();

/** The model this tab saved, if storage is available. @returns {string} */
function readTabModel() {
  try {
    return trimmed(sessionStorage.getItem(STORAGE_MODEL_KEY));
  } catch {
    return '';
  }
}

/** @type {string} */ let tabKey = '';
/** @type {string} */ let tabModel = readTabModel();
/** @type {string} */ let provider = '';
/** @type {boolean} */ let keyRequired = false;
/** @type {boolean} */ let localProvider = false;
/** @type {boolean} */ let mounted = false;
/** @type {number} */ let freeTries = 0;
/** @type {number | null} */ let triesLeft = null;
/** @type {string} */ let modelDefault = '';
/** @type {string} */ let accountStatus = '';
/** @type {string} */ let accountUid = '';
/** @type {boolean} */ let accountPresent = false;
/** @type {string} */ let accountHint = '';
/** @type {boolean} */ let accountUnreadable = false;
/** @type {string} */ let accountModel = '';
/** @type {Array<{id: string, name: string, free?: boolean}>} */ let models = [];
/** @type {string} */ let model = tabModel;
/** @type {Promise<void> | null} */ let probePromise = null;
/** @type {(() => void) | null} */ let resolveProbe = null;
/** @type {boolean} */ let busy = false;
/** @type {HTMLElement | null} */ let panel = null;
/** @type {HTMLInputElement | null} */ let input = null;
/** @type {HTMLButtonElement | null} */ let forget = null;
/** @type {HTMLButtonElement | null} */ let save = null;
/** @type {HTMLButtonElement | null} */ let adopt = null;
/** @type {HTMLElement | null} */ let note = null;
/** @type {HTMLElement | null} */ let keyHint = null;
/** @type {HTMLElement | null} */ let tries = null;
/** @type {HTMLElement | null} */ let modelBlock = null;
/** @type {HTMLInputElement | null} */ let modelSearch = null;
/** @type {HTMLSelectElement | null} */ let modelSelect = null;
/** @type {HTMLElement | null} */ let modelHint = null;
/** @type {HTMLButtonElement | null} */ let modelRefresh = null;
/** @type {boolean} */ let modelsLoading = false;
/** @type {() => void} */ let reveal = () => {};
/** @type {string} */ let problem = '';

/** Account mode is on only while the auth snapshot says a user is signed in. */
function accountMode() {
  return accountStatus === 'authenticated' && Boolean(accountUid);
}

/** The key this tab holds, if any. Account keys never pass through here.
 * @returns {string} */
export function getKey() {
  try {
    return trimmed(sessionStorage.getItem(STORAGE_KEY)) || tabKey;
  } catch {
    /* Storage can be switched off; the in-memory copy still works this tab. */
    return tabKey;
  }
}

/** A saved account key only counts when the server can read it back. */
function accountKeyUsable() {
  return accountPresent && !accountUnreadable;
}

/** True when either a usable account key or this tab's key can serve a call. */
export function hasKey() {
  return accountKeyUsable() || Boolean(getKey());
}

/** True when the deployment has no key and neither the account nor this tab
 * has supplied a usable one. */
export function needsKey() {
  return needsOwnKey({
    provider,
    keyRequired,
    signedIn: accountStatus === 'authenticated',
    accountHasKey: accountKeyUsable(),
    tabKey: Boolean(getKey()),
  });
}

/** The model the next AI call will run. @returns {string} */
export function getModel() {
  return accountMode() && accountKeyUsable() ? accountModel : tabModel;
}

/** Headers to merge into /api/parse and /api/leftover-alchemist only.
    The journal id is added by the request boundary. In account mode the
    account key stays on the server, so only the model id is sent. An account
    key the server cannot read back does not count, so the tab key is used. */
export function aiHeaders() {
  if (accountMode() && accountKeyUsable()) {
    return accountModel ? { [MODEL_HEADER]: accountModel } : {};
  }
  /** @type {Record<string, string>} */
  const headers = {};
  if (shouldSendTabKey({ signedIn: accountMode(), accountHasKey: accountKeyUsable() })) {
    const key = getKey();
    if (key) headers[HEADER] = key;
  }
  if (tabModel) headers[MODEL_HEADER] = tabModel;
  return headers;
}

/** Settle when the account probe (if any) has finished. @returns {Promise<void>} */
export function whenKeyReady() {
  return probePromise || Promise.resolve();
}

/** @param {string} value */
function storeKey(value) {
  tabKey = value;
  try {
    if (value) sessionStorage.setItem(STORAGE_KEY, value);
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // The memory copy above lasts for this tab, which is all the key promises.
  }
}

/** @param {string} value */
function storeTabModel(value) {
  tabModel = trimmed(value);
  try {
    if (tabModel) sessionStorage.setItem(STORAGE_MODEL_KEY, tabModel);
    else sessionStorage.removeItem(STORAGE_MODEL_KEY);
  } catch {
    // The memory copy above lasts for this tab, which is all the model promises.
  }
}

function clearAccountState() {
  accountPresent = false;
  accountHint = '';
  accountUnreadable = false;
  accountModel = '';
}

/** @param {unknown} error @param {string} fallback */
function messageOf(error, fallback) {
  const text = trimmed(error && /** @type {{message?: string}} */ (error).message);
  return text || fallback;
}

/** @param {any} payload */
function listOf(payload) {
  const list = payload && Array.isArray(payload.models) ? payload.models : [];
  return rankModels(
    list.filter((entry) => entry && typeof entry.id === 'string' && entry.id),
  );
}

/** @param {any} payload */
function applyStatus(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  accountPresent = body.present === true;
  accountHint = accountPresent ? trimmed(body.hint) : '';
  accountModel = accountPresent ? trimmed(body.model) : '';
  accountUnreadable = accountPresent && body.unreadable === true;
}

/** Replace any pending probe with a fresh one. */
function startProbe() {
  settleProbe();
  /** @type {() => void} */
  let done = () => {};
  probePromise = new Promise((resolve) => {
    done = resolve;
  });
  resolveProbe = done;
  probeAccount(done, accountUid);
}

function settleProbe() {
  const done = resolveProbe;
  resolveProbe = null;
  probePromise = null;
  if (done) {
    /* A probe that is being replaced no longer owns the busy label. */
    busy = false;
    done();
  }
}

/** @param {() => void} done @param {boolean} ownsBusy */
function finishProbe(done, ownsBusy) {
  if (resolveProbe === done) {
    resolveProbe = null;
    probePromise = null;
    if (ownsBusy) busy = false;
  }
  done();
}

/** Read the account key's public status, then its model list.
 * @param {() => void} done @param {string} startedUid */
async function probeAccount(done, startedUid) {
  if (localProvider || !accountMode() || accountUid !== startedUid) {
    finishProbe(done, false);
    return;
  }
  busy = true;
  paint();
  try {
    const payload = await sendAuthJson({
      method: 'GET',
      path: KEY_PATH,
      retryOn401: false,
    });
    if (localProvider || !accountMode() || accountUid !== startedUid) return;
    applyStatus(payload);
    if (accountPresent) {
      model = accountModel;
      try {
        await loadModels();
      } catch (error) {
        problem = messageOf(error, MODELS_FAILED);
      }
    } else {
      models = [];
      model = tabModel;
    }
  } catch (error) {
    if (!accountMode() || accountUid !== startedUid) return;
    clearAccountState();
    models = [];
    model = tabModel;
    problem = messageOf(error, PROBE_FAILED);
  } finally {
    finishProbe(done, true);
    paint();
  }
}

/** Fetch and rank the model list for the key in force. */
async function loadModels() {
  if (accountMode() && accountKeyUsable()) {
    models = listOf(await sendAuthJson({
      method: 'GET',
      path: MODELS_PATH,
      retryOn401: false,
    }));
    return;
  }
  const key = getKey();
  if (!key) {
    models = [];
    return;
  }
  models = listOf(await sendAuthJson({
    method: 'GET',
    path: MODELS_PATH,
    headers: { [HEADER]: key },
    retryOn401: false,
  }));
}

/** @param {string} text @param {''|'ok'|'bad'} [tone] */
function setNote(text, tone = '') {
  if (!note) return;
  note.textContent = text;
  note.className = 'npkey-note' + (text && tone ? ` is-${tone}` : '');
  note.hidden = !text;
}

/** One optgroup of the model picker. @param {string} label
 * @param {Array<{id: string, name: string, free?: boolean}>} list
 * @param {string} current @returns {HTMLOptGroupElement} */
function modelGroup(label, list, current) {
  const group = document.createElement('optgroup');
  group.label = label;
  for (const entry of list) {
    const option = document.createElement('option');
    option.value = entry.id;
    option.textContent = entry.name || entry.id;
    option.selected = entry.id === current;
    group.append(option);
  }
  return group;
}

/* The picker follows the key in force: hidden without one, and always filtered
   by the search box. The selected option is the model the next call will use. */
function paintModels() {
  if (!modelBlock) return;
  const saved = hasKey();
  modelBlock.hidden = !saved;
  if (!saved) return;

  const query = modelSearch ? modelSearch.value : '';
  const matches = filterModels(models, query);
  const current = getModel();
  const free = matches.filter((entry) => entry.free);
  const paid = matches.filter((entry) => !entry.free);
  if (modelSelect) {
    modelSelect.replaceChildren(
      modelGroup('Free', free, current),
      modelGroup('Paid', paid, current),
    );
    /* No current option in the filtered list means no option may look chosen,
       or the browser shows the first match and a click on it fires no change. */
    if (!matches.some((entry) => entry.id === current)) {
      modelSelect.selectedIndex = -1;
    }
    modelSelect.disabled = busy || modelsLoading;
  }
  if (modelSearch) modelSearch.disabled = busy || modelsLoading;
  if (modelRefresh) modelRefresh.disabled = busy || modelsLoading;
  if (!modelHint) return;
  if (models.length === 0) {
    modelHint.textContent = modelsLoading ? MODEL_LOADING : MODEL_NOT_LOADED;
  } else if (matches.length === 0) {
    modelHint.textContent = `No model matches "${trimmed(query)}"`;
  } else {
    modelHint.textContent = `${matches.length} models · free ones first`;
  }
}

function paint() {
  if (!mounted) return;
  const accountKey = accountMode() && accountPresent;
  const saved = hasKey();
  if (input) input.placeholder = saved ? PLACEHOLDER_SAVED : PLACEHOLDER_EMPTY;
  if (forget) {
    forget.hidden = !saved;
    forget.disabled = busy;
  }
  if (save) {
    save.disabled = busy;
    save.textContent = busy ? CHECKING : saved ? 'Replace key' : 'Save key';
  }
  if (adopt) {
    adopt.hidden = !(accountMode() && !accountKeyUsable() && Boolean(getKey()));
    adopt.disabled = busy;
  }
  if (keyHint) {
    const text = accountKey && accountHint ? `Key ending ${accountHint}` : '';
    keyHint.textContent = text;
    keyHint.hidden = !text;
  }
  if (tries) {
    tries.hidden = saved || freeTries <= 0;
    tries.textContent =
      triesLeft === null
        ? `${freeTries} free AI tries included today.`
        : `${triesLeft} of ${freeTries} free AI tries left today.`;
  }
  paintModels();
  if (problem) {
    setNote(problem, 'bad');
    return;
  }
  if (accountUnreadable) {
    setNote(UNREADABLE, 'bad');
    return;
  }
  if (!saved) {
    setNote('');
    return;
  }
  setNote(accountKey ? ACCOUNT_NOTE : TAB_NOTE, 'ok');
}

/** Reload the model list for the key in force, with its own busy label. */
async function refreshModels() {
  if (!modelRefresh || modelsLoading || busy) return;
  modelsLoading = true;
  problem = '';
  modelRefresh.textContent = MODEL_LOADING;
  paint();
  try {
    await loadModels();
  } catch (error) {
    problem = messageOf(error, MODELS_FAILED);
  } finally {
    modelsLoading = false;
    modelRefresh.textContent = MODEL_REFRESH;
    paint();
  }
}

/** Load the model list when the Key tab opens with a key present. Repeated
    opens keep a loaded list, and a local deployment has no list to fetch. */
export async function noteKeyPanelOpen() {
  if (!mounted || localProvider || modelsLoading || busy) return;
  if (!hasKey() || models.length > 0) return;
  modelsLoading = true;
  paint();
  try {
    await loadModels();
  } catch (error) {
    problem = messageOf(error, MODELS_FAILED);
  } finally {
    modelsLoading = false;
    paint();
  }
}

/** Switch to the Key tab and focus the field. */
function openKeySettings() {
  if (!mounted) return;
  paint();
  reveal();
  input?.focus();
  void noteKeyPanelOpen();
}

/** Open the Key tab with the reason the last AI call was refused. */
export function showKeyProblem(message) {
  if (!mounted) return;
  problem = trimmed(message) || 'That key didn’t work.';
  openKeySettings();
}

/** Turn a 401 or 402 from either AI route into the shared key prompt. */
export function reportKeyFailure(status, message) {
  if (status === 401 || status === 402) showKeyProblem(message);
}

/** Update the count from an AI response's meta.free_tries_left. */
export function setFreeTriesLeft(left) {
  if (typeof left !== 'number' || !Number.isFinite(left)) return;
  triesLeft = Math.max(0, Math.trunc(left));
  paint();
}

/**
 * Follow the auth snapshot. Account mode starts only for `authenticated` with a
 * uid; `anonymous` and `disabled` leave it and clear the previous user's tab
 * values. `resolving`, `conflict`, and `unavailable` change nothing.
 * @param {string} status @param {string | null} uid
 */
export function setAccount(status, uid) {
  const next = trimmed(status);
  const nextUid = trimmed(uid);
  if (next === 'authenticated' && nextUid) {
    if (accountMode() && accountUid === nextUid) return;
    const changedUid = accountStatus === 'authenticated' && accountUid !== nextUid;
    accountStatus = 'authenticated';
    accountUid = nextUid;
    clearAccountState();
    if (changedUid) {
      /* A different account must not inherit the previous user's tab values. */
      storeKey('');
      storeTabModel('');
    }
    models = [];
    model = tabModel;
    problem = '';
    if (localProvider) settleProbe();
    else startProbe();
    paint();
    return;
  }
  if (next !== 'anonymous' && next !== 'disabled') return;

  const wasAuthenticated = accountStatus === 'authenticated';
  if (!wasAuthenticated && accountStatus === next) return;
  accountStatus = next;
  accountUid = '';
  clearAccountState();
  if (wasAuthenticated) {
    /* The next user of this tab must not inherit the key or its model. */
    storeKey('');
    storeTabModel('');
    models = [];
    model = '';
    problem = '';
  }
  paint();
}

/** @param {string} value @returns {Promise<boolean>} */
async function saveKey(value) {
  const text = trimmed(value);
  if (!text || busy) return false;
  busy = true;
  problem = '';
  paint();
  try {
    if (accountMode()) await saveAccountKey(text);
    else await saveTabKey(text);
    return true;
  } catch (error) {
    problem = messageOf(error, KEY_FAILED);
    return false;
  } finally {
    busy = false;
    paint();
  }
}

/** Check and save a key on the account, then drop the tab copy.
 * A full key save never sends the old model: the new key's catalogue may not
 * list it, and the server then picks saved-if-listed, default, free, or first.
 * @param {string} text */
async function saveAccountKey(text) {
  const payload = await sendAuthJson({
    method: 'PUT',
    path: KEY_PATH,
    body: { key: text, model: null },
    retryOn401: false,
  });
  applyStatus(payload);
  if (payload && Array.isArray(payload.models)) models = listOf(payload);
  storeKey('');
  storeTabModel('');
  model = accountModel || pickDefaultModel(models, modelDefault);
}

/** Check a tab key against the model list before storing it.
 * @param {string} text */
async function saveTabKey(text) {
  const payload = await sendAuthJson({
    method: 'GET',
    path: MODELS_PATH,
    headers: { [HEADER]: text },
    retryOn401: false,
  });
  models = listOf(payload);
  storeKey(text);
  storeTabModel(pickDefaultModel(models, modelDefault));
  model = tabModel;
}

/** Choose a model for the key in force, then repaint.
 * @param {string} id */
async function saveModel(id) {
  const next = trimmed(id);
  if (!next || busy) return;
  busy = true;
  problem = '';
  paint();
  try {
    if (accountMode() && accountKeyUsable()) {
      const payload = await sendAuthJson({
        method: 'PUT',
        path: KEY_PATH,
        body: { model: next },
        retryOn401: false,
      });
      applyStatus(payload);
      accountModel = trimmed(payload && payload.model) || next;
      model = accountModel;
    } else {
      storeTabModel(next);
      model = tabModel;
    }
  } catch (error) {
    problem = messageOf(error, KEY_FAILED);
  } finally {
    busy = false;
    paint();
  }
}

async function removeKey() {
  if (busy) return;
  busy = true;
  problem = '';
  paint();
  try {
    if (accountMode()) {
      applyStatus(await sendAuthJson({
        method: 'DELETE',
        path: KEY_PATH,
        retryOn401: false,
      }));
      /* A first sign-in keeps the tab key, so removing the account key must
         clear that copy too; otherwise it keeps serving AI calls. */
      storeKey('');
      storeTabModel('');
    } else {
      storeKey('');
      storeTabModel('');
    }
    models = [];
    model = '';
  } catch (error) {
    problem = messageOf(error, KEY_FAILED);
  } finally {
    busy = false;
    paint();
  }
}

/**
 * Render the key form into a page's Key section.
 * A local-provider deployment gets a short note instead of a form.
 * @param {Element | null} slot
 * @param {{provider?: string, keyRequired?: boolean, freeTries?: number,
 *   open?: () => void, modelDefault?: string}} [options]
 */
export function mountKeySettings(slot, options = {}) {
  if (!slot || mounted) return;
  mounted = true;
  provider = trimmed(options.provider);
  localProvider = provider === 'local';
  keyRequired = options.keyRequired === true;
  freeTries = Number(options.freeTries) || 0;
  modelDefault = trimmed(options.modelDefault);
  reveal = options.open || (() => {});

  panel = document.createElement('section');
  panel.className = 'npkey-settings';
  panel.innerHTML = localProvider
    ? `<p class="npkey-local"><strong>Local model.</strong> This deployment runs its
        own model, so Estimate and Create a meal need no key. Nothing here is sent to OpenRouter.</p>`
    : `<form class="npkey-form" novalidate>
      <label class="npkey-field"><span>OpenRouter key</span>
        <input type="password" spellcheck="false" autocomplete="off"
          placeholder="${PLACEHOLDER_EMPTY}" aria-describedby="npKeyNote" />
      </label>
      <p class="npkey-hint npkey-keyhint" hidden></p>
      <p class="npkey-hint">
        <a href="https://openrouter.ai/keys" target="_blank" rel="noopener">Get a free key on OpenRouter</a>.</p>
      <div class="npkey-model" hidden>
        <label class="npkey-field"><span>Model</span>
          <input type="search" class="npkey-model-search" placeholder="Search models" autocomplete="off" />
        </label>
        <select class="npkey-model-select" size="6" aria-label="OpenRouter model"></select>
        <p class="npkey-hint npkey-model-hint"></p>
        <button type="button" class="text-btn npkey-model-refresh">Refresh list</button>
      </div>
      <p class="npkey-note" id="npKeyNote" role="status" hidden></p>
      <div class="npkey-foot">
        <button type="submit" class="npkey-save">Save key</button>
        <button type="button" class="npkey-forget" hidden>Remove key</button>
        <button type="button" class="npkey-adopt" hidden>Save this tab's key to my account</button>
        <p class="npkey-hint npkey-tries" hidden></p>
      </div>
    </form>`;

  slot.replaceChildren(panel);
  if (localProvider) return;

  input = /** @type {HTMLInputElement} */ (panel.querySelector('input'));
  tries = /** @type {HTMLElement} */ (panel.querySelector('.npkey-tries'));
  note = /** @type {HTMLElement} */ (panel.querySelector('.npkey-note'));
  keyHint = /** @type {HTMLElement} */ (panel.querySelector('.npkey-keyhint'));
  forget = /** @type {HTMLButtonElement} */ (panel.querySelector('.npkey-forget'));
  save = /** @type {HTMLButtonElement} */ (panel.querySelector('.npkey-save'));
  adopt = /** @type {HTMLButtonElement} */ (panel.querySelector('.npkey-adopt'));
  modelBlock = /** @type {HTMLElement} */ (panel.querySelector('.npkey-model'));
  modelSearch = /** @type {HTMLInputElement} */ (panel.querySelector('.npkey-model-search'));
  modelSelect = /** @type {HTMLSelectElement} */ (panel.querySelector('.npkey-model-select'));
  modelHint = /** @type {HTMLElement} */ (panel.querySelector('.npkey-model-hint'));
  modelRefresh = /** @type {HTMLButtonElement} */ (panel.querySelector('.npkey-model-refresh'));

  panel.querySelector('form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = trimmed(input?.value);
    if (!value) {
      setNote('Paste your key first.', 'bad');
      input?.focus();
      return;
    }
    void saveKey(value).then((ok) => {
      if (ok && input) input.value = '';
    });
  });
  forget?.addEventListener('click', () => {
    void removeKey();
  });
  adopt?.addEventListener('click', () => {
    void saveKey(getKey());
  });
  const search = modelSearch;
  search?.addEventListener('input', () => paintModels());
  const select = modelSelect;
  select?.addEventListener('change', () => {
    void saveModel(select.value);
  });
  modelRefresh?.addEventListener('click', () => {
    void refreshModels();
  });
  paint();
  void noteKeyPanelOpen();
}
