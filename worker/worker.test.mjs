/**
 * Standalone test for the Cloudflare Worker (no wrangler, no Angular, no ports to
 * manage):  node worker/worker.test.mjs
 *
 * The upstream is an echo server started in-process on an ephemeral port, so the
 * assertions cover what the origin actually receives — method, path, query, headers,
 * body — instead of trusting that a proxy "probably passes things through".
 *
 * Requests are sent to a fake .local host on purpose: the branches that must NOT reach
 * the network cannot accidentally hit a real webshop backend if a guard regresses.
 */
import { createServer } from 'node:http'
import { once } from 'node:events'

const mod = await import('./index.js')
const worker = mod.default

// --- echo upstream ---------------------------------------------------------------
const upstream = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  res.writeHead(200, { 'Content-Type': 'application/json', 'X-Upstream-Marker': 'echo' })
  res.end(JSON.stringify({
    method: req.method,
    path: req.url,
    authorization: req.headers.authorization ?? null,
    content_type: req.headers['content-type'] ?? null,
    hop: req.headers['x-brabopak-proxy'] ?? null,
    body: Buffer.concat(chunks).toString()
  }))
})
upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening')
const originUrl = `http://127.0.0.1:${upstream.address().port}`

// --- helpers ---------------------------------------------------------------------
const results = []
const check = (name, pass, detail) => results.push({ name, pass: !!pass, detail })

const TOKEN = 'alpha-token'
const assetsSeen = []
const env = (extra = {}) => ({
  ...extra,
  ASSETS: { fetch: (r) => { assetsSeen.push(new URL(r.url).pathname); return Promise.resolve(new Response('FROM-ASSETS')) } }
})

// --- routing: what is the app and what is the backend ----------------------------
let res = await worker.fetch(new Request('http://shop.local/nl-BE/products'), env())
check('app route falls through to assets', (await res.text()) === 'FROM-ASSETS' && assetsSeen.at(-1) === '/nl-BE/products', res.status)

res = await worker.fetch(new Request('http://shop.local/apifoo/bar'), env())
check('/apifoo is NOT treated as API', (await res.text()) === 'FROM-ASSETS' && assetsSeen.at(-1) === '/apifoo/bar', res.status)

res = await worker.fetch(new Request('http://shop.local/api'), env())
check('/api without slash is treated as API', res.status === 503, res.status)

// --- guard: origin not configured ------------------------------------------------
res = await worker.fetch(new Request('http://shop.local/api/v1/products'), env())
check('unconfigured origin -> 503', res.status === 503, res.status)
let body = await res.json().catch(() => ({}))
check('503 is JSON, never the SPA shell', body.error === 'api_origin_not_configured', JSON.stringify(body))
check('503 is not cacheable', res.headers.get('cache-control') === 'no-store', res.headers.get('cache-control'))

// --- guard: resolveOverride ignored -> re-entry refused, not recursed ------------
res = await worker.fetch(
  new Request('http://shop.local/api/v1/products', { headers: { 'x-brabopak-proxy': '1' } }),
  env({ API_ORIGIN_RESOLVE: 'origin.brabopak.com' })
)
check('re-entry -> 502 instead of a loop', res.status === 502, res.status)
body = await res.json().catch(() => ({}))
check('re-entry code', body.error === 'api_origin_loop_detected', body.error)
check('re-entry message names the misconfigured host', String(body.message).includes('origin.brabopak.com'), body.message)

res = await worker.fetch(
  new Request('http://shop.local/api/v1/x', { headers: { 'x-brabopak-proxy': '1' } }),
  env({ API_ORIGIN_URL: originUrl })
)
check('client-sent hop header is refused, not trusted', res.status === 502, res.status)

// --- guard: upstream unreachable -------------------------------------------------
res = await worker.fetch(new Request('http://shop.local/api/v1/products'), env({ API_ORIGIN_URL: 'http://127.0.0.1:1' }))
check('unreachable origin -> 502', res.status === 502, res.status)
body = await res.json().catch(() => ({}))
check('unreachable code', body.error === 'api_origin_unreachable', body.error)

// --- proxy fidelity --------------------------------------------------------------
res = await worker.fetch(
  new Request('http://shop.local/api/v1/cart/order?src=web', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: TOKEN },
    body: JSON.stringify({ articles: [{ id: 7, qty: 2 }] })
  }),
  env({ API_ORIGIN_URL: originUrl })
)
check('POST is proxied', res.status === 200, res.status)
const saw = await res.json()
check('method preserved', saw.method === 'POST', saw.method)
check('path and query preserved', saw.path === '/api/v1/cart/order?src=web', saw.path)
check('body preserved', saw.body === '{"articles":[{"id":7,"qty":2}]}', saw.body)
check('Authorization preserved', saw.authorization === TOKEN, saw.authorization)
check('content-type preserved', saw.content_type === 'application/json', saw.content_type)
check('hop marker added for the upstream', saw.hop === '1', saw.hop)
check('upstream response headers reach the browser', res.headers.get('x-upstream-marker') === 'echo', res.headers.get('x-upstream-marker'))

res = await worker.fetch(
  new Request('http://shop.local/api/v1/products?limit=10&page=2', { headers: { Authorization: TOKEN } }),
  env({ API_ORIGIN_URL: originUrl })
)
const sawGet = await res.json()
check('GET preserves path, query and token', sawGet.method === 'GET' && sawGet.path === '/api/v1/products?limit=10&page=2' && sawGet.authorization === TOKEN, JSON.stringify(sawGet))

// A client cannot forge the hop marker to skip the guard: it is stripped and replaced,
// so a normal request still reaches the origin.
res = await worker.fetch(
  new Request('http://shop.local/api/v1/products', { headers: { 'x-brabopak-proxy': '9' }, method: 'GET' }),
  env({ API_ORIGIN_URL: originUrl })
)
check('a forged hop value is refused rather than forwarded as-is', res.status === 502, res.status)

upstream.close()

// --- report ----------------------------------------------------------------------
for (const t of results) {
  console.log(`${t.pass ? 'PASS' : 'FAIL'}  ${t.name}${t.pass ? '' : `\n        got: ${t.detail}`}`)
}
const failed = results.filter((t) => !t.pass).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
