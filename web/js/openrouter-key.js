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
const KEY_SAVED_ACCOUNT = 'Key saved to your account.';
const KEY_SAVED_TAB = 'Key saved in this tab.';
const UNREADABLE = 'Your saved key could not be read. Replace it.';
const KEY_FAILED = 'That key didn’t work. Check it and try again.';
const MODELS_FAILED = 'Could not load your models. Try again.';
const PROBE_FAILED = 'Could not check your saved key. Try again.';
const MODEL_REFRESH = 'Refresh list';
const MODEL_LOADING = 'Loading models…';
const MODEL_NOT_LOADED = 'No models loaded yet.';
const MODEL_CHANGE = 'Change model';
const MODEL_USE = 'Use it';
const MODEL_OPTIMAL = 'Optimal for this app';
const MODEL_OPTIMAL_WHY =
  'Chosen for this app: turns a short meal description into portioned rows with steady numbers. Free to use.';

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
/** @type {HTMLElement | null} */ let modelCardName = null;
/** @type {HTMLElement | null} */ let modelCardId = null;
/** @type {HTMLElement | null} */ let modelBadge = null;
/** @type {HTMLElement | null} */ let modelWhy = null;
/** @type {HTMLButtonElement | null} */ let modelOpen = null;
/** @type {HTMLElement | null} */ let modelSheet = null;
/** @type {HTMLInputElement | null} */ let modelSearch = null;
/** @type {HTMLElement | null} */ let modelList = null;
/** @type {HTMLButtonElement | null} */ let modelRefresh = null;
/** @type {boolean} */ let modelsLoading = false;
/** @type {boolean} */ let sheetOpen = false;
/** @type {string} */ let modelQuery = '';
/** @type {ReturnType<typeof setTimeout> | null} */ let toastTimer = null;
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

/** Show a short confirmation at the bottom-left, where the journal puts its
 * own toasts. It leaves on its own and never blocks the panel. */
function showToast(message) {
  if (!panel) return;
  /** @type {HTMLElement | null} */
  let node = /** @type {HTMLElement | null} */ (panel.querySelector('.npkey-toast'));
  if (!node) {
    node = document.createElement('div');
    node.className = 'npkey-toast';
    node.setAttribute('role', 'status');
    panel.append(node);
  }
  node.textContent = message;
  /* The unit test mounts a stub panel with no classList; skip the animation. */
  if (!node.classList) return;
  node.classList.remove('is-shown');
  void node.offsetWidth;
  node.classList.add('is-shown');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node?.classList.remove('is-shown'), 2500);
}

/** The display name for a model id, or the id itself while the list is absent.
 * @param {string} id @returns {string} */
function nameOf(id) {
  const entry = models.find((model) => model.id === id);
  return entry && entry.name ? entry.name : id;
}

/** One row of the model sheet.
 * @param {{id: string, name: string, free?: boolean}} entry
 * @param {string} current @returns {HTMLButtonElement} */
function modelItem(entry, current) {
  const on = entry.id === current;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'npkey-model-item' + (on ? ' is-on' : '');
  button.setAttribute('role', 'option');
  button.setAttribute('aria-selected', String(on));
  button.addEventListener('click', () => {
    void chooseModel(entry.id);
  });

  const price = entry.free ? 'Free' : 'Paid';
  const name = document.createElement('span');
  name.className = 'npkey-model-item__name';
  name.textContent = entry.name || entry.id;
  const meta = document.createElement('span');
  meta.className = 'npkey-model-item__meta';
  meta.textContent =
    entry.id === modelDefault ? `${price} · ${MODEL_OPTIMAL.toLowerCase()}` : price;
  const tick = document.createElement('span');
  tick.className = 'npkey-model-item__tick';
  tick.setAttribute('aria-hidden', 'true');
  tick.textContent = on ? '✓' : '';
  button.append(name, meta, tick);
  return button;
}

/** One labelled group of the model sheet.
 * @param {string} label
 * @param {Array<{id: string, name: string, free?: boolean}>} list
 * @param {string} current @returns {HTMLElement} */
function modelGroup(label, list, current) {
  const group = document.createElement('div');
  group.className = 'npkey-model-group';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  const head = document.createElement('div');
  head.className = 'npkey-model-group__label';
  head.setAttribute('aria-hidden', 'true');
  head.textContent = label;
  group.append(head);
  for (const entry of list) group.append(modelItem(entry, current));
  return group;
}

/* The picker shows the chosen model as a card. The list opens in a sheet, and
   the deployment's default model carries the "optimal" mark. */
