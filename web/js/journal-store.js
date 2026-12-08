/* NutriParse — the browser side of the journal store.
   Both the Compose page and the Food Journal read this journal, so neither of
   them keeps its own copy. Each browser holds its own journal id; every call
   here sends it and returns the whole document the server just saved.

   Both pages import the named exports below. journal-client.js remains only as
   a classic-script shim for pages built before this module existed. */

/** @typedef {{id?: string, name?: string, portion?: string, calories?: number,
 *   protein?: number, carbs?: number, fat?: number, meal?: string, date?: string}} JournalEntry */
/** @typedef {{calorie_goal: number, entries: JournalEntry[]}} JournalDocument */
/** @typedef {{moved: number, skipped: number, document: JournalDocument|null}} JournalClaim */

import './analytics.js';
import { sendJson } from './auth/request.js';

const ENDPOINT = '/api/journal';
const LEGACY_KEY = 'ct_data';
const JOURNAL_ID_KEY = 'np_journal_id';
const JOURNAL_ID = /^[0-9a-f]{32}$/;
const LEGACY_MEALS = ['breakfast', 'lunch', 'dinner', 'snack'];
const MAX_BATCH = 50;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const value = (n) => Math.max(0, Number(n) || 0);

/** A fresh 32-hex id from the browser's crypto source. @returns {string} */
function newJournalId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/* Kept for the case where storage is switched off, so one page load does not
   start a new journal on every request. */
let currentJournalId = '';

/** Remember a journal id and return it in canonical form. @param {string} id */
export function setJournalId(id) {
  const normalized = String(id || '').trim().toLowerCase();
  if (!JOURNAL_ID.test(normalized)) {
    throw new Error('A journal id is 32 lowercase hex characters.');
  }
  currentJournalId = normalized;
  try {
    localStorage.setItem(JOURNAL_ID_KEY, normalized);
  } catch {
    // Storage can be off; the id still works for this page's requests.
  }
  return normalized;
}

/* The id is a bearer secret kept in this browser. `?journal=<id>` adopts one
   from a link so a journal can be opened on another device or after storage
   was cleared. */
/** @returns {string} */
export function ensureJournalId() {
  let stored = '';
  try {
    stored = localStorage.getItem(JOURNAL_ID_KEY) || '';
  } catch {
    stored = '';
  }
  try {
    const fromUrl = new URLSearchParams(location.search).get('journal');
    if (fromUrl && JOURNAL_ID.test(fromUrl)) {
      const url = new URL(location.href);
      url.searchParams.delete('journal');
      history.replaceState(null, '', url);
      return setJournalId(fromUrl);
    }
  } catch {
    // No usable URL; fall back to the stored id.
  }
  if (JOURNAL_ID.test(stored)) return stored;
  if (JOURNAL_ID.test(currentJournalId)) return currentJournalId;
  return setJournalId(newJournalId());
}

/* When an account is active, journal-store asks this provider for a token on
   every request (sendJson refreshes it on 401). With no provider, every request
   stays on the existing anonymous X-Journal-Id path. The provider is owned by
   the auth session and is cleared on explicit sign-out. It never stores a
   token here; Firebase owns tokens. */
/** @type {((forceRefresh?: boolean) => Promise<string|null>|string|null)|null} */
let authTokenProvider = null;

/**
 * Register (or clear) the account token provider.
 * @param {((forceRefresh?: boolean) => Promise<string|null>|string|null)|null} provider
 */
export function setAuthTokenProvider(provider) {
  authTokenProvider = typeof provider === 'function' ? provider : null;
}

/** Forget the stored and current id, then mint a fresh anonymous id. @returns {string} */
export function resetJournalId() {
  try {
    localStorage.removeItem(JOURNAL_ID_KEY);
  } catch {
    // Storage can be off; the in-memory id is cleared below regardless.
  }
  currentJournalId = '';
  return ensureJournalId();
}

async function request(method, path, body) {
  return sendJson({
    method,
    path,
    body,
    // A function (not a snapshot string): sendJson reads the current id on each
    // attempt, so an anonymous 410 rotation is reflected in the replay at once.
    deviceId: ensureJournalId,
    getToken: authTokenProvider || (async () => null),
    onConsumed: resetJournalId,
  });
}

