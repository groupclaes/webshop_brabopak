# Brabopak Webshop [![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=groupclaes_webshop_brabopak&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=groupclaes_webshop_brabopak) [![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=groupclaes_webshop_brabopak&metric=reliability_rating)](https://sonarcloud.io/summary/new_code?id=groupclaes_webshop_brabopak) [![Bugs](https://sonarcloud.io/api/project_badges/measure?project=groupclaes_webshop_brabopak&metric=bugs)](https://sonarcloud.io/summary/new_code?id=groupclaes_webshop_brabopak) [![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=groupclaes_webshop_brabopak&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=groupclaes_webshop_brabopak)

## Brabopak Webshop API

### Index
- Available controllers & routes w/ & w/o authorization
- How to

### Available Controllers & Routes
- [Ecommerce](###Ecommerce) https://shop.groupclaes.be/api/v1/ecommerce
  - [Carts](####Carts) https://shop.groupclaes.be/api/v1/ecommerce/carts
  - [Dashboard](####Dashboard) https://shop.groupclaes.be/api/v1/ecommerce/dashboard
  - [Menu](####Menu) https://shop.groupclaes.be/api/v1/ecommerce/menu
  - [Orders](####Orders) https://shop.groupclaes.be/api/v1/ecommerce/orders
- [Manage](###Manage) https://shop.groupclaes.be/api/v1/manage
  - [Users](####Users) https://shop.groupclaes.be/api/v1/manage/users
- [Products](###Products) https://shop.groupclaes.be/api/v1/products
- [Search](###Search) https://shop.groupclaes.be/api/v1/search
- [SSO](###SSO) https://shop.groupclaes.be/api/v1/sso
  - [Authorize](####Authorize) https://shop.groupclaes.be/api/v1/sso/authorize
  - [Token](####Token) https://shop.groupclaes.be/api/v1/sso/token
  - [Users](####Users) https://shop.groupclaes.be/api/v1/sso/users


### How to
#### View logs in elastic, go to elastic.groupclaes.be => Webshop Fastify Logs
Search for `company: "bra" and version: "v1"` or `company: "bra" and version: "uat"` to view uat environment logs  
You can also narrow the search down to a single service eg; `and service: "manage"` or `and service: "search"`


remove from tsconfig.app.json

  "files": [
    "src/main.server.ts",
    "server.ts"
    }

---

## Cloudflare deployment

The frontend can be deployed to Cloudflare Workers as a static-asset SPA: Cloudflare
serves `dist/browser` straight from its edge, and a small Worker
(`worker/index.js`) exists only to hand `/api/*` to the webshop backend.

This is deliberately client-side rendered — the same thing the Docker/nginx pipeline
ships today. The shop authenticates with bearer tokens kept in `sessionStorage`, so
there is no server-side session to render against and SSR would buy first paint and
indexing, nothing else. `server.ts`, `main.server.ts` and `app.server.module.ts` are
leftovers from the old Express/CommonEngine experiment and are not part of any build:
`angular.json` has no `server` or `ssr` entry, so `dist/server/` is never produced
(and `serve:ssr:brabopak_webshop_www` points at a file that does not exist).

### Commands

```
npm run preview:cf    # ng build --configuration production && wrangler dev
npm run deploy:cf     # ng build --configuration production && wrangler deploy
npm run test:worker   # node worker/worker.test.mjs (no wrangler, no browser needed)
```

`build` and `build-test` are the existing Docker images and are untouched.

Wrangler is not in `devDependencies` — the scripts call `npx wrangler@4` so this lands
without rewriting the lockfile. Run `npm i -D wrangler` if you prefer it pinned locally.

### How the request flow works

| Request | Answered by |
| --- | --- |
| `/`, `/assets/**`, `/*.js`, `/ngsw.json` | Workers asset layer (no Worker invoked) |
| any path that is not a file | asset layer, `not_found_handling: single-page-application` serves `index.html` — the Angular router owns the URL, as `try_files` used to do in nginx |
| `/api/**` | `worker/index.js` → proxied to the backend |

`assets.run_worker_first` is set to `["/api/*"]`, so page traffic never costs a Worker
invocation and navigation requests bypass the Worker entirely.

### Why the proxy exists, and the one manual step

`shop.brabopak.com` serves both the shop and `/api`, so once this Worker is routed on
that hostname it also receives the API calls. It forwards them with
`cf.resolveOverride`, which changes only the DNS lookup: the URL and the `Host` header
stay `shop.brabopak.com`, so the API needs no CORS or cookie changes and the browser
still sees same-origin requests.

That requires a DNS-only (grey-cloud) record inside the `brabopak.com` zone pointing at
the server that answers today — the record named in `API_ORIGIN_RESOLVE` in
`wrangler.jsonc` (`origin.brabopak.com`):

1. Create the record (grey cloud, same origin IP/CNAME as `shop.brabopak.com`).
2. `npm run deploy:cf`.
3. Route the Worker on `shop.brabopak.com` in the Cloudflare dashboard.

If the override host is not inside your zone, Cloudflare ignores it *silently* and the
Worker would fetch its own route. The Worker therefore stamps every proxied request with
`x-brabopak-proxy` and refuses the second hop with `502 api_origin_loop_detected`
instead of recursing. That path is exercised by `npm run test:worker`.

Two other failure modes answer as JSON rather than HTML, because an API call that
silently returns `index.html` is how a webshop ends up "loading products" forever:
`503 api_origin_not_configured` (no origin configured) and `502 api_origin_unreachable`
(origin not reachable).

### Response headers

`src/_headers` replaces the `add_header` directives of `nginx.conf` (CSP, HSTS,
`X-Frame-Options`, `X-Content-Type-Options`) and the `expires` rules: content-hashed
`chunk-*`/`main-*`/`polyfills-*`/`styles-*.css` are `immutable` for a year, `/assets/**`
keeps the 30 days nginx used, and `index.html`, `ngsw.json` and `manifest.webmanifest`
stay `must-revalidate` so a deployment can actually roll out. The file is copied into
the build output through the `assets` list in `angular.json`.

Note the `/api/*` responses are produced by the Worker, and `_headers` never applies to
Worker-generated responses — those keep whatever headers the API itself returns.

### Local development against the API

`cf.resolveOverride` does nothing under `wrangler dev` (no Cloudflare DNS involved), so
copy `.dev.vars.example` to `.dev.vars` and point `API_ORIGIN_URL` at an absolute base.
`.dev.vars` is gitignored.

### Before pointing real traffic at this

- `index.html` says `robots: index, no-follow`, so the `*.workers.dev` preview URL would
  put the shop in search results twice. Set `"workers_dev": false` in `wrangler.jsonc`
  once it is routed on `shop.brabopak.com`.
- There is no `robots.txt` in the build output, so `/robots.txt` currently serves
  `index.html` with a 200 — on nginx and on Workers alike. Worth fixing, but it changes
  what crawlers see, so it is not done here.
- Workers on the free plan allow 10 ms CPU per request; the asset layer is unaffected,
  but check the plan before routing shop traffic through the Worker.
