/* One authenticated JSON request boundary for the browser.

   Both Food Journal and Compose share this behaviour through journal-store.js,
   and the account session uses it directly for sync preview/resolution. The
   boundary owns the three rules the rest of the app must not re-implement:

   - Attach ``Authorization`` only when a token actually resolved.
   - On 401, refresh the token exactly once; never fall back to an anonymous
     request (which would show the device journal as if it were the account).
   - On an anonymous 410 (a consumed device journal), rotate the device id via
     ``onConsumed`` and replay only a GET; a write is rejected, never replayed.

   Errors keep the existing ``{ "error": "..." }`` envelope: they are an Error
   with ``status`` and the parsed ``payload`` (so a 409 stale sync can carry a
   fresh preview without another round trip). No token, header, or body is ever
   logged here. */

/** @typedef {{method: string, path: string, body?: unknown,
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

  // Read the device id on every attempt so a rotation during this request is
  // never hidden behind a stale closure.
  const idOf = () => {
    const raw = typeof deviceId === 'function' ? deviceId() : deviceId;
    return String(raw == null ? '' : raw);
  };

  const getMethod = String(method || '').toUpperCase();

  /** @param {boolean} force */
  async function resolveToken(force) {
    try {
      const value = await tokenOf(force === true);
      return typeof value === 'string' ? value : '';
    } catch {
      // A provider failure is not a resolved token. Never turn it into a
      // silent anonymous fallback for an authenticated request.
      return '';
    }
  }

  /** @param {string} token */
  async function perform(token) {
    /** @type {Record<string, string>} */
    const headers = { Accept: 'application/json' };
    const id = idOf();
    if (id) headers['X-Journal-Id'] = id;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers['Authorization'] = `Bearer ${token}`;
    /** @type {RequestInit} */
    const init = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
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
  if (first.response.status === 401 && firstToken) {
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