function paintModels() {
  if (!modelBlock) return;
  const saved = hasKey();
  modelBlock.hidden = !saved;
  if (!saved) {
    if (modelSheet) modelSheet.hidden = true;
    return;
  }

  const current = getModel();
  const optimal = Boolean(modelDefault) && current === modelDefault;
  const recommendable =
    Boolean(modelDefault) && models.some((entry) => entry.id === modelDefault);
  if (modelCardName) modelCardName.textContent = current ? nameOf(current) : 'No model chosen';
  if (modelCardId) modelCardId.textContent = current;
  if (modelBadge) modelBadge.hidden = !optimal;
  if (modelWhy) {
    modelWhy.replaceChildren();
    if (optimal) {
      modelWhy.textContent = MODEL_OPTIMAL_WHY;
    } else if (recommendable) {
      const strong = document.createElement('strong');
      strong.textContent = nameOf(modelDefault);
      modelWhy.append(strong, ` is ${MODEL_OPTIMAL.toLowerCase()}. `);
      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'npkey-model-use';
      use.textContent = MODEL_USE;
      use.addEventListener('click', () => {
        void chooseModel(modelDefault);
      });
      modelWhy.append(use);
    }
  }

  const matches = filterModels(models, modelQuery);
  const recommended = modelDefault
    ? matches.filter((entry) => entry.id === modelDefault)
    : [];
  const free = matches.filter((entry) => entry.free && entry.id !== modelDefault);
  const paid = matches.filter((entry) => !entry.free);
  if (modelList) {
    if (models.length === 0) {
      const hint = document.createElement('p');
      hint.className = 'npkey-hint npkey-model-empty';
      hint.textContent = modelsLoading ? MODEL_LOADING : MODEL_NOT_LOADED;
      modelList.replaceChildren(hint);
    } else if (matches.length === 0) {
      const hint = document.createElement('p');
      hint.className = 'npkey-hint npkey-model-empty';
      hint.textContent = `No model matches "${trimmed(modelQuery)}"`;
      modelList.replaceChildren(hint);
    } else {
      /** @type {HTMLElement[]} */
      const nodes = [];
      if (recommended.length) nodes.push(modelGroup('Recommended', recommended, current));
      if (free.length) nodes.push(modelGroup('Free', free, current));
      if (paid.length) nodes.push(modelGroup('Paid', paid, current));
      modelList.replaceChildren(...nodes);
    }
  }
  if (modelSheet) modelSheet.hidden = !sheetOpen;
  if (modelSearch) modelSearch.disabled = busy || modelsLoading;
  if (modelRefresh) modelRefresh.disabled = busy || modelsLoading;
  if (modelOpen) modelOpen.disabled = busy;
}

function openModelSheet() {
  if (!hasKey() || busy) return;
  modelQuery = '';
  sheetOpen = true;
  paintModels();
  if (modelSearch) {
    modelSearch.value = '';
    modelSearch.focus();
  }
}

function closeModelSheet() {
  sheetOpen = false;
  paintModels();
  modelOpen?.focus();
}

/** Pick a model from the sheet and save it, then close the sheet.
 * @param {string} id */
async function chooseModel(id) {
  sheetOpen = false;
  modelQuery = '';
  await saveModel(id);
  paintModels();
  modelOpen?.focus();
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
  /* A saved key is already reported by the hint line and the picker. The old
     permanent success note pushed the card down for no new information. */
  setNote('');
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
  sheetOpen = false;
  modelQuery = '';
  paint();
  try {
    if (accountMode()) await saveAccountKey(text);
    else await saveTabKey(text);
    showToast(accountMode() ? KEY_SAVED_ACCOUNT : KEY_SAVED_TAB);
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
  sheetOpen = false;
  modelQuery = '';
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
        <div class="npkey-field"><span>Model</span></div>
        <div class="npkey-model-card">
          <strong class="npkey-model-name"></strong>
          <code class="npkey-model-id"></code>
          <button type="button" class="npkey-model-open">${MODEL_CHANGE}</button>
        </div>
        <div class="npkey-model-opt">
          <span class="npkey-model-badge" hidden>${MODEL_OPTIMAL}</span>
          <p class="npkey-model-why"></p>
        </div>
        <div class="npkey-sheet" hidden>
          <div class="npkey-sheet__backdrop" aria-hidden="true"></div>
          <div class="npkey-sheet__panel" role="dialog" aria-modal="true" aria-labelledby="npkeySheetTitle">
            <div class="npkey-sheet__head">
              <strong id="npkeySheetTitle">Choose a model</strong>
              <button type="button" class="npkey-sheet__close">Close</button>
            </div>
            <input type="search" class="npkey-model-search" placeholder="Search models" autocomplete="off" />
            <div class="npkey-model-list" role="listbox" aria-label="Models"></div>
            <div class="npkey-sheet__foot">
              <span class="npkey-hint">Free models first.</span>
              <button type="button" class="npkey-model-refresh">${MODEL_REFRESH}</button>
            </div>
          </div>
        </div>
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
  modelCardName = /** @type {HTMLElement} */ (panel.querySelector('.npkey-model-name'));
  modelCardId = /** @type {HTMLElement} */ (panel.querySelector('.npkey-model-id'));
  modelBadge = /** @type {HTMLElement} */ (panel.querySelector('.npkey-model-badge'));
  modelWhy = /** @type {HTMLElement} */ (panel.querySelector('.npkey-model-why'));
  modelOpen = /** @type {HTMLButtonElement} */ (panel.querySelector('.npkey-model-open'));
  modelSheet = /** @type {HTMLElement} */ (panel.querySelector('.npkey-sheet'));
  modelSearch = /** @type {HTMLInputElement} */ (panel.querySelector('.npkey-model-search'));
  modelList = /** @type {HTMLElement} */ (panel.querySelector('.npkey-model-list'));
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
  modelOpen?.addEventListener('click', openModelSheet);
  modelSearch?.addEventListener('input', () => {
    modelQuery = modelSearch ? modelSearch.value : '';
    paintModels();
  });
  panel.querySelector('.npkey-sheet__close')?.addEventListener('click', closeModelSheet);
  panel.querySelector('.npkey-sheet__backdrop')?.addEventListener('click', closeModelSheet);
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sheetOpen) {
      event.preventDefault();
      closeModelSheet();
    }
  });
  modelRefresh?.addEventListener('click', () => {
    void refreshModels();
  });
  paint();
  void noteKeyPanelOpen();
}
