# Development & Build Guide 🛠️

This guide covers installing dependencies, the **compiled production build**, the strict TypeScript typecheck, and how to run the services in development versus production — in either the three-process **split** (gateway + backend + frontend, what the root `npm run dev` / `npm start` run) or the single-process **monolith** mode (what `npx create-wordjs` starts).

For the production server/firewall/SSL story see **[deployment.md](deployment.md)**; for the gateway internals see **[gateway.md](gateway.md)**; for the high-level picture see **[architecture.md](architecture.md)**.

---

## 🧩 Services

WordJS is three Node processes plus a setup orchestrator:

| Service  | Entry                    | Port | Notes                                  |
| -------- | ------------------------ | ---- | -------------------------------------- |
| Gateway  | `gateway/src/index.js`   | 3000 | Node cluster reverse proxy; internal mTLS server on `gatewayInternalPort` (default 3100) |
| Backend  | `backend/server.js` (supervisor) → `dist/index.js` or `src/index.ts` | 4000 | Express REST API + plugin sandbox |
| Frontend | `frontend` (`next`)      | 3001 | Next.js SSR + the Verso visual editor  |
| Setup    | `setup/index.js`         | —    | One-shot installer / mTLS cert + config generator |

All public traffic should go through the **Gateway on 3000**; 4000 and 3001 stay internal.

---

## 📦 Install