/* The same boundary for calls that are not journal CRUD (the AI requests):
   the caller keeps its own method, path, body, headers and signal, while the
   registered token provider and the device id stay injected here. */
/** @param {any} options */
export function sendAuthJson(options) {
  return sendJson({
    ...options,
    deviceId: ensureJournalId,
    getToken: authTokenProvider || (async () => null),
    onConsumed: resetJournalId,
  });
}

/** @returns {JournalDocument} */
function normalize(document) {
  return {
    calorie_goal: value(document && document.calorie_goal) || 2000,
    entries: document && Array.isArray(document.entries) ? document.entries : [],
  };
}

/** @returns {Promise<JournalDocument>} */
export const read = async () => normalize(await request('GET', ENDPOINT));

/** @returns {Promise<JournalDocument>} */
export const addEntries = async (entries) =>
  normalize(await request('POST', `${ENDPOINT}/entries`, { entries }));

/** @returns {Promise<JournalDocument>} */
export const updateEntries = async (id, entries) =>
  normalize(await request('PUT', `${ENDPOINT}/entries/${encodeURIComponent(id)}`, { entries }));

/** @returns {Promise<JournalDocument>} */
export const removeEntry = async (id) =>
  normalize(await request('DELETE', `${ENDPOINT}/entries/${encodeURIComponent(id)}`));

/** @returns {Promise<JournalDocument>} */
export const setGoal = async (goal) =>
  normalize(await request('POST', `${ENDPOINT}/goal`, { calorie_goal: goal }));

/** @returns {Promise<JournalDocument>} */
export const wipeJournal = async () => normalize(await request('DELETE', ENDPOINT));

function readLegacy() {
  try {
    return JSON.parse(localStorage.getItem(LEGACY_KEY));
  } catch {
    return null;
  }
}

function forgetLegacy() {
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    // Storage can be switched off entirely; then there is nothing to move.
  }
}

function writeLegacy(document) {
  try {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(document));
  } catch {
    // The entries that did move are already on the server, so this is only tidying up.
  }
}

const isMovable = (entry) => Boolean(entry)
  && LEGACY_MEALS.includes(entry.meal)
  && ISO_DATE.test(String(entry.date || ''));

const asRow = (entry) => ({
  name: String(entry.name || '').trim() || 'Untitled',
  portion: String(entry.portion || '').trim(),
  calories: value(entry.calories),
  protein: value(entry.protein),
  carbs: value(entry.carbs),
  fat: value(entry.fat),
  meal: entry.meal,
  date: entry.date,
});

/* Entries saved before the server owned the store live in localStorage.
   Carry them up once so the change does not cost anyone their journal.
   Anything the server would reject stays in the browser rather than being
   dropped, and anything already moved is taken out of the browser copy so a
   second visit cannot migrate the same entry twice. */
/** @returns {Promise<JournalClaim>} */
export async function claimBrowserEntries(current) {
  const legacy = readLegacy();
  if (!legacy || !Array.isArray(legacy.entries) || legacy.entries.length === 0) {
    forgetLegacy();
    return { moved: 0, skipped: 0, document: null };
  }

  const movable = legacy.entries.filter(isMovable);
  const left = legacy.entries.filter((entry) => !isMovable(entry));
  if (movable.length === 0) {
    return { moved: 0, skipped: left.length, document: null };
  }

  let document = null;
  for (let start = 0; start < movable.length; start += MAX_BATCH) {
    document = await addEntries(movable.slice(start, start + MAX_BATCH).map(asRow));
  }

  const goal = Number(legacy.calorie_goal);
  if (current && current.entries.length === 0 && Number.isFinite(goal) && goal >= 1) {
    try {
      document = await setGoal(Math.round(goal));
    } catch {
      // A goal the server will not accept is worth losing; the entries are not.
    }
  }

  if (left.length) {
    writeLegacy({ calorie_goal: legacy.calorie_goal, entries: left });
  } else {
    forgetLegacy();
  }
  return { moved: movable.length, skipped: left.length, document };
}
