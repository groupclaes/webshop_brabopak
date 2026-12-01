/**
 * Cloudflare Worker entry point for the Brabopak webshop frontend.
 *
 * Static files (index.html, hashed JS/CSS, images, the Angular service worker) are
 * served by the Workers asset layer and this script never runs for them. It is
 * invoked only for the paths listed in `assets.run_worker_first` in wrangler.jsonc
 * (currently `/api/*`) and forwards those to the server that still hosts the APIs.
 *
 * Why `cf.resolveOverride` instead of rewriting the URL:
 *   The shop and its API share the hostname shop.brabopak.com. A Worker that fetches
 *   shop.brabopak.com again would re-enter itself, so the request must be sent to the
 *   origin directly. `resolveOverride` keeps the URL and the `Host` header exactly as
 *   the client sent them — the API keeps seeing its own hostname, and the browser
 *   keeps seeing a same-origin request (no CORS, no cookie scope changes) — while the
 *   DNS lookup is resolved as `API_ORIGIN_RESOLVE`: a DNS-only (grey-cloud) record in
 *   the same zone pointing at the origin server. Cloudflare only honours the override
 *   when both hostnames live inside your own zone; otherwise it is silently ignored.
 *
 * Local development: set API_ORIGIN_URL in `.dev.vars` to proxy to an absolute base
 * (for example http://localhost:8080). That path skips resolveOverride, which only
 * exists inside the Cloudflare network.
 */

/** Paths that belong to the backend instead of to the single-page app. */
const API_PATH = /^\/api(\/|$)/

/**
 * Hop marker.
 *
 * `cf.resolveOverride` is *silently ignored* whenever the override host is not inside
 * your zone (and it does nothing at all under `wrangler dev`, which has no Cloudflare
 * DNS to consult). When that happens the request keeps its original hostname, so the
 * Worker fetches its own route and re-enters itself — a request loop instead of an
 * error. This header makes the second hop recognisable so it can be refused outright.
 */
const PROXY_HOP = 'x-brabopak-proxy'

function jsonError(status, error, message) {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  })
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    // Assets normally answer before this Worker is invoked; this is the fallback for
    // anything that reaches us anyway (e.g. a request that is not an asset and not API).
    if (!API_PATH.test(url.pathname)) {
      return env.ASSETS.fetch(request)
    }

    // Already one hop deep: resolveOverride did not move the request off this host.
    if (request.headers.get(PROXY_HOP)) {
      return jsonError(
        502,
        'api_origin_loop_detected',
        `The request came back to this Worker instead of reaching the origin. In production, ${env['API_ORIGIN_RESOLVE'] ?? 'API_ORIGIN_RESOLVE'} must be a DNS-only record inside the same zone (Cloudflare ignores resolveOverride otherwise); locally, set API_ORIGIN_URL in .dev.vars.`
      )
    }

    // Headers are copied so the hop marker can be set — and so a client cannot send
    // the marker itself and disable the guard, or read it downstream.
    const headers = new Headers(request.headers)
    headers.delete(PROXY_HOP)
    headers.set(PROXY_HOP, '1')

    // The upstream request is built explicitly rather than by re-wrapping the incoming
    // Request twice. Nesting `new Request(url, new Request(request, {...}))` loses the
    // body: the inner body is a stream that the outer constructor treats as an
    // unspecified init body, and only some runtimes notice. method/headers/body/duplex
    // spelled out behaves the same in workerd and in Node.
    const init = {
      method: request.method,
      headers,
      redirect: 'manual',
      duplex: 'half'
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body
    }

    // Escape hatch for `wrangler dev`, which has no Cloudflare DNS to override.
    const absoluteBase = env['API_ORIGIN_URL']
    if (absoluteBase) {
      const target = new URL(url.pathname + url.search, absoluteBase).toString()
      return proxy(new Request(target, init), request, url)
    }

    const resolveOverride = env['API_ORIGIN_RESOLVE']
    if (!resolveOverride) {
      // Deliberately loud. Falling through to the asset layer here would answer an
      // API call with index.html (200, text/html) and turn a misconfiguration into a
      // webshop that silently fails to load products.
      return jsonError(
        503,
        'api_origin_not_configured',
        'Set API_ORIGIN_RESOLVE (a DNS-only record in the brabopak.com zone) or API_ORIGIN_URL in wrangler.jsonc / .dev.vars.'
      )
    }

    // URL and Host stay untouched on purpose — only the DNS lookup changes.
    return proxy(new Request(request.url, { ...init, cf: { resolveOverride } }), request, url)
  }
}

/**
 * Send the request upstream and hand the answer straight back.
 *
 * `redirect: 'manual'` (set by the caller) so a redirect from the API reaches the
 * browser untouched instead of being followed from inside the Worker, where it would
 * be resolved against the origin record rather than the hostname the client used.
 */
async function proxy(upstreamRequest, originalRequest, url) {
  let response
  try {
    response = await fetch(upstreamRequest)
  } catch (err) {
    const reason = err && err.message ? err.message : String(err)
    console.error(`[webshop] origin fetch failed: ${originalRequest.method} ${url.pathname} -> ${reason}`)
    return jsonError(502, 'api_origin_unreachable', `The webshop API could not be reached (${reason}).`)
  }

  const tag = `${response.status} ${originalRequest.method} ${url.pathname}`
  if (response.status >= 500) {
    console.warn(`[webshop] upstream ${tag}`)
  }
  return response
}
