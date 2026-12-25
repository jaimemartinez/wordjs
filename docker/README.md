# WordJS in containers

This directory's `entrypoint.sh`, the root `Dockerfile`, and the root `docker-compose.yml` package the
**existing** WordJS runtime as a container image and a realistic multi-service stack. Nothing here
invents a new runtime — the image runs the same compiled build (`backend/dist` + frontend `.next`)
that `scripts/make-release.js` produces and the installer expects, launched via `monolith.js prod`
(single process, one HTTP port).

## Image (`Dockerfile`)

Multi-stage:

1. **builder** — installs every workspace and runs `npm run bundle-release`, i.e. the exact artifact
   `make-release.js` bundles: `next build`, backend `tsc -> dist`, and plugin bundles, copied into a
   clean `release/wordjs-package` tree (no `node_modules`, no dev/local/secret files).
2. **runtime** — slim, **non-root** (`wordjs`, uid 1001), `tini` as PID 1 for clean signal handling.
   Copies the compiled tree and runs `npm run release:install` (`--omit=dev`, so `ts-node`/`typescript`
   are absent) — the app runs the **compiled dist**, never TypeScript. A `HEALTHCHECK` polls
   **`/healthz`** (liveness: answered by the monolith's dispatcher before the backend app, so it is green
   whenever the process is serving — including while the site is still uninstalled). **`/readyz`** is the
   deeper check — 200 only once the app is installed, booted, and the database answers — and it is the
   wrong probe for a container `HEALTHCHECK`: a fresh container awaiting its setup wizard would sit
   `unhealthy` forever and any `depends_on: condition: service_healthy` would never fire. It is used as
   the Kubernetes `readinessProbe` in `deploy/helm/wordjs` instead.

