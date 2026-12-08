/* One authenticated JSON request boundary for the browser.

   Both Food Journal and Compose share this behaviour through journal-store.js,
   and the account session uses it directly for sync preview/resolution. The
   boundary owns the three rules the rest of the app must not re-implement:

   - Attach ``Authorization`` only when a token actually resolved, and never
     take one from the caller; a provider
     that THROWS rejects the request before any fetch (a status-less, detail-free
     Error), while a null/empty result stays a genuine anonymous request.
   - On 401, refresh the token exactly once (unless the caller opts out with
     ``retryOn401: false``); never fall back to an anonymous
     request (which would show the device journal as if it were the account).
   - On an anonymous 410 (a consumed device journal), rotate the device id via
     ``onConsumed`` and replay only a GET; a write is rejected, never replayed.

   HTTP errors keep the existing ``{ "error": "..." }`` envelope: an Error with
   ``status`` and the parsed ``payload`` (so a 409 stale sync can carry a fresh
   preview without another round trip). A thrown token provider is the one
   status-less exception. No token, header, or body is ever logged here. */

/** @typedef {{method: string, path: string, body?: unknown,
 *   headers?: Record<string, string>,
 *   signal?: AbortSignal,
 *   retryOn401?: boolean,
 *   deviceId?: string|(() => string),
 *   getToken?: (forceRefresh?: boolean) => Promise<string|null>|string|null,
 *   onConsumed?: () => void,
 *   fetchImpl?: (path: string, init: RequestInit) => Promise<ResponseLike>,
 * }} SendJsonOptions */
/** @typedef {{ok: boolean, status: number, json: () => Promise<unknown>}} ResponseLike */

/**
 * @param {SendJsonOptions} options
 * @returns {Promise<any>}
 */
export async function sendJson(options) {
  const { method, path, body } = options;
  const deviceId = options.deviceId;
  const tokenOf = typeof options.getToken === 'function'
    ? options.getToken
    : async () => null;
  const onConsumed = typeof options.onConsumed === 'function'
    ? options.onConsumed
    : () => {};
  const doFetch = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    : /** @type {(p: string, o: RequestInit) => Promise<ResponseLike>} */ (
        (p, o) => /** @type {any} */ (fetch)(p, o)
      );
  // Authorization is owned by this boundary: drop any caller-supplied spelling
  // of it (header names are case-insensitive) before the resolved token is
  // applied. Without a token the request stays truly anonymous.
  /** @type {Record<string, string>} */
  const extraHeaders = {};
  if (options.headers && typeof options.headers === 'object') {
    for (const [name, headerValue] of Object.entries(options.headers)) {
      if (name.toLowerCase() !== 'authorization') extraHeaders[name] = headerValue;
    }
  }
  const retryOn401 = options.retryOn401 !== false;

  // Read the device id on every attempt so a rotation during this request is
  // never hidden behind a stale closure.
  const idOf = () => {
    const raw = typeof deviceId === 'function' ? deviceId() : deviceId;
    return String(raw == null ? '' : raw);
  };

  const getMethod = String(method || '').toUpperCase();

  /** @param {boolean} force */
  async function resolveToken(force) {
    /** @type {string|null|undefined} */
    let value;
    try {
      value = await tokenOf(force === true);
    } catch {
      // A THROWN provider is not a signed-out browser. Turning it into an
      // empty token would send an authenticated read/write without an
      // Authorization header, so it would silently hit the device journal
      // while the header still says "Synced". Reject before any fetch with a
      // status-less, detail-free error: no token value and no provider detail.
      throw new Error('Account token is unavailable.');
    }
    // A null/empty RESULT is a genuine anonymous session: no Authorization
    // header, exactly as before. Only a thrown provider changes behaviour.
    return typeof value === 'string' ? value : '';
  }

  /** @param {string} token */
  async function perform(token) {
    /** @type {Record<string, string>} */
    const headers = { Accept: 'application/json', ...extraHeaders };
    const id = idOf();
    if (id) headers['X-Journal-Id'] = id;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    // The only writer of this header: every caller-supplied spelling was
    // removed above, so the resolved token alone decides it.
    if (token) headers['Authorization'] = `Bearer ${token}`;
    /** @type {RequestInit} */
    const init = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (options.signal) init.signal = options.signal;
    const response = await doFetch(path, init);
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { response, payload };
  }

  /** @param {ResponseLike} response @param {any} payload */
  const toError = (response, payload) => Object.assign(
    new Error((payload && payload.error) || `HTTP ${response.status}`),
    { status: response.status, payload },
  );

  const firstToken = await resolveToken(false);
  const first = await perform(firstToken);
  if (first.response.ok) return first.payload;

  // 401: refresh exactly once. Only a request that carried a token has one to
  // refresh, and it must never be retried without a token (no anonymous
  // fallback that could display the device journal as the account journal).
  // A caller that owns its own retry (an AI call that must not repeat work)
  // opts out with retryOn401: false and sees the first 401.
  if (retryOn401 && first.response.status === 401 && firstToken) {
    const freshToken = await resolveToken(true);
    if (!freshToken) throw toError(first.response, first.payload);
    const retry = await perform(freshToken);
    if (retry.response.ok) return retry.payload;
    throw toError(retry.response, retry.payload);
  }

  // 410 with no token: the anonymous device journal was consumed. Rotate the
  // device id, replay only a GET once, and never replay a write.
  if (first.response.status === 410 && !firstToken) {
    onConsumed();
    if (getMethod === 'GET') {
      const replay = await perform('');
      if (replay.response.ok) return replay.payload;
      throw toError(replay.response, replay.payload);
    }
    throw toError(first.response, first.payload);
  }

  // Every other status (401 without a token, 403, 409, 503, ...) is a plain
  // error. Rotation is reserved for the anonymous 410 above.
  throw toError(first.response, first.payload);
}
