# Separate mode — running WordJS across multiple machines

WordJS normally runs as a **monolith** (`npm run start:mono`, one process) or a **split** on one host
(`npm start`, gateway + backend + frontend side by side). **Separate mode** is the split spread across
**different machines** — a gateway box, a backend box, and a frontend box — joined into one cluster.

The hard part of a multi-machine setup is trust: the services talk over **mutual TLS**, so every node
needs a certificate signed by a shared cluster CA. Copying certs around by hand is tedious and
error-prone. Instead, WordJS uses **join tokens**, exactly like `kubeadm join` or `docker swarm join`:

1. The **gateway** is the cluster's certificate authority. Init mints the CA (and keeps the CA
   private key, `0600`, on the gateway only).
2. The gateway prints a **single-use, time-limited token** bound to a role.
3. On the new machine, joining makes **one** call to the gateway's enrollment endpoint,
   sending a CSR. The gateway validates the token and signs the node an mTLS identity
   (`CN=backend`/`CN=frontend`), returning it plus the cluster CA and the shared bootstrap config.
4. The service starts and **registers** itself with the gateway over mTLS; the gateway begins proxying
   traffic to it. The token is burned after that first call.

No cert is ever hand-copied. The token authorizes exactly the *first* communication; everything after
is mTLS.

```
                 join token (backend)   ┌───────────────┐
      ┌────────────────────────────────▶│    GATEWAY    │  :3000 public
      │  (paste token on backend box)   │  cluster CA   │  :3100 mTLS /register
      │                                 │  (CA key kept)│  :3101 token /enroll
      │  1. POST /enroll {token, CSR} ─▶ └──────┬────────┘
   ┌──┴───────┐   2. ◀─ signed cert + CA        │ proxies /api,/uploads → backend
   │ BACKEND  │──── 3. mTLS /register ──────────┤          /  → frontend
   │  :4000   │                                 │
   └──────────┘        ┌──────────┐             │
                       │ FRONTEND │─ /enroll ───┘
                       │  :3001   │─ /register (mTLS) ─┘
                       └──────────┘
```

## Prerequisites

* Node.js ≥ 22 on every machine; `openssl` on the PATH of the machines that **join** (backend/frontend).
* Network reachability (open only to the app-tier subnet / VPN, **not** the public internet):
  * backend & frontend → gateway `:3100` (register) and `:3101` (enroll)
  * gateway → backend `:4000` and frontend `:3001` (proxy + health checks)

## Quickstart — one command per machine (recommended)

`npx create-wordjs` downloads the pre-compiled release, enrolls the machine and starts the service —
no repo checkout, no build step.

**Machine 1 — gateway:**

```bash
npx create-wordjs@latest gateway --host <gateway-ip>
```

This scaffolds `wordjs-gateway/`, initializes the cluster CA, mints one single-use token per role
(2 h TTL), prints the exact **ready-to-paste** `join` commands for the other machines — gateway
address, token and CA fingerprint included — and then starts the gateway (`--no-start` leaves it to
you: `cd wordjs-gateway && npm run prod:gateway`).

**Machine 2 — backend** (paste what the gateway printed; it looks like this):

```bash
npx create-wordjs@latest join backend --gateway <gateway-ip> --token <token> \
     --ca-hash <fingerprint> --advertise <backend-ip>
```

**Machine 3 — frontend:**

```bash
npx create-wordjs@latest join frontend --gateway <gateway-ip> --token <token> \
     --ca-hash <fingerprint> --advertise <frontend-ip>
```

