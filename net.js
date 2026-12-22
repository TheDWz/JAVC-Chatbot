// Redirects, followed here so every platform treats keys the same way: fetch and URLSession send custom key headers
// (x-api-key, Mcp-Session-Id) on to any site a server redirects to, and URLSession can drop Authorization on the same one.

/** The only request headers sent on after a redirect to another origin: a safelist, so no key header of any name slips through. */
const CROSS_ORIGIN = new Set(['content-type', 'accept', 'anthropic-version', 'anthropic-beta', 'mcp-protocol-version']);
const HOPS = 20; // fetch's limit

/** Where response `res` to `from` redirects, or null when it doesn't. Throws for an address the app never follows. */
function redirectOf(res, from) {
  const to = [301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location');
  if (!to) return null;
  res.body?.cancel().catch(() => {});
  const next = new URL(to, from);
  if (!/^https?:$/.test(next.protocol)) throw new TypeError('Refused a redirect to an address that is not http or https');
  if (new URL(from).protocol === 'https:' && next.protocol === 'http:') throw new TypeError('Refused a redirect from https to http, which would send the request unencrypted');
  return next;
}

/**
 * `fetchFn` with redirects followed by these rules: at most 20, never from https to http, and only CROSS_ORIGIN headers once a hop
 * leaves the first origin. As in fetch, 307 and 308 keep the method and body; 303, and 301/302 on a POST, become a GET.
 * `redirect: 'manual'` hands back the 3xx. `fetchFn` must hand it back too (Node's fetch and the phone plugins do; a browser's doesn't).
 * @param {(url: string, opts?: any) => Promise<Response>} fetchFn
 * @returns {(url: string, opts?: any) => Promise<Response>}
 */
const followed = (fetchFn) => async (url, opts = {}) => {
  let at = new URL(url), { method = 'GET', body } = opts;
  const headers = new Headers(opts.headers), first = at.origin;
  for (let hop = 0; ; hop++) {
    const res = await fetchFn(at.href, { ...opts, method, headers, body, redirect: 'manual' });
    const next = opts.redirect === 'manual' ? null : redirectOf(res, at.href);
    if (!next) return res;
    if (hop === HOPS) throw new TypeError('Too many redirects');
    if ((res.status === 303 && method !== 'HEAD') || (res.status <= 302 && method === 'POST')) { method = 'GET'; body = undefined; headers.delete('content-type'); }
    if (next.origin !== first) for (const k of [...headers.keys()]) if (!CROSS_ORIGIN.has(k)) headers.delete(k);
    at = next;
  }
};

module.exports = { followed, redirectOf, HOPS };
