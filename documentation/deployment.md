# Production Deployment Guide 🚀

WordJS is designed to be easy to deploy. It defaults to a file-based **SQLite** database for zero-config startups, but fully supports **PostgreSQL** and **MySQL / MariaDB** for external-database needs.

---

## 🧭 Deployment Modes: Split, Monolith & Separate

<div align="center">

<img src="../docs/media/deploy-modes.svg" alt="Monolith runs everything in one process; split runs the gateway, backend and frontend as separate processes on one machine; separate spreads them across machines joined by mutual TLS" width="900">

</div>

The **same codebase** runs as **two mutually-exclusive process models** — **Split** and **Monolith** — and you can switch between them **at any time** with **no migration**. Both share the same `backend/wordjs-config.json`, the same database, the same `uploads`/`themes`/`plugins`, the same secrets, and the same public origin (default `http://localhost:3000`, `https://` once TLS is enabled). They are **mutually exclusive** because both bind the public port (default `3000`), so run one or the other. A third topology, **Separate**, is Split spread across **different machines** (joined by gateway-minted join tokens — see below).

In **both** modes, plugins marked `"isolated": true` run **in a separate OS process** (`child_process.fork`) behind the `wordjs` capability bridge — that behavior is identical. See **[Plugin Sandbox & Memory Caps](#-plugin-sandbox--memory-caps)** for the operator-facing knobs.

### Split (3 processes — what the root `npm start` / `npm run dev` run)

The gateway (`:3000`, public) + backend (`:4000`) + frontend (`:3001`). The gateway is a Node `cluster` reverse-proxy that provides clustering, health-checks, load-balancing, an mTLS internal channel, and SSE-aware proxying.

On one machine the frontend listens on **loopback only** (`127.0.0.1:3001`, registered with the gateway as such) and its server-side reads go to the gateway **over loopback** — never out through the public address and back in through a proxy in front. A routable `advertiseHost` in the frontend's config keeps it on every interface, `WORDJS_FRONTEND_BIND` names the address explicitly, and `internalApiUrl` / `INTERNAL_API_URL` still choose the SSR base. The backend's own port is `PORT` (environment), else `port` in `wordjs-config.json`, else `4000`; the install keeps the ports the config already names.

- **Dev:** `npm run dev`
- **Prod:** `npm start` (`scripts/start-split.js`: one supervisor for the three, `[GATEWAY]` / `[BACKEND]` / `[FRONTEND]` output; each one is started again when it asks for a restart, a crashed gateway comes back with a backoff, and any other process ending for good stops all three)

### Monolith (1 process, 1 port `:3000` — what `npx create-wordjs` starts)

A single artifact via the repo-root entrypoint `monolith.js`. It mounts the **backend Express app** (with its isolated plugins, each running in its own forked OS process) **and** the **Next.js request handler** **in-process** — no loopback proxy, no Node `cluster`, no gateway `/register`. The gateway's still-needed cross-cutting concerns are re-implemented as **local middleware**: `helmet`, `compression` (skipping SSE), a `405` answer for `TRACE`/`TRACK`, SEO rewrites (`/sitemap.xml` → `/api/v1/seo/sitemap.xml`, `/robots.txt` → `.../robots.txt`, `/feed` | `/feed.xml` | `/rss.xml` → `.../feed.xml`), and `X-Forwarded-Host` / `X-Forwarded-Proto` pinning for CSRF. It serves **one HTTPS port** reusing the gateway's certificate (HTTP fallback), plus a loopback-only HTTP listener for the frontend's server-side (SSR) API calls.

- **Dev:** `npm run dev:mono` (Next dev HMR + `ts-node` backend)
- **Build:** `npm run build:mono` (compiles backend to `dist/` + runs `next build`)
- **Prod:** `npm run start:mono` (runs the compiled build)

> **How it works internally:** `monolith.js` sets `WORDJS_EMBEDDED=1` (and `WORDJS_MODE=mono`); the backend's `src/index.ts` detects this, skips its own self-listen and gateway self-register, and exposes `initialize()` for in-process mounting.

### Separate (split across different machines)

**Split** can also run with the three services on **different hosts** — a gateway box, a backend box, and a frontend box — joined into one cluster. Because the tiers talk over **mutual TLS**, each node needs a cert signed by a shared cluster CA; WordJS bootstraps that trust with **single-use join tokens** (like `kubeadm join`) instead of hand-copying certs. **One command per machine:**

```bash
npx create-wordjs@latest gateway --host <gateway-ip>     # machine 1: cluster CA + prints ready-to-paste join commands
npx create-wordjs@latest join backend  --gateway <ip> --token <t> --ca-hash <fp> --advertise <backend-ip>
npx create-wordjs@latest join frontend --gateway <ip> --token <t> --ca-hash <fp> --advertise <frontend-ip>
```

Each command downloads the pre-compiled release (verifying its SHA-256 against the release's `.sha256` asset), enrolls the machine and starts its service. `--ca-hash` is **required** by `join`: the gateway must present exactly that cluster CA before the token is sent (there is no trust-on-first-use opt-out). Under the hood (and the manual path from a source checkout — `scripts/cluster.js init` / `token`, `scripts/node-join.js`): the gateway mints the CA (key kept `0600` on the gateway) and per-role single-use tokens; each node makes one `POST /enroll` call with a CSR, receives a signed `CN=<role>` cert + the cluster CA + bootstrap config, then starts and registers over mTLS.

One backend + one frontend per gateway needs **no** shared database or filesystem — SQLite stays on the single backend and the frontend reaches uploads through the gateway. Scaling a role to **N** replicas is a further step (Postgres + Redis + shared FS). Full step-by-step (npx quickstart + manual procedure): **[separate-mode.md](separate-mode.md)**; horizontal scaling: **[multi-node.md](multi-node.md)**.

### Which one should I pick?

| | **Monolith** | **Split** |
|---|---|---|
| **Best for** | Simplest single-artifact deploy: one VM/container | Scaling services independently |
| **Processes / ports** | 1 process, 1 public port (`:3000`) | 3 processes (`:3000` / `:4000` / `:3001`) |
| **TLS** | Built-in HTTPS, or a single reverse proxy in front | Reverse proxy / Cloudflare in front of the gateway |
| **You get** | Minimal footprint, fewer moving parts | Gateway clustering, health-checks, load-balancing, mTLS internal channel |

> Steps **1–4** below (clone, build, plugin frontends, configure) apply to both modes. The split-specific PM2 layout is in **[Run in Production](#-run-in-production)**; for monolith you run a single process (`npm run start:mono`, e.g. under PM2 as `pm2 start npm --name wordjs -- run start:mono`).

---

## 📦 Releases & Distribution

WordJS ships **downloadable, pre-compiled bundles** so an operator can deploy without cloning the repo or building anything locally. If you just want to run WordJS, grab a release ZIP instead of following the from-source installation steps below.

> **Latest release:** [v2.12.0](https://github.com/jaimemartinez/wordjs/releases) at `github.com/jaimemartinez/wordjs/releases`.

### Versioning policy

WordJS follows [Semantic Versioning](https://semver.org/) (`MAJOR.MINOR.PATCH`):

- **Patch** (`2.9.0` → `2.9.1`): fixes only — nothing new for an administrator or a plugin author to learn.
- **Minor** (`2.9.0` → `2.10.0`): a new feature, screen, API or option, backwards compatible. A release
  whose [Unreleased] section has anything under *Added* is a minor.
- **Major** (`2.x` → `3.0.0`): a change that breaks something that worked — an API, a config key or a plugin
  contract — without a compatible path.

Something an operator must act on during an upgrade (a raised Node.js floor, database TLS now verified)
gets a **⚠️ Upgrade note** in that release's CHANGELOG section, whatever the bump. Marketplace plugins are
versioned on their own, by the same rules, in their `manifest.json`. A version is released only with no
known open bug in it.

A release bumps, in one pull request: the `version` of the root, `backend` and `packages/create-wordjs`
`package.json` (and their lockfiles), the [Unreleased] heading of `CHANGELOG.md` to `## [x.y.z] - <date>`,
`deploy/helm/wordjs/Chart.yaml` (`appVersion` to the release, `version` — the chart's own — by one patch),
the image-tag examples in `deploy/helm/wordjs/values.yaml` and the chart README, the *Latest release* line and the
tag examples on this page, and the supported-versions table in `SECURITY.md`.

### How a release is cut (maintainers)

Push a version tag and the release pipeline does the rest:

```bash
git tag v2.12.0
git push origin v2.12.0
```

A `v*` tag triggers **`.github/workflows/release.yml`**. It runs a **`verify`** job first — `npm run ci:all` (the parallel workspace installer, root `scripts/ci-install.mjs`), then the dependency-audit gate (`scripts/ci-audit.mjs`, which wraps `npm audit --omit=dev --audit-level=high` and blocks on any high/critical advisory in production dependencies) in `backend`, `gateway`, `frontend` and `packages/create-wordjs`, and a strict backend type check (`npx tsc --noEmit`), plus the frontend, gateway and `create-wordjs` tests; the backend unit suite runs beside it in **`verify-backend-tests`**, four parallel shards (`npm test -- --test-shard=N/4`). Nothing is built or published unless `verify` and all four shards are green. The **`build-release`** job (`needs: [verify, verify-backend-tests]`) then runs `npm run ci:all` again followed by `npm run bundle-release` (root `scripts/make-release.js`). The packager:

1. Builds the **frontend** (`next build` → `.next`) **hermetically**: it deletes `frontend/.next/cache` first and builds with `WORDJS_HERMETIC_BUILD=1` (`frontend/hermetic-build.js`), so prerendering cannot read a backend running on the packaging machine — its server-side reads fail exactly as on a clean CI runner, the baked `/api` rewrite is the compiled-in default whatever `wordjs-config.json` or `WORDJS_BACKEND_URL` say, and the prebuild plugin registries list only the plugins git tracks (no backend is asked which are active). The shell's `NEXT_PUBLIC_*` variables are dropped from the build, and a `frontend/.env*` file that sets one stops it. `scripts/release-hermetic-check.js` then fails the bundle on any trace of a live backend in the output (a fetch-cache entry, a path prerendered from `generateStaticParams`, a prerendered title other than the default `WordJS`, a non-default rewrite) or a plugin module git does not track in the generated registries.
2. Compiles the **backend** to `dist/` (`tsc`), so the bundle runs without `ts-node`.
3. Builds the **plugin frontend bundles** (`backend/scripts/build-plugin.js --all`).
4. Writes a self-contained `INSTALL.md` and writes the ZIP as `release/wordjs-compiled-release.zip`, zipping everything **except** `node_modules`, `.git`/`.github`, the `release/` folder, local config (`wordjs-config.json`, `gateway-config.json`, `gateway-registry.json`, `gateway-host-policy.json`), `.env`, logs, local certs (`ssl-auto.crt`/`ssl-auto.key`), `backend/uploads`, the `backend/cli` debug scripts, and the `marketplace/` tree (marketplace plugins ship as separate release assets, never inside the core bundle). Anything git does not track is left out too (except the build output listed above and the generated plugin registries), and so is every path listed in a local, gitignored `.release-exclude` file at the repository root, which is honoured even where git cannot answer. The `backend/cli` exclusion carves out the **product CLI** — `backend/cli/wordjs.js` and `backend/cli/templates/` do ship, so the documented CLI commands exist in the artifact operators deploy.

Beyond those, the packager applies a **security-anchored secret filter** so no credentials or runtime state can leak into a bundle:

- **Any** `*.db` / `*.sqlite` / `*.sqlite3` / `*.key` / `*.pem` / `*.mailenc` file, wherever it sits.
- The runtime DB/cert/TLS directories: `data/`, `backend/data/`, `certs/`, `backend/certs/`, `gateway/certs/`, `gateway/ssl/`.
- **Each plugin's own `plugins/<slug>/data/` directory** — e.g. `mail-server`'s AES-GCM root key (`.mailenc`).
- Any **config backup** carrying `jwtSecret`/`gatewaySecret`/`dbPassword` — both `*-config.json` and any basename containing `wordjs-config` / `gateway-config` (so `wordjs-config.backup.json` is caught, not just `wordjs-config.json`).

Before anything can be published the workflow **deploys the artifact it just built**: it extracts the ZIP, runs `npm run release:install` inside it, and hands the app root to **`scripts/smoke-deploy.sh`**, which drives the bundle in every mode it claims to support — **mono** (boot + `/healthz`), **split** (three processes: the wizard must be reachable *through* the gateway on a fresh instance, the install must complete through the gateway, all three services must end up holding their certificates, the public site must render real settings both on first install and after a restart, the session the installer auto-issues must still authenticate after that restart, and `admin`/`admin123` must not log in), and **enrollment** (a node carrying a `node-join`-shaped `wordjs-config.json` must enter setup mode instead of seeding its own administrator). A failing leg fails the job and nothing is published. `.github/workflows/ci.yml` runs the same script on every pull request and in the daily run on `main`.

After the core bundle, the workflow runs `npm run build:marketplace` (`backend/scripts/build-marketplace.js`), which packs every plugin under `marketplace/plugins/` into per-plugin zips plus a `marketplace-index.json` catalog (sha256 per entry) in `marketplace/dist/`, then `npm run verify:marketplace` (`verify-marketplace.js --rebuild`), which re-hashes the zips on disk against the catalog entries advertising them and refuses to publish a drifted catalog.

The workflow then publishes a **GitHub Release** with the versioned `wordjs-<tag>.zip` (copied from `wordjs-compiled-release.zip` on tag pushes) and its checksum `wordjs-<tag>.zip.sha256` (`sha256sum` format — `<hex>  wordjs-<tag>.zip`, the file `create-wordjs` verifies the bundle against), the signature of that checksum `wordjs-<tag>.zip.sha256.sig` (Ed25519, made with the `RELEASE_SIGNING_KEY` repository secret) and the SBOM attached **plus the marketplace assets** (`marketplace/dist/*`), with auto-generated release notes. Do not tag a release without `RELEASE_SIGNING_KEY`: it would be published unsigned, and `create-wordjs` and **Admin → Updates** refuse an unsigned release from v2.11.30 on ([cli.md § 2](cli.md#2-one-command-site-bootstrap-npx-create-wordjs)). A manual **`workflow_dispatch`** run builds the same bundles but uploads them only as **workflow artifacts** (`wordjs-compiled-release` — the un-versioned `wordjs-compiled-release.zip` — and `wordjs-marketplace`) — no Release is created — which is handy for testing the packaging.

### What the bundle contains

- **Pre-compiled** frontend (`.next`), backend (`dist/`), and plugin bundles — recipients **do not build or compile anything**.
- **No secrets.** `jwtSecret`, `gatewaySecret`, and the DB password are **generated locally during install** and written to `backend/wordjs-config.json` — they never ship and are never committed. The packager's secret filter (above) additionally strips any `*.key`/`*.pem`/`*.mailenc`, the cert/TLS dirs, each plugin's `plugins/<slug>/data/`, and config backups so even a stray local secret can't be bundled.
- **No data.** The database is created fresh by the install wizard; no `database.sqlite` (or any `*.db`/`*.sqlite`/`*.sqlite3`) is included.
- **No marketplace plugins.** Optional plugins are installed post-deploy from the admin **Marketplace** tab (see below), not shipped in the bundle.

> **Plugin marketplace at runtime.** The admin **Plugins → Marketplace** tab lists a catalog the backend fetches **server-side** (`backend/src/routes/marketplace.ts`). With no configuration it uses the **GitHub Release assets** at `https://github.com/jaimemartinez/wordjs/releases/latest/download` (the catalog + zips are published there by `release.yml`; `marketplace/dist/` is a build output and is **not** committed) — so the server needs outbound HTTPS to `github.com` for the tab to work (a git checkout with a built `marketplace/dist/` uses that instead; a release install never does). Sources are **admin-configurable** from the UI, backed by `GET`/`PUT /api/v1/marketplace/sources` writing the `marketplace_sources` option — a **list** of https catalogs (max 12) that are fetched and **merged** (deduped by id, earlier sources win, each source's errors isolated). A source can carry an Ed25519 public key (**Configure marketplace sources → Public key**): its catalog must then be signed (`marketplace-index.json.sig` next to the index), and one whose signature is missing or does not verify is refused. E.g. add a fixed catalog snapshot at `https://github.com/jaimemartinez/wordjs/releases/download/vX.Y.Z`, since tagged releases attach the same assets. (The legacy single `marketplace_source` option — an https URL or a **local directory** for air-gapped installs — is still honored for back-compat when the list is empty.) Downloads are **sha256-verified** against the catalog entry and installed through the **same pipeline as manual zip uploads** (size cap, Zip-Slip/zip-bomb guards, manifest + AST scan), so the marketplace adds no new install surface beyond the catalog fetch itself.

> **A plugin that needs a newer WordJS is refused, not installed.** Each catalog entry carries the `requires.wordjs` range of its manifest (copied by `build-marketplace.js`, checked by `verify-marketplace.js`). `GET /api/v1/marketplace/catalog` reports `compatible`, `requiresWordjs`, `minWordjs` and `currentWordjs` per entry, and install, update and adopt answer 409 `core_version_too_old` (with `requires`, `minimum`, `current`) before anything is downloaded; the installer checks the package's own manifest again, which also covers ZIP uploads and a catalog built without the field. The catalog stays readable by older cores (an extra key), but they ignore it: the guard protects sites from the release that ships it on, so update WordJS before plugins on an older site.

> **Updates are bound to the catalog a plugin came from.** Each catalog install records its source in the `plugin_origins` option, and the normal update (`POST /api/v1/marketplace/update`) only accepts a version from that same source: two catalogs can list the same plugin id, and an update carries over the plugin's grants and its `data/` directory (mail-server keeps its keys there). A plugin with no recorded source (uploaded as a zip, or installed before sources were recorded) or with a different one is never told to uninstall. `GET /api/v1/marketplace/catalog` reports `applyMode` for it, and `POST /api/v1/marketplace/adopt` applies it in one step: `adopt` (no recorded source and the official catalog: the verified code goes in place, `data/` and tables kept) or `reinstall` (any other source change: requires `confirmSourceChange: true` and an explicit `keepData`, and with `keepData: false` the plugin's data directory, tables, owned options and private storage are deleted). In both modes the stored grants, egress hosts and private destinations are **not** replayed: they are replaced by the `grants` the administrator approved in the dialog, limited to what the new manifest declares. An API token cannot grant through it. The new source is recorded, so later updates are normal ones, and every attempt is audited as `marketplace.adopt` with the previous and new source and grants.

### Publishing plugin updates without a core release (maintainers)

A marketplace plugin can ship a new version without a new WordJS release. Run the **Publish marketplace** workflow (`.github/workflows/marketplace-publish.yml`, *Actions → Publish marketplace → Run workflow*) with the branch, tag or commit to build from (default `main`). It runs the same `build:marketplace` and `verify:marketplace` steps as a release, then replaces the marketplace assets on the **latest** release: the plugin zips first, then `marketplace-index.json`, and finally it removes plugin zips the new catalog no longer lists. With the `MARKETPLACE_SIGNING_KEY` repository secret set, both the release and this workflow also publish a signature next to each index (`marketplace-index.json.sig`, `marketplace-themes-index.json.sig`). The core bundle, its `.sha256` and the SBOM are never touched. Because every install reads its catalog from `releases/latest/download`, the update appears in **Plugins → Marketplace** on every site at once, with no core upgrade. Neither this workflow nor a core release ever puts an older plugin in front of the sites: before the catalog is signed, any plugin the live catalog already serves at a newer version (one published from `main` after the release's tag, say) keeps its published package and entry. To roll a plugin back on purpose, run the workflow with **allow_older** checked.

Publish this way only when the plugins at that ref run on the core of the latest release. A plugin change that needs a newer core ships with a core release instead.

### How an operator deploys a release

> **Fastest path — `npx create-wordjs`.** The `create-wordjs` bootstrapper (`packages/create-wordjs`, published to npm by the same release pipeline) downloads and unpacks the latest release ZIP for you:
> ```bash
> npx create-wordjs@latest my-site
> ```
> It verifies the ZIP's SHA-256 against the release's `wordjs-<tag>.zip.sha256` asset, and the checksum's signature on every release from v2.11.30, before extracting it (an older release without that asset is refused unless you pass `--allow-unverified`; `--zip` URLs must be `https://`, and `--sha256 <hex>` pins a checksum for a `--zip` source — see [cli.md § 2](cli.md#2-one-command-site-bootstrap-npx-create-wordjs)). It then installs the runtime dependencies for you (`npm run release:install` — no build step), seeds self-signed HTTPS (pass `--http` for plain HTTP) and starts the server (`npm run start:mono`) with a one-time install token, printing a ready-to-click `https://localhost:3000/install#token=…` URL. Pass `--no-start` to scaffold + install only; start it later with `cd my-site && npm run start:mono` (or `npm start` for the 3-service split). On a Linux server, `--systemd` (e.g. `npx create-wordjs@latest /srv/wordjs --systemd --port 443`) writes a systemd unit that runs the site as a dedicated non-root account with no capabilities instead of starting it — see **[Running as a service](#-running-as-a-service-systemd-non-root)**. The manual download below is the equivalent, step-by-step alternative.

1. Download `wordjs-<tag>.zip` **and** `wordjs-<tag>.zip.sha256` from the GitHub Release, verify the download with `sha256sum -c wordjs-<tag>.zip.sha256` (releases published before the checksum asset was introduced do not have one), and unzip it.
2. Install **runtime deps only** (no build/compile step — prebuilt native binaries are downloaded):
   ```bash
   npm run release:install
   ```
3. Start in either mode:
   ```bash
   npm run start:mono     # single process, one port (simplest): http://localhost:3000, or https once gateway/gateway-config.json enables TLS
   # or
   npm start              # 3-service split: gateway + backend + frontend
   ```
4. **Read the one-time install token.** On a not-yet-installed instance the boot path mints a random token (24 random bytes, hex), writes it to `backend/data/install-token` (mode `0600`) and prints a banner. **Whether that banner contains the token depends on where stdout goes.** On a **TTY** — you started the server yourself in a terminal — it prints the token together with a ready-to-click install URL that pre-fills it:
   ```
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   🔑 WordJS is not installed yet — finish setup in your browser:

      → https://localhost:3000/install#token=<token>

      Install token (if you prefer to paste it): <token>
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   ```
   When stdout is **not** a terminal (Docker, systemd, CI, anything piped) the banner prints the `/install` URL **without** the `#token=` fragment and names the file instead — the backend's console output is bridged into structured JSON that [observability.md](observability.md) tells operators to ship to a log aggregator, and a bootstrap secret printed there is a bootstrap secret indexed there, forever:
   ```
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   🔑 WordJS is not installed yet — finish setup in your browser:

      → https://localhost:3000/install

      The install token is NOT printed: stdout is not a terminal, so this line would be
      shipped to whatever aggregates these logs. Read it from the file instead:

         cat backend/data/install-token
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   ```
   So: read it from the terminal if you have one, otherwise `cat backend/data/install-token` (mode `0600`), or supply your own with `WORDJS_INSTALL_TOKEN`. Set `WORDJS_PRINT_INSTALL_TOKEN=1` to print it in the banner regardless of where stdout goes.

   The pre-install endpoints (`POST /api/v1/setup/install`, `POST /api/v1/setup/test-db`) reject any request whose token is missing or mismatched (constant-time), so this gates a pre-install takeover. The install wizard prompts for it; supply it via the `x-install-token` header or an `installToken` body field. For headless/Docker deploys the same token is **always** written to a `0600` file in the runtime data dir (`backend/data/install-token`, never shipped, removed once installed), which is the source of truth whenever the banner does not print it. It can also be **overridden** out-of-band via the `WORDJS_INSTALL_TOKEN` env var — but an operator-supplied env token **must be ≥ 16 chars** or it is ignored (a warning is logged) and a random token is used instead. The token is in-memory only: a fresh one is minted on each restart while uninstalled, and it becomes irrelevant once the instance is installed. Note the token travels in the URL **fragment** (`#token=`), which a browser never sends to the server — so it cannot land in access or proxy logs, nor in the `Referer` of a sub-resource — and the wizard scrubs it from the address bar the moment it reads it (an older `?token=` link is still accepted, and scrubbed the same way).
5. Finish in the **browser install wizard**: pick your database — **SQLite** (native, zero-config), **PostgreSQL**, **MySQL / MariaDB**, or **SQLite (legacy / WASM)** (the wizard runs a live connection test for PostgreSQL/MySQL) — then create your admin account. See `INSTALL.md` inside the bundle for the same steps.

> **LAN / remote access & TLS.** In monolith mode the process binds **`0.0.0.0`** on the public port, so it is reachable from other machines. The site answers its **main address** (the **Site address** field of the install wizard, `siteUrl` in `backend/wordjs-config.json`), the other addresses you declare, `localhost` (from the server itself) and, by default, any IP address; every other name gets `421`. Set the main address to the **domain or IP you will actually use** — not `localhost`, because every link and email is built from it — and add other names in Settings → Site address or with `npm run site -- add <url>` ([site-address.md](site-address.md)). For a public deployment, terminate **TLS at a reverse proxy** (Nginx/Caddy/Cloudflare) in front of the bundle, or use the built-in HTTPS. The public port and the HTTPS switch are set in **Admin → Security**: saving writes `gatewayPort` to `backend/wordjs-config.json` and `ssl.enabled` to `gateway/gateway-config.json`, and the monolith restarts itself to listen with them. Turning HTTPS on moves a main address that names this listener to `https:` at once; after a port change, Settings → Site address offers the new address as the main one. (Behind a TLS-terminating proxy you can also force the monolith to serve **plain HTTP** by setting `WORDJS_HTTP=1`, which skips the self-signed/gateway-cert resolution entirely; a `PORT` or `WORDJS_HTTP=1` set in the service's environment wins, and the panel shows that field locked.) CORS needs **no per-deployment config**: it allows the configured origins (`siteUrl`, `frontendUrl`) **plus any same-origin request** — detected by matching the request's `Origin` scheme, host and port against the address the request was sent to: the **gateway-pinned `X-Forwarded-Host`** from a trusted hop, otherwise `Host` for the direct monolith. (This is the same trusted-host derivation the CSRF check uses, so the two always agree; matching the raw `Host` would treat any `127.0.0.1` page as same-origin behind the gateway's `changeOrigin` rewrite.) A reverse proxy must forward the browser's `Host` (`proxy_set_header Host $host`). **Client addresses behind a proxy on the same machine:** without `trustProxy` every visitor arrives from `127.0.0.1`, so login lockout, rate limits and the audit log treat the whole site as one client. Set `WORDJS_TRUST_PROXY=loopback` (or `"trustProxy": "loopback"` in `backend/wordjs-config.json`) for the monolith; in **split** mode set `"trustProxy": "loopback"` in `gateway/gateway-config.json` — the gateway's limiter and what it tells the backend both follow it ([gateway.md](gateway.md#configuration)). Until then the backend (and the gateway) log one warning the first time such a request arrives. Because the monolith (and a reverse proxy that forwards `Host`) serves the app and API from one origin, this same-origin match covers `npx create-wordjs` + nginx with zero CORS tuning. Only an explicit `nodeEnv: "development"` additionally reflects `localhost`/`127.0.0.1`/`::1`; an arbitrary origin is never reflected (since `credentials: true` is set). **CSRF:** on top of that origin check, a cookie-authenticated write (`POST`/`PUT`/`PATCH`/`DELETE`) must echo the `wjs_csrf` cookie issued at sign-in in an `X-CSRF-Token` header — the admin UI does this for you and `Authorization: Bearer` clients are exempt — so a reverse proxy in front of WordJS must pass that request header through rather than strip it.

> The remaining sections describe installing **from source** (clone + build) and running under **PM2**. The release bundle skips the build steps — go straight from `npm run release:install` to `npm run start:mono` / `npm start`.

---

## 📋 Prerequisites

- **Node.js:** v22 or higher (the `engines` field requires `>=22.0.0`; CI builds and tests on Node 22).
- **PM2:** (Recommended) A process manager for Node.js to keep your app alive.
  ```bash
  npm install -g pm2
  ```

---

## 🛠️ Installation Steps

### 1. Clone & Install
```bash
git clone <your-repo-url>
cd wordjs
# Installs root + backend + frontend + gateway + setup deps in one shot
npm run install:all
```

### 2. Build the Backend & Frontend
Both the backend and the frontend are **compiled** for production.

```bash
# Backend: strict typecheck + emit dist/ (prod runs node dist/index.js, no ts-node)
cd backend
npm run build      # tsc -p tsconfig.build.json (cleans dist/ first)
cd ..

# Frontend: Next.js production build
cd frontend
npm run build
cd ..
```

> The backend `server.js` supervisor runs the compiled `dist/index.js`, and refuses to start when no build is present. Always run `npm run build` for production. See **[development.md](development.md)** for the full dev vs prod workflow.

### 3. Build Plugin Frontends (NEW)
WordJS uses a hybrid system. In production, plugins load frontend code from pre-compiled bundles. You must compile them once before starting.
```bash
cd backend
node scripts/build-plugin.js --all
cd ..
```

### 4. Configure the Site
You have two options for production:

**A. Using the Interactive Installer (Default)**
1. Start the app (see "Run in Production").
2. The server starts in **Setup Mode** until the installer has written `installedAt` / `dbDriver` to `wordjs-config.json`.
3. Visit your server's IP/Domain (e.g., `http://localhost:3000`).
4. You will be redirected to the installation screen to set up your admin account and site details.

**B. Using Configuration File (Recommended)**
All configuration is handled via `wordjs-config.json` in the `backend` directory.

Example `backend/wordjs-config.json`:
```json
{
  "siteUrl": "https://my-site.com",
  "frontendUrl": "https://my-site.com",
  "port": 4000,
  "gatewayPort": 3000,
  "gatewaySecret": "auto-generated-secure-secret",
  "nodeEnv": "production"
}
```

> **Leave `jwtSecret` out.** The backend generates 64 random bytes on its first boot, and the install wizard keeps the secret the backend is already signing with. That way the session it opens for you survives the next restart. Because the installer keeps it, a `jwtSecret` you write into a not-yet-installed config becomes the site's permanent signing key. If you need to set one (for example, several backends that share sessions), use `openssl rand -hex 64`. Before the site is installed, the backend replaces at boot any value shorter than 64 characters, any value that is not a string, and the placeholders printed in this repository.

> The **gateway has its own config file** at `gateway/gateway-config.json` (`gatewaySecret`, `gatewayPort`, `gatewayInternalPort`, `gatewayInternalBind`, `gatewayEnrollPort`, `siteUrl`, `ssl`, `acme`). The mTLS cluster certificates are **not** configured there: the gateway reads `cluster-ca.crt`, `gateway-internal.key` and `gateway-internal.crt` from fixed filenames in `gateway/certs/`, falling back to `backend/certs/` when `gateway/certs/gateway-internal.crt` is absent (the `mtls` block the setup orchestrator writes into the file is informational only) — see [gateway.md](gateway.md#configuration). The setup orchestrator (`npm run setup`) writes the matching secret and ports into both config files and generates the mTLS cluster CA + per-service certs. Keep the two `gatewaySecret` values in sync.

> **Database choice:** SQLite is the zero-config default — the canonical driver is `sqlite-native` (better-sqlite3); `sqlite-legacy` (pure-JS WASM) is an automatic fallback. The browser install wizard offers all four engines — **SQLite (native)**, **PostgreSQL**, **MySQL / MariaDB**, and **SQLite (legacy / WASM)** — with a live connection test for PostgreSQL and MySQL; each corresponds to a `dbDriver` value in `backend/wordjs-config.json`, which you can also set directly. For **Postgres** set `dbDriver: "postgres"` (the `pg` client) + the `db` block pointed at an external Postgres server. For **MySQL / MariaDB** (8.0+) set `dbDriver: "mysql"` (aliased `mariadb`, via `mysql2`) with `dbPort: 3306` and the same `db` connection block — the driver translates the SQLite dialect to MySQL at the boundary.

> **What the `sqlite-legacy` fallback costs you.** If a SQLite driver cannot be loaded — almost always a missing or mismatched `better-sqlite3` native binary after a Node upgrade or a copied `node_modules` — the manager does **not** fail the boot: it falls back to the pure-JS `sqlite-legacy` driver, which reads the same file format. That keeps the site up, but `sqlite-legacy` has **no FTS5**, so the full-text index is never built and **site search silently drops from ranked results to `LIKE` matching**. Postgres and MySQL are never downgraded this way; an explicit non-SQLite driver that fails to load still stops the boot.
>
> Because this is invisible from the front end, the fallback now reports itself in two places instead of one boot-log line: a **persistent admin notice** (`db.sqlite-legacy-fallback`, shown on **Admin → Notices**) and `GET /api/v1/health/details`, whose `database` section carries `driver` (the driver **actually** running, not the configured one), `degraded: true` and a `reason`. To fix it, run `npm rebuild better-sqlite3` in `backend/` and restart — the next boot on the native driver retires the notice on its own. Note that each SQLite driver keeps its **own** data file, so if you decide to stay on a different driver, move the data with `npm run migrate` rather than by editing `dbDriver` alone.
>
> If you would rather the site not start than run degraded, turn on **strict driver mode**: `"dbStrictDriver": true` in `backend/wordjs-config.json` or `WORDJS_DB_STRICT=1` in the backend's environment (the variable wins; `WORDJS_DB_STRICT=0` turns it off for one boot). The fallback then becomes a boot error that names the failed driver, the cause and the fix, and a SQLite build without FTS5 fails migration `0008` instead of skipping it. It is off by default. See [database.md → Strict driver mode](database.md#strict-driver-mode-dbstrictdriver--wordjs_db_strict).

---

## 🎛️ Managing a running site from the panel

The rule is **zero config**: whatever an administrator needs after the install is a screen in the admin
panel first, and a command or a config edit only as the second way. The screens an operator uses most:

| Screen | What it does | The second way |
|---|---|---|
| **Admin → Updates** | Installs a newer release: backup, upgrade, restart, rollback ([§ Updates](#-updates)); in a container or a Kubernetes pod it says to change the image instead | `npx create-wordjs@latest upgrade` |
| **Admin → Site Health** | Runs the install's diagnostics — versions and Node.js, writable folders and free disk, the database's answer time and engine, password-reset mail and SPF/DMARC, HTTPS and the certificate, a proxy that is not trusted, the scheduler, plugin isolation, whether WordJS can restart itself, a newer release — each with a link to the screen that fixes it | `GET /api/v1/health/site`, `GET /api/v1/health/details` |
| **Admin → Servers** | Split and separate mode: the nodes the gateway knows with their health, join tokens for a new backend or frontend (password, and a two-factor code when the account has 2FA; the screen prints the `node-join` command to run on the new machine), removing a node, revoking unused tokens ([separate-mode.md](separate-mode.md#managing-the-cluster-from-the-admin-panel)) | `npm run cluster -- token \| tokens \| revoke-tokens \| info` |
| **Settings → Network** | Turns a network of sites on and off, picks the network administrators, and moves a `sqlite-legacy` site to `sqlite-native` ([multisite.md](multisite.md)) | `npm run network -- enable \| disable \| admins` |
| **Settings → Site address** | The main address and the other names the site answers ([site-address.md](site-address.md)) | `npm run site` |
| **Admin → Security** | Certificates (one name, or automatic renewal for several, with the port-80 listener for HTTP-01), and in a monolith the public port and the HTTPS switch | `PORT`, `WORDJS_HTTP`, `gateway-config.json` |
| **Admin → Security → Server** | Which proxies to trust (address-based only), the log level, and the last lines of the log | `WORDJS_TRUST_PROXY`, `LOG_LEVEL`; the service's stdout |
| **Settings → Performance & Cache** | The page cache, and the Redis server: host, port, database and password, tested before it is saved, with its state (connected, configured but not answering, not configured) | the `redis` block, `REDIS_*` |
| **Settings → Backups** | Backups, how many to keep, and restore (WordJS restarts by itself after a restore) | — |
| **Admin → DB Migration** | Moves the site to another engine (SQLite, PostgreSQL, MySQL/MariaDB) or to another PostgreSQL or MySQL database, then restarts | `dbDriver` in `wordjs-config.json` plus a restart |

What still needs a terminal, and why: the first install and the systemd unit (`create-wordjs`, before
there is a panel), creating a separate-mode cluster and the very first backend's join token, running
`node-join` on a new machine, upgrading separate mode (each machine) or a split install not started by the root
`npm start`, and the environment-only
security gates (`WORDJS_AI_ALLOW_PRIVATE_PROVIDER`, `WORDJS_ACCOUNT_MAIL_ALLOW_PRIVATE_RELAY`, `WORDJS_IMPORT_ALLOW_PRIVATE_SOURCE`).

**What WordJS deletes by age.** Once a day: audit log entries after 1 year (**Admin → Audit** changes it), form
submissions after 730 days (option `forms_retention_days`) and finished webhook deliveries after 30 days (option
`webhook_deliveries_retention_days`); `0` in those two options keeps them. Export the submissions you need for longer.

### Restarting by itself (exit code 75)

A few settings are read only when the backend starts — the database engine, the network switch, the
Redis connection, trusted proxies and the log level, the monolith's port and HTTPS, a restored backup, a
new version. After saving one of them the panel **restarts WordJS by itself** and the page waits for it
to come back. How depends on what started the process:

| Started with | Restarted by |
|---|---|
| `npm run start:mono` / `node monolith.js` (the monolith, the Docker image) and `npm start` (split mode) | Their own supervisor (`monolith.js`, `backend/server.js`): the app exits with code **75** and is started again at once; it never counts as a crash. |
| `npm run dev` | `node --watch` (the entry file is touched). |
| systemd, Kubernetes, pm2, Docker's restart policy | The service manager: the process exits with code 75 (non-zero, so `Restart=on-failure` restarts it). |
| Anything else (`node dist/index.js` typed in a terminal) | Nothing: the screen says so before you save, saves the change and asks for one restart by hand. |

Site Health reports which case applies. If your own manager restarts the process on exit but is not one
WordJS recognises, set `WORDJS_RESTART_ON_EXIT=1` in its environment. `WORDJS_NO_SUPERVISOR=1` runs the
monolith in a single process, without its supervisor (then something else must restart it). With
several backend nodes, the node that applied a boot-time change announces it on Redis
(`wordjs:node-restart`) and every other node applies it and restarts too.

---

## 🏃 Run in Production

> **Deploying a release bundle?** You can skip the build steps entirely — see **[Releases & Distribution](#-releases--distribution)**. After `npm run release:install`, run `npm run start:mono` (or `npm start`) and the PM2 patterns below apply unchanged.

> **Monolith mode?** Skip the three-process layout below and run a single process: `npm run start:mono` (after `npm run build:mono`), e.g. `pm2 start npm --name wordjs -- run start:mono`. See **[Deployment Modes](#-deployment-modes-split-monolith--separate)**. The rest of this section covers the three-process **split** deployment.

We recommend using **PM2** to manage the three components (Gateway, Backend, Frontend).

### A. One command (`npm start`)
The root script (`scripts/start-split.js`) starts the three services and restarts any of them that asks for it, so
**Admin → Updates** works. It is less granular for logs:
```bash
pm2 start "npm start" --name wordjs
```

### B. Granular (Recommended)
This allows you to restart individual services if needed.

```bash
# Start Gateway
pm2 start gateway/src/index.js --name "wordjs-gateway"

# Start Backend (server.js supervisor runs the compiled dist/index.js)
cd backend
pm2 start npm --name "wordjs-backend" -- start

# Start Frontend
cd ../frontend
pm2 start npm --name "wordjs-frontend" -- start
```

> Make sure `cd backend && npm run build` has run first, otherwise the backend refuses to start.

---

## 🔧 Running as a service (systemd, non-root)

On a Linux server, run WordJS as a **dedicated, unprivileged account that holds no Linux capabilities**. `create-wordjs` writes a unit that does exactly that:

```bash
npx create-wordjs@latest /srv/wordjs --systemd --port 443        # a new site
npx create-wordjs@latest upgrade /srv/wordjs --systemd            # an existing one (also when already up to date)
```

It stages `wordjs.service` (and, for a port below 1024, `60-wordjs-ports.conf`) in a fresh private directory (`/tmp/wordjs-systemd-XXXXXX`, mode `0700`) and prints the install steps: create the account (`useradd --system --home-dir /srv/wordjs --shell /usr/sbin/nologin wordjs`), `chown -R wordjs: /srv/wordjs`, `install -o root -g root -m 0644` the drop-in into `/etc/sysctl.d/` and the unit into `/etc/systemd/system/`, `systemctl enable --now wordjs` (with `upgrade`: `enable` and `restart`, after stopping whatever served the site before), then read `backend/data/install-token` to finish the wizard. The files are staged **outside the site on purpose**: the site directory is handed to the service account, and a file root later installs into `/etc` must not be one the service can rewrite (or replace with a symlink) first. Run the command as your own account or with `sudo`, not as the service account — it refuses to. The full unit, option by option, is in [cli.md](cli.md#running-as-a-systemd-service---systemd). The lines that matter here:

```ini
User=wordjs
NoNewPrivileges=yes
CapabilityBoundingSet=
# and nowhere: AmbientCapabilities=
```

### Why not `setcap` or `AmbientCapabilities=`

The usual way to let a non-root Node service bind 80/443 is to give it `CAP_NET_BIND_SERVICE`, either as a file capability on the node binary (`setcap`; `create-wordjs` itself used to print that command) or as `AmbientCapabilities=CAP_NET_BIND_SERVICE` in the unit. Neither is recommended, and neither is needed:

- **`AmbientCapabilities=`** is inherited across `execve` by every child the service starts, including the Linux plugin sandbox (`backend/scripts/landlock-seccomp-shim.pl`), which has to shed every capability before it confines a plugin. A production site running as a non-root user with this directive had its sandbox degrade and **every plugin refused**: the shim treated the capability as root, tried a privilege drop that needs `CAP_SETGID`/`CAP_SETPCAP`, and failed closed (`SHIM-FAIL: setgroups(clear): Operation not permitted`, exit 79; reproduced on Linux 7.0 by starting the shim as an unprivileged user with an ambient `cap_net_bind_service`). The shim now sheds it without that authority (see `documentation/security.md` §1.0a), but a service that needs no capability should hold none.
- **`setcap cap_net_bind_service=+ep` on node** fails differently. Measured on Linux 7.0 with node 22, running a capped copy of node as an unprivileged user:
  - it does **not** reach the sandbox: the shim (perl) carries no file capability, so it starts with an empty permitted set, and the plugin's node — exec'd under `no_new_privs` — gets none either;
  - it reaches **every** script that binary runs, for **every** user on the machine: any `node -e` could bind port 81, not only WordJS;
  - it puts node in **secure-execution mode** (`AT_SECURE=1`): glibc strips `TMPDIR` and the `LD_*` variables from its environment (`os.tmpdir()` fell back to `/tmp` with `TMPDIR=/var/tmp` set). Node itself tolerates a process holding only `CAP_NET_BIND_SERVICE` (it still honoured `NODE_OPTIONS` and `NODE_EXTRA_CA_CERTS`), but the confined plugin child, exec'd from the same binary, inherits `AT_SECURE` **without** the capability, so there `NODE_OPTIONS` was ignored and a `TMPDIR` passed to it was removed (the sandbox forwards `TMPDIR` to plugins);
  - it lives in an extended attribute on the binary's inode, so **a node upgrade silently removes it** (a replaced file, or one rewritten in place, came back with no capability) and the next restart cannot bind its port;
  - under `NoNewPrivileges=yes` — which the generated unit sets — the kernel does not grant it at all (the capped node got `EACCES` binding :81).

**If a capability is present anyway** (a hand-written unit, an old `setcap`), what reaches plugins depends on the sandbox. When the kernel sandbox is active (`sandbox.hardening: "active"` on `GET /api/v1/health/details`), plugins start with every capability set empty — its probe verifies exactly that. When it is not, and `sandbox.requireHardening` is off, plugins start without it as plain children of the core and **inherit** an ambient capability (a capped node grants its file capability to them afresh); with `requireHardening` on (the default) they are refused instead. Either way the core logs a warning at boot and reports it in `GET /api/v1/health/details` as `sandbox.hostPrivilege` (status `EXCESS`, with the `source` — `ambient`, `file-capabilities`, `root` or `real-uid-root` — and the `fix`). To find and remove it:

```bash
grep -E '^Cap(Prm|Eff|Amb)' /proc/$(systemctl show -p MainPID --value wordjs)/status   # all zeros is right
systemctl cat wordjs | grep -i capabilit            # remove any AmbientCapabilities= line
getcap "$(readlink -f "$(command -v node)")"        # if it prints cap_net_bind_service:
sudo setcap -r "$(readlink -f "$(command -v node)")"
```

### Ports below 1024, without a capability

1. **A reverse proxy** (nginx, Caddy) on 80/443, forwarding to WordJS on a high port (`3000`, or `WORDJS_HTTP=1` behind a TLS-terminating proxy — see the **LAN / remote access & TLS** note above for the `Host` and `X-CSRF-Token` headers it must pass through). Nothing about WordJS's privileges changes, and nothing else on the host can take the port. This is the choice for a host you share.
2. **`net.ipv4.ip_unprivileged_port_start`**, the kernel's own setting for unprivileged services — what `--systemd` writes for a port below 1024. It is set low enough for every port the site will bind, not only the public one: `80` for Let's Encrypt HTTP-01 when the site serves HTTPS, and `25` for incoming mail with `--mail` (implied on `upgrade` when the mail-server plugin is installed). For an HTTPS site on 443 that receives mail:

   ```bash
   echo 'net.ipv4.ip_unprivileged_port_start = 25' | sudo tee /etc/sysctl.d/60-wordjs-ports.conf
   sudo sysctl --system
   ```

   **The trade-off:** this is not a grant to WordJS. It lowers the privileged-port floor for **every** unprivileged process in that network namespace, so any local user or service may then bind every port from that value to 1023 — and could take WordJS's port while it is stopped. Use it on a machine you do not share with untrusted users. Set it to the lowest port WordJS binds: Let's Encrypt HTTP-01 (`acme.http01Port: 80`) needs `80`. It covers IPv6 too, despite the name, and it is **per network namespace**: a fresh namespace starts at 1024 rather than inheriting the host's value, so a container (or an LXC guest) has its own setting, made inside it. Measured in a throwaway namespace with the value set to 80: an unprivileged account with `no_new_privs` and an empty bounding set bound 80 and 443 on `127.0.0.1` and `::1`, and was refused 79 and 25.

### What the unit's hardening was verified against

`NoNewPrivileges=yes`, an empty `CapabilityBoundingSet=`, `PrivateTmp=yes`, `ProtectSystem=strict` with `ReadWritePaths=<site>`, and `ProtectHome=yes` were checked on Debian 13 (Linux 7.0, Landlock ABI 8) by running a WordJS 2.3.0 monolith under the unit `create-wordjs --systemd` generated (unprivileged account, node outside the default `PATH`): the main process ran with all capability sets empty, `NoNewPrivs: 1`, `/` read-only and the site writable; the install wizard, sign-in, a media upload and the public pages (including the Next.js cache writes) worked; an isolated plugin activated through the Landlock/seccomp shim (`landlock=abi8 … seccomp=on`, the child at `CapBnd 0`, `NoNewPrivs 1`, `Seccomp 2`) and `GET /api/v1/health/details` reported `sandbox.hardening: "active"`; and `npm install` under the same settings (what plugin dependency installs run) succeeded with its cache under the site directory. The same install without the hardening block behaved identically. `systemd-analyze verify` passes on the generated unit (on a host without `/usr/bin/node` it reports only that the `ExecStart=` binary is missing). The sandbox needs none of what the unit removes: it sets `no_new_privs` itself, and `landlock_restrict_self` and seccomp need no capability once it is set.

Two things to know:

- WordJS writes inside its own directory (database, uploads, backups, plugins, themes, `.next` cache, generated certificates, and npm's cache through the pinned `HOME`) and in the temporary directory (upload staging, theme builds, the sandbox probe), which `PrivateTmp=yes` keeps private and writable. That is why `ReadWritePaths=` names just the site directory; if you point any WordJS path elsewhere, add it there.
- The opt-in preventive memory cap (`sandbox.useCgroupMemoryCap`, below) is **not available under this unit**. It runs `systemd-run --user`, which talks to the account's own user manager over its session bus, and a system service has none: WordJS passes `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` to `systemd-run` only when its own environment has them, which a system unit's does not, and a `--system` account has no user manager at all unless lingering is enabled for it. Measured as the service account in a transient unit *without* `ProtectHome=`: `systemd-run --user --scope -p MemoryMax=100M true` failed with "`$DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined`". So with the unit as generated that probe fails and WordJS keeps the default `RLIMIT_AS` cap, as on any host where the probe fails. Making it work would take at least `loginctl enable-linger <account>`, `Environment=XDG_RUNTIME_DIR=/run/user/<uid>` and `Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/<uid>/bus` in the unit, and removing `ProtectHome=yes` (which hides `/run/user`); that combination is not part of what was verified above.

---

## 🐳 Containers: Docker & Kubernetes

Ready-to-run templates live in **[`deploy/`](../deploy)**. Both run the **monolith** — one process, one
HTTP port — from the image built by the repository's root `Dockerfile`.

### The image

Multi-stage. The **builder** installs every workspace and runs `npm run bundle-release`, i.e. the exact
artifact `scripts/make-release.js` produces (`next build`, backend `tsc → dist`, plugin bundles). The
**runtime** stage is slim and **non-root** (`wordjs`, uid 1001), runs `tini` as PID 1 for clean signal
handling, installs production dependencies only (`--omit=dev`, so `ts-node`/`typescript` are absent) and
runs the **compiled** build via `node monolith.js prod`. No TypeScript is transpiled at runtime.

| | |
|---|---|
| **Port** | `3000`, plain HTTP. `WORDJS_HTTP=1` is baked in: the container never resolves, generates or renews a TLS certificate, so it is probe-able as-is and TLS terminates at your proxy or ingress. Unset it only if you mount real certificates and want the container itself to serve HTTPS |
| **Volumes** | `/app/backend/data` and `/app/backend/uploads`, declared in the image. `monolith.js` chdir()s into `backend/`, and the runtime resolves both relative to that cwd. PRIVATE media (`documentation/security.md` §1.5) is stored in `data/private-uploads/` by default (`privateUploadDir` in `wordjs-config.json`), so the data volume persists it — keep that directory out of any static/CDN mount. **Named volumes and host bind mounts are not equivalent here** — see the ownership note below |
| **`HEALTHCHECK`** | `GET /healthz` — **liveness**. Answered by the monolith's dispatcher before the backend app, so it means "this process is serving" and stays green while the site is still uninstalled |
| **Readiness** | `GET /readyz` — 200 only when installed **and** booted **and** the database answers within 3 s (`WORDJS_READINESS_TIMEOUT_MS`); 503 otherwise (`db: "timeout"` when it did not answer in time). Not the container `HEALTHCHECK` (an uninstalled container would then be permanently `unhealthy`, and any `depends_on: condition: service_healthy` would never fire), but exactly right as a Kubernetes `readinessProbe` |
| **Stopping** | `SIGTERM` (or `SIGINT`) drains instead of cutting: `/readyz` answers 503 `draining` at once, the listeners stop accepting after `WORDJS_SHUTDOWN_DRAIN_DELAY_MS` (5 s under Kubernetes, 0 elsewhere), the requests in flight finish for up to `WORDJS_SHUTDOWN_TIMEOUT_MS` (10 s), then the database is flushed and the process exits 0. A second signal exits at once. Keep the orchestrator's grace period above the two together (Kubernetes' default of 30 s is) |

`backend/data` holds the SQLite database, the `0600` install-token mirror **and `wordjs-config.json`**.
That file normally sits beside the code at `backend/wordjs-config.json`, where a container recreate would
lose it; the entrypoint anchors it into the data volume with a symlink, so a replaced container comes
back **installed** rather than re-offering the wizard on top of a populated database. Back both volumes
up together — the config carries the `jwtSecret`, and restoring a database without it invalidates every
session.

> **A host bind mount does not inherit the image's ownership — a named volume does.** The container runs
> as **uid 1001**, and the Dockerfile `chown`s `/app` *before* the `VOLUME` instruction. That ordering is
> what makes a **named** volume work: Docker seeds a new named volume from the image path, content and
> ownership included, so it arrives owned by `1001:1001` and the non-root process can write it. A **host
> bind mount** (`-v ./wordjs-data:/app/backend/data`, the first thing most people reach for when they want
> the SQLite file on the host) is **not seeded**: it keeps the host directory's ownership — root, or your
> own uid — and uid 1001 cannot write it, so the install fails on a permissions error that points at
> nothing. Either pre-create and chown the host directory, or use named volumes and let the image do it:
>
> ```bash
> mkdir -p wordjs-data wordjs-uploads && sudo chown 1001:1001 wordjs-data wordjs-uploads
> ```
>
> The Kubernetes equivalent is `fsGroup: 1001`, which the chart already sets — same problem, different
> mechanism.
>
> One more consequence of the volume being declared in the image: a container gets one at
> `/app/backend/data` **whether or not you list it**, and an unlisted one is *anonymous* — it survives a
> `docker compose up -d` recreate, so an edited environment variable that only the entrypoint's first boot
> reads is silently ignored. Name your volumes — both compose templates in this repository do — and remove
> a container with `docker rm -fv` rather than `docker rm -f` so its volumes go with it.

> **A fresh container boots UNINSTALLED, and that is deliberate.** `core/configManager.isInstalled()`
> keys off `installedAt || dbDriver`, so *any* config written before first boot marks the instance
> installed — and `POST /api/v1/setup/install` then answers `400 Already installed` forever, leaving a
> site whose administrator nobody chose (on an empty database the backend creates a bootstrap `admin`
> with a random password in `backend/data/initial-admin-password`). So the entrypoint writes nothing
> by default: the container enters **setup mode**, mints an install token and serves `/install`.
> Set **`WORDJS_PRESEED_CONFIG=1`** to opt into the opposite — a container that comes up already
> installed, wired from the environment variables in [`docker/README.md`](../docker/README.md), with the
> wizard skipped. That is for an external database or for a replica joining a site another node already
> installed. It **requires `WORDJS_JWT_SECRET`** (≥ 64 characters, the same on every replica; generate
> it with `openssl rand -hex 64`): there is no default, because the written config is an installed one and
> a published default would let anyone sign an administrator session. The backend likewise refuses to
> start on an installed config whose `jwtSecret` is a placeholder printed in this repository.

### One-click: Docker Compose

```bash
cd deploy/compose
printf 'WORDJS_INSTALL_TOKEN=%s\n' "$(openssl rand -hex 24)" > .env   # >= 16 chars, or it is ignored
docker compose up -d --build
# then open http://localhost:3000/install and paste the token
```

One container, SQLite, two named volumes. Leaving `WORDJS_INSTALL_TOKEN` empty is fine — the app mints
one and writes it to `backend/data/install-token` (`0600`) in the `wordjs-data` volume; read it with
`docker compose exec wordjs cat /app/backend/data/install-token`. It is **not** in `docker compose logs
wordjs`: a detached container's stdout is not a TTY, so the banner prints `/install` **without** the
`#token=…` fragment and names the file (set `WORDJS_PRINT_INSTALL_TOKEN=1` to print it in the logs
anyway, or pre-set `WORDJS_INSTALL_TOKEN` as above — the recommended path).
The banner's scheme and port follow the listener (`WORDJS_HTTP` / `PORT`), so in this container it is an
`http://localhost:3000/…` URL that actually connects.

**Set the wizard's Site address to the URL you will really browse.** The field is prefilled with the
address you opened the wizard on; what it holds when you install becomes the main address, the base of
every link and email. `WORDJS_SITE_URL` is only **offered** next to it (as the server's suggested
address, when it is not a loopback address); it never overrides your choice. Under
`WORDJS_PRESEED_CONFIG=1`, which skips the wizard, `docker/entrypoint.sh` writes it into the config as
`siteUrl`. Other names can be added later in Settings → Site address or with `npm run site -- add`.
Full notes in [`deploy/compose/README.md`](../deploy/compose/README.md) and
[site-address.md](site-address.md).

Measured on a first local run of this stack: a cold `docker compose up -d --build` took **≈ 15 minutes**
and produced a **≈ 2.6 GB** image; the container runs as **uid 1001**; a fresh container is
**uninstalled** until the wizard (or the headless API call below) completes; and all install state is
anchored in the data volume.

**Installing headlessly** (what CI does) is the same request the wizard sends:

```bash
curl -fsS -X POST http://localhost:3000/api/v1/setup/install \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:3000' \
  -H "x-install-token: $WORDJS_INSTALL_TOKEN" \
  -d '{"siteName":"My Site","adminUser":"admin1","adminEmail":"you@example.com",
       "adminPassword":"a-long-password","dbDriver":"sqlite-native",
       "siteUrl":"http://localhost:3000"}'
```

Then `GET /api/v1/setup/status` reports `"installed":true` and `/readyz` turns 200.

> The compose file at the **repository root** is a different thing: Postgres + Redis + **two** app
> replicas demonstrating cross-node coherence. Because a second replica can only join a site that is
> already installed, it sets `WORDJS_PRESEED_CONFIG=1` and skips the wizard: the administrator is the
> bootstrap `admin`, whose random password is written into the seeding replica's data volume
> (`/app/backend/data/initial-admin-password`). It refuses to render without `WORDJS_JWT_SECRET`. See
> [`docker/README.md`](../docker/README.md).

### Kubernetes

A minimal chart lives at **[`deploy/helm/wordjs`](../deploy/helm/wordjs)**.

```bash
docker build -t <registry>/wordjs:2.12.0 . && docker push <registry>/wordjs:2.12.0
helm install wordjs deploy/helm/wordjs \
  --namespace wordjs --create-namespace \
  --set image.repository=<registry>/wordjs --set image.tag=2.12.0 \
  --set siteUrl=https://cms.example.com \
  --set installToken.value="$(openssl rand -hex 24)"
kubectl -n wordjs port-forward deployment/wordjs 3000:3000   # then browse /install
```

It renders a Deployment (`strategy: Recreate`, `fsGroup: 1001` so the non-root user can write the
volumes), a Service, two `ReadWriteOnce` PVCs annotated `helm.sh/resource-policy: keep`, an optional
Ingress, and a Secret for the install token. Probes are split as above: `startupProbe` and
`livenessProbe` on `/healthz`, `readinessProbe` on `/readyz` — so the Service carries no traffic until
the site is genuinely installed and its database answers, which is why the wizard is reached by
`port-forward` rather than through the Service.

**Its limits, stated plainly.** `replicaCount` is pinned to **1** and the chart *fails to render* if you
raise it: the pod owns a ReadWriteOnce volume and, by default, an embedded SQLite database — single
writer, single node. `Recreate` means a few seconds of downtime per upgrade (a rolling update would
deadlock on the volume). There is no bundled PostgreSQL or Redis, no TLS inside the pod, and no HPA,
PodDisruptionBudget, NetworkPolicy or backup automation. Scaling out needs an external database *plus*
the shared `themes/`, `plugins/`, `backups/`, `public/` and `ssl/` mounts from
[`multi-node.md`](multi-node.md) — which this chart does not model. There is also **no published
registry image**: nothing pushes one, so `image.repository` has no default and the chart refuses to
render without it rather than emit a reference that cannot pull.

### What CI checks

The `Docker image (build + boot + install)` job builds the image, boots the container, asserts a fresh
one is alive (`/healthz`) but **not** ready (`/readyz` → 503) and **not** installed, runs the headless
install above, then asserts `setup/status` reports installed, `/readyz` turns 200, the home page answers
200 and the container's own `HEALTHCHECK` reports `healthy`. It also `helm lint`s and `helm template`s
the chart (including a check that `replicaCount=2` is refused) and renders both compose files. Container
logs are dumped on any failure.

---

## 🧱 Plugin Sandbox & Memory Caps

Plugins marked `"isolated": true` run in a **separate OS process** (`child_process.fork` of `backend/src/core/plugin-worker.js`), each with its **own heap, event loop, and OS memory budget**. They reach core only through the permission-checked `wordjs` bridge (RPC over IPC); the host's secrets, DB handle, and other plugins are unreachable from a child. A crash, OOM, or heap escape is therefore **contained to the child — the host process always survives, on every platform.** (Earlier versions ran plugins in `worker_threads`, which shared the host heap/RSS; that model is gone.)

**Every** plugin runs in this isolated child — there is **no "trusted" tier** and no plugin bypasses the sandbox. Each gets a scoped DB (`wjp_<slug>_` tables only), namespaced routes under `/api/v1/plugin/<slug>`, fs confined to its own directory, and **no outbound network** unless an admin grants the `network` capability (public-IP-only egress when granted). Capabilities are **granted per plugin by an admin** (Android-style, default-deny) in **Admin → Plugins**; a bridge call works only if the capability is both **declared** in the manifest AND **granted**. Activating a plugin that holds no grants an administrator decided grants it exactly its **declared** capabilities — this is the same path for **every** plugin, first-party (`mail-server`, `conference-manager`) or uploaded — and grants no privilege beyond them. Grants are server-side and **never self-declarable** by a plugin.

### Memory caps (per child, layered)

Each isolated child is held to a **768 MB resident budget** plus a 256 MB JS heap (`--max-old-space-size=256`). How the resident budget is enforced depends on the platform and one opt-in config flag:

| Layer | How | Platform | Default |
|---|---|---|---|
| **Preventive** | cgroup v2 `MemoryMax` via `systemd-run --user --scope` — the kernel OOM-kills only the offending child the instant it exceeds budget | **Linux** (systemd, user scopes) | **OFF** (opt-in) |
| **Reactive** | host-side RSS poll that `SIGKILL`s a child over budget (`/proc` on Linux, `tasklist` on Windows, `ps` on macOS) | **Linux / Windows / macOS** | ON (used when the cgroup cap is not active) |
| **Loose backstop** | kernel `RLIMIT_AS` virtual ceiling (util-linux `prlimit`) + the 256 MB JS-heap flag | **Linux**; only on another POSIX host if its enforcement probe proves the limit actually bites | ON when probe-certified |

Because each plugin is a **separate process**, an OOM or crash never takes down the host on *any* platform — even with no cap configured.

### Native plugin sandbox — zero configuration and fail-closed

Every isolated plugin is wrapped by the mechanism native to its OS. All three paths are enabled by default, need no daemon or privileged setup, and are activated only after a real control-versus-confined child proves filesystem, process and both network-policy shapes:

| OS | Native mechanism | Guarantees retained for every plugin |
|---|---|---|
| Linux | Landlock + `no_new_privs` + seccomp-bpf | read/write allowlist, W^X writable zones, cross-process and process-creation restrictions, dangerous-syscall/anonymous-executable/x32-ABI denial; every IP socket denied, network grant or not |
| Windows | AppContainer + Job Object | package-SID filesystem boundary, child-process prohibition, memory and process limits, plus an **opt-in** CPU-rate cap (`sandbox.cpuQuotaPercent`, default `0` = off); no network capability, network grant or not |
| macOS | deny-by-default Seatbelt | scoped reads/writes and process-inspection denial — `process-fork`/`process-exec` are deliberately allowed, since a descendant inherits the same Seatbelt domain; network denied, network grant or not |

No plugin opens a socket of its own at the kernel layer on any OS: a network grant is served by the host's egress tunnel (`backend/src/core/egress-tunnel.ts`), which opens each connection for the plugin within its host and port allow-lists, to public addresses unless an administrator approved a private destination. A network grant changes only egress. It never removes the filesystem, process or resource sandbox. Linux no longer needs a separately installed launcher, unprivileged user namespaces or sysctl changes; `/usr/bin/perl` applies Landlock/seccomp to itself and then `exec`s Node.

`sandbox.requireHardening` is **true by default**. If the native probe fails, or a certified profile cannot be built/launched for a specific plugin, that plugin is refused. Setting it to `false` is an explicit unsafe compatibility downgrade. The source-only Windows `ts-node` development worker is the single carve-out; compiled production is always subject to this gate.

Three further keys switch the native layer itself off, one per OS. Each is **true by default** and disabled only by an explicit `false`, each is a deliberate weakening, and the resulting `disabled` state is exactly what the health surface reports as `sandbox.hardening` / `sandbox.kernel.state` — so with `requireHardening` left at its default, turning one off does not start plugins unconfined, it **refuses** them on that host:

- `sandbox.useKernelHardening` — **Linux**, default `true`. `false` skips the Landlock + seccomp floor entirely, and boot logs `🛡️  Plugin sandbox: kernel hardening DISABLED via config (sandbox.useKernelHardening=false).`
- `sandbox.useAppContainer` — **Windows**, default `true`. `false` skips the AppContainer launch, so an isolated child keeps no package-SID filesystem boundary.
  Each plugin's package SID is granted its zones on the zone ROOTS (`icacls`, inheritable): Windows propagates the access to everything below, and a junction or symlink (a linked `node_modules`) is granted on its target. An in-place update from the same source keeps the profile and only re-grants the plugin's own folder; an adopt or a reinstall from another source retires the profile first, as an uninstall does; uninstalling the plugin (or deleting a site) revokes every zone and deletes the profile. A zone granted by a release before 2.11 carries explicit ACEs on its sub-folders, which that one uninstall removes with a recursive pass.
- `sandbox.useSeatbelt` — **macOS**, default `true`. `false` skips the deny-by-default Seatbelt profile.

`sandbox.blockCodeGen` is **default-on** in the same way: each **compiled** child is forked with V8's `--disallow-code-generation-from-strings`, so runtime `eval` / `new Function(string)` is refused at the engine level, underneath the install-time AST scanner that only sees *statically visible* codegen. Set it to `false` only for a plugin whose dependencies genuinely need runtime `Function()`/`eval` (some template engines do); it is force-disabled under `ts-node` regardless, so it only bites a compiled production worker.

The live result is exposed by admin `GET /health/details` as `sandbox.kernel` plus `sandbox.network`; `status: REFUSING` means the required native sandbox is unavailable. Re-certify the production implementation on the current OS after `cd backend && npm run build` with:

```bash
node backend/scripts/verify-sandbox-parity.mjs --json=sandbox-parity-report.json
```

### `config.sandbox.usePermissionModel` — common capability floor (default-on / opt-out)

Each compiled child also uses Node's C++ permission model. Reads and writes are scoped to the same zones as the native sandbox, while `child_process`, `worker_threads`, native addons and WASI are never granted. It is probe-gated and defense-in-depth; it is not a replacement for Landlock, AppContainer or Seatbelt and it does not implement per-host network policy. Before Node 25 it does not cover the network at all; from Node 25 it denies all network unless the child starts with `--allow-net`, which WordJS passes (after probing that this Node accepts it) only to a plugin holding the network grant. Which hosts a granted plugin reaches is still decided by the egress guard and the native sandbox.

### `config.sandbox.useCgroupMemoryCap` — opt-in preventive cgroup cap (Linux)

The RSS poll is *reactive* (a fast off-heap allocation loop can spike the box within a poll window) and `RLIMIT_AS` can only be a *loose virtual* backstop (V8's ~4 GB pointer-compression cage forces it generous). A cgroup v2 `memory.max` is the only **preventive resident cap**: the kernel kills the child by construction the moment its resident set crosses the budget, with the blast radius contained to that child.

It is **OFF by default** because auto-detecting usable cgroup/systemd support across hosts and CI is unreliable — a host can have `systemd-run` yet no working `--user` bus. Enable it explicitly only on a systemd Linux host where you have confirmed user scopes work:

```json
{
  "sandbox": {
    "useCgroupMemoryCap": true
  }
}
```

Setting `sandbox.cpuQuotaPercent` (default `0` = off) adds a **per-plugin CPU quota** — `CPUQuota=N%` of *one* core, so `100` is a full core and `50` is half — inside the **same** systemd scope, so it only takes effect together with `useCgroupMemoryCap` and needs a host whose `cpu` controller is delegated to the user cgroup (true on bare metal and Proxmox LXC, not on ephemeral CI runners). The probe validates the exact memory+CPU scope before activating. (On **Windows** the same knob installs the Job Object CPU-rate cap instead — see below.)

(Add the `sandbox` block to `backend/wordjs-config.json`.) No root is required — `systemd-run --user --scope` runs `node` as a **direct child** of `systemd-run`, inheriting the IPC fd. Even when the flag is set, WordJS runs a **probe first** (validates spawn + IPC round-trip + clean teardown on this host) and only activates the cap if the probe passes; any failure falls back cleanly to the Linux `RLIMIT_AS` + RSS-poll path.

**Sanity-check the host before enabling.** A user manager must be running for your account (enable lingering so it survives logout), and a `--user --scope` unit with a memory cap must actually run:

```bash
# Ensure the per-user systemd manager persists (run once, as the service account)
loginctl enable-linger <user>

# Confirm a memory-capped user scope works (should print: ok)
systemd-run --user --scope -p MemoryMax=64M -- echo ok
```

If that prints `ok`, the cap will activate. On startup with the cap active you will see this in the backend log:

```
[Sandbox] preventive cgroup memory cap ACTIVE (systemd-run --user --scope, MemoryMax=768 MB per child).
```

If the flag is set but the probe fails (e.g. "Failed to connect to bus"), the log instead warns and falls back to the RSS poll:

```
[Sandbox] sandbox.useCgroupMemoryCap is set but the cgroup probe failed (no usable --user scope) — falling back to the RSS poll.
```

> On **Windows** and **macOS** there is no cgroup option. On **Windows** a preventive cap now ships as a **Job Object** (`ProcessMemoryLimit` = 768 MB, default-on, probe-gated, pure-JS via PowerShell P/Invoke; opt out with `sandbox.useJobObjectMemoryCap=false`), with the reactive RSS poll as a backstop. That same Job Object can also carry a **CPU-rate** cap, but that one is **opt-in** and driven by the very same `sandbox.cpuQuotaPercent` knob as the Linux quota (default `0` = off). On **macOS** the reactive RSS poll provides the resident cap, and process separation provides crash containment either way.

### `config.sandbox.cpuBurstSeconds` — reactive CPU watchdog (default-on, no cgroup needed)

`cpuQuotaPercent` above is *preventive*, but on Linux it needs systemd, a delegated `cpu` controller and two opt-ins, and on Windows — where the same knob drives the Job Object rate cap — it is off at `0` by default. On every path where no preventive cap is actually installed — Windows without `cpuQuotaPercent`, a plain Linux launch, macOS, a host whose cgroup probe failed — a **default-on reactive watchdog** is the CPU bound instead. The same host-side poll that reads the child's rss also reads its cumulative CPU time, and a child that holds **≥ 95% of one core for `cpuBurstSeconds` seconds with no quiet tick** is `SIGKILL`ed, with the reason on the plugin's health surface:

```
[Isolate my-plugin] killed: child cpu over budget (>=95% of one core sustained for 60s).
```

```json
{
  "sandbox": {
    "cpuBurstSeconds": 60
  }
}
```

Default `60`; `0` disables it. The window is a full minute on purpose: legitimate plugin work is bursty (an import, a thumbnail batch, a sitemap rebuild all peg a core for seconds) and a false positive kills a *working* plugin, so a single tick below the threshold resets the window. Raise it if your plugins do long CPU-bound batches; lower it only if you would rather kill honest work than wait a minute. It samples Linux `/proc/<pid>/stat`, macOS `ps -o cputime=` and, on Windows, the `CPU Time` column of `tasklist /V`, and stands down only where a preventive cap **is** installed — Windows with `cpuQuotaPercent > 0` (Job Object rate control) or the cgroup scope with `cpuQuotaPercent > 0` (`CPUQuota`). **The cgroup scope with no quota is the one configuration left with no CPU bound at all**: there `child.pid` is `systemd-run`, not the plugin (exactly as for the RSS poll), so set `cpuQuotaPercent`. Being reactive, the watchdog bounds a burn rather than preventing one; `cpuQuotaPercent` remains the real ceiling wherever you can install it.

> **How to tell which bound you actually have.** Enabling `useCgroupMemoryCap` without `cpuQuotaPercent` leaves isolated plugins able to peg a core indefinitely, and until now the only trace was a single `[Sandbox]` line on the boot that discovered it. That combination now also raises a **persistent admin notice** (`sandbox.cgroup-no-cpu-quota`, on **Admin → Notices**), and `GET /api/v1/health/details` reports `sandbox.cpu` in one word:
>
> | `sandbox.cpu` | meaning |
> | --- | --- |
> | `preventive` | a kernel ceiling is installed — cgroup `CPUQuota`, or the Windows Job Object rate cap. A burn cannot happen. |
> | `reactive` | no ceiling, but the host-side poll `SIGKILL`s a sustained burn. A burn is bounded, not prevented. |
> | `unbounded` | neither. **This is the call to action** — set `sandbox.cpuQuotaPercent`, or turn `useCgroupMemoryCap` off to fall back to the reactive watchdog. |
>
> The value is the outcome the last isolated launch actually got, not a rule re-derived from the config; before any plugin has launched it answers conservatively from the knobs (a cgroup host with no quota reads `unbounded` rather than claiming a bound it may not have). The first launch that confirms a real bound retires the notice.

### `config.sandbox.addressSpaceCapMb` — RLIMIT_AS override (Linux; probe-certified POSIX only)

On Linux the child is also launched under a kernel `RLIMIT_AS` (virtual address-space) ceiling — a coarse backstop that holds even if the host event loop is wedged. WordJS only activates it after a child proves that the candidate limit boots with the real arguments. It defaults to **16384 MB** and is deliberately loose: V8 reserves a ~4 GB pointer-compression cage, and in dev the `ts-node` compiler needs several GB of virtual space, so a tighter ceiling crashes legitimate plugin loads. Override it only on a **compiled (non-`ts-node`) production build with ample RAM headroom**:

```json
{
  "sandbox": {
    "addressSpaceCapMb": 16384
  }
}
```

The value is floored at 6144 MB and validated by a boot probe (using the same `execArgv` the real child uses); if even the floor will not boot on this host, WordJS falls back to the native sandbox plus the RSS poll. When the cap is active you will see:

```
[Sandbox] kernel memory cap active: RLIMIT_AS <N> MB per isolated child.
```

> `RLIMIT_AS` is not available on **Windows**. Darwin accepts `ulimit -v` but aliases it to an unenforced `RLIMIT_RSS` on current macOS, so WordJS's enforcement probe rejects that false cap instead of claiming it. Windows uses a preventive Job Object plus its RSS poll; macOS uses the V8 heap ceiling, process separation and its reactive RSS poll. The precise Linux resident cap is the RSS poll or cgroup cap — not `RLIMIT_AS`.

---

## 🧾 Configuration reference: environment variables & config keys

Almost everything lives in `backend/wordjs-config.json` (written by the install wizard and the admin screens). The backend also reads these environment variables (`backend/src/config/app.ts` unless noted). The **Precedence** column says which one wins when both are set.

| Variable | Config key | Default | Precedence | What it does |
| :--- | :--- | :--- | :--- | :--- |
| `WORDJS_API_RATELIMIT_MAX` | — | `1000` | env only | Requests per window per client IP on `/api/v1` (the collaboration endpoints have their own budget). Accepted range 10–1,000,000; an out-of-range value falls back to the default with a warning, as for every clamped variable in this table. |
| `WORDJS_API_RATELIMIT_WINDOW_MS` | — | `900000` (15 min) | env only | The window of that limiter, 1,000 ms – 24 h. |
| `WORDJS_GRAPHQL_MAX_DEPTH` | — | `10` | env only | Deepest selection a GraphQL query (`/api/v1/graphql`) may nest; range 2–50. See [graphql.md](graphql.md). |
| `WORDJS_GRAPHQL_MAX_COST` | — | `1000` | env only | Cost budget of one GraphQL query; range 50–100,000. |
| `WORDJS_GRAPHQL_MAX_TOKENS` | — | `5000` | env only | Token count of one GraphQL document; range 100–100,000. |
| `WORDJS_GRAPHQL_MAX_MUTATIONS`, `_MAX_FIELDS`, `_MAX_ALIASES`, `_MAX_RESPONSE_BYTES`, `_MAX_STREAMS`, `_MAX_STREAMS_PER_CLIENT` | — | `10`, `1000`, `50`, 16 MiB, `500`, `5` | env only | The other GraphQL limits: mutation fields per document, fields per operation, aliases per selection set, the largest response, and open subscription streams per process and per caller ([graphql.md](graphql.md)). |
| `REDIS_ENABLED` | `redis.enabled` | `false` | file | `true` turns on the Redis cache and the cross-node bus ([multi-node.md](multi-node.md)). These four rows can also be set from **Settings → Performance**, which tries the server, writes the `redis` section of the file and restarts the backend (`GET`/`PUT /api/v1/system/redis`, `POST /api/v1/system/redis/test`). |
| `REDIS_HOST` / `REDIS_PORT` | `redis.host` / `redis.port` | `127.0.0.1` / `6379` | file | Redis address. |
| `REDIS_PASSWORD` / `REDIS_DB` | `redis.password` / `redis.db` | — / `0` | file | Redis credentials and database index. |
| `WORDJS_MEDIA_STORAGE` | `mediaStorage.driver` | `local` | env | `s3` offloads public media to an S3-compatible bucket ([media-storage.md](media-storage.md)). |
| `WORDJS_MEDIA_S3_BUCKET`, `_REGION`, `_ENDPOINT`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_SESSION_TOKEN`, `_PREFIX` | `mediaStorage.bucket`, `.region`, `.endpoint`, `.accessKeyId`, `.secretAccessKey`, `.sessionToken`, `.prefix` | region `us-east-1`, prefix `uploads` | env (per field) | The bucket. A partial configuration counts as not configured, and media stays local. (`core/media-storage.ts`) |
| `WORDJS_MEDIA_PUBLIC_URL` | `mediaStorage.publicUrl` | — | env | Public base URL of the bucket or the CDN in front of it. |
| `WORDJS_MEDIA_KEEP_LOCAL_COPY` | `mediaStorage.keepLocalCopy` | — | env | Keep new uploads on disk as well as in the bucket. |
| — | `multisite.enabled` | `false` | — | A network of sites. Turn it on in **Settings → Network** (which restarts every node by itself), or with `npm run network -- enable --admin <login>` and a restart; never by hand. Needs the `sqlite-native`, `postgres` or `mysql` driver ([multisite.md](multisite.md)). |
| `METRICS_TOKEN` | `metrics.token` | empty (`/metrics` answers 404) | file | Scrape token for `GET /metrics` ([observability.md](observability.md)). |
| `LOG_LEVEL` | `logging.level` | `info` | env | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent`; an unknown value is skipped. Also in **Admin → Security → Server** (the environment wins). |
| `WORDJS_TRUST_PROXY` | `trustProxy` | unset (by mode) | file | Which peers are your proxies — see [site-address.md](site-address.md). Also in **Admin → Security → Server** (restarts by itself). |
| `WORDJS_READINESS_TIMEOUT_MS` | — | `3000` | env only | Deadline for the `/readyz` database check (100–60000 ms); past it the probe answers 503 `db: "timeout"`. |
| `WORDJS_SHUTDOWN_DRAIN_DELAY_MS` | — | `5000` under Kubernetes, else `0` | env only | After `SIGTERM`, how long `/readyz` answers 503 `draining` before the listeners stop accepting (0–60000 ms), so the load balancer can take the instance out of rotation first. |
| `WORDJS_PLUGIN_READY_TIMEOUT_MS` | — | `60000` | env only | How long a plugin's process may take to start before it is given up on. |
| `WORDJS_ALLOW_SOURCE` | — | unset | env only | `1` lets `npm start` run the TypeScript sources when there is no `dist/` build — development only, refused with `NODE_ENV=production`. |
| `WORDJS_LOG_TO_STDERR` | — | unset | env only | `1` sends the backend's log lines to stderr, for a command-line tool whose stdout is its output. |
| `WORDJS_SHUTDOWN_TIMEOUT_MS` | — | `10000` | env only | The longest the requests in flight are waited for once the listeners are closed (0–120000 ms); what is still open then is closed. |
| `WORDJS_DB_STRICT` | `dbStrictDriver` | `false` | env | Refuse to boot instead of falling back to `sqlite-legacy` (above). |
| `WORDJS_INSTALL_TOKEN` | — | random | env only | Your own one-time install token (≥ 16 characters). `WORDJS_PRINT_INSTALL_TOKEN=1` prints it in the banner. |
| `WORDJS_SITE_URL` | — | — | — | Offered by the install wizard as the suggested main address; never overrides an installed one. |
| `WORDJS_HTTP` | `ssl.enabled` in `gateway/gateway-config.json` | — | env | `1` makes the monolith serve plain HTTP (behind a TLS-terminating proxy). Also the HTTPS switch in **Admin → Security** (restarts by itself; the environment wins). |
| `PORT` | `gatewayPort` | `3000` | env | The monolith's public port (`monolith.js`). Also in **Admin → Security** (restarts by itself; the environment wins). |

`WORDJS_ALLOWED_HOSTS`, `WORDJS_IP_HOSTS` and `WORDJS_DEV_ORIGINS` (more accepted addresses) are covered in [site-address.md](site-address.md#environment-variables-and-config-keys), and the container entrypoint's own `WORDJS_*` variables in [`docker/README.md`](../docker/README.md). The **gateway** reads its settings from `gateway/gateway-config.json` only; see [gateway.md](gateway.md#configuration).

---

## 🔒 Security Checklist

1.  **Firewall:** Only open port `3000` (Gateway) to the public. Ports `4000` (Backend) and `3001` (Frontend) should stay internal.
2.  **HTTPS:** Either terminate TLS in front of WordJS (**Cloudflare**, or an **Nginx/Caddy reverse proxy** with Certbot), or use the **built-in Let's Encrypt client** (`core/acme-client`, an RFC 8555 client on Node's `crypto`, in both monolith and split mode). Issue a certificate from **Admin → Security → SSL / HTTPS Configuration** (HTTP-01, or DNS-01 with a TXT record you publish), and turn on **auto-renewal** with the `acme` block in `backend/wordjs-config.json` (also written by that screen): `enabled` (default `false`), `email`, `domains`, `staging` (default `false`), `renewBeforeDays` (whole days from 1 to 60, default `30`), `challengeType` (`http-01`, the default, or `dns-01`) and `http01Port`. The renewal runs from the built-in cron (on one node only in a cluster) and only for HTTP-01: a DNS-01 certificate is renewed through the admin screen, because its TXT record is published by hand. HTTP-01 needs port 80 reachable — set `acme.http01Port: 80` so WordJS serves the challenge and redirects the rest to HTTPS (see [Ports below 1024](#ports-below-1024-without-a-capability) for binding it without root).
3.  **Secrets:** Ensure your `gatewaySecret` and `jwtSecret` in `wordjs-config.json` are cryptographically secure. Both are generated for you: the `jwtSecret` by the backend's first boot (the installer keeps it), the `gatewaySecret` by the installer. A `jwtSecret` you pre-seed is kept as-is (before the install, only a short, non-string or published placeholder value is replaced), so generate it with `openssl rand -hex 64`.
4.  **Install token:** On a fresh, not-yet-installed instance the pre-install endpoints (`POST /api/v1/setup/install`, `POST /api/v1/setup/test-db`) are gated by a **one-time install token** written to `backend/data/install-token` (`0600`) and overridable via `WORDJS_INSTALL_TOKEN` (≥ 16 chars). It is printed in the boot banner **only when stdout is a TTY** or `WORDJS_PRINT_INSTALL_TOKEN=1` — off a TTY the banner omits the `#token=` fragment and names the file, so the bootstrap secret is not shipped to your log aggregator. Read it from the terminal, or from that file, to complete the wizard; it is cleared once installed. See **[How an operator deploys a release](#how-an-operator-deploys-a-release)**.
5.  **Metrics:** The Prometheus `/metrics` endpoint is **disabled (returns 404) by default** — it only serves once a scrape token is set via `config.metrics.token` (`wordjs-config.json`) or the `METRICS_TOKEN` env var. Once set, scrape with `Authorization: Bearer <token>` (header only — `?token=` is not accepted); a wrong token returns 401. So metrics are never exposed publicly unless you opt in.
6.  **CORS:** No extra config is needed — in production CORS allows the configured origins (`siteUrl`, `frontendUrl`) **plus any same-origin request** (`Origin` scheme, host and port matching the gateway-pinned `X-Forwarded-Host` from a trusted hop, or `Host` when there is no proxy), which covers the monolith and a reverse proxy that forwards `Host`; only an explicit `nodeEnv: "development"` additionally reflects `localhost`/`127.0.0.1`/`::1`.
7.  **Private keys 0600:** Auto-generated private keys (`ssl-auto.key`, `gateway-internal.key`, ACME `privkey.pem`) are written owner-only (`0600`) on POSIX (`chmod` is a no-op on Windows), so the self-signed/auto keys are not world-readable.
8.  **No root, no capabilities:** On Linux run WordJS as a dedicated unprivileged account with no capabilities — no `AmbientCapabilities=`, no `setcap` on node — and reach ports below 1024 through a reverse proxy or `net.ipv4.ip_unprivileged_port_start`. `npx create-wordjs@latest … --systemd` writes such a unit. See **[Running as a service](#-running-as-a-service-systemd-non-root)**.

### Production Checklist

Before going live, confirm:

1. [ ] **Real `gatewaySecret`** — do not ship the public default. If unset, the gateway warns at startup and falls back to the public default `secure-your-gateway-secret`, but it never accepts that value as credentials: while the default is in effect the secret-gated endpoint (`/gateway-status`) answers **503** ("Gateway management disabled: configure gatewaySecret.") instead of 200/401. Enrollment hands it only to **backend** nodes (a frontend node never receives it), so set a real one before enrolling a backend node or going live. Rotate this away from any value committed during development, and keep `backend/wordjs-config.json` and `gateway/gateway-config.json` in sync.
2. [ ] **Real `jwtSecret`** — a cryptographically secure value, not a placeholder. JWTs are revocable: logout ends its session, and a password change (or «sign out of all sessions») invalidates every older token via `token_valid_after`.
3. [ ] **Real `dbPassword`** — rotate any password committed during development.
4. [ ] **Proper mTLS certificates** — the gateway verifies upstream (backend/frontend) certificates against the cluster CA and requires an allowed internal CN. Provide real certs rather than relying on insecure defaults.
5. [ ] **CSP follow-up** — the gateway's Helmet config now sets a CSP, but still a permissive one (it mirrors the backend's — `'unsafe-inline'` in `script-src`, open `img-src`/`connect-src`; neither policy carries `'unsafe-eval'` any more), and it only covers the responses the gateway generates itself — proxied responses keep the upstream's own policy. Tightening it is still a hardening item.

> **Status:** WordJS is primarily solo-maintained and has not had an independent security audit yet; one is **recommended for high-stakes deployments**. See `POSITIONING.md` for the sandbox-as-thesis product direction.

---

## 📄 Licensing

WordJS is **MIT-licensed** consistently across every package (root, `backend`, `frontend`, `gateway`, `setup`), with the root `LICENSE` being MIT. Third-party / dual-licensed dependencies are documented in `THIRD-PARTY-NOTICES.md`. CI enforces a **license gate** that fails the build on network-copyleft licenses (`AGPL`, `SSPL`) in production dependencies, so the distribution stays cleanly MIT-compatible.

---

## 🤖 Continuous Integration

CI runs on every pull request, on `v*` tags, once a day on `main` (`17 6 * * *`, 06:17 UTC) and on manual dispatch via `.github/workflows/ci.yml`, on **Node 22**. A newer push to the same pull request or branch cancels the run it supersedes; the daily run has its own concurrency group, so a merge never cancels it. Branch protection on `main` requires the merge-carrying checks and **requires a branch to be up to date with `main`** before it merges. The jobs (the `Docker image (build + boot + install)` job is described under [What CI checks](#what-ci-checks)):

- **Gates that travel:** a checkout-only job (no npm, no database, no build) that asserts two things a checkout can answer: every file on an explicit manifest of required gate files is present **and tracked by git**, and every tracked test file is actually run by one of the suites this workflow invokes. It exists because an untracked gate is vacuously green in CI, and because `node --test 'src/tests/*.test.ts'` does not recurse into subdirectories.
- **Backend**, as three jobs:
  - **Backend gates** — **audit gate** (`npm audit --omit=dev --audit-level=high`, blocks high/critical prod vulns) → strict type check (`npx tsc --noEmit`) → **lint** (`npm run lint`; ESLint errors block the job, warnings do not) → **build** (`npm run build`, compile to `dist/`) → the **F0–F6 verifiers** (`npm run verify:f0` … `verify:f6`, one step each) → **license gate** (`license-checker --production --failOn 'AGPL;SSPL'`, blocks network-copyleft deps) → the **F0 content performance budget** (`npm run perf:f0`) → **integration tests** (`npm run test:integration`, against real **`postgres:16`** + **`redis:7`** service containers) → the marketplace catalog integrity step described below.
  - **Backend unit tests**, in **eight shards** (`npm test -- --test-shard=<k>/8`: node splits the sorted file list, so every test file runs in exactly one shard), each with real **`postgres:16`**, **`redis:7`** and **`mysql:8`** service containers. To reproduce one red leg locally, run the same command with its `k` (see `CONTRIBUTING.md`).
  - **Backend** — an aggregator with the required check's name, green only when the gates job and every shard are.

  Both test steps run with `WORDJS_CI_DB=1`, which turns the Postgres/MySQL driver-conformance blocks from graceful skips into hard failures — this is the only coverage of the SQLite→MySQL translation layer. The integration tests exercise the multi-node coordination paths — distributed-lock lease CAS against Postgres, Redis pub/sub cache/role coherence — plus the health and `/metrics` endpoints (`backend/src/tests-integration/`). The gates job ends with a **marketplace catalog integrity** step that rebuilds the catalog (`build-marketplace.js`) and then runs `verify-marketplace.js --rebuild`, which re-hashes every zip on disk against the catalog entry advertising it, checks each manifest and its compiled frontend bundles, rejects packages carrying a plugin's runtime `data/` or exceeding the installer's 50 MB cap, and requires a second build of unchanged sources to be byte-identical. The catalog itself (`marketplace/dist/`) is **not** committed — it is a build output published as GitHub Release assets by `release.yml` — so this step validates the build rather than a checked-in artifact.
- **Backend coverage:** the same backend unit suite run instrumented in four parallel shards (`backend-coverage-shard`, with the same service containers and `WORDJS_CI_DB=1`) and merged with `c8 report` (`npm run test:coverage:report`, the options of `test:coverage:check`) in `backend-coverage`, as a ratchet that fails a run whose line coverage drops below the committed floor. It runs **only in the daily scheduled run and on a manual dispatch**, never on a pull request, and is not a required check.
- **Report a failed daily run (`daily-failure-issue`):** when the daily run fails, opens an issue titled *Daily CI run failed on main* labelled **`ci-daily`** (created if missing) with the run link and each job's result — or comments on the open `ci-daily` issue if there is one. It has `issues: write` only and never runs on a pull request.
- **Multi-node coherence:** boots **two** backend cores as separate OS processes against one shared `postgres:16` + `redis:7` and asserts that an option/role change written on node A is observed on node B through the Redis bus + shared Postgres — the cross-process coverage the single-process integration test cannot give. It also `docker compose config`-validates the Docker stack.
- **Gateway:** audit gate → tests (`npm test`), including the proxy/mTLS integration test.
- **Install channel:** the `create-wordjs` bootstrapper (`packages/create-wordjs`), the first thing a new user runs and a package published to immutable npm — audit gate (the same `scripts/ci-audit.mjs` wrapper around `npm audit --omit=dev --audit-level=high` used by the other jobs) → its unit tests (`npm test`, i.e. `node --test test/*.test.js`, with the step failing unless the runner reports a non-zero test count, because `node --test` exits 0 when its pattern matches no files) → a `node index.js --help` smoke run so a syntax error or top-level throw in the published bin can never reach npm.
- **Verso E2E:** the visual editor's own browser gate — Playwright (chromium, headless) driving a real ephemeral monolith over plain HTTP (`dev:mono` with `WORDJS_HTTP=1`, started by Playwright's `webServer`). A `setup` project logs in via the API and shares its storage state with the specs; `perf.spec.ts` also asserts editor latency budgets (input p95, `transact` p95, TTI), read from `backend/f0-performance-budgets.json#versoEditorMilliseconds` — the one place those numbers are written. `VERSO_PERF_*_MS` can TIGHTEN them per runner; a value looser than the committed budget is refused when the spec is collected, so raising a ceiling is a reviewed edit to that file. Traces are uploaded as an artifact on failure.
- **Frontend:** audit gate → plugin-registry regeneration (`generate-plugin-registry.js`, `generate-admin-plugin-registry.js`, `generate-verso-plugin-registry.js`, `generate-portal-plugin-registry.js`) → **anti-drift gates** (`backend/public/theme-tokens.json` and `frontend/src/lib/assetVersion.generated.ts` are regenerated and diffed; both are committed, and each gate first asserts the file is tracked so `git diff --exit-code` cannot pass vacuously) → type check → lint (`npm run lint`: ESLint over `frontend/`, then `scripts/lint-marketplace-clients.mjs` over every marketplace plugin's `client/` code, where an unused import or variable is an error held by the shrink-only per-file baseline `marketplace/lint-baseline.json`) → **unit tests** (`npm run test`, vitest — e.g. the XSS sanitizer) → production build (`npm run build`) → coverage ratchet (`npm run test:coverage`).
- **Compiled bundle smoke-boot:** builds the real release bundle (`npm run bundle-release`), extracts it, runs `npm run release:install` on the extract and drives it through **`scripts/smoke-deploy.sh`** in all three deploy shapes (mono, split, enrollment) — the only job that runs the packaged, compiled artifact rather than the TypeScript source. It is the same step `release.yml` runs before publishing.
- **Performance budgets:** measures the F6 performance budget on the Linux runner, prints each observation beside its ceiling and enforces the committed `linux` calibration (not a required check); a manual `workflow_dispatch` with `calibrate: true` mints a fresh calibration instead.

Beyond `ci.yml`, a separate **`.github/workflows/codeql.yml`** runs **CodeQL SAST** (`security-and-quality` queries, JavaScript/TypeScript) on pull requests, pushes to `main` and weekly, reporting to the repo's **Security** tab without blocking merges. Two more workflows run on every pull request (and on manual dispatch) and are required: **`.github/workflows/f6-certification.yml`** re-runs the phase suites on all three database engines, and **`.github/workflows/sandbox-parity.yml`** certifies the compiled sandbox on a four-way OS matrix (`ubuntu-latest`, `ubuntu-22.04`, `macos-15`, `windows-latest`) by running `backend/scripts/verify-sandbox-parity.mjs` against the real kernel of each runner. A scheduled workflow, **`.github/workflows/dependency-audit.yml`**, runs the same `scripts/ci-audit.mjs` gate across **all six** workspaces (root, `backend`, `frontend`, `gateway`, `setup`, `packages/create-wordjs`) every day at 04:41 UTC — and on demand via `workflow_dispatch` — opening or commenting on a `Dependency audit failed (<date>)` issue that names the failing workspaces and links the run; `ci.yml` itself audits only `backend`, `gateway`, `frontend` and `packages/create-wordjs`, so the root and `setup` workspaces are covered by that sweep alone. The release pipeline (`release.yml`) also emits a **CycloneDX SBOM** (`release/wordjs-sbom.cdx.json`) attached as a release asset, and third-party Actions are **pinned to immutable commit SHAs** for supply-chain integrity.

> **Note:** Production runs the **compiled** backend — the `server.js` supervisor launches `node dist/index.js`, and refuses to start when `dist/` is missing (`WORDJS_ALLOW_SOURCE=1` runs the sources, development only). Run `npm run build` before deploying.

---

## 🔄 Updates

**From the admin panel:** **Admin → Updates** lists the newer releases with their notes and installs one
with a click (the password, and a two-factor code when the account has two-factor authentication): a backup, the `create-wordjs upgrade` below with
`--version <tag>` — run from the copy of the CLI the installed release ships (`packages/create-wordjs/index.js`, by the
server's own Node binary, with no shell), never a package fetched from the registry at update time — an automatic restart, and the previous version put back if the update fails or the new
version does not start (`backend/data/update-state.json`, read by the monolith's supervisor and by
`backend/server.js`). It is offered on a release install whose files the service account can write, running
as the monolith under its supervisor (the `--systemd` layout) or as the one-machine split of the root
`npm start` (`scripts/start-split.js`: the gateway and the frontend restart onto the new code by themselves
once the backend records the update, `scripts/update-follow.js`). A release that publishes no checksum for its bundle is listed with a notice and
not installed (`409 update_unverified_release`), and one from v2.11.30 on whose signature is missing or does not verify
is refused by the CLI, which leaves the current version in place. In a container, a git checkout, separate mode or a split install started another way, or when the code
belongs to another account, the screen says so and gives the command below instead. A container is
recognised by `/.dockerenv` (Docker), `/run/.containerenv` (podman), `WORDJS_DOCKER=1` (set by the image and
the Helm chart) or, on Kubernetes, the `KUBERNETES_SERVICE_HOST` every pod gets (containerd and CRI-O write no
`/.dockerenv`); on Kubernetes the screen says to change the release's `image.tag` (`helm upgrade`).

**A release install** (`npx create-wordjs`, or an unpacked release ZIP) upgrades in place from a terminal:

```bash
npx create-wordjs@latest upgrade [dir]        # dir defaults to the current directory
```

It downloads the latest release (`--version <tag>` for another one, which is also how you roll back), verifies its SHA-256, backs up the config, replaces the code while preserving the database, uploads, backups, `wordjs-config.json` / gateway config and user-installed plugins, and runs `npm run release:install` (`--no-install` skips it). It asks before applying (`--yes` for a non-interactive run) and does nothing when the site is already on the target version (`--force` re-applies it; with `--systemd` the unit is rewritten either way). Then restart the server. Database schema migrations run automatically on the next start.

Without access to GitHub (or to pin the exact bundle), download `wordjs-<tag>.zip` and its `.sha256` from the releases page and point the upgrade at the file:

```bash
npx create-wordjs@latest upgrade /srv/wordjs --zip ./wordjs-v2.12.0.zip --sha256 <hex> --yes --force
```

`--force` is needed only when the site already reports that version (re-applying a release). Run it with `sudo` when the site belongs to the service account: the upgraded files are given back to the site's owner. Then `sudo systemctl restart wordjs`. On a separate-mode cluster, upgrade each machine, the gateway first ([separate-mode.md](separate-mode.md#upgrading-the-nodes)).

**A source checkout:**

```bash
git pull
npm run install:all
cd frontend && npm run build
cd ../backend && npm run build && node scripts/build-plugin.js --all
cd .. && npm run migrate       # optional: apply pending schema migrations now, without starting the server
pm2 restart all
```

`npm run migrate` (`node setup/index.js --migrate` → `backend/scripts/migrate.js`) is idempotent and refuses to run on an instance that is not installed yet; the same migrations run at boot anyway, so it is for deploy pipelines that want them applied before the new code starts.

---

## 🌐 Domain Migration

When migrating WordJS to a new domain, keep these important considerations in mind:

### SSL Certificates (Self-Signed)

If you are using **self-signed certificates** (`ssl-auto.crt` and `ssl-auto.key`), you **must regenerate** them for the new domain. Self-signed certificates are bound to the domain they were created for, and the browser will reject connections if there's a mismatch.

The easiest way is to replace it: **Admin → Security → SSL / HTTPS Configuration** provisions a Let's Encrypt certificate for the new domain (or installs one you upload).

To regenerate a self-signed certificate from a terminal instead:
```bash
# Generate new self-signed certificate for new domain
openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout ssl-auto.key \
  -out ssl-auto.crt \
  -subj "/CN=your-new-domain.com"
```

### Media URLs (Important!)

WordJS stores media URLs as **relative paths** (e.g., `/uploads/image.jpg`) rather than absolute URLs (e.g., `https://old-domain.com/uploads/image.jpg`). This is by design to ensure:

- ✅ **Seamless migration** — No database updates needed when changing domains
- ✅ **Multi-environment support** — Same database works in dev/staging/production
- ✅ **CDN flexibility** — Easy to add or change CDN prefixes: with media offload ([media-storage.md](media-storage.md))
  the files live in an S3-compatible bucket and pages are served CDN URLs, while the database keeps the same
  relative paths

If you have legacy content with absolute URLs, convert them to relative paths with `backend/scripts/migrate-media-urls.js`. It rewrites attachment GUIDs and the image options; it imports the TypeScript database layer, so run it from `backend/` through ts-node, with `--dry-run` first to see what would change:

```bash
cd backend
node -r ts-node/register scripts/migrate-media-urls.js --dry-run
node -r ts-node/register scripts/migrate-media-urls.js
```

### Migration Checklist

1. [ ] Change the main address in **Settings → Site address** or with `npm run site -- canonical <url>` (not by editing `siteUrl` by hand, which leaves links on the database's copy of the old address); `frontendUrl` and `gatewayUrl` follow when they named exactly the old main address. See [site-address.md](site-address.md#moving-the-site-to-a-new-address)
2. [ ] Regenerate SSL certificate if using self-signed
3. [ ] Update DNS records to point to the new server (if applicable)
4. [ ] Verify media URLs are relative (not absolute)
5. [ ] Clear any CDN or browser caches
6. [ ] Test all functionality on the new domain