Each `join` downloads the release into `wordjs-<role>/`, installs the runtime dependencies
(`npm run release:install`), then generates a keypair + CSR and enrolls against the gateway (writing
`wordjs-<role>/<role>/certs/*` and that node's `wordjs-config.json`), and finally starts the service,
which registers with the gateway over mTLS. Startup logs land in
`wordjs-<role>/<role>/cluster-start.log`.

Options: `--enroll-port <port>` if you changed the default `3101`; `--no-start` to scaffold + enroll
without starting; `[dir]` after the subcommand to pick the target directory.

> **`--ca-hash` is required.** It is the cluster CA fingerprint the gateway prints (also
> `node scripts/cluster.js info`). Before the join token leaves the node, the gateway's enroll
> listener must present **that exact CA** in its TLS chain, and the tokened request is then made with
> full TLS verification against it (the server cert must also be the gateway's own
> `CN=gateway-internal` identity). A wrong fingerprint, or anything intercepting the connection, stops
> the join **before** the token is sent. Without the pin an on-path attacker could answer the enroll
> call and receive the token, the cluster's gateway secret and a CA-signed certificate — so `join`
> (and `scripts/node-join.js`) refuse to run without it. There is no trust-on-first-use opt-out.
>
> This needs a gateway from a release that serves the CA in its enroll-listener chain. A gateway from
> an older release makes a pinned join fail with *"the gateway did not present a cluster CA matching
> --ca-hash"* — upgrade the gateway first (`npx create-wordjs@latest upgrade` on it), then join.

Then jump to [Verify](#verify).

## Manual setup — from a pre-built release ZIP (advanced)

`npx create-wordjs` always downloads a **published** release from GitHub. When you need to deploy a
bundle you built yourself (`npm run bundle-release` → `release/wordjs-compiled-release.zip`, e.g. to
validate `main` before tagging), unpack that ZIP on each machine and drive `cluster.js` /
`node-join.js` from it — they ship inside the bundle, under `scripts/`.

The bundle is **already compiled** (`backend/dist/`, `frontend/.next/`) but ships **no**
`node_modules`. Install only the runtime dependencies for the role that machine plays, and do **not**
pass `--install`/`--build` to `node-join` (those run a full `npm install` including devDependencies,
and rebuild what the bundle already contains):

```bash
# every machine: unpack the bundle
mkdir -p /opt/wordjs && cd /opt/wordjs && unzip /path/to/wordjs-compiled-release.zip

# machine 1 — gateway
cd /opt/wordjs && npm install --omit=dev && (cd gateway && npm install --omit=dev)
node scripts/cluster.js init --host <gateway-ip>
(cd gateway && node src/index.js &)          # or a systemd unit
node scripts/cluster.js token backend  --host <backend-ip>
node scripts/cluster.js token frontend --host <frontend-ip>

# machine 2 — backend
cd /opt/wordjs/backend && npm install --omit=dev && cd /opt/wordjs
node scripts/node-join.js --role backend --gateway <gateway-ip> --enroll-port 3101 \
     --token <token> --ca-hash <fingerprint> --advertise <backend-ip>
(cd backend && npm start &)

# machine 3 — frontend
cd /opt/wordjs/frontend && npm install --omit=dev && cd /opt/wordjs
node scripts/node-join.js --role frontend --gateway <gateway-ip> --enroll-port 3101 \
     --token <token> --ca-hash <fingerprint> --advertise <frontend-ip>
(cd frontend && npm start &)
```

Then finish the install wizard (see [Verify](#verify)). **Keep the clocks in sync** across the build
machine and every node (`timedatectl set-ntp true`): the frontend serves prebuilt pages whose
freshness Next.js judges from file timestamps, so a node whose clock lags behind the machine that
built the bundle treats every prerendered page as "not yet stale" and serves the build-time
placeholder — including the pre-install *"Service Temporarily Unavailable"* homepage — forever.

## Manual setup — from a source checkout (advanced)

Use this when you run from a `git clone` instead of the release bundle (development, custom builds).
It is the same flow the npx commands automate.

### 1. Gateway machine

```bash
cd wordjs
npm run install:gateway            # gateway deps (the CA itself needs none: Node's crypto)
node scripts/cluster.js init --host <gateway-ip>
#   → mints the cluster CA + the gateway's own identity + public cert,
#     writes gateway/gateway-config.json (routable internal bind, ports, shared secret),
#     clears the registry, and prints the CA fingerprint.
cd gateway && node src/index.js    # start the gateway (or `pm2 start src/index.js`)
```

`init` flags: `--host` (address nodes dial, default = first LAN IP), `--bind` (interface the internal
control plane binds, default = `--host`; **never** `0.0.0.0`), `--port` (public, 3000),
`--internal-port` (mTLS register, 3100), `--enroll-port` (token enroll, 3101), `--site-url`.

### 2. Mint a token for each node (on the gateway)

```bash
node scripts/cluster.js token backend  --host <backend-ip>
node scripts/cluster.js token frontend --host <frontend-ip>
```

Each prints the exact `node-join` command to paste on the target machine, including the gateway address,
enroll port, the token, and the CA fingerprint (`--ca-hash` — **required**; see the note in the
[Quickstart](#quickstart--one-command-per-machine-recommended) for what it guards — there is no opt-out). Tokens default to a 60-minute
TTL (`--ttl <minutes>`) and are single-use.

### 3. Backend machine

Paste the command the gateway printed (it looks like this):

```bash
cd wordjs
npm run install:all                 # or: cd backend && npm install
node scripts/node-join.js --role backend --gateway <gateway-ip> \
     --enroll-port 3101 --token <token> --ca-hash <fingerprint> \
     --advertise <backend-ip> --install --start
```

`node-join` generates the keypair + CSR, enrolls, writes `backend/certs/*` and `backend/wordjs-config.json`
(with `host: 0.0.0.0`, `advertiseHost`, `gatewayHost`, the shared secret, and the mTLS paths), then
installs deps and starts the backend, which registers with the gateway.

Other `node-join` flags: `--enroll-port` (default `3101`), `--advertise` (default = this machine's first
LAN IP), `--port <svc-port>` (the port this node's service listens on and registers with the gateway;
default `4000` for a backend, `3001` for a frontend), `--install` (`npm install`), `--build` (`next build`
on a frontend, `tsc` on a backend) and `--start`.

### 4. Frontend machine

```bash
cd wordjs
node scripts/node-join.js --role frontend --gateway <gateway-ip> \
     --enroll-port 3101 --token <token> --ca-hash <fingerprint> \
     --advertise <frontend-ip> --install --build --start
```

The frontend's `wordjs-config.json` gets `internalApiUrl` pointed at the gateway's public origin (whose
cert is issued from the cluster CA, so SSR fetches validate — `start-frontend.js` sets
`NODE_EXTRA_CA_CERTS` to the cluster CA automatically). The node follows later changes of the gateway's address, port and TLS switch on its own
(see the table below), and reads `internalApiUrl` from the file at every request: no restart.

## Services on the backend machine (incoming mail)

The gateway is the cluster's only public address, but some services listen on the backend node: the mail server's
SMTP listener is the usual one. Admin → Servers → *Ports the gateway forwards to the backend* makes the gateway listen
on a port (25, say) and pipe every connection to a port of the backend node (the one the mail server reports, 2525 when
25 is taken there), with a PROXY protocol v1 line first. A forward may only reach a mail port on the backend (25, 110, 143, 465, 587,
993, 995, 2525, 4190, or the port the backend reports for its inbound SMTP listener), at most 10 forwards; changing them
asks for your password (and your two-factor code when your account has one), and `tcpForwardBind` in `gateway-config.json` narrows the
listeners to one address of the gateway machine. Add the gateway's address to the mail server's trusted proxies
so it judges the real sender's address. The gateway must be allowed to bind a port below 1024: lower
`net.ipv4.ip_unprivileged_port_start` on its machine
([Ports below 1024](deployment.md#ports-below-1024-without-a-capability)); the screen says when it cannot.
Point the MX record at the gateway's public address.

## Verify

On the gateway, `gateway/gateway-registry.json` should list the **real** node IPs (not `127.0.0.1`):

```json
{ "/api": { "targets": ["https://<backend-ip>:4000"] },
  "/":    { "targets": ["https://<frontend-ip>:3001"] } }
```

Browse `https://<gateway-ip>:3000` — the gateway proxies `/` to the frontend (SSR pulls content from the
backend through the gateway) and `/api`, `/uploads`, `/themes`, `/public` to the backend.

First run shows the install wizard. Finish it in the browser, or headlessly against the gateway with
the one-time install token the backend mints at boot. Read it from `backend/data/install-token` (mode
`0600`) on the backend node: the boot banner prints the token itself only when the backend's stdout is a
TTY, so under systemd or any piped start it names that file instead. Set `WORDJS_PRINT_INSTALL_TOKEN=1`
to print it anyway, or supply your own out-of-band with `WORDJS_INSTALL_TOKEN` (≥ 16 chars):

```bash
curl -k -X POST https://<gateway-ip>:3000/api/v1/setup/install \
  -H 'Content-Type: application/json' -H "x-install-token: $TOKEN" \
  -H 'Origin: https://<gateway-ip>:3000' \
  -d '{"siteName":"…","adminUser":"admin","adminEmail":"…","adminPassword":"…","dbDriver":"sqlite-native","demoContent":true}'
```

Install **through the gateway**, not straight at the backend. The browser wizard always sends the
address in its **Site address** field (prefilled with the address you are browsing) as `siteUrl`; the
headless call above sends none, so the backend takes the address the request was sent to, as the
gateway reports it (the gateway is a trusted hop: its mTLS certificate identifies it). Either way that
address becomes the site's **main address**: the base of every link, and the name the gateway and the
backend answer on. Add any other name browsers use (a DNS name next to the IP, a `www` twin) in
Settings → Site address or with `npm run site -- add <url>` on the backend node, or it gets `421`. The
backend pushes the resulting policy to the gateway (`POST /host-policy`), so pages and static files on
an undeclared name are refused at the gateway too. See [site-address.md](site-address.md).

### Cache purge across machines — instant, via the gateway

Publishing is **instant** in separate mode, exactly like on a single host: an edit is visible on the
public site on the next request, not after the ISR window.

On one host the backend POSTs the purge straight at the frontend. Across machines it can't — its
`frontendUrl` is the gateway's public origin (whose `/api` prefix the gateway routes right back to the
backend), and a cluster may run several frontend replicas. So the purge takes the path the cluster
already trusts:

```
   BACKEND ──POST /purge (mTLS, CN=backend)──▶ GATEWAY ──POST /api/revalidate──▶ FRONTEND ①
     (content changed)                        (reads its own registry)      └──▶ FRONTEND ② …
```

* **Discovery** is the gateway's job. It already knows every frontend node — they register with it —
  so it fans one purge out to **all** of them. The backend guesses no addresses and needs no new
  discovery mechanism of its own.
* **Authorization** is the mTLS identity already used for `/register`: only a peer holding a
  cluster-CA certificate with `CN=backend` may ask, and the only thing it can ask for is cache
  **invalidation** — a purge can force a re-render, never inject content.
* **The shared secret rides enrollment.** `cluster.js init` mints `revalidateSecret` on the gateway and
  `/enroll` hands it to every node, so a frontend authenticates purges from **its own**
  `wordjs-config.json`, never from a backend config file on a disk it does not share.
* **Failure is a TTL fallback, never a write error.** If the gateway (or a frontend replica) can't be
  reached, publishing still succeeds and the content simply stays fresh-by-TTL — and both the backend
  (`[Purge] …`) and the gateway (`[Gateway] [Purge] …`) log it.

* **A node missing the secret repairs itself.** A cluster enrolled *before* `revalidateSecret` existed
  has a frontend with every other piece of cluster identity and no secret, so purges arrive and are
  refused (403) — permanently, and quietly. So on the boot after it registers, a frontend that has
  cluster identity but no secret asks the gateway for one over the mTLS channel it just used to
  register:

  ```
  FRONTEND ──GET /revalidate-secret (mTLS, CN=frontend)──▶ GATEWAY :3100
  ```

  The `CN=frontend` certificate **is** the authorization, exactly as `CN=backend` is the authorization
  to request a purge — a node that can present it is one `/enroll` would have handed the secret to
  anyway. The value is written into the node's own `wordjs-config.json`, so it survives restarts, and
  an existing secret is **never** overwritten. Nothing else changes: a monolith or single-host split
  has no cluster identity, so it never asks; and if the gateway cannot be reached or refuses, the node
  keeps serving TTL-fresh content and says so in its log:

  ```
  [Purge] this node has cluster identity but no revalidateSecret, and the gateway at …:3100 could not
  supply one: … — cache purges will be REFUSED (403) and content stays TTL-fresh
  ```

Monolith and single-host split are untouched: they keep purging the co-located frontend directly,
which is shorter and already instant.

> **Upgrading a cluster enrolled before this existed?** Nothing to do — restart the frontend node and
> it fetches the secret itself (`[Purge] recovered the missing revalidateSecret from the gateway…`).
> Only if that log line says it could **not** is manual action needed: copy `revalidateSecret` from
> `gateway/gateway-config.json` into the frontend's `wordjs-config.json`, or re-enroll the node per
> [Rotating / re-issuing](#rotating--re-issuing).

## Upgrading the nodes

Run `npx create-wordjs@latest upgrade [dir]` on each machine, in the directory `create-wordjs` set up
there. Upgrade the gateway first, then the backend, then the frontend, and keep every node on the same
release. The command recognises each kind of node by its own config file (`gateway/gateway-config.json`,
`backend/wordjs-config.json` or `frontend/wordjs-config.json`) and keeps it, with the node's `certs/`
(and the gateway's `ssl/`), untouched. It never writes a gateway config on a backend or frontend node.
Then restart that node's service the way it was started.

## What must match across nodes

| Thing | Where | Notes |
|---|---|---|
| `gatewaySecret` | gateway + every backend | written automatically by `init`/`node-join` (a frontend never receives it) |
| `revalidateSecret` | gateway + every frontend | minted by `init`, handed out by `/enroll`, and re-fetched by a frontend that lacks it (`GET /revalidate-secret`, mTLS `CN=frontend`); authenticates cache purges. A mismatch means purges are refused (403) and content falls back to TTL freshness |
| cluster CA (`cluster-ca.crt`) | all three `certs/` | distributed automatically by enrollment |
| `siteUrl` and the site's other addresses | backend (the master), pushed to the gateway | the host browsers reach the gateway on must be the main address, one of the other addresses, loopback or (with the default `ipLiterals: any`) an IP address, or the gateway and the backend answer `421 rest_host_not_allowed`. Change them on the backend only (Settings → Site address, or `npm run site`); the backend pushes the policy to the gateway (`POST /host-policy`) and the new `siteUrl` (`/config-update`). The frontend node keeps its own copy of `siteUrl`, used to name the public host on SSR reads, and keeps it current by itself: every 30 s it asks the gateway (`GET /edge-info`, mTLS `CN=frontend`) for the address the backend last pushed and the protocol the gateway's workers serve, and rewrites `siteUrl`, `gatewayPort`, `gatewaySsl` and — when it is the gateway's own address, as enrollment writes it — `internalApiUrl` in its `wordjs-config.json`. Nothing has to be edited on that machine after changing the main address or switching HTTPS on or off in Admin → Security; an `internalApiUrl` that points anywhere else is left as the operator set it. Frontend SSR reaches the gateway at its `internalApiUrl`, usually an IP: with `hostPolicy.ipLiterals` set to `own` or `none`, add that address as another address. `own` means the gateway machine's addresses here, not the backend node's: the gateway reports them in its answer to every push, and the backend judges `own` with them too. See [site-address.md](site-address.md) |
| `jwtSecret` | backend only | only needs to match if you run **multiple** backends |

The SQLite DB and `uploads/` stay on the **backend** node; the frontend reaches uploads through the
gateway, so no shared filesystem is needed for a single backend. To scale to **multiple** backends, move
to a networked driver (Postgres or MySQL/MariaDB) + a shared Redis and pin an identical `jwtSecret` — see
[multi-node.md](multi-node.md).

## The gate — verifying separate mode automatically

Everything above is manual, which is how separate mode came to be unusable without anyone noticing:
it needs three machines, so nothing exercised it. `npm run gate:separate` does exactly that, from one
command — it stands the whole topology up, verifies it, and tears it down.

```bash
npm run bundle-release          # the artifact the gate deploys
npm run gate:separate
```

It provisions three fresh Debian 12 LXC containers on the Proxmox lab (a gateway box, a backend box
and a frontend box, ids 220/221/222, cloned from a base template it builds once and reuses), deploys
the release ZIP to each, drives `cluster.js` / `node-join.js` exactly as documented above, and then
asserts the five things that are either a bug that actually happened or the property that proves the
mode:

| # | Check |
|---|---|
| 1 | **Enrollment** — the gateway is the CA (private key `0600`, gateway only), join tokens are single-use, each node holds a `CN=<role>` leaf that verifies against that CA, and the registry names the real node addresses |
| 2 | **Mutual TLS** — the internal ports refuse a request with **no** client certificate, answer one that presents the right certificate, and reject a **valid certificate of another role** claiming routes that are not its own |
| 3 | **Install** — installed *through the gateway*, the recorded public origin is the gateway and never the backend's internal address, and API calls through the gateway afterwards answer 200 (the original symptom was `409 migration_required` on every call; an address the site does not answer is `421` today) |
| 4 | **Identity** — survives the install **and a restart**: the backend still trusts the gateway's CA, and the CA private key is not on the backend |
| 5 | **Public site** — HTML carrying `wp-block-*` classes, `/public/css/wordjs-ui.css` served 200 at its real size, plus an editor round-trip (create a page with blocks, save, read it back) |

Failure names the check that broke and what was observed. Options: `--keep` leaves the containers
running for inspection, `--teardown` destroys them, `--build` rebuilds the bundle first,
`--rebuild-base` rebuilds the base template, and `--host` / `--key` point it at a different lab.

The gate can also be pointed at itself. `--sabotage <install-host|install-identity|public-route>`
reverts one of the three fixes **in the deployed copy only** (never in the repo) and the gate must go
red on the matching check — a gate that stays green while a bug is reintroduced is worth nothing.

## Managing the cluster from the admin panel

Once the first backend has joined (the panel runs on a backend, so the very first join token comes from
the gateway machine, as above), every later step is in **Admin → Servers** (network administrators on a
network, administrators of a single site):

- **Servers in the cluster** — every node the gateway knows, its role, the routes it serves and the
  gateway's 30-second health verdict (up, down with the last error, not checked yet).
- **Add a server** — choose the role, pin the address the new machine will advertise and how long the
  token lasts (1–60 minutes, 15 by default), confirm with your password (and a two-factor code if your
  account has two-factor authentication). The screen
  shows the `node-join` command to run on the new machine, with the token in it, once.
- **Remove** — the node stops receiving traffic at once and the gateway refuses its re-registration
  (`gateway/cluster-removed.json`) until a new join token is minted for its address. Its certificate is refused too,
  so it cannot come back on another port. Password, and the code
  with two-factor authentication.
- **Revoke them all** — burns every unused join token (password).

Every one of these is audited (`cluster.token.create`, `cluster.node.remove`, `cluster.tokens.revoke`, and
`cluster.forwards.set` for the forwarded ports;
the token itself never reaches the log) and goes from the backend to the gateway over the cluster's mTLS
control channel. Creating the cluster itself (`cluster.js init`) stays on the gateway machine: it mints the
CA and decides the addresses the gateway listens on.

## Managing tokens from a terminal (on the gateway)

```bash
node scripts/cluster.js tokens          # list outstanding tokens
node scripts/cluster.js token <role>    # mint a fresh one (e.g. to add/replace a node)
node scripts/cluster.js revoke-tokens   # burn them all
node scripts/cluster.js info            # CA fingerprint + endpoints
```

In an npx-scaffolded gateway these live in `wordjs-gateway/scripts/`.

## Rotating / re-issuing

The cluster CA private key lives only on the gateway. To add or replace a node later, mint a fresh token
and run `npx create-wordjs@latest join <role> …` (or `node-join` from a checkout) on that machine — no need to
touch the other nodes.