- **Node:** v22 or higher (every workspace's `package.json` declares `engines.node >= 22.0.0`; CI runs on Node 22). `monolith.js` preflights the running version and exits with a clear message on anything older (Node 22 LTS or 24 LTS).

Install every workspace's dependencies in one shot from the repo root:

```bash
npm run install:all
# = npm install (root) + backend + frontend + gateway + setup
```

**Install scripts.** The default SQLite driver, `better-sqlite3`, is a native module whose compiled binary is put in place by its own install script (a prebuilt download for your platform and Node.js version, or a local compile when none exists). An install with `--ignore-scripts` skips that step, and so does nothing to rebuild it after a Node.js upgrade. Restore it with:

```bash
cd backend && npm rebuild better-sqlite3
```

It is the only runtime dependency that needs its install script. The install wizard checks the binary before it writes anything and stops with this same instruction when it is missing; the pure-JS **SQLite (legacy / WASM)** option in the wizard needs no binary, at the cost of ranked full-text search.

---

## 🟦 Backend: dev vs prod

The backend is TypeScript. **Production is compiled** — `ts-node` is only used in development.

### Build (production)

```bash
cd backend
npm run build      # prebuild cleans dist/, then: tsc -p tsconfig.build.json
```

`npm run build` emits `backend/dist/`. Because `tsconfig.build.json` extends `tsconfig.json`, the build runs the **strict** typecheck and **fails on any type error**. In-tree `.js` files (`src/core/db-admin/*`, `src/core/plugin-worker.js`) are carried into `dist/` via `allowJs`; tests, plugins, and themes are excluded from the shipped output.

### Run

```bash
cd backend
npm start          # node server.js (supervisor)
```

`server.js` is a self-healing supervisor. On launch it checks for `backend/dist/index.js`:

- **`dist/` exists** → spawns `node dist/index.js` (compiled — the production path).
- **no `dist/`** → refuses to start and says to run `npm run build`. `WORDJS_ALLOW_SOURCE=1` (never with `NODE_ENV=production`) runs `node -r ts-node/register src/index.ts` instead — development only, because the source-mode worker runs without the production sandbox flags.

So **always run `npm run build` for production** (`npm run dev` is the usual way to run the sources). The supervisor restarts the child on crashes, pairing with the in-process CrashGuard for a self-healing backend. Crashes in a row are restarted after a delay that doubles each time (1 s, 2 s, 4 s … up to 30 s) and returns to 1 s once the app has stayed up for a minute; it never gives up, so a database that drops connections for a while costs that while, not the node.

### Develop (watch + ts-node)

```bash
cd backend
npm run dev        # node --watch-path=./src -r ./scripts/dev-env.js -r ts-node/register src/index.ts
```

The dev script preloads `scripts/dev-env.js` first: it fail-safes `NODE_ENV` to `development` when unset, because `config/app.ts` now defaults `nodeEnv` to `production` (so a misconfigured deploy never boots in the relaxed mode). Without the preload the split-mode dev backend would boot in production mode and reject the localhost frontend's credentialed CORS requests.

Each `"isolated": true` plugin runs in a **separate OS process** (`child_process.fork` of `src/core/plugin-worker.js`, host: `src/core/plugin-isolate.ts`) — not a worker thread, and never in the host process — so a plugin crash/OOM is contained to the child. In **dev** the forked child must also load `ts-node` (core is `.ts`): `plugin-isolate.ts` detects this from its own `.ts` filename and passes `-r <resolved path to ts-node/register>` to the child's `execArgv` — the path is resolved with `require.resolve`, because on Linux and macOS the child is launched with its working directory at the filesystem root, where a bare specifier has no `node_modules` to resolve against; on a compiled `dist/` build no flag is needed. The same in-child runtime guards (`secure-require.ts`, `io-guard.ts`) and host-side bridge allowlist apply in both modes.

### Strict typecheck

```bash
cd backend
npm run typecheck  # tsc --noEmit
```

`tsconfig.json` has `strict: true` — `strictNullChecks`, `strictFunctionTypes`, `strictBindCallApply`, `strictPropertyInitialization`, `noImplicitThis`, and `alwaysStrict` are all enforced. `noImplicitAny` is now enforced too; one sub-flag remains **off**:

- `noImplicitAny: true` — **enforced**. Every parameter/variable is annotated: real types where locally determinable, explicit `any` only at genuinely dynamic boundaries (plugin payloads, RPC/hook glue, request bodies). Annotation was type-only (zero runtime change).
- `useUnknownInCatchVariables: false` — catch bindings stay `any` for now.

### Tests, lint, format

```bash
cd backend
npm test                  # node ../scripts/test-with-flake-retry.mjs --test-force-exit --test-concurrency=1 -r ts-node/register/transpile-only src/tests/*.test.ts (node:test + supertest; transpile-only — types are checked by `npm run typecheck`)
npm run test:integration  # node ../scripts/test-with-flake-retry.mjs --test-force-exit -r ts-node/register src/tests-integration/*.test.ts (needs Postgres + Redis)
npm run test:coverage     # c8 wrapping `npm test` (the same suite, run once) — prints a summary, writes coverage/lcov.info
npm run test:coverage:check  # the same, plus --check-coverage against the committed floor (the floor CI's daily run applies)
npm run lint              # eslint (flat config)
npm run format
```

Both test scripts run `node --test …` through `scripts/test-with-flake-retry.mjs` (repo root), a wrapper that re-runs the suite up to twice (three runs in all), and only when every failure in the run is node:test's known `--test-force-exit` deserialize flake ("Unable to deserialize cloned data …" reported against a file whose own suite passed). A run containing any real assertion failure is never retried.

`npm test` runs the backend unit suite across every `src/tests/*.test.ts` file (over 450; node:test + supertest). `npm run lint` **is** a CI gate (the backend job runs it between the typecheck and the build; ESLint exits non-zero on errors only, so warnings are surfaced but tolerated). `npm run format` stays a local command.

The DB driver conformance suite (`src/tests/driver-conformance.test.ts`) runs the **async** drivers it has a dialect-descriptor block for (`sqlite-native`, `postgres`, and `mysql`, each skipped gracefully when its backend isn't reachable — and hard-failed in CI via `WORDJS_CI_DB=1`) against the shared interface (`src/drivers/interface.ts`: `connect/get/all/run/exec/transaction/close`). The `mysql` (`mysql2`) block feeds the same SQLite-dialect SQL and asserts the driver's translation layer. The legacy `sqlite-legacy` (sql.js) driver uses the older **sync** shape and is intentionally out of scope here. The 6th interface method, `transaction(fn)`, is an atomic `BEGIN`/`COMMIT`/`ROLLBACK` wrapper that passes a `tx` bound to a single connection (the basis of the atomic-transaction guarantee). **Adding a new database** = implement that interface (including `transaction()`) and add a conformance block.

The **integration suite** (`src/tests-integration/`, run by `npm run test:integration` and in CI against real `postgres:16` + `redis:7` containers) exercises the multi-node coordination paths and full-app endpoints: distributed-lock lease CAS against Postgres (`dist-lock.integration.test.ts`), Redis pub/sub coherence (`coherence.integration.test.ts`), and the health/metrics endpoints (`health.integration.test.ts`).

### Coverage — a ratchet, not a target

Until now nothing in this repository measured coverage: no c8, no nyc, no istanbul, no `@vitest/coverage-*`, no threshold anywhere. There were ~4,500 backend assertions and ~3,700 frontend ones and **no number**, which meant one specific failure could not be seen — a refactor deletes the last test of a module and every gate stays green, because a suite only reports on what it runs.

```bash
cd backend  && npm run test:coverage        # measure (summary + coverage/lcov.info)
cd backend  && npm run test:coverage:check  # measure and FAIL under the committed floor
cd frontend && npm run test:coverage        # measure + threshold in one command
```

Both write `coverage/` next to their package (gitignored; CI uploads `lcov.info` as a build artifact instead of publishing a badge).

**The first measurement, 2026-09-04:**

| Suite | Lines | Statements | Branches | Functions | Committed floor (lines) |
| --- | --- | --- | --- | --- | --- |
| Backend (`node:test`, 220 files, one clean pass, no flake retry) | **82.65 %** (72,047 / 87,168) | 82.65 % | 73.20 % | 82.05 % | **80** |
| Frontend (`vitest`, 173 files / 3,683 tests) | **42.45 %** (8,981 / 21,156) | 41.43 % | 39.85 % | 30.93 % | **40** |

**The rule is a ratchet.** Each floor sits a little over **two points under the number measured when it was introduced**, and its only job is to fail a run that **drops** coverage. It is not a target and it says nothing about the percentage being good enough. Only **lines** is gated: branches/functions are reported so a drop is visible, but a single gated dimension is enough for a ratchet and three more are three more ways to flap.

- Raise a floor when the measured number rises — ideally in the same PR that raised it, so the gain cannot be silently spent later.
- **Never lower a floor to turn a red run green.** A red coverage step means lines that used to be exercised no longer are; the fix is a test, or a deliberate, reviewed deletion of the code those lines were in.
- Backend: `--check-coverage --lines <floor>` inside `test:coverage:check` in `backend/package.json`. Frontend: `test.coverage.thresholds.lines` in `frontend/vitest.config.mts`.

**Where the first floors came from, and why they are conservative.** Both were measured on a developer machine with **no Postgres/MySQL/Redis reachable**, so the driver-conformance and integration blocks skipped gracefully and their lines went uncovered. CI runs the same suite with `WORDJS_CI_DB=1` against real service containers, where those blocks execute — so the number CI reports should be **higher** than the number the floor was derived from. That direction is safe (the gate cannot false-fail on it), but it does leave the ratchet slacker than it needs to be: **tighten each floor to two points under CI's first reported number**, in its own PR, once you have seen it.

**Both tools count files no test ever loads** — c8 via `--all`, vitest because `coverage.include` defines the universe rather than filtering what the run happened to load (Vitest 4 dropped `coverage.all`). That is the point: a module nothing imports must be reported as uncovered rather than left out of the denominator, which is exactly what a "% of the files we happened to load" number hides. **What each denominator actually contains differs between the two suites, so it is stated per suite rather than once.**

- **Frontend** (`coverage.include` / `coverage.exclude` in `frontend/vitest.config.mts`): the universe is `src/**/*.ts` and `src/**/*.tsx`. Excluded are the test files themselves, generated code (`src/generated/**`, `src/lib/generated/**`, `*.generated.ts`), the two per-machine plugin registries plus the generated `admin/plugin/[slug]/page.tsx`, and `.d.ts` declarations — and **nothing else**. Notably `src/lib/plugins-registry.ts` (named like a generated file, but hand-written) and `src/instrumentation.ts` (a Next entry point no unit test loads) stay in the denominator, uncovered: excluding code *because* it is untested is how a coverage number becomes decorative.
- **Backend** (the `--src` / `--exclude` flags in `backend/package.json`): the universe is `backend/src` only, and the exclusions are the two test trees and `.d.ts`. Two consequences the frontend list does not share, both deliberate to name rather than discover: **generated code is *not* excluded** here — `src/generated/content-dtos.generated.ts` and `visual-contract.generated.ts`, ~1,251 emitted lines, sit in the denominator, where the frontend excludes exactly that class of file; and `--src src` puts **`backend/scripts/**` entirely outside the measurement** — ~6,263 lines of gate scripts (`verify-f0-baseline.ts`, `verify-f1`…`verify-f6`, `build-marketplace.js`, `perf-calibrate.mjs`) that the unit suite *does* exercise, so the reported percentage says nothing about them.

Those two disagreements are a rule stated once and implemented twice. Reconciling them — add `--exclude "src/generated/**"` to both backend coverage scripts, and decide whether `backend/scripts` belongs in the denominator — is a change to the floors as well as the flags, so it belongs in its own PR with a re-measurement, not in a docs edit.

**Both gates were checked in both directions**, because a threshold nobody has seen go red is indistinguishable from no threshold: c8 at `--lines 99` exits 1 with *"Coverage for lines (8.4%) does not meet global threshold (99%)"* and at `--lines 5` exits 0; vitest at `thresholds.lines: 95` exits 1 with the same shape, and at the committed `40` exits 0.

**It is not free.** The coverage command re-runs the whole suite under instrumentation, so budget roughly the length of `npm test` again, and c8 writes one raw V8 profile per spawned process into `backend/coverage/tmp` — that intermediate tree reached **~1.1 GB** across the 330-odd processes the backend suite spawns. **It is not transient — the merge does not delete it.** c8's `clean` runs *before* a run, not after, so `backend/coverage/tmp` survives a green run (measured: 1.1 GB across 333 files immediately after one) and is only cleared when the next coverage run overwrites it; `rm -rf backend/coverage` is a thing to do by hand. `.dockerignore` excludes `coverage/` for exactly this reason — otherwise the builder's `COPY . .` ships it into the build context. The merge itself is streamed (peak RSS stayed under 200 MB), so it is disk and wall-clock you are paying, not memory. In CI that cost is kept off pull requests: the eight `backend-test` shards run the plain `npm test -- --test-shard=k/8`, while the instrumented suite runs only in the daily scheduled run and on manual dispatch, where four `backend-coverage-shard` legs run the suite's quarters with `NODE_V8_COVERAGE=backend/coverage/tmp` (what `c8 … npm test` exports) against their own service containers and upload the raw profiles; `backend-coverage` downloads all four sets and runs `npm run test:coverage:report` — `c8 report` with exactly the options of `test:coverage:check` — so the floor is applied once, over the whole suite (`timeout-minutes`: plain shards 15, coverage shards 35, the merge 20). A failed daily run opens or comments on a `ci-daily` issue. The frontend job keeps a separate coverage step after Build, because its uninstrumented run is what enforces Vitest's 5 s per-test timeout and the whole suite takes under a minute (Frontend `timeout-minutes` 20).

**The frontend coverage run raises `testTimeout` to 30 s, and that is not a way of hiding a slow test.** `src/components/blocks/__tests__/classAttributeChannel.test.tsx` walks the frontend source tree from inside a test: ~1.6 s uninstrumented, past Vitest's 5 s default under v8 coverage, because every module the walk touches is transformed and instrumented on the way. Plain `npm run test` keeps the 5 s default, so a test that genuinely became slow still fails there; the longer clock applies only to the run that pays for instrumentation, where a 5 s ceiling would make the ratchet look like a flake.

**How c8 sees the backend suite, which had to be verified rather than assumed.** `npm test` runs `scripts/test-with-flake-retry.mjs`, which spawns `node --test`, which spawns one child process per test file — the code under measurement is two levels of `spawn` below c8. c8 works by exporting `NODE_V8_COVERAGE`, and that variable is inherited by both spawns, so every child writes its profile into the same directory and c8 merges them. `--test-force-exit` does **not** truncate the profile either; V8 flushes coverage on the process-exit path as well. This was checked empirically before the floor was set (three test files on their own already reported ~52% of the lines they load, i.e. non-zero and plausible), because "coverage ran and reported 0%" and "coverage ran and the collection is broken" look identical from the outside.

### Plugin frontends

Plugins ship pre-compiled frontend bundles for production. Build them once:

```bash
cd backend
node scripts/build-plugin.js --all
```

---

## ⚛️ Frontend: dev vs prod

```bash
cd frontend
npm run dev    # node scripts/start-frontend.js dev
npm run build  # next build
npm start      # node scripts/start-frontend.js prod
npm run lint   # eslint .
npm run test   # vitest run (unit tests, e.g. the XSS sanitizer in src/lib/__tests__/sanitize.test.ts)
npm run test:coverage  # vitest run --coverage (v8 provider) — summary + coverage/lcov.info, and the ratchet gate
```

In **production** the frontend loads plugin UI from pre-compiled bundles via the Plugin API (no `next build` of plugin code required); in **development** it uses Next.js dynamic imports with HMR.

### Public site: real SSR (Server Components)

Every public route under `frontend/src/app/(public)/` (home `page.tsx`, post `[slug]/`, category-permalink post `[slug]/[postSlug]/`, page `pages/[slug]/`, `search/`, and the draft `preview/[slug]/`) is an **async React Server Component** that fetches its content **on the server**, so the initial HTML sent to crawlers and the first paint already contain the real title/body — not the old client-only `useEffect` skeleton. `preview/[slug]/` is the one route that opts out of caching entirely (`dynamic = "force-dynamic"` + a cookie-forwarding, `no-store` fetch) and marks itself `noindex`, because it renders unpublished drafts.

- **Server-only data layer — `frontend/src/lib/server-api.ts`.** `serverFetch()` resolves the backend base URL the same way for both modes: monolith uses the in-process plain-HTTP loopback (`WORDJS_MONO_ORIGIN`, default `http://127.0.0.1:4000`); split reads the backend port from `wordjs-config.json` (default 4000); `INTERNAL_API_URL` overrides both. Content loaders (`getPostBySlug`, `getPosts`, `getSettings`, …) are wrapped in React `cache()`, so `generateMetadata()` and the page body share **one** request-scoped backend call instead of fetching the same post twice. The module also exposes SEO helpers (`buildPostMetadata`, `htmlToText`) that are server-safe (no DOM). **Import it only from Server Components / `generateMetadata` — never from a `"use client"` file.**
- **`x-forwarded-host` forwarding (gotcha).** SSR fetches hit the loopback origin, so `serverFetch` names the public host one more hop to the backend: a public read sends the **configured** site address as `x-forwarded-host` / `x-forwarded-proto`, and a cookie-forwarded read relays the inbound ones (read via `next/headers`). The backend believes those headers only from a **trusted hop** (`core/host-policy.js` `requestAuthority`): the mTLS gateway, a loopback peer that addressed a loopback name (`127.0.0.1:4000`, `localhost:4000` — which is what the SSR fetch is), or a peer inside an address-based `trustProxy`. From anyone else the backend judges the request by its own `Host`. Without the relay the backend would see `127.0.0.1:4000` instead of the public host: the address check would still answer (loopback is always accepted), but the CSRF same-origin match and the cookie rules would be computed for the wrong address. An address the site does not answer gets `421 rest_host_not_allowed` (the old `409 migration_required` and its `/migration` page are gone; see [site-address.md](site-address.md)).
- **Content rendering is server-side too.** `frontend/src/components/public/PostContent.tsx` and `HomeContent.tsx` receive the already-fetched data as **props** and are themselves **Server Components**: the editor-authored body renders through `frontend/src/components/content/ContentRenderer.tsx`, which walks `meta._puck_data` and dispatches to the shared, server-compatible block components in `frontend/src/components/content/blocks.tsx` (each wrapped in `SharedBlockShell`). Only the genuinely interactive pieces are client islands in that same directory — `AccordionBlock`, `TabsBlock`, `SearchBarBlock`, `AudioTransport`, `SelfHostedVideo`, `LocalizedDate`, the nav/chrome islands (`NavMenuMobile`, `NavClickSubmenus`, `OffCanvasClient`, `BackToTop`, `TocScrollSpy`), the motion islands (`AnimatedShell`, `IxRuntimeIsland`, `ParticleField`), and `PluginBlockIsland`/`PluginBlockHeavy` for plugin/Symbol blocks — so their chunks code-split away from pages that don't use them. `frontend/src/lib/sanitize.ts` is a **shared** module (no `"use client"`), so `sanitizeHTML` is callable from a Server Component; the `typeof window` branches inside each export pick `sanitize-html` on the server and DOMPurify in the browser. The sanitized-HTML blocks still carry `suppressHydrationWarning` because the two libraries serialize style attributes slightly differently.
- **Metadata & 404s.** Each page exports `generateMetadata` (title template, description, canonical, OpenGraph/Twitter). Missing content calls `notFound()` for a real HTTP 404. Search is a **no-JS GET form** (`action="/search" method="get"`).

---

## 🚀 Gateway

```bash
node gateway/src/index.js   # or, from gateway/: node src/index.js
cd gateway && npm test      # node --test test/*.test.js: proxy/mTLS integration, registration,
                            # worker registry, cluster secret, cluster CA/CSR, rate limit,
                            # purge, security headers, host edge, host-policy parity,
                            # forwarded proto, monolith edge, dispatcher parity
```

Config lives in `gateway/gateway-config.json`: `gatewaySecret`, `gatewayPort`, `gatewayInternalPort`, `gatewayInternalBind` (default `127.0.0.1`), `gatewayEnrollPort` (separate mode), `ssl`, `acme` (`http01Port` for the HTTP-01 listener), and `rateLimit` / `redis` for the public-listener limiter. The cluster certificates are **not** configured there: the gateway reads `cluster-ca.crt`, `gateway-internal.key` and `gateway-internal.crt` from fixed filenames in `gateway/certs/`, falling back to `backend/certs/`, and the `mtls` block the setup orchestrator writes is informational only. See **[gateway.md](gateway.md#configuration)**.

---

## ▶️ Running all three at once

From the repo root:

```bash
npm run dev    # concurrently launches all three: gateway + backend (watch / ts-node) + frontend
```

`npm run dev` uses `concurrently` to bring up the gateway (`dev:gateway` → `cd gateway && node src/index.js`), backend (`dev:backend` → `npm run dev`), and frontend (`dev:frontend` → `npm run dev`) together, with `-k` so killing one tears down the rest.

For a production-style local run, `npm start` runs `scripts/start-split.js`, which brings up the gateway (`gateway/src/index.js`), the backend (`backend/server.js`) and the frontend (`frontend/scripts/start-frontend.js prod`) under one supervisor: each is started again when it exits with the restart code 75, and any of them ending for good stops the others.

> **Tip:** if you'd rather watch the logs of one service at a time, run each in its own terminal — e.g. `cd gateway && node src/index.js`, `cd backend && npm run dev`, `cd frontend && npm run dev` — instead of the combined `concurrently` script.

---

## 🪺 Run modes: split vs monolith

The **same codebase** runs two ways. The modes are **switchable at any time** — both share the same `backend/wordjs-config.json`, the same database, `uploads`/`themes`/`plugins`, secrets, and the same public origin (`http://localhost:3000`, `https://` once TLS is enabled), so **there is no migration to switch**. They are **mutually exclusive** (both bind the public port, default 3000) — run one or the other, not both. **Plugins stay isolated (each `"isolated": true` plugin runs in a separate OS process via `child_process.fork`) in both modes.**

| Mode         | Processes / ports                              | Dev               | Build             | Prod               |
| ------------ | ---------------------------------------------- | ----------------- | ----------------- | ------------------ |
| **Split** | gateway `:3000` + backend `:4000` + frontend `:3001` | `npm run dev`     | per-service build | `npm start`        |
| **Monolith** | one process, one port `:3000` (`monolith.js`)  | `npm run dev:mono`| `npm run build:mono` | `npm run start:mono` |

### Split (3 processes)

What the root `npm run dev` / `npm start` run. The **gateway** (`:3000` public, a Node `cluster` reverse-proxy) sits in front of the **backend** (`:4000`) and **frontend** (`:3001`), and provides clustering, health-checks, load-balancing, an mTLS internal channel, and SSE-aware proxying. Run it with `npm run dev` (dev) / `npm start` (prod) as covered above.

### Monolith (1 process, 1 port)

The repo-root entrypoint **`monolith.js`** mounts the backend Express app (**with** its isolated plugins — each runs in its own forked OS process, never in-process) **and** the Next.js request handler **in-process** — no loopback proxy, no Node `cluster`, and no gateway `/register`. The gateway's still-needed cross-cutting concerns are re-implemented as **local middleware**: `helmet`, `compression` (skipping SSE), a `405` answer for `TRACE`/`TRACK`, SEO rewrites (`/sitemap.xml` → `/api/v1/seo/sitemap.xml`, `/robots.txt` → `…/robots.txt`, `/feed` | `/feed.xml` | `/rss.xml` → `…/feed.xml`), the site-address edge check (`gateway/src/host-edge.js`), and `X-Forwarded-Host` pinning for CSRF. It serves **one HTTPS port reusing the gateway's certificate** (HTTP fallback; set **`WORDJS_HTTP=1`** to force the public port to plain HTTP — `resolveSSL()` returns no cert), plus a **loopback-only HTTP listener** for the frontend's server-side (SSR) API calls.

```bash
npm run dev:mono     # dev: Next dev HMR + ts-node backend
npm run build:mono   # compiles backend to dist/ + runs next build
npm run start:mono   # prod: runs the compiled build
```

Internally, the backend `src/index.ts` skips its self-listen and gateway self-register when embedded (`process.env.WORDJS_EMBEDDED='1'`, set by `monolith.js`) and instead exposes `initialize()`; `monolith.js` also sets `WORDJS_MODE='mono'`.

### Which to choose

- **Monolith** — the simplest single-artifact deploy: one VM/container, TLS via its built-in HTTPS or a single reverse proxy in front.
- **Split** — scale the services independently and get the gateway's clustering, health-checks, and load-balancing (all three on **one** host).
- **Separate mode** — the split spread across **different** machines, joined via gateway-minted join tokens (mTLS). See [Separate mode (multi-node)](#-separate-mode-multi-node) below.

### Opening the dev site from another device

The site answers its main address, its declared other addresses, `localhost` / loopback, and any IP address (`hostPolicy.ipLiterals: any`, the default), so a phone on the LAN can open `https://192.168.1.11:3000` with no configuration. `NODE_ENV=development` adds two things: `*.localhost` names, and the named hosts listed in `WORDJS_DEV_ORIGINS` (comma-separated, e.g. `WORDJS_DEV_ORIGINS=devbox.test`). In development every accepted address may also sign in; in production IP addresses, tunnel names and `.local` names may not by default. `next dev` serves its own chunks and HMR socket only to the hosts `frontend/next.config.ts` computes from the same policy (`allowedDevOrigins`: this machine's addresses, the main address, the aliases, `WORDJS_ALLOWED_HOSTS` and `WORDJS_DEV_ORIGINS`); it is evaluated when `next dev` starts, so restart it after adding a name. Everything else gets `421`. See [site-address.md](site-address.md).

---

## 🔧 Setup orchestrator

`setup/index.js` is the autonomous installer/migrator. It generates the **mTLS cluster CA and per-service certificates** (CNs `gateway-internal`, `backend`, `frontend`) and writes the shared `gatewaySecret`/ports into both `backend/wordjs-config.json` and `gateway/gateway-config.json`.

```bash
npm run setup     # node setup/index.js --install
npm run migrate   # node setup/index.js --migrate
```

`npm run migrate` delegates to `backend/scripts/migrate.js`: it applies any pending DB **schema** migrations to the configured database without booting the server (compiled `dist/` if present, else ts-node on `src/`). It is **idempotent** — the same migrations also run automatically at boot — so it's safe to run ahead of a rollout in a deploy pipeline. It does **not** switch DB *drivers* (the SQLite ↔ PostgreSQL data copy); that is a separate runtime operation in the admin **DB Migration** route (`/api/v1/db-migration/*`).

---

## 🧭 Feature areas: where to start

Short pointers for the newer subsystems. Each has its own guide; the code paths are where to begin reading.

| Area | Entry points | Try it locally | Guide |
| --- | --- | --- | --- |
| **GraphQL** | `backend/src/routes/graphql.ts`, `backend/src/core/graphql/` (schema, mutations, resources, subscriptions, REST dispatch, depth/cost/mutation limits) | `POST /api/v1/graphql` with `{ "query": "…" }`, `GET /api/v1/graphql/stream` for subscriptions; limits via `WORDJS_GRAPHQL_MAX_DEPTH` / `_COST` / `_TOKENS` / `_MUTATIONS`. Parity with REST is pinned by `src/tests/graphql-api.test.ts`, `graphql-mutations.test.ts`, `graphql-resources.test.ts` and `graphql-subscriptions.test.ts` | [graphql.md](graphql.md) |
| **MCP server** (AI agents) | `backend/src/routes/mcp.ts`, `backend/src/core/mcp-server.ts`, `backend/src/core/agent-capabilities.ts` | Create a connection in **Admin → AI agents** (`/admin/agents`) to get a `wja_…` token, then point an MCP client at `POST /api/v1/mcp`. Tests: `src/tests/agents-mcp.test.ts` | [ai-agents.md](ai-agents.md) |
| **AI provider** + editor suggestions | `backend/src/core/ai-provider.ts`, `backend/src/core/ai-suggest.ts`, `backend/src/routes/ai.ts` | Configure a provider in **Settings → AI** (`/admin/settings/ai`, i.e. `PUT /api/v1/ai/settings`), then use "Suggest with AI" in the editor (`POST /api/v1/ai/suggest`); plugins reach it through `wordjs.ai.complete(...)` with the `ai:use` grant. Tests: `src/tests/ai-provider.test.ts` | [ai-provider.md](ai-provider.md) |
| **Webhooks** | `backend/src/models/Webhook.ts` (`WEBHOOK_EVENT_GROUPS`, 31 events), `backend/src/core/webhook-payloads.ts`, `backend/src/routes/webhooks.ts` | **Admin → Webhooks**, or `GET /api/v1/webhooks/events` for the catalogue; **Send test** (`POST /api/v1/webhooks/:id/ping`) delivers a `ping`. Tests: `src/tests/webhooks.test.ts`, `webhook-events.test.ts` | [webhooks.md](webhooks.md) |
| **Multisite** | `backend/src/core/network.ts`, `network-sites.ts`, `site-context.ts`, `site-resolver.ts` | **Settings → Network** (or `npm run network -- enable --admin <login>` and a restart; any engine but `sqlite-legacy`), then **Admin → Network**. Self-restart: `src/core/restart.ts`. Tests: `src/tests/network-panel-switch.test.ts`, `src/tests/multisite-isolation.test.ts`, `multisite-plugins.test.ts`, `multisite-engine-{sqlite,postgres,mysql}.test.ts` (Postgres/MySQL via `PGHOST`/`MYSQL_HOST`), `tests-integration/multinode-network.integration.ts` | [multisite.md](multisite.md) |
| **Media offload** (S3 / CDN) | `backend/src/core/media-storage.ts`, `media-storage-migrate.ts`, `backend/src/routes/media-storage.ts` | **Settings → Media storage**: point it at a local MinIO bucket, **Test connection**, then **Move to the bucket** (or `WORDJS_MEDIA_*` and `npm run media -- test` / `offload`) | [media-storage.md](media-storage.md) |

---

## 🌐 Separate mode (multi-node)

Beyond the on-one-host **split** and single-process **monolith** above, the three services can run on **different machines**, joined into one cluster over mutual TLS. Instead of hand-copying certs, the gateway acts as the cluster CA and issues each node an identity via a **single-use join token** (kubeadm-style). Two **root** scripts drive it:

```bash
# On the gateway machine (mints the cluster CA + a role-bound token):
npm run cluster init                 # = node scripts/cluster.js init
npm run cluster token backend        # print the paste-ready node-join command

# On the new backend/frontend machine (one tokened /enroll call → mTLS identity):
npm run node:join -- --role backend --gateway <gw-ip> --token <token> --ca-hash <sha256> --advertise <this-ip> --start
```

The joining node generates a CSR, calls the gateway's token-enrollment listener (`gatewayEnrollPort`, default **3101** — separate from the strict mTLS `/register` listener on 3100), and receives a signed `CN=<role>` cert + the cluster CA + bootstrap config; it then registers over mTLS and the gateway starts proxying to it. The **canonical guide** is **[separate-mode.md](separate-mode.md)**; the scripts are detailed in **[cli.md](cli.md)** § 6a and the trust root in **[core-modules.md](core-modules.md)** § 10.

---

## 📥 WordPress importer (WXR)

To migrate an existing WordPress site, import its **WXR** export (the `Tools → Export` `.xml`). The importer maps WordPress entities onto WordJS models:

| WordPress     | WordJS                                                            |
| ------------- | ---------------------------------------------------------------- |
| `wp:author`   | `users` (random password — must be reset; matched by login/email) |
| `wp:category` | `terms` (taxonomy `category`, with parent hierarchy)             |
| `wp:tag`      | `terms` (taxonomy `post_tag`)                                    |
| `wp:term`     | `terms` (custom taxonomies, best-effort); menus when the taxonomy is `nav_menu` |
| `item`        | `posts`/`pages` (+ post meta, term relationships, threaded comments) |
| `attachment`  | media library entries (see the `media` option)                   |
| `nav_menu_item` | menu items on the imported menus (`backend/src/core/wxr-menus.ts`) |

- **Core:** `backend/src/core/wxr-import.ts` exposes `parseWxr`, `analyzeWxr` (dry-run counts), and `importWxr`.
- **Routes** (`backend/src/routes/import.ts`, admin-only, `multipart` field `file` = the `.xml`):
  - `POST /api/v1/import/wordpress/analyze` — dry-run; parses and returns entity counts without writing anything.
  - `POST /api/v1/import/wordpress` — runs the import (refused `403 rest_token_management_forbidden` to an API token, and `403 rest_account_bound_session` to a session started at an address other than the main one). Form options: `defaultAuthorId` (defaults to the importing admin), `importComments` (`1`/`0`, default on), `media` (`download` fetches every attachment into the media library — https only, 50 MB per file, 1 GB per run, under the SSRF guard; `link` creates the records and keeps the remote URLs; `skip` imports no attachments), `allowHttp` (`1`/`0`, default off — admits `http://` sources, never a private address), `allowPrivateSource` (`1`/`0`, default off — downloads from the export's own host on a private network; primary site only, or anywhere with `WORDJS_IMPORT_ALLOW_PRIVATE_SOURCE=1`, otherwise `403 private_source_not_allowed`), and the legacy `importAttachments` (`1`/`0`), used only when `media` is absent (`1` = `download`, anything else = `skip`).
- **Admin UI:** `/admin/import` (sidebar **Import** in `frontend/src/components/Sidebar.tsx`).

Behaviour: **idempotent / re-runnable** — existing users (by login/email), terms (by slug+taxonomy), posts (by slug+type), attachments (by source URL, then slug) and menu items are matched and reused, not duplicated (a re-run downloads no media again); the import is deliberately **not** wrapped in one DB transaction (it's resumable and per-item failures are collected, not fatal). Original publish dates are preserved, and classic-editor content gets a light `wpautop`. The WXR carries only media URLs, not the binaries, so attachments follow `media`: a request that sends neither `media` nor `importAttachments` skips them, while the admin screen preselects `download`. Pingback/trackback and trashed comments are skipped; spam comments are kept as spam.

---

## ⏱️ Performance budgets, and calibrating them per platform

There are three performance gates, and they measure different things:

| Command | What it enforces | Where |
| --- | --- | --- |
| `cd backend && npm run perf:f0` | Five **absolute p95 millisecond** ceilings for content operations | `backend/f0-performance-budgets.json#contentMilliseconds` |
| `npm run perf:bench:enforce` | HTTP steady state, as a **ratio to `/healthz`** measured in the same run (needs a **production** build running — dev numbers are meaningless, Next's caches do not persist in dev) | `backend/f0-baseline.json#performanceBudget.httpSteadyState` |
| `backend/src/tests/f6-performance-budget.test.ts` (runs inside `npm test`) | The four F6 plan operations — creation, update, query, render — as a **ratio to a same-run reference workload** (ten single-row inserts through the active driver), judged by **this platform's** calibration | `backend/f0-baseline.json#performanceBudget.operations` (shared) and `#performanceBudget.calibrations.<platform>` (ratios) |

The ratio form exists because **a millisecond is a property of the machine**: a slower host inflates numerator and denominator together, so the ratio survives repeated runs on one machine, while a real regression moves the numerator alone. The absolute ceilings survive as a secondary catastrophe check and may never be looser than the F0 file they descend from — `backend/scripts/verify-f0-baseline.ts` enforces that descent.

### One calibration per platform

A ratio is stable across runs on **one** host, not across hosts. The denominator is ten **autocommit** inserts, so it moves with what a durability flush costs on the host filesystem, while two of the four numerators (query and render) are mostly CPU. The first budget was minted on one Windows laptop and judged on the Linux runners too, and it flapped exactly there: the Linux reference reads ~0.22 ms against Windows' ~0.37 ms, so `contentRender` — about 0.03 ms a call, the noisiest operation — failed the Backend job at 0.183× and 0.187× against a 0.18× ceiling on code that had not changed, and reached 0.216× across 104 rounds the CI perf job had recorded.

So `performanceBudget` keeps the host-independent fields once (methodology, the reference bounds, call sites, absolute ceilings, F0 descent) and each platform carries its own observations and ratio ceilings under `calibrations.<process.platform>`, with its own `measuredOn` (rounds, `ceilingFactor`, run-to-run spread). The committed calibrations are:

- **`linux`** — minted from **104** one-round artifacts the CI perf job had already recorded on `ubuntu-latest`, ceilings at **1.5×** the worst round (the noise factor alone). `verify-f0-baseline.ts` **requires** it, because every CI job that runs the harness runs on Linux.
- **`win32`** — the original eight rounds on an idle Windows 11 host, ceilings at **2.0×** the worst round. The extra margin was an allowance for being judged on Linux too; it no longer has that job, so re-minting it locally at 1.5× is the next step (`marginNote` says so in the file).

A platform with **no** calibration (macOS, for instance) does not borrow another platform's numbers: the ratio comparison is reported as **skipped** with the reason, while the absolute ceilings, the denominator bounds and the operation sets are still enforced there.

The `Performance budgets (Linux, enforced; calibrate on dispatch)` job in `ci.yml` runs the harness on `ubuntu-latest` and, on every pull request (and tag and daily run), measures **one** round and **enforces** the `linux` calibration, printing each observation next to its ceiling and uploading the raw numbers as an artifact. It is not a required check: the Backend job's `npm test` and the F6 phase suites enforce the same calibration inside required checks. `workflow_dispatch` with `calibrate: true` runs eight rounds and mints a fresh `linux` calibration.

### Calibration flow: measure → mint → paste → PR

1. **Measure.** Either use the rounds CI already recorded — every run uploads a one-round `perf-calibration.json` artifact — or dispatch Actions → *CI* → *Run workflow* with **`calibrate`** ticked, which runs **eight** rounds in one job.
2. **Mint.** From recorded artifacts, download them into one directory and reduce them locally:
   `node backend/scripts/perf-calibrate.mjs --calibrate --platform linux --from <dir>`. Only rounds measured on that platform, with the committed methodology and the committed operation set, are used; every other artifact is listed as refused with the reason. A dispatched calibration run does the same reduction itself.
3. **Paste.** Copy the output's **`.calibration`** over `performanceBudget.calibrations.<platform>` in `backend/f0-baseline.json` (the artifact also carries the whole `.performanceBudget` with only that platform replaced). Ceilings come out at **1.5×** the worst round. A re-mint that is **looser** than the committed ceiling for that platform is reported as an error: either the code got slower or the measuring host was noisier, and the PR has to say which.
4. **PR.** Nothing is written by CI on purpose: a budget change is a review decision, and both `backend/src/tests/f6-performance-budget.test.ts` and `npm run verify:f0` re-check the pasted block (ceiling inside `methodology.ceilingMarginRange`, every operation calibrated, measured and budgeted in both directions, the reference observation strictly inside the shared bounds, no observed p95 at or above its absolute ceiling, no F6 ceiling looser than the F0 one it inherits).

Run the same thing locally with:

```bash
node backend/scripts/perf-calibrate.mjs --enforce               # one round, print the table, fail if over
node backend/scripts/perf-calibrate.mjs --calibrate --rounds 8  # mint a calibration for THIS host
```

Two things the script deliberately will not do. It **does not measure anything itself** — it spawns `backend/src/tests/f6-performance-budget.test.ts` (with `WORDJS_F6_PERF_PRINT=1`, which makes that suite emit its run as one JSON line), or reads rounds that same harness already emitted, and only repeats and reduces, so the calibration can never come from a harness other than the one CI enforces with. And it **never raises `maximumMillisecondsP95`**: those absolute ceilings descend from `f0-performance-budgets.json`, so a p95 that has grown past one is reported as a finding and exits non-zero, rather than being legislated away.

Measure on an **idle** host. A round takes about **2.5 seconds** (10 warmups, 150 reference samples, 60 samples per operation, 10 % trimmed mean — all read from `performanceBudget.methodology`, so the harness and the budget cannot drift apart), so eight rounds cost under a minute and there is no reason to skimp. A busy machine, on the other hand, produces ratios that are noise: measured back to back on the same laptop, `contentQuery` read 1.02× idle and 2.04× while a full test suite was running — over its 1.72× ceiling, on identical code.

---

## 🤖 CI

`.github/workflows/ci.yml` runs its jobs in parallel on every pull request, on `v*` tags and once a day on `main` (`17 6 * * *`, Node 22), plus a `workflow_dispatch` entry point whose only input is `calibrate` (see § Performance budgets above). A newer push cancels the run it supersedes (the daily run has its own concurrency group). `main` requires the merge-carrying checks to pass **and the branch to be up to date with `main`**: when `main` moves, merge it into your branch and let CI run again.

The backend, gateway, frontend, and install-channel (`packages/create-wordjs`) jobs each run an **audit gate** — `node scripts/ci-audit.mjs`, a wrapper that runs `npm audit --omit=dev --audit-level=high --json` in the job's working directory with a per-attempt timeout and one retry — that fails on any high/critical **production** dependency CVE (and on any unrecognised audit failure). Only a confirmed npm advisory-service outage across both attempts is allowed through: the step then emits `::warning::` annotations and passes, so a registry outage does not make the whole repository un-mergeable. Then:

- **Gates that travel (`gates-travel`):** a checkout-only job (no npm, no database) that asserts every file on an explicit manifest of required gates is present and tracked by git, and that every tracked test file is actually run by one of the suites this workflow invokes — plus a check that every job in every workflow declares a `timeout-minutes` (GitHub's default is six hours, where a hang is indistinguishable from a slow run).
- **Backend:** audit gate → strict typecheck (`tsc --noEmit`) → **lint** (`npm run lint`) → **build** (`npm run build`) → the seven **phase verifiers** `npm run verify:f0` … `verify:f6` (one per ADR under `documentation/adr/`, sources in `backend/scripts/verify-f*.ts`) → **license gate** (`license-checker --production --failOn 'AGPL;SSPL'`) → unit tests (`npm test`, in eight parallel `--test-shard=k/8` jobs — `cd backend && npm test -- --test-shard=3/8` runs exactly the files of the third leg; the steps around them run once in `backend-gates`, and the required **Backend (typecheck + test)** check is an aggregate that fails unless every shard and the gates passed; the **coverage ratchet** — the suite in four shards under `NODE_V8_COVERAGE`, merged by `npm run test:coverage:report` with the floor of `test:coverage:check`, with `coverage/lcov.info` uploaded as an artifact — runs only in the **daily scheduled run and on manual dispatch**, in the **Backend coverage** jobs, and a failed daily run opens or comments on a `ci-daily` issue (*Daily CI run failed on main*); both run with `WORDJS_CI_DB=1` against a `mysql:8` service container, so the `postgres` + `mysql` driver-conformance blocks **hard-fail** instead of skipping — the only CI coverage of the SQLite→MySQL translation layer) → the **F0 content performance budgets** (`npm run perf:f0`, enforced against `backend/f0-performance-budgets.json`) → **integration tests** (`npm run test:integration`) against real `postgres:16` + `redis:7` service containers → **marketplace catalog integrity** (re-runs `node backend/scripts/build-marketplace.js`, then `node backend/scripts/verify-marketplace.js --rebuild`: it re-hashes every zip on disk against its catalog entry's sha256/size, compares the manifest inside each zip with the entry, requires every declared frontend entry to have its compiled `dist/*.bundle.js` in the package, rejects packages carrying a plugin's runtime `data/` or exceeding the installer's 50 MB cap, rejects unreferenced leftovers in `dist/`, and — via `--rebuild` — requires a second build of unchanged sources to be byte-identical. `marketplace/dist/` is a gitignored build artifact published as Release assets by `release.yml`, not committed to the repo).
- **Multi-node coherence (`multinode`):** boots two backend cores as **separate OS processes** against one shared `postgres:16` + `redis:7` (`npm run test:multinode`) and asserts that an option/role change written on node A is observed on node B through the Redis bus — the cross-process path the single-process `coherence.integration.test.ts` cannot cover. It also `docker compose config -q`-validates the container stack.
- **Gateway:** audit gate → tests (`node --test test/*.test.js`).
- **Install channel (`install-channel`):** `packages/create-wordjs`, the `npx create-wordjs` installer published to npm — audit gate → its own `npm test` (`node --test test/*.test.js`), wrapped in a guard that fails the step if the run reported zero tests (so a glob that matches no files cannot pass by absence) → `node index.js --help` to prove the published bin still boots. This is the only job that audits the `create-wordjs` package's dependencies (the workspace-level audits do not cover it).
- **Frontend:** audit gate → **generate plugin registries** (`generate-plugin-registry.js` + `generate-admin-plugin-registry.js` + `generate-verso-plugin-registry.js` + `generate-portal-plugin-registry.js`, so type-check/lint/build only reference the checked-out plugins) → two **anti-drift gates** that regenerate a committed artifact and `git diff --exit-code` it (`backend/public/theme-tokens.json` via `scripts/generate-token-manifest.js`, and `frontend/src/lib/assetVersion.generated.ts` via `scripts/generate-asset-version.js`), each preceded by a `git ls-files --error-unmatch` guard so the diff can never be vacuously green on an untracked file → strict typecheck (`tsc --noEmit`) → lint → **vitest** (`npm run test`) → production build (`next build`) → the **coverage ratchet** (`npm run test:coverage`, threshold in `frontend/vitest.config.mts`, `coverage/lcov.info` uploaded as an artifact). (There is no vendored-editor build step any more: Verso is plain in-tree source under `frontend/src/components/verso/` + `frontend/src/lib/verso/`, compiled by `next build` like the rest of the app.)
- **Verso E2E (`verso-e2e`):** Playwright (chromium, headless) against an ephemeral plain-HTTP monolith that Playwright's own `webServer` starts (`npm run dev:mono` with `WORDJS_HTTP=1`); the `setup` project installs the instance through `WORDJS_INSTALL_TOKEN` and logs in by API, sharing `storageState` with the specs. Traces are uploaded as an artifact on failure.
- **Compiled-bundle smoke-boot (`bundle-boot`):** builds the real release bundle (`npm run bundle-release`) and **deploys it in every mode** — monolith, split, and cluster enrollment — via `scripts/smoke-deploy.sh`, so a file that lives in `src/` but is stripped from the compiled `dist/` fails the PR instead of the release. This is the only job that runs the packaged **compiled** artifact rather than `ts-node` source; it mirrors the same step in `release.yml`.
- **Docker image (`docker-image`):** checks that the deployment templates and the Helm chart parse and render, builds the image (which runs the whole product build), boots the container, reads its health endpoints and completes the install headlessly with the install token (the same install request as `scripts/smoke-deploy.sh`) — the container-shaped sibling of `bundle-boot`. Not a required check.
- **Performance budgets (`perf-budgets`):** runs the F6 in-process performance harness on `ubuntu-latest`, prints every observed ratio/p95 next to its ceiling and **enforces** the committed `linux` calibration on every run; the raw numbers are uploaded as `perf-calibration.json`, which is also what a later `perf-calibrate.mjs --calibrate --from` reduces. On `workflow_dispatch` with `calibrate: true` it runs eight rounds and mints a fresh `linux` calibration. **Not a required check** — the Backend job and the F6 phase suites enforce the same calibration inside required checks; see § Performance budgets above for the measure → mint → paste → PR flow.

The license gate keeps the distribution MIT-clean by failing on network-copyleft (AGPL/SSPL) production dependencies.

Two more workflows gate every pull request (and run on manual dispatch): **`.github/workflows/sandbox-parity.yml`** certifies the production plugin-sandbox launch path on real kernels across four runners (Linux current + Ubuntu 22.04 for Landlock+seccomp, macOS 14 for Seatbelt, Windows for AppContainer) via `backend/scripts/verify-sandbox-parity.mjs`, which loads the **compiled** `backend/dist/core` modules rather than a duplicate probe; and **`.github/workflows/f6-certification.yml`** re-runs the phase suites against all three database engines and guards the certification matrix against being quietly shrunk. **`.github/workflows/flake-hunt.yml`** is `workflow_dispatch`-only — a diagnostic that re-runs the backend suite N times, not a gate. **`.github/workflows/dependency-audit.yml`** runs on a schedule instead of on push/PR: daily at 04:41 UTC (plus `workflow_dispatch`) it runs the same `ci-audit.mjs` gate across **all six** workspaces — including the root and `setup`, which `ci.yml` does not audit — and, when a leg fails, opens or comments on a `Dependency audit failed (<date>)` issue naming the affected workspaces and linking the run.

A separate **`.github/workflows/codeql.yml`** runs **CodeQL** static analysis (SAST, `security-and-quality` queries, JavaScript/TypeScript) on pull requests, pushes to `main` and a weekly schedule, reporting findings to the repo's **Security** tab without blocking merges.

---

## 📦 Building a downloadable release

WordJS ships **pre-compiled** downloadable bundles so recipients never have to build. To produce one locally:

```bash
npm run install:all     # install every workspace (needs dev deps — the build compiles TS/Next)
npm run bundle-release   # = node scripts/make-release.js
```

`scripts/make-release.js` builds the frontend (`next build` → `.next`), compiles the backend (`tsc` → `dist/`), bundles the plugins (`node scripts/build-plugin.js --all`), then zips **everything except** `node_modules`, secrets, local config (`wordjs-config.json`, certs, DB, logs) and the `marketplace/` tree (marketplace plugins are distributed as separate release assets, never inside the core bundle) into **`release/wordjs-compiled-release.zip`** (with a self-contained `INSTALL.md` written into the bundle).

Anything git does not track is left out as well — only the gitignored build outputs the bundle needs (`backend/dist`, `frontend/.next`, the generated plugin registries) ship regardless — so untracked plugin and theme directories in your working tree are not copied, and nothing in the packager names them. Where git cannot list the tracked files (git is missing or refuses the repository, or the tree was copied without `.git/`, as in the Docker build context), the packager says so and falls back to its built-in exclusion list; to keep private paths out in that case too, list them in a **`.release-exclude`** file at the repository root — gitignored and never bundled, one path or name per line, `#` for comments. The build outputs are generated from the plugins installed in the tree you build from, so package a release from a tree with no private plugins installed.

The frontend build does not depend on what runs on your machine. It is **hermetic**: `frontend/.next/cache` is deleted first and `next build` runs with `WORDJS_HERMETIC_BUILD=1`, so the reads made while prerendering never reach a local backend and ignore your `wordjs-config.json`, and the prebuild plugin registries list only the plugins git tracks — no untracked or private plugin folder is compiled in, and no running backend is asked which plugins are active (`frontend/scripts/hermetic-plugins.js`). Your shell's `NEXT_PUBLIC_*` variables are dropped from the build, and the packager refuses to start while a `frontend/.env*` file that a production build loads sets one, since Next would inline it into the bundle. After the build it refuses to finish if the output shows a trace of a live backend or a plugin module git does not track (`scripts/release-hermetic-check.js`). If that check fires, something read the machine instead of the checkout: fix that read rather than stopping the backend, which only hides it. Without git (no `.git` in the tree) the plugin selection falls back to every folder on disk and the packager says so.

Marketplace plugins (sources under `marketplace/plugins/`) are packaged separately by `npm run build:marketplace` (= `node backend/scripts/build-marketplace.js`), which emits **deterministic** per-plugin zips plus `marketplace-index.json` (sha256 per entry, fixed zip timestamps, no generated-at field) into `marketplace/dist/` — a **gitignored build artifact**, not committed. The release workflow publishes it as **GitHub Release assets**, and the backend's default marketplace source is `releases/latest/download/` (admin-overridable via the `marketplace_sources` option); the admin **Marketplace** tab consumes that catalog (see `documentation/deployment.md`). CI re-runs the builder to confirm it still builds deterministically (see § CI above).

The recipient unzips, then — **no build step** — runs `npm run release:install` (installs runtime deps only, `--omit=dev`), starts with `npm run start:mono` (single process on `:3000` — plain HTTP unless `gateway/gateway-config.json` enables TLS) or `npm start` (3-service split), and finishes in the browser install wizard (pick a database — SQLite, PostgreSQL, or MySQL/MariaDB — and create the admin). No secrets ship; they're generated locally at install.

In CI, pushing a `v*` tag triggers `.github/workflows/release.yml`. Its `verify` job repeats CI's audits, typechecks and unit tests first, and nothing is built or published unless it is green; the build job then runs `npm run ci:all` (the CI counterpart of `install:all` — `node scripts/ci-install.mjs`, a parallel `npm ci` across the five workspaces) + `bundle-release`, then `npm run build:marketplace`, and publishes a GitHub Release with `wordjs-<tag>.zip` **plus the marketplace assets** (`marketplace/dist/*` — one zip per plugin + `marketplace-index.json`) and a **CycloneDX SBOM** (`wordjs-sbom.cdx.json`, generated by a SHA-pinned `anchore/sbom-action` step) attached; `workflow_dispatch` builds the same bundles as workflow artifacts only (`wordjs-compiled-release` + `wordjs-marketplace`, no Release). On version tags a final `npm-publish` job publishes `create-wordjs` to npm (version synced to the tag) with **npm trusted publishing**: the job's short-lived GitHub OIDC token is exchanged for a one-time publish credential (`id-token: write`, npm ≥ 11.5.1), so no npm token is stored in the repository, and provenance is attached. It needs a trusted publisher configured once on npmjs.com (package `create-wordjs` → Settings → Trusted publishing → GitHub Actions: `jaimemartinez` / `wordjs` / `release.yml`). A failed publish fails the job, so a release can never go green while the install channel stays on the previous version. If a tag's GitHub Release went out but its npm publish did not, run the workflow manually from `main` with the `publish_tag` input (e.g. `v2.3.0`): that run skips verify and build and only publishes `create-wordjs` for the existing tag.

---

## 🔭 Deferred dependency migrations

Most dependency bumps are applied, but two larger migrations are **deferred and tracked as open PRs**, so don't be surprised that the tree is still on the older majors:

- **Express 4 → 5** (backend + gateway).
- **TypeScript 5 → 6** (frontend).
