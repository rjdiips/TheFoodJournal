/* Model list helpers for the OpenRouter model picker.

   Pure functions only: no DOM and no imports, so Node can test this module
   directly. The page module supplies the fetched model list and these helpers
   decide the order, the search results, and which model starts selected. */

const FREE_FALLBACK = 'openrouter/free';

/** Compare two model names without case, with no locale rules in the way.
 * @param {string} a @param {string} b @returns {number} */
function compareNames(a, b) {
  const left = String(a || '').toLowerCase();
  const right = String(b || '').toLowerCase();
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Free models first, then by name, without changing the input list.
 * @param {Array<{id: string, name: string, free?: boolean}>} models
 * @returns {Array<{id: string, name: string, free?: boolean}>} */
export function rankModels(models) {
  return [...models].sort((a, b) => {
    const freeA = a.free ? 0 : 1;
    const freeB = b.free ? 0 : 1;
    if (freeA !== freeB) return freeA - freeB;
    return compareNames(a.name, b.name);
  });
}

/** The ranked models whose id or name contains the query, without case.
 * @param {Array<{id: string, name: string, free?: boolean}>} models
 * @param {string} query
 * @returns {Array<{id: string, name: string, free?: boolean}>} */
export function filterModels(models, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return rankModels(models);
  return rankModels(
    models.filter(
      (model) =>
        String(model.id || '').toLowerCase().includes(needle) ||
        String(model.name || '').toLowerCase().includes(needle),
    ),
  );
}

/** Pick the starting model: the preferred one, the free default, the first
 * free model, or the first model. An empty list gives an empty string.
 * @param {Array<{id: string, name: string, free?: boolean}>} models
 * @param {string} preferred
 * @returns {string} */
export function pickDefaultModel(models, preferred) {
  if (models.some((model) => model.id === preferred)) return preferred;
  if (models.some((model) => model.id === FREE_FALLBACK)) return FREE_FALLBACK;

  const firstFree = models.find((model) => model.free);
  if (firstFree) return String(firstFree.id || '');
  return models.length ? String(models[0].id || '') : '';
}

/** True when the tab must send its own key: a signed-in account key covers the
 * call, otherwise the tab key is the only key left.
 * @param {{signedIn?: boolean, accountHasKey?: boolean}} [options]
 * @returns {boolean} */
export function shouldSendTabKey({ signedIn, accountHasKey } = {}) {
  return !(signedIn && accountHasKey);
}

/** True only for an OpenRouter deployment that has no key of its own, when no
 * tab key or account key can stand in for it.
 * @param {{provider?: string, keyRequired?: boolean, signedIn?: boolean,
 *   accountHasKey?: boolean, tabKey?: boolean}} [options]
 * @returns {boolean} */
export function needsOwnKey({
  provider,
  keyRequired,
  signedIn,
  accountHasKey,
  tabKey,
} = {}) {
  if (provider !== 'openrouter') return false;
  return Boolean(keyRequired) && !tabKey && !(signedIn && accountHasKey);
}