The app reads its **database** settings, secrets and site address only from `backend/wordjs-config.json`,
so `entrypoint.sh` can materialize that file from environment variables — but it does so **only when
`WORDJS_PRESEED_CONFIG=1`**, and never over an existing config. Many other settings are read from the
environment by the app itself, on every boot and with or without a pre-seed: Redis (`REDIS_ENABLED`,
`REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB` — note these are the app's names, not the
entrypoint's `WORDJS_REDIS_*` below), media offload (`WORDJS_MEDIA_*`), `METRICS_TOKEN`, `LOG_LEVEL`,
`WORDJS_DB_STRICT`, `WORDJS_TRUST_PROXY`, the API rate limit (`WORDJS_API_RATELIMIT_MAX` /
`_WINDOW_MS`), the GraphQL limits (`WORDJS_GRAPHQL_MAX_DEPTH` / `_COST` / `_TOKENS`), the install token
(`WORDJS_INSTALL_TOKEN`, `WORDJS_PRINT_INSTALL_TOKEN`), `WORDJS_HTTP`, `PORT` and the host-policy
variables (`WORDJS_ALLOWED_HOSTS`, `WORDJS_IP_HOSTS`). A value in the config file wins over the variable
for Redis, `METRICS_TOKEN` and `WORDJS_TRUST_PROXY`; the variable wins for the others. The full table,
with defaults, is in [`documentation/deployment.md`](../documentation/deployment.md#-configuration-reference-environment-variables--config-keys).

> **Why that is opt-in.** `core/configManager.isInstalled()` keys off `installedAt || dbDriver`, so any
> config written before first boot marks the instance **installed** — and `POST /api/v1/setup/install`
> then answers `400 Already installed` for the life of that volume. Nobody chooses the administrator:
> on its first boot over an **empty** database the backend creates a bootstrap administrator `admin`
> with a random password, written (mode 0600) to `backend/data/initial-admin-password` and printed only
> to a terminal. Pre-seeding unconditionally, as this entrypoint used to, therefore shipped an image that
> skipped the wizard and could not be installed the normal way. The default now writes nothing: the
> container boots into **setup mode**, mints an install token and serves `/install`. Pre-seed only when
> you mean to skip the wizard — an external database, or a replica joining an already-installed site.

`entrypoint.sh` also anchors `backend/wordjs-config.json` into the **data volume** with a symlink (the
real file becomes `backend/data/wordjs-config.json`). Without that, the config the wizard writes lives in
the container's writable layer and is lost on recreate, while its database survives — so the container
would come back offering the wizard again on top of a populated database. Every writer of that file
follows the symlink rather than replacing it: `configManager`'s atomic writer resolves the link first and
writes its temporary file and rename **in the target's directory** (the data volume), and the remaining
plain `writeFileSync` writers follow it by nature. A dangling symlink reads as "no config" (`fs.statSync`
throws), which is exactly right on a first boot. The same holds for `npm run site` run inside the
container (`docker compose exec wordjs npm run site -- list`). A **regular** file at that path — baked in or bind-mounted — is left alone and wins.

> **Password gotcha (real, load-bearing):** `backend/src/config/app.ts` regenerates and persists a
> random `dbPassword` when the flat key is missing **or literally `"password"`**. On multi-node that
> hands each replica a *different* value and breaks the shared-Postgres login. The entrypoint therefore
> always writes concrete values — supply `WORDJS_DB_PASSWORD` (identical on every replica, and **not**
> `"password"`) via the environment.

> **`WORDJS_JWT_SECRET` is required when pre-seeding.** It is the key every session is signed with, and
> the config the entrypoint writes is an *installed* one. It used to default to a placeholder printed in
> this repository, which let anyone who had read it sign a session for the bootstrap administrator
> (user id 1). There is no default any more: with `WORDJS_PRESEED_CONFIG=1` the entrypoint exits with an
> error unless `WORDJS_JWT_SECRET` is set, at least 64 characters long, and made of `A-Z a-z 0-9 . _ ~ +
> / = -`. Generate it with `openssl rand -hex 64` and give **every replica the same value**. The backend
> also refuses to start on an installed config whose `jwtSecret` is one of those published placeholders
> (rather than rotate it, which would desync the replicas); a volume pre-seeded by an older image needs
> its `jwtSecret` replaced by hand, or the volume recreated with the variable set.

### Environment variables the entrypoint reads

| Variable | Default | Purpose |
|---|---|---|
| `WORDJS_PRESEED_CONFIG` | *(unset)* | `1` writes the config below and comes up **already installed**, skipping the wizard. Unset = boot into setup mode and serve `/install`. Every row below is read only when this is `1` |
| `WORDJS_DB_DRIVER` | `sqlite-native` | `postgres` for multi-node |
| `WORDJS_DB_HOST` / `WORDJS_DB_PORT` | `localhost` / `5432` | shared Postgres address |
| `WORDJS_DB_USER` / `WORDJS_DB_NAME` | `postgres` / `wordjs` | Postgres role + database |
| `WORDJS_DB_PASSWORD` | *(none — required)* | the entrypoint exits with an error without it. **Must not be `password`** (see gotcha) |
| `WORDJS_DB_SSL` | `false` | `true` connects to the database over TLS and **verifies its certificate** (chain and host name) |
| `WORDJS_DB_SSL_CA` | *(unset)* | path inside the container to the CA certificate (PEM) that signed the database server's certificate — mount it as a secret. Needed for a private CA, a managed database's own CA or a self-signed server |
| `WORDJS_DB_SSL_REJECT_UNAUTHORIZED` | `true` | `false` skips certificate verification: encrypted but **unauthenticated**. The entrypoint and the backend both log a warning. Prefer `WORDJS_DB_SSL_CA` |
| `WORDJS_JWT_SECRET` | *(none — required)* | session signing key, ≥ 64 characters (`openssl rand -hex 64`); **share across replicas** |
| `WORDJS_REDIS_ENABLED` | `false` | `true` turns on cross-node coherence |
| `WORDJS_REDIS_HOST` / `WORDJS_REDIS_PORT` | `127.0.0.1` / `6379` | shared Redis |
| `WORDJS_SITE_URL` | `http://localhost:3000` | public origin, written as `siteUrl` (the main address) in the generated config. In **setup mode** (the default) it is only a **suggestion**: the install wizard prefills its *Site address* field with the address you are browsing and offers this value (when it is not a loopback address) as the server's suggested address; it also labels the entrypoint's "finish setup at …" log line. It never overrides an installed main address — see [`documentation/site-address.md`](../documentation/site-address.md) |
| `WORDJS_BACKEND_PORT` | `4000` | written as `port` in the generated config — the loopback port of the monolith's in-process backend (`monolith.js` reads `appConfig.port`); not exposed publicly, the public port is `PORT` |
| `PORT` | `3000` | public HTTP port inside the container (written as `gatewayPort`) |

## Stack (`docker-compose.yml`)

```sh
export WORDJS_JWT_SECRET="$(openssl rand -hex 64)"   # or WORDJS_JWT_SECRET=... in a .env file here
docker compose up --build
```

brings up **Postgres 16 + Redis 7 + two app replicas** (`app`, `app2`) that
share the same Postgres, the same Redis, and the same `jwtSecret` — two nodes of the horizontally-scaled
backend tier from [`documentation/multi-node.md`](../documentation/multi-node.md). Browse `app` on
`http://localhost:3000` and `app2` on `http://localhost:3001`.

### What this stack PROVES

- A working, browsable multi-service WordJS backed by external Postgres + Redis.
- **Cross-node coherence**: an option / role / capability change on one node is published over Redis
  (`wordjs:option-changed`) and reflected on the other without a restart, and concurrent first-boot is
  serialized by the database boot lease (`wordjs:boot`, a `wordjs_locks` row in the shared Postgres) so schema migration + seeding run exactly once. (This is the
  property the CI `multinode` job asserts directly and deterministically — see below.)

### What this stack does NOT prove (honest limits)

- **No gateway / load balancer** sits in front, so it does not exercise gateway round-robin or the
  **mTLS node-enrollment** path (`scripts/node-join.js`, `scripts/cluster.js`). Each replica is reached
  on its own port. That is deliberate: the coherence bus lives entirely in the **backend core**, which
  *is* replicated here, so the multi-node property is covered; the gateway/mTLS layer adds transport and
  routing, not coherence. A production N-replica deployment still puts the gateway (or your own LB) in
  front — see `documentation/multi-node.md` and `documentation/separate-mode.md`.
- **Shared filesystem is only partially modeled.** A shared volume is mounted at `backend/uploads` so a
  file written by one node is visible to the other, but `themes/`, `plugins/`, `backups/`, `public/`
  and `ssl/` are **not** shared in this compose. A real N-replica deploy must mount all of them per
  `multi-node.md`; until then, plugin-activation fan-out across nodes is not representative here.
- **TLS is terminated as plain HTTP** inside the containers (`WORDJS_HTTP=1`). Put a reverse proxy
  (Nginx/Caddy/Cloudflare) or the built-in gateway HTTPS in front for a real deployment.
- **The wizard never runs.** Both replicas set `WORDJS_PRESEED_CONFIG=1` — they must, because the
  database is external and because `app2` has to join the site rather than install one — so both come up
  already "installed". The administrator is therefore not one you chose: the replica that seeds the empty
  database creates `admin` (email `admin@example.com`) with a random password and writes it to its own
  data volume — `docker compose exec app cat /app/backend/data/initial-admin-password` (try `app2` if
  that replica won the boot lease). You **can** log in with it; sign in, change the password and the
  address, and delete the file. The site is only as safe as `WORDJS_JWT_SECRET`, which is why the stack
  refuses to render without one. For a wizard-driven install, use [`deploy/compose`](../deploy/compose):
  one container, SQLite.

## CI coverage

The `multinode` job in `.github/workflows/ci.yml` runs the coherence property as a fast, deterministic
test instead of booting the full two-container stack on every PR: `npm run test:multinode` forks a
**second OS process** (`backend/src/tests-integration/multinode-peer.ts`) that shares the job's Postgres
16 + Redis 7, then asserts that an option written on node A is read back — as node A's exact,
freshly-random value — by node B through the shared infrastructure. Break the publish, the DB sharing,
or the cache invalidation and node B never observes it, so the job goes red. The same job also
`docker compose config`-validates this stack. Building and booting the two-container compose is left out
of the per-PR budget on purpose; it is a manual/local check (`docker compose up --build`).

The **`Docker image (build + boot + install)`** job covers the image itself, which nothing used to: it
builds the `Dockerfile` (always from a cold cache: only final-image layers are exported, so the builder stage is rebuilt every run), boots a container, asserts a fresh one is
alive on `/healthz` but **not** ready (`/readyz` → 503) and **not** installed, drives the headless
install with `x-install-token` — the same request `scripts/smoke-deploy.sh` uses — and then asserts
`setup/status` reports installed, `/readyz` turns 200, the home page answers 200, and the container's own
`HEALTHCHECK` reports `healthy`. Container logs are dumped on failure. It also renders both compose files
and `helm lint`/`helm template`s the chart in [`deploy/helm/wordjs`](../deploy/helm/wordjs), including a
check that `replicaCount=2` is refused.
