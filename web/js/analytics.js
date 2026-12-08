/* Vercel Web Analytics for both plain HTML pages.
   The dashboard's HTML snippet is loaded here so the page templates stay
   unchanged and the script runs once per page. Local development skips the
   request because Vercel serves /_vercel/insights/script.js only on a
   deployment. */

const browser =
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  typeof location !== 'undefined';

if (browser) {
  const w = /** @type {any} */ (window);
  const local =
    location.protocol === 'file:' ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1';

  if (!local) {
    w.va = w.va || function () {
      (w.vaq = w.vaq || []).push(arguments);
    };

    const script = document.createElement('script');
    script.defer = true;
    script.src = '/_vercel/insights/script.js';
    document.head.appendChild(script);
  }
}
