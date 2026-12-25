# WordJS Backend API Documentation (Comprehensive)

The WordJS Backend is a robust, modular CMS core built with Node.js and Express. This document details its architecture, authentication flows, middleware chains, database interactions, and extensibility points.

## 1. Core Architecture

The backend follows a layered architecture inspired by WordPress but implemented with modern Node.js patterns.

### 1.1 Request Lifecycle
1.  **Gateway:** Request enters port `3000` (Gateway).
2.  **Proxy:** Gateway validates `x-gateway-secret` (if internal) or passes through to port `4000` (Backend).
3.  **Global Middleware:**
    *   `Helmet`: Security headers.
    *   `Host gate` (`hostGateFactory`, `backend/src/core/host-policy.js`): mounted right after Helmet, before CORS; answers only the site's own addresses — `421 rest_host_not_allowed` for an address the site does not answer, `400 rest_invalid_host` for a malformed or repeated `Host` (see [site-address.md](site-address.md)).
    *   `CORS`: Cross-Origin Resource Sharing.
    *   `RateLimit`: DoS protection, per IP. The API as a whole: `WORDJS_API_RATELIMIT_MAX` requests (default 1000, range 10–1,000,000) per `WORDJS_API_RATELIMIT_WINDOW_MS` (default 15 minutes). The abuse-prone unauthenticated auth endpoints: 10 per hour. Failed sign-ins: `auth.loginIpFailPerHour` per hour (default 50), on top of the per-account throttle. Uploads: 50 per hour. Form submissions: 10 per minute. The pre-install setup routes: 20 per 15 minutes.
    *   `MfaComplianceGate`: Mounted on the API prefix (`backend/src/index.ts`); blocks a user who is required to enrol under the admin MFA-by-role policy (once past their grace period) until they complete MFA enrollment.
4.  **Security Layers:**
    *   `AST Scanner`: Static analysis (acorn, fail-closed) of plugin code at install, at activation and at boot for every active plugin — of the plugin's own source **and**, in a pass of its own, of the dependency tree it ships in `node_modules/` (bounded to 4,000 files, 1 MB per file, depth 32; hitting a bound is itself reported as a finding, and a symlink resolving outside the plugin directory is refused rather than followed).
    *   `Process Isolation`: Every plugin marked `"isolated": true` runs in a **separate OS process** (`child_process.fork` of `backend/src/core/plugin-worker.js`, IPC via v8 structured clone) and reaches the host only through the permission-checked `wordjs` capability bridge — a crash/OOM is contained to the child, never the host. A child that holds **≥ 95% of one core** for `sandbox.cpuBurstSeconds` seconds without a single quiet tick (default `60`, `0` disables) is SIGKILLed and the reason parked on its health surface — the reactive floor wherever the kernel gives no preventive CPU cap — it is skipped on Windows, where the Job Object CPU *rate* cap is preventive and default-on, and in cgroup mode, where the sampled pid is the systemd-run scope rather than the plugin child; there the preventive ceiling is the opt-in `sandbox.cpuQuotaPercent` (default `0`, i.e. no CPU cap unless the operator sets one). It is also unavailable on a macOS host whose `ps` rejects `-o cputime=`. There is **no "trusted" tier**: every plugin is sandboxed and the admin grants each capability per-plugin (Android-style, default-deny). Activation is the grant step — for **any** plugin, not just first-party ones: an admin activating a plugin that holds no grants yet grants exactly its *declared* capabilities (see §6.3). No plugin is privileged. A `network`-granted plugin's outbound connections are confined to **public IPs only** by `backend/src/core/egress-guard.ts` (loopback / link-local incl. cloud-metadata `169.254.169.254` / RFC1918 / CGNAT / IPv6 ULA are blocked, validated at connect time). Plugin DB tables are scoped to a `wjp_<slug>_` prefix. See `documentation/plugins.md` / `documentation/security.md`.
5.  **Routing:** `backend/src/routes/index.ts` dispatches to controllers.
6.  **Controller/Handler:** Executes business logic, interacts with Models/DB.
7.  **Response:** JSON response sent back.

> **Static uploads & image negotiation:** `GET /uploads/*.{jpg,jpeg,png}` passes through the `imageNegotiation` middleware (`backend/src/middleware/image-negotiation.ts`, mounted on `/uploads` ahead of `express.static`) before the static file is served. When the client's `Accept` header advertises AVIF/WebP, it transparently serves an on-demand AVIF/WebP derivative at the **same URL** (cached under `<uploads>/.derivatives`, `Vary: Accept`), failing safe to the original bytes on any error. It also **declines** to transcode — serving the original — when the source's decoded size would exceed `MAX_DECODED_BYTES` (24MB, ~8MP RGB) or when `MAX_CONCURRENT_TRANSCODES` (**2**) transcodes are already in flight. The cache key is derived from the **canonicalized** request path, so `/a/b.jpg` and `/a//b.jpg` map to one derivative instead of growing `.derivatives` without bound.

### 1.2 Database Abstraction
WordJS loads a database **driver** behind a common interface (`backend/src/drivers/interface.ts`: `connect/get/all/run/exec/transaction/close`). Drivers are selected by the top-level `dbDriver` key (in `wordjs-config.json`) via the DB manager in `backend/src/config/database.ts`.
*   **Default:** `sqlite-native` (file-based SQLite via `better-sqlite3`), ideal for "Zero Config". File: `backend/data/wordjs-native.db`.
*   **Automatic fallback:** `sqlite-legacy` (pure-JS WASM `sql.js`, file `backend/data/wordjs.db`) — used only when a SQLite driver fails to load (e.g. the native binary is missing). It reads the same SQLite file format.
*   **PostgreSQL:** `postgres` driver (the `pg` client), connecting to an external Postgres server (`db: { host, port, user, password, name, ssl }`).
*   **MySQL / MariaDB:** `mysql` driver (the `mysql2` client, MySQL 8.0+/MariaDB; `dbDriver: "mariadb"` is accepted as an alias). It ships a **SQLite→MySQL dialect-translation layer** so the same schema/queries the SQLite path uses run unchanged: `TEXT` becomes `LONGTEXT` (or `VARCHAR(255)` when the DDL makes the column part of a key) with expression-default handling, `AUTOINCREMENT`→`AUTO_INCREMENT`, `INSERT OR IGNORE`/`ON CONFLICT`→`INSERT IGNORE`/`ON DUPLICATE KEY UPDATE`, `RETURNING`→`insertId`, and a session `sql_mode` of `ANSI_QUOTES,STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION` (identifier quoting; an overlong value errors rather than truncating). Connect with `db: { host, port (default 3306), user, password, name }`.
*   **Adding a driver:** implement `DatabaseDriverInterface` and add a block to the conformance suite (`backend/src/tests/driver-conformance.test.ts`).
*   **Engine detection:** `getDbType()` (`backend/src/config/database.ts`) reports the active engine via `isPostgres`/`isMySQL`/`isSQLite` for the code paths that must branch on dialect.
*   **Querying:** Uses `better-sqlite3`-style prepared statements (`db.prepare(...)`) on the sync path (SQLite only); Postgres and MySQL are **async-only** drivers (the sync `db.get()` throws — use `dbAsync`).

See `documentation/database.md` for the full driver/engine story (and `/api/v1/db-migration/*` below for switching engines at runtime).

---

## 2. Authentication & Authorization

Authentication is handled via **JWT (JSON Web Tokens)**.

### 2.1 Auth Flow
1.  **Login:** `POST /api/v1/auth/login`
    *   Input: `username` (or `email`), `password`.
    *   Validation: `bcrypt` comparison.
    *   Output: `{ user }`. The JWT is set as an **HttpOnly cookie** (`wordjs_token`) — it is **not** returned in the JSON body. A second, deliberately JS-readable cookie (`wjs_csrf`) is issued alongside it and must be echoed as `X-CSRF-Token` on every later cookie-authenticated write (§2.4).
    *   Lockout: too many failed attempts for an account return `429 rest_account_locked` (per-account login lockout).
2.  **Token Usage:**
    *   Primary: the `wordjs_token` HttpOnly cookie is sent automatically by the browser.
    *   Also accepted: `Authorization: Bearer <token>` header.
    *   Lifecycle: The JWT itself expires in **2 hours** (hardcoded `config.jwt.expiresIn`, not `.env`-configurable). The `wordjs_token` cookie carrying it has a 7-day `maxAge`, so the browser keeps sending the cookie after the token inside it has expired. Refresh via `POST /auth/refresh` (re-issues the cookie).
3.  **Revocation:** every session carries a random id (`ses`), kept across refreshes. `POST /auth/logout` revokes THAT session — its id is listed in the account's revoked sessions until the token would have expired — so the cookie and any copy of it stop working while the user's other browsers stay signed in. A password change, an administrator's reset, `POST /users/me/sessions/revoke` and an administrator's `POST /users/:id/sessions/revoke` bump the per-user `token_valid_after` security epoch instead, invalidating every previously issued token. Logout revokes only when the token it presents is a live session (one `authenticate` would accept); a token that is already dead — revoked earlier, or minted on an address the site no longer answers — only has its cookies cleared.
4.  **Scoped API tokens (headless / machine clients):** In addition to the browser cookie, long-lived personal access tokens authenticate non-browser callers via `Authorization: Bearer wjt_<secret>` (`backend/src/models/ApiToken.ts`). Each token carries **scopes** — a global `read`/`write`/`*` and/or per-resource grants like `posts:write`, `media:read` (`write` implies `read`). A request's effective permission is the token owner's capabilities **∩** the token's scope, so a token is always *narrower* than its owner. Tokens are managed at `/auth/tokens` (see §6.2.1); the raw secret is shown **once** at creation and stored only as a SHA-256 hash. A genuine `Authorization: Bearer` request is CSRF-exempt (§2.4).
5.  **A Bearer that resolves to nobody is refused, even on a public read.** Routes that also serve visitors (`GET /posts`, `GET /comments`, GraphQL, …) read a request with **no** credential as anonymous. An `Authorization: Bearer` header that is invalid, expired, revoked or names a deleted account is answered `401 rest_token_invalid` with `WWW-Authenticate: Bearer realm="wordjs", error="invalid_token"` (RFC 6750) instead of quietly reading as a visitor — a client whose token expired learns it at once rather than seeing its drafts disappear. A stale **session cookie** keeps reading as a visitor: a browser attaches it by itself, it is not a claim the caller made. A valid read-scoped token on a write is still read as a visitor and refused by the route's own capability check.
6.  **Two-factor authentication (TOTP):** Accounts can enrol a TOTP second factor with backup codes. When enabled, `POST /auth/login` returns a short-lived challenge instead of a session, and the caller completes login via `POST /auth/mfa`. An admin-enforced MFA-by-role policy (`/auth/mfa/policy`) plus the global `MfaComplianceGate` (§1.1) can require MFA for chosen roles. See §6.2.1.

7.  **Confirming a sensitive change again (step-up):** a signed-in session is not enough for the writes that decide who holds the site. They read two more body fields, and a refusal changes nothing:
    *   `currentPassword` — the caller's own password. A wrong one is `403 rest_bad_current_password` and counts towards the caller's own throttle. Where the password is only sometimes needed, a request without it answers **`403 rest_sudo_required`** (not a failed attempt): ask for it and send the request again.
    *   `mfaCode` — a current two-factor (or backup) code, only for an account that has two-factor on: `403 rest_mfa_step_up_required` without it.
    *   The account and system writes that take both — creating a privileged account, giving an account a privileged role, changing the password or addresses of another privileged account, `POST /users/:id/mfa/reset`, `POST /users/:id/sessions/revoke`, a role that gains a privileged capability, loosening the two-factor policy, `POST /import` with `importUsers`, `POST /backups/:filename/restore`, `POST /audit/head/accept`, `POST /health/sandbox/plugin-files/accept` — remember the proof for **5 minutes** in that session. The endpoint tables below name the field wherever a route always asks for it.

### 2.2 Permissions Middleware (RBAC)
Located in `backend/src/middleware/permissions.ts` (and `auth.ts`).

| Middleware        | Description                            | Usage Example                                                            |
| :---------------- | :------------------------------------- | :----------------------------------------------------------------------- |
| `authenticate`    | Verifies JWT and attaches `req.user`.  | `router.get('/', authenticate, ...)`                                     |
| `can(cap)`        | Requires a specific capability.        | `router.post('/', authenticate, can('edit_posts'), ...)`                 |
| `isAdmin`         | Strict check for 'administrator' role. | `router.delete('/', authenticate, isAdmin, ...)`                         |
| `ownerOrCan(cap, getOwnerId)` | resource owner OR capability. `getOwnerId(req)` resolves the record's owner. Exported for extensions; core content routes gate on `canEditPostRecord` instead (§6.2). | `router.put('/:id', authenticate, ownerOrCan('edit_others_posts', getOwnerId), ...)` |
| `canAny(caps)` / `canAll(caps)` | Any one of / all of a capability list. | `router.get('/', authenticate, canAny(['edit_posts','list_users']), ...)` |

### 2.3 Dynamic Roles & Capabilities
Roles are no longer hardcoded. They are stored in the database (table `options`) under the key `wordjs_user_roles`.

*   **Logic:** `backend/src/core/roles.ts` manages the abstraction.
*   **Discovery:** The system automatically aggregates all unique `cap` identifiers registered by plugins via `adminMenu.ts`. These are then presented as toggleable options in the Roles Management UI.
*   **Initialization:** Default roles are seeded during installation but can be modified via the Roles UI.
*   **Capabilities:** Users' capabilities are resolved at runtime based on their assigned role in the `roles` manager.
*   **Plugin-declared roles:** a plugin granted `roles:declare` registers the roles of its manifest (see
    [plugins.md §12a](plugins.md#12a-declaring-user-roles-rolesdeclare-)). They carry `source: "plugin"` and
    `plugin: "<id>"`, and the capabilities they confer are computed at every check: `read`,
    `access_admin_panel` and the plugin's own namespaced capabilities, the latter only while the grant stands
    and the role is not `orphaned` — never anything else (no core capability, no content type's capability,
    no other plugin's), whatever the stored record says. `DELETE /roles/:slug` refuses a plugin role users
    still hold (`409 rest_role_in_use`, `data.holders`); `GET /plugins` reports, for each role a plugin
    declares, how many users already hold it (`roles[].holders`).

Default roles (the built-in `DEFAULT_ROLES` table in `backend/src/core/roles.ts`, applied and persisted to `wordjs_user_roles` on first boot when the option is empty; an operator-supplied `config.roles` overrides it) are:
*   **Administrator:** `*` (all capabilities).
*   **Editor:** `read`, `access_admin_panel`, `upload_files`, the full `edit_*`/`publish_*`/`delete_*` set for posts and pages (own, others' and published), `manage_categories`, `moderate_comments`.
*   **Author:** `read`, `access_admin_panel`, `upload_files`, `edit_posts`, `edit_published_posts`, `publish_posts`, `delete_posts`, `delete_published_posts`.
*   **Contributor:** `read`, `access_admin_panel`, `edit_posts`, `delete_posts` (cannot publish).
*   **Subscriber:** `read` and `access_admin_panel` only.

### 2.4 CSRF Protection
All state-changing requests (`POST`/`PUT`/`PATCH`/`DELETE`) under the API prefix pass through `csrfProtection` (`backend/src/middleware/auth.ts`, mounted globally in `backend/src/index.ts`). It is **two** checks AND-ed together — a same-origin signal *and* a double-submit token — because every accepting branch of the origin logic hands off to `csrfTokenGate` rather than to `next()`: a perfect token never disables the origin check, and a same-origin request never skips the token. Safe methods (`GET`/`HEAD`/`OPTIONS`) reach neither.

**Same-origin signal:**

*   The `Origin` (or, as a fallback, `Referer`) must match the configured site URL / frontend URL or the request host — an **exact** origin comparison, never a prefix match.
*   Behind the gateway it honors `X-Forwarded-Host` (the gateway pins it to the address its edge judged: the client's own `Host`, or the `X-Forwarded-Host` of a hop host-policy trusts) when computing the expected origin — only from a trusted hop (the mTLS gateway, a loopback peer that addressed a loopback name, or an address-based `trustProxy` peer); from anyone else the request's own `Host` is used. See [site-address.md](site-address.md#which-header-names-the-host).
*   When **both** `Origin` and `Referer` are absent the request is **rejected** (`403 rest_csrf_invalid`, fail-closed) **unless** it carries a real `Authorization: Bearer <token>` (a genuine server-to-server caller that can't be CSRF'd via an ambient cookie). Cookie-only header-less requests are blocked.
*   A request with **no `Host` at all** (HTTP/1.0 allows that) has no origin of its own, so it is **rejected** (`403 rest_csrf_invalid`) whatever its `Origin` or `Referer` say, **unless** it carries `Authorization: Bearer <token>`, which keeps the rules above unchanged. Whatever it carries, no session is started on such a request: wherever one would be issued (sign-in, registration, refresh, MFA completion), the sign-in rule answers `403 rest_insecure_transport` (`data.reason: "address"`) unless an earlier check already refused it, because a session is bound to the address it was started on and this request names none. The configured site and frontend URLs never stand in for the missing host: they vouch for requests sent *to* those addresses. The live-collaboration stream's same-origin check (`GET /collab/:postId/stream`) applies the same rule. Browsers always send `Host`, and health probes are `GET`s, so neither is affected.
*   Exactly three paths skip **both** halves — `/setup/install`, `/setup/test-db` and `/setup/check-token` — because they run before an origin (or any user) exists. The exemption is an **enumerated set** (`CSRF_EXEMPT_PATHS` in `backend/src/middleware/auth.ts`), not the `/setup` subtree: `POST /setup/migrate` survives installation (it now answers `410 rest_migrate_removed` and evaluates nothing) and stays subject to the same-origin check. The match is made on the sub-path derived from `req.originalUrl`, **not** on `req.path`: `csrfProtection` is mounted *with* the API prefix, and Express strips a mount path from `req.url` before the middleware runs, so a comparison against the full `/api/v1/setup/install` could never be true. Until that was corrected the documented exemption was dead code and a headless installer following this page got a misleading `403 rest_csrf_invalid` on a site with no users.

**Double-submit token:**

*   `issueSessionCookie` — the one door every session goes through (login, register, refresh, MFA completion, installer auto-login) — sets the `wordjs_token` session cookie **and** a freshly minted `wjs_csrf` cookie: 32 random bytes base64url (43 characters), carrying the same `Path`, `SameSite` and `Secure` as the session cookie but **not** `HttpOnly`, because the page has to read it. It rotates on every issuance, so a session never inherits a previous authentication's token, and `POST /auth/logout` clears both cookies. The `wjs_csrf` cookie carries no authority on its own — presented without the session cookie it authenticates nothing.
*   A cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` must echo it: an `X-CSRF-Token` header byte-identical to the `wjs_csrf` cookie (constant-time compare, length checked first). A missing header, an absent cookie or a mismatch answers **`403 rest_csrf_token`**. `X-CSRF-Token` is listed in the CORS `Access-Control-Allow-Headers`, or a cross-origin admin could never send it past the preflight.
*   **Bearer callers are exempt.** A genuine `Authorization: Bearer <token>` request has no ambient cookie to ride, so it needs neither the token nor an `Origin` — the single accepting path for a header-less caller.
*   **Verify-first.** The gate verifies the session cookie with the same `verifyToken` `authenticate` calls, and lets a cookie that does **not** verify through untouched: a malformed or expired session authenticates nothing, so `authenticate` answers its own `401` (`rest_token_invalid` / `rest_token_expired`) instead of a misleading `403`. The two can therefore only disagree fail-closed — a revoked-but-unexpired cookie still verifies here and stays gated.
*   **The two sign-in steps are off the gate:** `POST /auth/login` and `POST /auth/mfa` (`CSRF_TOKEN_EXEMPT_PATHS`), because the caller is *obtaining* the session and demanding its token first would be unsatisfiable. So is `POST /auth/handoff` (multisite), authenticated by the one-time handoff token in its body. The set is **enumerated and exact**, `POST`-only, and matched on the sub-path derived from `req.originalUrl` — not the `/auth/` subtree: `POST /auth/refresh`, `POST /auth/mfa/setup` and even `POST /auth/loginx` all stay gated.
*   **A session that predates this feature is healed, not bricked.** A still-valid pre-release session is healed by the back-fill: `ensureCsrfCookie` mints a `wjs_csrf` beside it on its next authenticated *safe* request (e.g. `GET /auth/me`), so its next write already has a token to echo. An expired one is not gated at all — the verify-first rule above lets a cookie that does not verify through, and both sign-in steps are off the gate — so re-authentication is reachable without the user clearing cookies by hand. The back-fill never rotates a token that is already present, and it is deliberately not run on the public `optionalAuth` routes, where a shared cache could store the `Set-Cookie` and hand one visitor's token to another.

---

## 3. The Hook System (Actions & Filters)

WordJS implements a WordPress-style Event-Driven Architecture via `backend/src/core/hooks.ts`.

### 3.1 Concepts
*   **Actions:** Do something at a specific point (fire-and-forget).
*   **Filters:** Modify data passing through (pipes).

### 3.2 Key Methods
*   `addAction(hook, callback, priority)`
*   `doAction(hook, ...args)`
*   `addFilter(hook, callback, priority)`
*   `applyFilters(hook, value, ...args)`

### 3.3 Common Hooks
*   `init`: Fired after system initialization, before server start.
*   `wp_insert_post`: Fired after a post is created.
*   `post_updated`: Fired after a post is updated.
*   `deleted_post`: Fired after a post is deleted.

---

## 4. Models & Data Access

Models wrap database operations. Located in `backend/src/models/`.

### 4.1 User Model (`User.ts`)
*   **Meta Data:** Supports arbitrary key-value storage via `user_meta` table.
*   **Methods:** `User.create()`, `User.authenticate()`, `user.can()`.

### 4.2 Options API (`core/options.ts`)
Global key-value store for system settings. All calls are **async** (they return Promises).
*   `await getOption(key, default)` - Returns the stored value, or `default` (defaults to `null`) when the option does not exist.
*   `await updateOption(key, value, autoload = 'yes')` - Auto-serializes JSON.

---

## 5. Standardized Error Handling

All errors should follow the structure defined in `backend/src/middleware/errorHandler.ts`.

### 5.1 Error Response Schema
```json
{
  "code": "rest_error_code",   // Machine-readable string
  "message": "Human readable", // User-facing message
  "data": {
    "status": 400              // HTTP Status code
  }
}
```

### 5.2 Common Error Codes
*   `rest_not_logged_in` (401)
*   `rest_forbidden` (403)
*   `rest_host_not_allowed` (421) — the request was sent to an address the site does not answer (not its main address, another declared address, loopback or an accepted IP). No redirect, `Cache-Control: no-store`. `rest_invalid_host` (400) — the `Host` is malformed or repeated. `rest_invalid_path` (400, answered by the edge in front of the backend) — the request path has a dot segment (`.`/`..`, also percent-encoded) or a backslash, which browsers never send. See [site-address.md](site-address.md).
*   `rest_insecure_transport` (403) — a session may not be started at this address: `data.reason` is `transport` (an https site reached over plain http) or `address` (sign-in is not enabled here, or the request has no `Host` at all). `rest_address_retiring` (503, with `Retry-After` and `data.retryAfter` in seconds) — this address stopped being answered a few seconds ago (removed and added back, or the IP policy narrowed and widened again, within the five-second grace of a retirement), so a session started on it now would already be ended (`401 rest_token_revoked` on its first request); login, registration and MFA completion answer it before the credentials are checked, refresh and MFA completion never set a cookie for such a session, and the installer's auto-login is skipped instead (`autoLoginSkipped: "address-retiring"` in the `POST /setup/install` answer). The retirement record is read from `wordjs-config.json` itself at that moment, not from the two-second config cache, so a removal and re-add made with `npm run site` inside one cache window counts too. `rest_token_bound_session` (403) — `POST /auth/tokens` refuses a session started on an address other than the main one or loopback (an API token carries no address binding, so it would outlive that address).
*   `rest_account_bound_session` (403) — the same kind of session may not create anything an address's removal could not reach: creating an account (`POST /users`) or writing another user's account (`PUT`/`DELETE /users/:id`, `POST /users/:id/mfa/reset`, and any later write in that router that does not target the caller's own account), importing accounts (`POST /import` with `importUsers`, `POST /import/wordpress`), changing roles (`POST /roles`, `DELETE /roles/:slug`) or the two-factor policy (`PUT /auth/mfa/policy`), and changing `users_can_register`, `default_role` or `require_email_verification` (`PUT /settings`, `PUT /settings/:key`; in a site import's settings, `require_email_verification`, and `mail_delivery_ready` when it would switch required email verification on or off — an import never writes `users_can_register`, `default_role` or `mfa_policy`, and lists them under `results.settings.skipped`; `data.params` names what was refused, nothing in the request is saved, and sending the current values back is not a change). Its own account stays writable. See [site-address.md](site-address.md#signing-in-on-an-address-other-than-the-main-one).
*   `rest_token_revoked` (401) — the session was revoked: signed out, its password changed, or it was started on an address the site stopped answering. A retirement made in Settings → Site address or with `npm run site` is recorded, so adding the address back (or widening the IP policy again) does not bring those sessions back, and `POST /auth/refresh` cannot renew them.
*   `rest_csrf_token` (403) — a cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` carried no `X-CSRF-Token` header matching its `wjs_csrf` cookie (missing header, missing cookie, or a mismatch). See §2.4 and the CSRF section of `documentation/security.md`.
*   `rest_csrf_invalid` (403) — the same-origin half of the same gate refused the request: its `Origin`/`Referer` did not match the site, both were absent on a cookie-only (non-Bearer) request, or the request had no `Host` at all and no `Authorization: Bearer`. See §2.4 and the CSRF section of `documentation/security.md`.
*   `rest_no_route` (404)
*   `rest_invalid_param` (400)
*   `rest_internal_error` (500) — what an error that merely *escaped* renders as. `errorHandler` only echoes a thrower's own `code`/`message` when the error carries an integer `status`, i.e. when this codebase meant a client to read it; anything else (a driver error, most often) gets this generic body plus a `data.errorId` that ties the response to the full server-side log line. Before that, an anonymous request whose `:id` parsed to `NaN` was answered with the raw SQLSTATE and the engine's own wording.

### 5.3 Request Parameter Contracts
Two rules in `backend/src/core/query-params.ts` decide what a malformed parameter is answered with, before any handler reads its value. Both are stated once and consumed everywhere, so the answer cannot differ per call site.

*   **A scalar query parameter must arrive exactly once, as a string.** Express parses the query with `qs`, so `?force=true&force=true` is the *array* `['true','true']` and `?force[x]=true` is an object — and every guard in this codebase compares a query value to a string. Rather than resolve the repeat to the first or the last (either choice is an HTTP-parameter-pollution primitive: on `DELETE /posts/:id?force=true&force=true` it was the difference between a trash and a permanent delete, answered `200`), the request is refused with **`400 rest_invalid_param`**, with the offending field named in `data.params`. Only the *shape* is refused: `?force=banana` is still simply "not true", and `?page=abc` still falls through to the default. The call sites are, exhaustively: `requireScalarQuery` at the top of `GET /categories`, `GET /tags`, `GET /comments`, `GET /media`, `GET /users`, `GET /types`, `GET /types/schemas`, `GET /taxonomies`, `GET /analytics/stats`, `GET /forms/submissions`, `GET /marketplace/catalog`, `GET /marketplace/themes/catalog`, `GET /export`, `GET /plugins/:slug/bundle` and `GET /plugins/:slug/bundle/css`; `scalarQueryParam` at the read of `?force` on `DELETE /posts/:id` and `DELETE /comments/:id`; and `GET /posts`, which predates the shared helper and still declares its own `LIST_QUERY_STRING_FIELDS` + `firstNonStringField()`/`invalidParamType()` in `routes/posts.ts` — a second implementation of the same refusal, writing the same body, which is why `errorHandler` renders `invalidParams` into `data.params` rather than letting the thrown form differ from the inline one. That list is not maintained by hand and should not be treated as the contract: `backend/src/tests/request-field-types.test.ts` (a CI gate) walks **every** `.ts` file in `routes/` and `middleware/` and fails the build if any value out of `req.query` reaches a string comparison whose shape was not settled first — so a list route added tomorrow either adopts the rule or turns the build red.
*   **A route parameter that denotes a row id must be a base-10 positive integer the id columns can hold** (1 … 2147483647, at most 10 digits), or the router answers **404 with its own not-found body** — byte for byte what it answers for an id that does not exist, so a malformed id is indistinguishable from an absent one and the pair is not a probe for which ids are well-formed. It is registered with `router.param()` — once per router per parameter name, which today is thirteen registrations across nine routers (`categories`, `comments`, `media`, `posts`, `tags`, `users` on `:id`; `menus` on `:id` and `:itemId`; `revisions` on `:id`, `:id1`, `:id2` and `:postId`; `seo` on `:postId`) — so it runs *before* the route's own middleware — including `authenticate`, which is the order WordPress uses (`(?P<id>[\d]+)` fails to match and the request is a 404 before any permission callback). Two consequences worth stating: `parseInt` used to be lenient, so `/comments/12abc` was an alias for `/comments/12` — every row had a family of spellings, each its own cache key, rate-limit bucket and audit-log line; and an out-of-range but perfectly ordinary integer such as `/categories/9999999999` reached the driver, where Postgres answers `22003 value out of range for type integer` and the caller got a 500. A few routes (`/webhooks/*`, `/collab/:postId/*`, `/presence/:postId`, `DELETE /forms/submissions/:id`, `DELETE /auth/tokens/:id`) keep their own established `400` for an unusable id — that status is part of their published contract — but they now ask the *same* predicate rather than each hand-rolling a weaker one.
*   **An id that arrives in a request body follows the same range** (`bodyId` in `backend/src/core/query-params.ts`): a number must be an integer from 1 to 2147483647 and a string a route id. It covers a comment's `post` and `parent`, a form submission's `pageId`, a post's `parent` (and its `menu_order` stays inside the 32-bit column), a media folder and the ids moved into it, a category's `parent` and a menu item's `parent`; each route answers its own 400/404 for anything else. `Post.findById`, `Comment.findById` and `Term.findById` also answer `null` for an id no column can hold, so such a value never reaches the driver (where Postgres answers it with an error).

---

## 6. API Endpoint Reference 📋

> [!IMPORTANT]
> **Live Documentation Available**
> The most up-to-date, interactive reference is the **Swagger UI** available at:
> `http://localhost:4000/api/v1/docs` (Requires Admin Login)
> The page attaches your session's CSRF token to every call it makes (a `requestInterceptor` that echoes the `wjs_csrf` cookie as `X-CSRF-Token`), so **Try it out** works for mutating endpoints with an admin session; a Bearer token supplied through **Authorize** works too, since Bearer callers are exempt from the token gate (§2.4).

> [!NOTE]
> **GraphQL.** A GraphQL endpoint lives at `/api/v1/graphql` (queries over GET or POST, mutations over POST only, uploads with the GraphQL multipart request spec) with subscriptions over Server-Sent Events at `/api/v1/graphql/stream`. Every query field is the REST read documented below and every mutation the REST write it names, made in process as the same caller, so what it returns and refuses is exactly what these endpoints return and refuse. See [graphql.md](graphql.md).

### 6.1 Core Modules
- **Authentication**: `/auth` - Login, Register, Session management.
- **Content**: `/posts`, `/pages` (alias for `?type=page`), `/media`, `/categories`, `/tags`, `/comments`.
- **Users**: `/users`, `/roles` (see §6.11) - Role-Based Access Control.
- **Index**: `GET /api/v1/` — public, `{ name, description, version, routes }`, a map of the main route areas to their mounted paths (`version` is the API's, not the release's).
- **System**: `/settings`, `/site-address` (§6.22), `/media-storage` (§6.26), `/network` (multisite, §6.25), `/notices`, `/plugins`, `/marketplace` (plugin **and theme** catalogs — see §6.3.1), `/themes`, `/menus` (§6.12), `/fonts` (§6.15), `/health` (§6.17), `/seo` (§6.16), `/redirects` (§6.29), `/hooks` (§6.18), `/notifications` (§6.19), `/webhooks` (outgoing HMAC-signed webhooks — see §6.10), `/system/certs` (§6.5), `/system/server`, `/system/redis`, `/system/cluster` and `/system/update` (§6.27), `/account-mail` and `/email-templates` (§6.28).
- **Observability**: `/metrics` (Prometheus, root-path, scrape-token-gated — see §6.8), `/analytics` (see §6.4).
- **Extensions**: `/widgets` (§6.13), `/types` (Post Types, §6.14), `/taxonomies` (registered taxonomies — `GET /taxonomies` and `GET /taxonomies/:name` are public; `POST /taxonomies` and `DELETE /taxonomies/:name` are admin-only), `/revisions`.
- **Site & editor**: `/chrome` (site-level chrome compositions — `PUT`/`DELETE /chrome/:part` where `part` is `header`, `footer` or `announcement`, admin-only; anything else answers `400`; reads travel through the public `/settings` payload. `GET /chrome/:part/legacy`, `header` or `footer` only, answers `{ part, data }`: the built-in chrome converted to a composition, what the editor opens when neither the site nor the theme has one. `POST /chrome/migrate-legacy` turns the legacy footer settings into the footer composition and answers `{ footer, header }`, each `migrated`, `site-composition`, `theme-composition` or `nothing-to-migrate`), `/forms` and `/presence` (§6.20), `/editor` (`GET /editor/fields?type=<post type>`, `edit_posts`: `{ fields }`, the post editor fields active plugins declare through the `post_editor_fields` filter) and `/content-access` (`GET /content-access/levels`, `edit_posts`: `{ metaKey, levels }`, the access levels a provider plugin offers through `content_access_levels`).
- **Collaboration & audit**: `/collab` (Verso real-time co-editing, `backend/src/routes/collab.ts` — `GET /collab/:postId/stream` is the SSE down-channel, `POST /collab/:postId/ops`, `/presence`, `/resync` and `/leave` the up-channel; every route requires an interactive session — an API token or agent connection is refused with `403 rest_session_required` — plus the shared per-post edit gate `canEditPostRecord` (§6.2), re-checked while the stream is open and at once when a sign-out, password or role change, MFA requirement, or a change of the post's status or author happens; the up-channel `siteId` is the replica id the server returned in `welcome.self.siteId`, not the nonce the stream was opened with; a `PUT /posts/:id` that writes `meta._puck_data` from outside a live session resets it (members get a `room_reset` warning and reload), and the collaborative editor's own saves carry `X-Collab-Epoch` — a save from a replaced generation answers `409 collab_epoch_stale`; `400 rest_invalid_param` for a malformed `postId`; covered by its own per-IP `collabLimiter` mounted in `backend/src/index.ts`. The routes are always mounted — the on/off switch is client-side: `NEXT_PUBLIC_WORDJS_COLLAB=off` for the deployment or `localStorage.wordjs_collab = "off"` for one browser), `/audit` (`GET /audit`, admin-only, paginated with `page`/`per_page` (1–200, default 50) and `X-WP-Total`/`X-WP-TotalPages` headers — a read-only view of the append-only `audit_log`; there is deliberately no route that writes, updates or deletes a row. Admin-only too: `GET /audit/verify` recomputes the log's hash chain and names the first edited or removed row, says `truncated` when the newest rows are gone, and lists in `rewinds` the losses already accounted for (a backup restore, an accepted loss); `POST /audit/head/accept` (interactive session, step-up of §2.1) records such a loss and answers `{ ok, fromSeq, toSeq }`, or `409 rest_audit_nothing_lost`; `GET`/`PUT /audit/settings` read and change the retention window and the external copy (syslog / HTTPS webhook; a shorter window or any change to the copy needs `currentPassword`, plus `mfaCode` with 2FA; the webhook secret is write-only, `hasSecret`); `POST /audit/export/test` sends one test event and `POST /audit/export/flush` delivers what is waiting), `/database-integrity` (administrators of the site: `GET /database-integrity` lists the unique rules — `users.login`, `users.email`, `posts.slug`, `terms.slug` — with whether each is enforced and how many values repeat; `GET /database-integrity/:rule/duplicates` the repeated values with their rows; `POST /database-integrity/resolve` `{ rule, key, keepId, currentPassword, mfaCode? }` keeps the value on `keepId`, gives every other row a new unique one, deletes nothing, audits `database.duplicates.resolve` and returns `{ changes }`; `POST /database-integrity/enforce` builds every unique index that can be built now).
- **AI**: `/agents` and `/mcp` (§6.23), `/ai` (§6.24), `/graphql` and `/graphql/stream` (see the note above).
- **Internal**: none on the public API — the gateway's control plane is its own mTLS listener (§6.21).
- **Data**: `/export`, `/export/wxr`, `/import`, `/import/wordpress` (WordPress WXR migration — see §6.9), `/backups`, `/db-migration` (engine migration).

### 6.2.1 Authentication Flow (JWT)
1. **Login**: `POST /auth/login` -> sets the `wordjs_token` HttpOnly cookie plus the JS-readable `wjs_csrf` token cookie (§2.4) and returns `{ user }` — unless the account has MFA enabled, in which case no cookie is issued and the response is `{ mfaRequired: true, mfaToken }`, with `POST /auth/mfa` issuing both cookies instead.
2. **Authorize**: the cookie is sent automatically; an `Authorization: Bearer <token>` header is also accepted.
3. **Session**: The JWT expires in **2 hours** (hardcoded, not `.env`-configurable); the `wordjs_token` cookie has a 7-day `maxAge`. Refresh via `POST /auth/refresh` (which rotates both cookies); `POST /auth/logout` clears both cookies and revokes that session (§2.1).

**Auth endpoints** (`backend/src/routes/auth.ts`, base path `/api/v1/auth`):

| Method | Endpoint                    | Auth | Description                                                        |
| :----- | :-------------------------- | :--- | :----------------------------------------------------------------- |
| `POST` | `/login`                    | No   | Log in (`username`/`email` + `password`); sets the HttpOnly session cookie **and** the `wjs_csrf` token cookie. Off the double-submit gate (§2.4) — it is how the token is obtained. `503 rest_address_retiring` (with `Retry-After`) in the seconds after this address was retired, before the password is checked. `remember: false` («Remember me» unticked) issues a browser-session cookie with no `maxAge`; refreshes and the second-factor step keep that choice |
| `POST` | `/register`                 | No   | Self-registration; `403 rest_cannot_register` unless the `users_can_register` option is enabled. When email verification is required **nothing is created yet** and **no** session cookie is issued (`201 { verificationRequired: true, message }`, the same answer an address that already has an account gets): the registration waits, keyed by the hash of the emailed token, and `/verify-email` creates the account — until then no username is taken and `POST /auth/login` knows no such account (`401`). A `username`, `email`, `password` or `displayName` that is not a string is `400 rest_invalid_param`. `503 rest_address_retiring` (with `Retry-After`) in the seconds after this address was retired, before the account is created |
| `GET`  | `/me`                       | Yes  | Current authenticated user                                         |
| `POST` | `/validate`                 | Yes  | Validate the current token                                         |
| `POST` | `/refresh`                  | Session | Re-issue the JWT/cookie. A `Bearer wjt_…` caller is refused (`403 rest_session_from_token_forbidden`) — a headless token can never be exchanged for a session cookie. Like every route that issues a session, it answers `503 rest_address_retiring` (no cookie) when the session it would issue is already ended |
| `POST` | `/logout`                   | No   | Clear **both** cookies (`wordjs_token` + `wjs_csrf`) and, when the presented token is a live session, revoke **that session** (its `ses` id is listed in the account's revoked sessions until the token would have expired), so a copy of the cookie is dead too and the user's other browsers stay signed in. A token minted before sessions carried an id falls back to the account epoch. Ending every session is `POST /users/me/sessions/revoke` |
| `GET`  | `/password-reset-available` | No   | Public probe: whether self-service password reset can work (mail configured + reachable recovery address model) |
| `POST` | `/forgot-password`          | No   | Body `{ login }` (username or email). **Always returns 200** (anti-enumeration); emails a single-use reset link (30-min TTL; only the SHA-256 of the token is stored). Rate-limited by the auth limiter |
| `POST` | `/reset-password`           | No   | Body `{ uid, token, password }`. Consumes the single-use token (constant-time hash compare) and revokes all existing sessions; `400 rest_invalid_reset` / `rest_weak_password` on failure |
| `POST` | `/verify-email`             | No   | Body `{ token }` (the current link, `/verify-email?token=…`) or `{ uid, token }` (a link sent by an earlier version for an account created unverified). Consumes the single-use token (24h TTL): for a registration it **creates the account**, for a legacy account it clears `email_verification_pending`; login works afterwards. One uniform `400 rest_invalid_verification` for a bad, expired or already-consumed token; `409 rest_registration_unavailable` when the link was valid but the username or address was taken by another account in the meantime (pending registrations reserve nothing). Rate-limited by the auth limiter |
| `POST` | `/confirm-email-change`     | No   | Body `{ uid, token }` from the link sent to an account's **new** address (`PUT /users/me`, §6.2.2). Single use; answers `{ ok: true, email }` and the change takes effect. `400 rest_invalid_verification` for a bad or expired link, `409 rest_email_change_unavailable` when the address can no longer be used. Behind the auth limiter |
| `GET`  | `/tokens`                   | Session + `manage_api_tokens` | List the caller's scoped API tokens (metadata only; secrets are never re-shown) |
| `POST` | `/query-ticket`             | Session | Issue a 60-second ticket for ONE route opened from the query string by a client without the session cookie or an `Authorization` header (EventSource, plain-navigation downloads). Body `{ path }`; only `/api/v1/notifications/stream` and `/api/v1/plugins/:slug/download` take one (`400 rest_invalid_param` otherwise). The ticket goes in `?token=` of exactly that path and authenticates nothing else; an API token cannot request one |
| `POST` | `/tokens`                   | Session + `manage_api_tokens` | Mint a scoped API token. Body `{ name?, scopes?, expiresInDays?, mfaCode? }`; the raw `wjt_…` secret is returned **once** (`201`). Refusals, in check order: a session started on an address other than the main one or loopback → `403 rest_token_bound_session`; over the active-token cap → `400 rest_token_limit`; `expiresInDays` present but not a positive number → `400 rest_invalid_param`; unknown scopes → `400 rest_invalid_scope`; caller's role is under the MFA-by-role policy but the caller has not enrolled → `403 rest_mfa_required_for_tokens` (refused even **inside** the grace period, because `Bearer wjt_…` tokens are exempt from the `MfaComplianceGate` and a token minted during grace would sidestep the policy for good); caller's role is under the policy, the caller IS enrolled, but this session did not sign in with the second factor (no `amr: ["mfa"]` claim) and no `mfaCode` was sent → `403 rest_mfa_step_up_required` (send a current TOTP or backup code as `mfaCode`; a wrong one → `400 rest_mfa_invalid`, throttled like `/mfa/disable` and audited as `auth.token.create_refused`). The `auth.token.create` audit row records `mfa`: `session`, `step_up` or `not_required` |
| `DELETE` | `/tokens/:id`             | Session + `manage_api_tokens` | Revoke one of the caller's tokens (`404` if not the caller's or already gone) |
| `POST` | `/mfa`                      | No   | Complete a login that requires a second factor. Body `{ mfaToken, code }` (TOTP or backup code); issues both cookies on success (own `mfa:` lockout bucket). Off the double-submit gate (§2.4), like `/login`, as the second half of sign-in. `503 rest_address_retiring` (with `Retry-After`) in the seconds after this address was retired, before the code is checked (no backup code is used up) |
| `POST` | `/handoff`                  | No   | Multisite: redeem a network administrator's one-time handoff into this site (the token from the fragment of `/login/handoff`, minted by `POST /network/sites/:id/handoff` on the main site). Body `{ token }`; issues both cookies for a 30-minute session marked as a handoff (`GET /auth/me` then carries `handoff: { networkAdmin, from, expiresAt }`) and answers `{ user, handoff }`. `401 network_handoff_invalid` / `network_handoff_expired` / `network_handoff_used` (a replay) / `network_handoff_wrong_host`, `403 network_handoff_not_admin`; `404` on the main site and on a single site. Off the double-submit gate (§2.4), like `/login`: the token in the body is the credential. `503 rest_address_retiring` (with `Retry-After`) in the seconds after this address was retired, before the token is spent. See [multisite.md](multisite.md#opening-a-site-as-administrator) |
| `GET`  | `/mfa/status`               | Yes  | Whether MFA is enabled for the caller + remaining backup-code count |
| `POST` | `/mfa/setup`                | Session | Begin TOTP enrollment: returns a new `secret` + `otpauthUri` (for the QR). Body **must** carry `currentPassword` (`403 rest_bad_current_password`) |
| `POST` | `/mfa/enable`               | Session | Verify a code against the pending secret, activate MFA, and return backup codes **once**. Body **must** carry `currentPassword` (`403 rest_bad_current_password`) |
| `POST` | `/mfa/disable`              | Session | Disable MFA (requires a current TOTP/backup code) |
| `POST` | `/mfa/backup-codes`         | Session | Regenerate backup codes (requires a current code); returned **once** |
| `GET`  | `/mfa/policy`               | Admin (session) | Read the admin-enforced MFA-by-role policy |
| `PUT`  | `/mfa/policy`               | Admin (session) | Set which roles require MFA + the grace period. Body `{ requiredRoles, graceDays }`. Loosening the policy takes the step-up of §2.1 |

> **Session-only management:** rows marked **Session** require an *interactive* session — an `Authorization: Bearer wjt_…` API token is rejected (`403 rest_token_management_forbidden`), so a leaked token can never mint further tokens, enrol/disable MFA, regenerate backup codes, or change the MFA policy. `POST /mfa` itself is public: it is the second half of login, gated by the short-lived challenge token `POST /auth/login` issues after the password check.

> **Enrolment needs the password, not just the cookie.** `POST /mfa/setup` and `POST /mfa/enable` each re-check `currentPassword` through the same sudo helper as the self-service password doors (per-account lockout bucket + in-flight cap, so it is not an unthrottled password oracle). Enrolment used to be reachable on the ambient session cookie alone, which made it a one-way door: whoever held a session for a moment could bind **their** authenticator and the owner could never get back in — `forgot-password`/`reset-password` change the password but clear no `mfa_*` key. Turning 2FA **off** already demanded a current code; turning it **on** now demands the password. Admin escape hatch: `POST /users/:id/mfa/reset` (§6.2.2).

### 6.2 Content & Taxonomy
| Method   | Endpoint            | Auth  | Description                                      |
| :------- | :------------------ | :---- | :----------------------------------------------- |
| `GET`    | `/posts`            | Opt.  | List posts (filters: `type`, `status`, `search`, `author`, `categories`, `tags`; ordering: `orderby`, `order`) |
| `GET`    | `/posts/:id`        | Opt.  | Get post details by ID                           |
| `GET`    | `/posts/slug/:slug` | Opt.  | Get post details by URL slug. Every miss is `404 rest_post_invalid_slug` — a slug held only by rows the caller may not read answers exactly as a slug nobody holds |
| `POST`   | `/posts`            | `edit_<type>s`     | Create a post/page/custom-type item. The gate is the requested `type`'s **edit** capability from its capability family (`edit_posts`, `edit_pages`, or the custom type's `capability_type` family; default `type` is `post`) — otherwise `403 rest_cannot_create`. An unknown or non-REST-exposed `type` answers `400 rest_invalid_post_type`. A `parent` (here and on `PUT /posts/:id`) must name an entry the caller may read — a missing id, an internal type and a row the caller may not read are the same `400 rest_invalid_post_parent` — and may edit (`403 rest_forbidden`; for an attachment parent, its entry too) |
| `PUT`    | `/posts/:id`        | `edit_posts`†      | Update a post (own, or `edit_others_posts`)     |
| `DELETE` | `/posts/:id`        | `edit_posts`†      | Move the post to the trash; `?force=true` deletes it for good (own, or `delete_others_posts`) |
| `POST`   | `/posts/:id/restore` | `edit_posts`†     | Restore a trashed post to the status it was trashed from (same gate as `DELETE`) |
| `GET`/`POST` | `/posts/:id/meta` | Opt. / Auth | Read / set post meta (per-post access checks in the handler). A reader who cannot edit the post gets the **public projection** only (see *What a reader sees* below). **Server-owned keys are refused** — see the note below |
| `PUT`    | `/posts/:id/language` | Auth (per-post edit gate) | Set or clear the post's content language. Body `{ language }` (BCP-47 tag; `null`/`""` clears); `400 rest_invalid_language`, `403 rest_forbidden` |
| `GET`    | `/posts/:id/translations` | Opt. | The post's language, its translation group, `canEdit` (whether the caller passes the edit gate of the three write routes) and `translations`: the siblings the caller may read, each `{ id, language, slug, type, status, title }`. Siblings with no language are left out; `404 rest_post_invalid_id` for a post the caller may not read |
| `POST`/`DELETE` | `/posts/:id/translations` | Auth (per-post edit gate) | Link the post to another (`{ translationId }`; caller must be able to edit both, else `403`; `400 rest_invalid_param` / `rest_link_failed`) / remove it from its translation set (idempotent) |
| `GET`    | `/categories`, `/categories/:id` | Opt. | List / get categories                 |
| `POST`/`PUT`/`DELETE` | `/categories(/:id)` | `manage_categories` | Create / update / delete a category. Body `{ name, slug?, description?, parent? }`; `parent` must be `0` or an existing category, and never the category itself or one of its subcategories (`400 rest_term_invalid_parent`) |
| `GET`    | `/tags`, `/tags/:id` | Opt. | List / get tags                                   |
| `POST`/`PUT`/`DELETE` | `/tags(/:id)` | `manage_categories` | Create / update / delete a tag   |
| `GET`    | `/comments`, `/comments/:id` | Opt. | List / get comments. For a caller without `moderate_comments`, a comment on an attachment they may not see is `404 rest_comment_invalid_id`, the list and its totals leave such comments out, and `?post=` naming such an attachment answers the empty list a nonexistent post id gets |
| `POST`   | `/comments`         | Opt.  | Create a comment (guests allowed; rate-limited, honeypot + repeat guard — see note below). An attachment the caller may not see is `404 rest_post_invalid_id`, as a missing post |
| `PUT`    | `/comments/:id`     | `edit_comments` + edit gate of the comment's entry | Edit a comment. The commenter's email and IP come back only to a `moderate_comments` holder |
| `DELETE` | `/comments/:id`     | `moderate_comments` + edit gate of the comment's entry | Delete a comment                     |
| `POST`   | `/comments/:id/approve`, `/comments/:id/spam`, `/comments/:id/unapprove` | `moderate_comments` + edit gate of the comment's entry | Moderate a comment. **Moderation is scoped to the entry** (`backend/src/core/comment-scope.ts`): every moderator route, the moderator view of `GET /comments` (all statuses, email and IP — filtered in the query, totals included) and of `GET /comments/:id` cover only comments on entries the caller may edit (a trashed entry judged by its status before the trash). A comment the caller cannot even read answers `404 rest_comment_invalid_id`, one they read but may not moderate `403`. `unapprove` sends it back to pending: Unapprove, Not spam and Restore from the trash |
| `GET`    | `/media`, `/media/:id` | Opt. | List / get library items (optional auth). `?folder=<id>` lists one folder's files, `?folder=0` the files in no folder (each item carries `folder`). `?visibility=all\|public\|private` (default `all`); private items are listed only to uploaders who may edit them, and an item attached to an entry only to callers who may read that entry — applied in the query, so `X-WP-Total`/`X-WP-TotalPages` count only visible items |
| `GET`    | `/media/:id/file`   | Auth (may edit the item and read its entry) | Download a **private** item's file (attachment, `no-store`); 404 for a public item, or a caller who may not edit it or may not read the entry it is attached to |
| `POST`   | `/media`            | `upload_files` | Upload a new media file; `?visibility=private` stores it as private, `?folder=<id>` puts it in a folder (`400 rest_media_folder_invalid` for one that does not exist) |
| `PUT`/`DELETE` | `/media/:id`  | `upload_files` | Update metadata (and `visibility`) / delete a media item; an item attached to an entry also needs the right to edit that entry (403), and one the caller may not read answers 404. Deleting an item removes it as the featured image (`_thumbnail_id`) of every entry that used it |
| `GET`    | `/media/folders` | `upload_files` | `{ folders: [{ id, name, parent, count }], unfiled, total }` — the library's folders with how many files the caller may see in each (public files, their own private ones, any private one with `edit_others_posts`) |
| `POST`   | `/media/folders` | `upload_files` | Create a folder `{ name, parent? }`; the name is unique among its siblings (ignoring case): `409 rest_media_folder_exists` |
| `PUT`/`DELETE` | `/media/folders/:id` | `upload_files` + `edit_others_posts` | Rename / move a folder `{ name?, parent? }` (never inside itself: `400 rest_media_folder_cycle`), or delete it: `?moveTo=<folder id or 0>` (default: its parent) receives its files and subfolders first — no file is deleted |
| `POST`   | `/media/folders/move` | `upload_files` | `{ ids, folder }` (0 = no folder, at most 500 ids): each item the caller may edit (the rule of `PUT /media/:id`) is moved; the others come back in `refused` with their code. The files are not touched, so their URLs stay the same |
| `GET`    | `/media/:id/usage` | `upload_files` | `{ featuredIn, entries: [{ id, title, type }] }` — the entries using the item as their featured image counting only entries the caller may read, with titles only for those they work on), asked before a delete. An item the caller may not see is `404`, as `GET /media/:id` |
| `POST`   | `/media/:id/edit` | as `PUT /media/:id` | Rotate (`rotate`: a multiple of 90), mirror (`flipH`, `flipV`), crop (`crop`: `{x, y, width, height}` as fractions of the turned image) and scale down (`width`), in that order. The result is written under a **new** file name with its own sizes and the item points at it; the earlier files stay (media URLs are cached `immutable` and content keeps them), move with the item when it turns private and go with it when it is deleted. JPEG, PNG and WebP on this server's disk; an item in the media bucket or linked to another site is `409 rest_media_edit_unavailable` |
| `POST`   | `/media/:id/restore-original` | as `PUT /media/:id` | Make the uploaded file current again (`edited: false`); `409 rest_media_not_edited` when it was never edited |

> **Private media.** A media item can be **private** (`visibility: "private"`): its files are stored
> under `config.uploads.privateDir` (default `data/private-uploads/`), which nothing serves, and the row
> (`post_status = 'private'`) is excluded from every public listing. Anonymous callers, subscribers and
> authors who do not own it get the public library only — `GET /media` never lists it nor counts it in
> `X-WP-Total`, `GET /media/:id` answers `404 rest_post_invalid_id`. For callers who may edit it, its
> `sourceUrl` is `/api/v1/media/:id/file`, never an `/uploads/` path. Upload as private with
> `POST /media?visibility=private` (the query string, so the server chooses the private root before the
> body is written; a `visibility` form field is honoured too, by moving the files before the row is
> created), or switch with `PUT /media/:id {"visibility":"private"}` / `{"visibility":"public"}` — the
> stored files move with it (`409 rest_media_visibility` for a `link`-mode import, which has no local
> file). Plugins deliver private files only through `res.sendPrivateMedia` with the `media:private_read`
> grant, under the plugin's own access rule: the grant is the administrator's site-wide delegation to that
> plugin, which decides who receives a file. See
> `documentation/security.md` §1.5.

> **Modern image formats are produced at upload, beside every size.** For a JPEG/PNG/static-GIF upload, `POST /media` writes a **WebP** (quality 82) and — when this install's sharp can encode it — an **AVIF** (quality 55, effort 4) next to each entry of the size ladder *and* next to the full-size original, from the same single decode. They are recorded **additively** in `_wp_attachment_metadata`: `sizes.<name>.sources` for a size, and a top-level `sources` for the original, both keyed by MIME type — `{"image/webp": {file, width, height, mimeType, filesize}, …}`. No existing key is renamed or repurposed, so an attachment written before this feature simply has neither key and every reader falls back to the original format. The API exposes them verbatim as `mediaDetails.sources` and `mediaDetails.sizes.<name>.sources`. Guardrails: the full-size encode is **skipped** above `MODERN_MAX_DECODED_BYTES` (24MB decoded, the same budget `imageNegotiation` uses — an AVIF encode costs far more than the buffer it works on), at most `MODERN_ENCODE_CONCURRENCY` (**2**) modern encodes run at once, animated GIFs and SVGs are never touched, and a **failed encode never fails the upload** — it is logged, its partial file removed, and the attachment is created with the derivatives it did produce. AVIF support is detected at runtime from `sharp.format.avif` **or** `sharp.format.heif` (sharp 0.35 reports AVIF only under `heif`, with `alias: ['avif']`), so a build without libheif silently produces WebP only. There is no *regenerate thumbnails* command in WordJS: **attachments uploaded before this feature keep only their original format until they are re-uploaded** — on the public side they are still served AVIF/WebP on demand by `imageNegotiation` (above), just at the original URL rather than through `<picture>`. Deleting an attachment unlinks the derivatives along with the sizes, through the same `resolveWithin` containment proof (`Media._deletableFiles`).

> † `edit_posts` is held by authors/editors/admins; `PUT`/`DELETE` additionally require **ownership** of the post **or** `edit_others_posts` / `delete_others_posts` (see the access notes below).

> **One edit gate, four surfaces.** `canEditPostRecord(user, post)` (`backend/src/core/post-capabilities.ts`) is the single implementation of "may this user edit this record": type-aware capability family → ownership (`edit_<type>s` vs `edit_others_<type>s`) → **plus `edit_published_<type>s` when the post is already published**, because a bare edit capability is not permission to rewrite what the site is currently serving. "Published" is the whole family — `publish`, `future` (approved and scheduled) and `private` — so a contributor cannot rewrite their own scheduled post after an editor approved it (the unreviewed copy would go live on its own at the scheduled moment), nor edit or delete a private one; `canDeletePostRecord` applies the same family with `delete_published_<type>s`. WordPress gates `private` with `edit_private_<type>s`, which the built-in roles here do not define, so the published capability stands in for it. `PUT /posts/:id`, `POST /posts/:id/meta`, `POST /revisions/:id/restore` and the collaboration/presence gates all call it. Three of those four applied the published check and the meta route did not, which let a **contributor** replace the body of their own already-published post — `_puck_data` *is* the public body — through `POST /posts/<id>/meta` after `PUT /posts/:id` had answered `403`. A gate that is copied is a gate that drifts; this one is shared. `POST /posts/:id/meta` also **snapshots a revision before the write** when the key is revisionable (`core/revisions.REVISIONABLE_POST_META`), so a content write through this route leaves the same recovery point the identical bytes would leave through `PUT`.

> **Metadata is one bounded, observable write.** Every structured metadata value is validated before the route creates/updates the post or snapshots a revision: more than 128 nested levels, more than 100,000 values, or a cyclic in-process graph is rejected with `413 rest_meta_value_too_complex`, leaving the row, metadata and revision history untouched. Core/versioned keys are canonicalized with the same case/accent/PAD-SPACE rules as the weakest supported SQL collation, so `_PUCK_DATA` cannot mean “a second key” on SQLite and “overwrite `_puck_data`” on MySQL; it is stored as `_puck_data`, sanitized and revisioned everywhere. After `POST /posts/:id/meta` commits public/content metadata it fires `post_updated`, so ISR purge, webhooks and hooks observe the new value immediately. `_wjs_review_comments` is the explicit non-public exception and does not evict the public cache.

> **Writable statuses (`POST /posts`, `PUT /posts/:id`).** `status` must be one of `draft`, `pending`, `publish`, `future` or `private`, else **`400`** (`rest_invalid_param`, or the type contract's `rest_content_contract_invalid` for a value outside the column's vocabulary). `trash` is reached through `DELETE /posts/:id`, which carries the delete gate; re-sending the status a post already has is accepted. `publish`/`future` without the type's publish capability are downgraded to `pending` as before, while **`private` without it answers `403 rest_cannot_publish`** — a private entry is a published one, out of every review queue.

> **What a reader sees (`GET /posts`, `/posts/:id`, `/posts/slug/:slug`, `/posts/:id/meta`).** Every serialised post carries `protected` (boolean, WordPress's `content.protected`). For a caller who cannot **manage** the entry — its author with the type's edit capability, or a holder of `edit_others_<type>s`:
> - `meta` is the public projection: every **unprefixed** key (the SEO keys among them) plus `_puck_data`, `_wjs_template` and `_thumbnail_id`, the `_` keys the public site renders. `_wjs_review_comments` (the editorial review thread) and every other `_`-prefixed key are dropped. The author of a published post keeps the full map even after losing the right to edit it.
> - a **password-protected** entry (`post_password` set — the WXR importer keeps `wp:post_password`) returns `protected: true` with `content`, `excerpt` and `meta._puck_data` empty, and without `featuredMedia` or `meta._thumbnail_id` (whatever image it names); title, date and author stay. `GET /posts?search=` does not match protected entries for such callers (except their own), feeds publish *"There is no excerpt because this is a protected post."* instead of the summary, and the sitemap omits them, as WordPress core sitemaps do. A reader unlocks it with **`POST /posts/:id/unlock`** `{ "password": "…" }`, which answers the entry as its readers see it (members-only rules still apply); a wrong password is `403 rest_post_incorrect_password`, and 10 attempts per address and entry per 15 minutes are allowed (`429 rest_post_unlock_rate_limited`). The public theme shows a password form in place of the body and renders the answer in the browser, so the cached page never holds the protected content. Who manages the entry also receives `password` (the editor shows and changes it there); `PUT /posts/:id` `{ "password": "" }` (or `null`) makes it public again.

> **Sticky posts.** Every serialised post carries `sticky` (WordPress "Stick to the top of the blog"; the ids live in the `sticky_posts` option, as in WordPress, and the WXR importer keeps `wp:is_sticky`). `GET /posts?sticky=true` lists only the stuck posts and `sticky=false` everything else; `POST`/`PUT /posts` take `sticky: true|false` from a caller who may publish the type. The public front page lists the stuck posts first.

> **Concurrent edits.** `PUT /posts/:id` accepts `expectedModified` — the `modified` value of the version the caller is editing. When the entry has changed since, the write is refused with **`409 rest_post_conflict`** (`data.modified` is the current value) instead of silently replacing the other change; without the field the write goes through as before. The admin editors send it whenever no live collaboration session can merge the two edits (an entry without a stored Verso document) and ask before overwriting.

> **`link`** is the entry's public URL exactly as the live page declares it in `rel=canonical` (and as the sitemap and feeds publish it): `<siteUrl>/<slug>` for posts **and** pages, without a trailing slash. Entries of other content types keep `<siteUrl>/<type>/<slug>`; an entry with no slug yet uses its id.

> **Trash (soft delete).** `DELETE /posts/:id` without `?force=true` moves the post to `post_status = 'trash'` and records the status it came from in `_wp_trash_meta_status`. Trashed posts are left out of `status=any` and are listed only through the explicit `?status=trash` filter, which is what the admin list's **Trash** tab reads. `POST /posts/:id/restore` puts the post back at its recorded status (a post with no recorded status comes back as a draft) and clears the trash meta; it clears the same `publish_<type>s` bar as `POST`/`PUT`, so a caller who cannot publish gets the post back as `pending`, not live. A post that is not in the trash answers `400 rest_post_not_trashed`. **A trashed post is read-only:** `PUT /posts/:id`, `POST /posts/:id/meta`, `PUT /posts/:id/language`, `POST`/`DELETE /posts/:id/translations`, `POST /revisions/:id/restore` and live collaboration refuse it with `409 rest_post_trashed` until it is restored, and `DELETE` (including `?force=true`) and restore judge it by its recorded status (`_wp_trash_meta_status`; none recorded counts as published), so the delete-published capability still applies to a published post in the trash.

> **Pagination:** `GET /posts` returns `X-WP-Total` and `X-WP-TotalPages` response headers. These now reflect the **filtered** list: `Post.count()` shares a `buildWhere()` with `findAll` (and defaults `status` to `publish`), so the totals match the rows actually returned.

> **Taxonomy and author filters — `?categories=`, `?tags=`, `?author=`.** Each takes one **comma-separated list**, and each element is either a **row ID** (all digits) or a **slug** — a term's `slug`, or an author's `user_nicename` (never the login), which is the same identity `GET /seo/author/:slug/feed.xml` resolves and the same value `Post.toJSON()` hands back in `author.slug`. The slugs migration `0017` moved authors off (they had been derived from the login) are resolved only when an administrator turns on **Settings → Keep old author URLs working** (`author_legacy_slugs`, off by default, with the warning that it confirms those logins); otherwise an old slug is answered exactly like a slug nobody has, on the posts list and on the author feed alike. Semantics are WordPress's: **OR within one list** (`?categories=news,3` matches a post in either term) and **AND across the parameters** (`?categories=news&tags=react` requires both, and `?author=` narrows on top of them). The filters are applied in `Post.findAllWithRelations` **and** in `Post.count`, through the shared `buildWhere()`, so `X-WP-Total`/`X-WP-TotalPages` describe the filtered set and page *n* of a filtered list is reachable. They are a *narrowing*, never a widening: the status/visibility gate below still runs, so a taxonomy filter cannot surface another author's draft.
>
> `?author=<slug>` exists so a **public** author archive can be listed without an authenticated users endpoint — `/users` requires a session, so a public page had no nicename→id path at all and the archive could only be addressed by numeric id.
>
> A malformed element answers **`400 rest_invalid_param`** with the offending parameter named in `data.params`, rather than being dropped (a silently narrowed list answers a question nobody asked). Refused: an empty element (`1,,2`, `1,`), an all-digit element outside the id range enforced by `core/query-params.isRouteId` (`0`, `9999999999` — the latter is `22003 value out of range` on Postgres), an element carrying a control character or longer than 200 characters, and more than 50 elements. An **entirely empty** value (`?categories=`) means *absent*, not malformed — the same reading `?type=` gets. Being read at all also brings them under the scalar-query rule (§4), so `?categories[]=news` is a `400` like every other repeated/bracketed scalar.

> **The author on the wire.** Every serialised post carries `author: { id, displayName, slug }` — `displayName` is `users.display_name` (falling back to `user_login`), `slug` is `user_nicename` when populated and `user_login` otherwise — plus the raw `authorId` for callers that only want the number. This is the shape the generated content contract (`ContentRecord`) has declared since F2; the model used to emit the bare id, so `post.author.displayName` was `undefined` on every response and the front-end byline, OpenGraph `authors` and JSON-LD `author` all silently fell back. Nothing else from the `users` row is exposed — an author byline is not an account listing. Listings resolve every author in **one** query (`Post.hydrateRelations`), so the object costs no N+1.

> **Status filtering (access control, no BOLA):** listing non-published statuses is authorization-scoped (`backend/src/routes/posts.ts`). Anonymous callers only ever see published content: `status=any` lists the published entries, and a specific non-publish status (`draft`/`pending`/`private`/`future`) answers an **empty list** (`X-WP-Total: 0`) — what a signed-in user with no such entries gets — instead of silently answering with the published ones. A logged-in **non-privileged** user requesting `status=any` or a specific non-publish status (`draft`/`pending`/`private`/`future`) only sees **their own** such posts (the author filter is forced to their id). `status=any` resolves to `publish`, `draft`, `pending`, `private` and `future` — `future` is part of the author-facing set, or a scheduled post would vanish from the admin list until its publish moment. Only users with the type's `edit_others_posts` / `read_private_posts` equivalents see other authors' unpublished content; for a post type that is not `publiclyReadable` the author filter is forced even for `status=publish`. This mirrors the per-post `GET /posts/:id` gate and closes the list-path BOLA.

> **`/posts/*` only reaches REST-exposed types.** Every route in `backend/src/routes/posts.ts` now checks `showInRest` on the post type: a load by id answers **`404 rest_post_invalid_id`** for an internal type — the same answer as a post that does not exist (a slug lookup answers the uniform **`404 rest_post_invalid_slug`** of every slug miss), because an internal type is not "a post you lack permission for", it is not addressable here at all — and `GET /posts?type=…`, `POST /posts` and the slug lookup's `?type=` answer **`400 rest_invalid_post_type`**. `nav_menu_item` and `revision` are therefore reachable only through their own APIs (`/menus/*`, `/revisions/*`), which carry the correct gate. `attachment` is REST-exposed, so its rows are addressable here too, but every read of one also takes the media rule (visible only to who may read the entry it hangs off — `backend/src/core/attachment-visibility.ts`) and every write the parent entry's edit gate; `GET /media/*` is its dedicated API. Previously they fell through to the plain `post` capability family, so `edit_others_posts` alone let an **editor** rewrite `_menu_item_url` on every menu item (persistent phishing from the site's own origin), and `edit_posts` alone let a **contributor** mint `revision` rows against someone else's page — ten of which make the next ordinary save prune the entire genuine history, since `limitRevisions` deletes oldest-first and fabricated rows carry `now` as `post_modified` while real ones copy the parent's. The **list** is gated for the same reason as the item routes: leaving it open let a caller enumerate every `nav_menu_item` id and then write its meta without ever touching the menus API. A `type` parameter (the list's and the slug lookup's) must also be spelled the one way every database engine compares identically — lowercase letters, digits, `_` and `-`, as every registered type name is — or it is the same `400 rest_invalid_post_type`: on MySQL/MariaDB `post_type = ?` ignores case, accents, invisible characters and trailing spaces, so `?type=INVOICE` used to be "no registered type" to the authorization (which then applied the public `post` policy) and "the invoice rows" to the query.

> **Server-owned post meta (protected keys).** Post meta is *not* a free-form key/value store on the write surfaces. `backend/src/core/protected-meta.ts` declares the keys only backend code may write — `_wp_attached_file`, `_wp_attachment_metadata`, `_wp_trash_meta_status`, `_wp_trash_meta_time`, `_edit_lock`, `_edit_last`, and `_wjs_revision_snapshot` (the F4 snapshot envelope, whose manifest is an executable restore instruction: a forged one would turn a later restore into an arbitrary core-column/meta write) — and **both** generic writers consult it: `POST /posts/:id/meta` answers `403 rest_protected_meta` (a single-key write is an explicit statement of intent, so answering `200` after writing nothing would be a lie), while the `meta` bag of `POST /posts` and `PUT /posts/:id` **skips** those keys and applies the rest. The reason is `_wp_attached_file`: it is the server's record of where an upload sits on disk and is exactly what `Media.delete()` turns into an `unlink()` target, so an author who could rewrite it on their own attachment held an arbitrary-file-delete primitive. Author-written keys that merely *look* internal — `_puck_data`, `_wjs_template`, `_thumbnail_id`, the SEO keys — are deliberately **not** on the list (the editor writes them through this same bag on every save); they are protected by the capability gate and `sanitize-meta.ts`, not by a key ban.

> **Comments follow the readability of their entry.** A caller without `moderate_comments` only sees comments whose post they may read: `GET /comments` lists comments of entries that are published, not password protected and of a publicly readable, non-internal type (the filter the comments RSS feed applies), or — with `?post=` — of that one entry when the caller may read it in full (an author on their own private post); otherwise the list is empty, with `X-WP-Total: 0`. A comment on an attachment is listed — and counted in `X-WP-Total` and `X-WP-TotalPages`, with or without `?search=` and `?parent=` — only for a caller who may see that attachment (as `GET /media/:id` decides: the entry it is attached to must be readable to them, and someone else's private item is not), whatever the attachment row's own status. `?post=` naming an attachment the caller may not see answers the empty list a nonexistent post id gets. `GET /comments/:id` answers the same `404 rest_comment_invalid_id` for a comment of an unreadable entry, or of an attachment the caller may not see, as for a missing one. `POST /comments` requires an entry the caller may read in full, not of an internal type, in `publish` (or `private`, for those who may read it) status; drafts, trash, protected entries, internal types and missing ids all answer the same **`404 rest_post_invalid_id`**. `?search=` matches the commenter's email only for a moderator — the email is never returned to anyone else, and matching on it was an oracle.

> **Comments (`POST /comments`):** when a comment supplies a `parent`, the parent must exist **and** belong to the same post, else `400 rest_comment_invalid_parent` (top-level comments are unaffected). A guest's `author_url` (on create and edit) is restricted to `http(s)` only, so `javascript:`/`data:` can't become a clickable author link.

> **Public-endpoint posture (`POST /comments`), in order.** This route is anonymous by default (`comment_registration` is `"0"` until an operator turns it on) and writes a permanent row per call, so it carries the layers `POST /forms/submit` does (limiter, hard bounds, the `_hp` honeypot under the same field name) plus a repeat guard, in the order below. **(1)** A dedicated per-IP limiter — **5 comments / 10 min** for an anonymous caller, **30 / 10 min** for an authenticated one, refused with **`429 rest_comment_rate_limited`**. Both ceilings are options an administrator can move — `comment_rate_anon` (default `5`) and `comment_rate_auth` (default `30`), per 10-minute window, clamped to `1..1000`: `0` or junk narrows the door, it never removes it. The two tiers are separate key spaces (anonymous keyed by client IP, authenticated by user id), so a logged-in author cannot spend the strangers' budget behind a shared NAT address and vice versa. Unlike its siblings the limiter is mounted on the router's own `POST` declaration rather than in `backend/src/index.ts`: an app-level mount runs before that router's `optionalAuth`, so the authenticated tier would be a branch that never applies, and a prefix mount would charge a moderator's `POST /comments/:id/approve` to the public write budget. `index.ts` still hands it the shared Redis store, so a multi-node install enforces one cap across all nodes. **(2)** A hard body bound of **64KB** (`400 rest_comment_too_long`), checked with the rest of the validation and therefore *before* the honeypot, so a bot sees byte-identical behaviour whether or not it tripped the trap. **(3)** A repeat guard, deliberately **before** the honeypot: the same body, from the same author (user id when logged in, the stored `comment_author_ip` when a guest), on the same post, within **10 minutes**, is **`409 rest_comment_duplicate`**. It runs first because the guard is the one layer whose answer differs between a first and a second submission: had the honeypot come first, a trapped caller would get `201` twice where an honest one gets `201` then `409`, and the trap would announce itself on the second request. For the same reason the guard also remembers what the honeypot (and a `comments:pre_insert` veto) discarded inside the window, so both paths answer the repeat identically. **(4)** The **`_hp` honeypot** — the same hidden-field name the contact-form block uses, so a site has one convention — which is answered with the ordinary `201` success payload while **storing nothing** — the row id included. Emitting `0` there made the trap readable in a single request, and answering with a bare `MAX(comment_id) + 1` made it readable in two: a discard stores nothing, so `MAX` never moves, and two trapped submissions with different bodies came back with the same id — a pair two accepted comments can never produce. The id therefore comes from a per-process high-water mark that is raised to `MAX + 1` on every call and then consumed, so consecutive discards climb exactly as consecutive accepts do and the number is always one no row holds. Nothing is reserved and nothing is written; the residue is that each replica of a multi-node install keeps its own mark, so a bot spreading its probes across nodes can still see a fake id repeat.

> **Anti-spam extension point (`comments:pre_insert`).** An Akismet/Turnstile-style plugin vetoes a comment without a core change by registering `addFilter('comments:pre_insert', fn)`: the callback receives `true` plus a plain object describing the comment about to be written, and returning `false` discards it exactly as a tripped honeypot is discarded (the caller is told nothing), while **throwing** produces a visible refusal with the plugin's own status and `rest_*` code. A sandboxed plugin needs the `comments:read` grant to subscribe; the commenter's `authorEmail`, `authorIp` and `agent` are delivered only with the additional `comments:pii` grant (see [security.md §8.1](security.md)).

> **Menu item URLs (`POST /menus/:id/items`, `PUT /menus/items/:itemId`):** the item `url` is scheme-validated on both create and update (`backend/src/routes/menus.ts`). Relative paths, fragments (`#`) and queries (`?`) are allowed; absolute URLs are restricted to `http`/`https`/`mailto`/`tel`; protocol-relative `//host` and disallowed schemes (`javascript:`/`data:`/`vbscript:`) are neutralized to `#` (XSS-03).

> **User updates (`PUT /users/:id`):** authorization is layered (`backend/src/routes/users.ts`). Editing **another** user requires `edit_users`; a non-administrator **cannot edit an administrator** account (`403 rest_forbidden`, AUTH-1). On a **role change**: you cannot change your **own** role (`403 rest_cannot_edit_own_role`); changing a role requires `promote_users`; the role is validated against the roles allow-list (`400 rest_invalid_role`); only an administrator may assign the **administrator** role; and a non-administrator `promote_users` delegate cannot assign any role that grants `*` or a capability the caller lacks (privilege-amplification, AUTH-A1).

### 6.2.2 Users & Account 👤
Base path: `/api/v1/users` (`backend/src/routes/users.ts`). `PUT /me` is declared **before** `/:id` so the literal path `me` is never captured by the id route.

| Method   | Endpoint    | Auth         | Description                                                       |
| :------- | :---------- | :----------- | :---------------------------------------------------------------- |
| `GET`    | `/`         | `list_users` | List users, paged (`page`, `per_page`, `X-WP-Total`), with `search`, `role` and `exclude_role` (the admin's Team list asks for `exclude_role=subscriber`). A user with no stored role counts as a subscriber for both filters |
| `GET`    | `/me`       | Yes          | Current user's profile                                            |
| `PUT`    | `/me`       | Yes (Session when it carries an account-security field) | Update own profile (`email`, `displayName`, `url`, `personalEmail` recovery address). **Changing your own password, or actually changing your `email` or `personalEmail` (both are recovery-bearing addresses — the reset flow prefers `personalEmail` and falls back to `email`), requires `currentPassword`** (`403 rest_bad_current_password`, also returned when `currentPassword` is omitted; password min 8 chars). Re-sending an unchanged address does not trigger the check. A successful password change revokes all sessions; a successful recovery-address change invalidates any pending password-reset link. When the site can deliver account mail, a new `email` is not written at once: a link goes to the new address, the current one stays and is told, and the answer carries `pendingEmail: { email, expires }` until `POST /auth/confirm-email-change` |
| `GET`/`DELETE` | `/me/email-change` | Yes (`DELETE`: session) | Your own email change waiting for its link: `{ pending }` (`null` when there is none). `DELETE` cancels it |
| `PUT`/`DELETE` | `/me/avatar` | Yes | Upload (multipart field `avatar`; re-encoded to a 256×256 WebP under `uploads/avatars/`) or remove your profile picture; the user object carries `avatarUrl` |
| `GET`    | `/me/export` | Session | Download your data as JSON: profile, entries, comments and media — never the password hash or secrets |
| `DELETE` | `/me`       | Session + `currentPassword` | Delete your own account and end the session. The site's only administrator is refused (`403 rest_last_administrator`) |
| `POST`   | `/me/sessions/revoke` | Session | "Sign me out everywhere": stamps the caller's security epoch, killing every JWT/cookie session **including the calling one**, and leaves their API tokens alone. Requires `currentPassword` through the same sudo helper as `PUT /me`. Audited as `user.sessions_revoked`. Declared before `/:id` |
| `POST`   | `/:id/sessions/revoke` | Session, `edit_users` | An administrator signs **another** account out of every device (an account that may be in someone else's hands): stamps that account's security epoch and re-checks its open streams; with `tokens: true` also revokes all its API tokens (`tokensRevoked` in the answer). Step-up of the caller (password, and a current code with 2FA). `400 rest_cannot_revoke_own_sessions` for your own account; only an administrator may do it to a privileged account. Audited as `user.sessions_revoked` with `byAdministrator` |
| `GET`    | `/:id`      | Yes          | Get a user (self, or `list_users` for others)                     |
| `GET`    | `/account-capabilities` | `edit_users` | The per-account capabilities active plugins declare, as the user forms offer them |
| `POST`   | `/`         | Admin + Session | Create a user (`username`, `email`, `password`, optional `role`). Every password this router writes — here, an administrator's edit and a self edit — needs 8 characters (`400 rest_weak_password`). `email` is optional. `400 rest_display_name_is_login` when the display name is the username (it is public, the username is not). A privileged role takes the step-up of §2.1 |
| `PUT`    | `/:id`      | Yes† (Session when it carries an account-security field) | Update a user — layered authorization, see the note above. `removeEmail: true` removes the account's own address (never together with `email`; `400 rest_email_in_use_by_service` while an account capability uses that address) |
| `POST`   | `/:id/mfa/reset` | Session + `edit_users` | Clear another user's two-factor enrolment (every `mfa_*` key), so a locked-out account can log in with its password and re-enrol. Audited as `user.mfa_reset`. Step-up of the caller (§2.1) |
| `DELETE` | `/:id`      | Admin + Session | Delete a user. `?reassign=<user id>` first attributes every entry of theirs (any type and status) to that other user (`reassigned` in the answer); without it the entries stay, credited to the deleted account. A `reassign` naming no other existing user is `400 rest_invalid_param` |

> **Headless tokens and account security.** `authenticate` and `refuseHeadlessAccountSecurity` are mounted **router-wide** (`backend/src/routes/users.ts`), so the "Session" rule of §6.2.1 applies beyond the two rows that carry only that mark. Every `POST` and `DELETE` under `/users/*` (create a user, delete a user, sign-out-everywhere, MFA reset) is treated as an account-security write unconditionally, and a `PUT /me` or `PUT /:id` is treated as one whenever its body **supplies** an account-security field: `password`, `currentPassword`, `email` or `role` (non-blank), or `personalEmail` or `accountCapabilities` (present at all, even blank or `null`, because their sinks act on presence — a blank `personalEmail` is a write that blanks the recovery address). Such a request made with an `Authorization: Bearer wjt_…` API token is refused with `403 rest_token_management_forbidden`, whatever the token's scopes or its owner's role. Reads (`GET`) and profile-only `PUT`s (e.g. `displayName`, `url`) remain reachable with a suitably scoped token. The same refusal applies outside `/users` to every other write that creates accounts or decides what they may do — the writes a session started at a secondary address may not make either (`rest_account_bound_session` above): `POST /import` with `importUsers`, `POST /import/wordpress`, `POST /roles`, `DELETE /roles/:slug`, `POST /backups/:filename/restore` (a restore replaces the accounts and roles with the snapshot's and, from a full snapshot, the passwords, two-factor enrolments, API tokens and plugin grants too), `POST /db-migration/migrate` (which runs the site on a database server the request names), and a change to `users_can_register`, `default_role` or `require_email_verification` through `PUT /settings`, `PUT /settings/:key` or a site import's settings (`data.params` names what was refused; nothing is saved). Those settings are recognised under any spelling the database treats as the same name — MySQL compares option names case-insensitively, so a site import carrying `REQUIRE_EMAIL_VERIFICATION` is judged as `require_email_verification`. A token is also refused every write that would give a plugin a permission or a network destination an administrator has not approved (§6.3, "An API token never gives a plugin more than an administrator approved").

> **`POST /:id/mfa/reset` — why it is shaped like this.** It is the way **out** of a 2FA lockout: before it existed, an account someone else had enrolled could only be recovered by deleting and recreating it. Its gates mirror the sibling MFA routes: `sessionOnly` (a leaked `wjt_` token must never strip a second factor), the same `targetIsPrivileged` rule as `PUT /:id` (an `edit_users` delegate cannot disarm an administrator's 2FA and then attack their password), and **never self** — `400 rest_cannot_reset_own_mfa`, because an admin turning off their **own** 2FA must still go through `POST /auth/mfa/disable` with a current code. A sole administrator who loses their authenticator therefore still needs a second admin.

### 6.3 System & Extensions
| Method | Endpoint                  | Auth  | Description                           |
| :----- | :------------------------ | :---- | :------------------------------------ |
| `GET`  | `/settings`               | No    | Get public site settings (name, desc) |
| `GET`  | `/settings/all`           | Admin | Get all settings (admin view)         |
| `GET`  | `/settings/:key`          | No    | Get a single (public) setting         |
| `PUT`  | `/settings`               | Admin | Update site settings                  |
| `PUT`  | `/settings/:key`          | Admin | Update a single setting               |
| `GET`  | `/notices`                | Admin | List persistent admin notices (e.g. a plugin CrashGuard auto-disabled). Rendered at `/admin/notices` |
| `DELETE` | `/notices/:id`          | Admin | Dismiss one notice                    |
| `GET`  | `/plugins`                  | Admin | List all installed plugins (annotated with requested/granted permissions + live isolate runtime state) |
| `GET`  | `/plugins/registry`         | Opt.  | Minimal registry of **active** plugins — `{ id, path, frontend: { hooks } }` only, never the manifest (feeds the admin hooks loader); `browser` (the `browser:script` grant) only for a signed-in caller with `access_admin_panel` |
| `GET`  | `/plugins/active`           | No    | Array of active plugin slugs                        |
| `GET`  | `/plugins/assets`           | No    | Enqueued frontend scripts/styles of active plugins that hold `assets:write`. Sent `Cache-Control: private, no-cache` — no shared cache may keep it, since it changes the moment a plugin is deactivated or loses the grant (the public layout caches it in its own tag-purged Data Cache) |
| `GET`  | `/plugins/shortcodes`       | No    | `[{ tag, plugin }]` — the shortcodes active plugins render |
| `GET`  | `/plugins/:slug/bundle` (+`/manifest`, `/css`) | No | Pre-compiled client bundle of a plugin (`routes/plugin-bundles.ts`, mounted under `/plugins`) — served only while the plugin is **active** and granted **`browser:script`**, otherwise 404 — the same 404 as a slug that was never installed. The slug is the folder or the admin-page slug of an **active** plugin. `/manifest` returns only `{ bundles }`, never the rest of `dist/manifest.build.json` (no version) |
| `GET`  | `/plugins/:slug/portal`     | No    | Head details of the standalone public page `/portal/<slug>` a plugin declares in `frontend.portalPage`: `{ slug, title?, themeColor?, viewportFit?, pages?, serviceWorker?, fileEndpoint? }` (`Cache-Control: no-store`) — `pages` the head of its sub-pages, `serviceWorker: true` when it has one, `fileEndpoint` the API path of its ticket file route. `slug` is the portal slug, not necessarily the folder. Same gate as the bundles: an **active** plugin granted **`browser:script`**, otherwise the same 404 |
| `GET`  | `/plugins/:slug/portal/sw`  | No    | The portal's service worker (`frontend.portalPage.serviceWorker`, a `.js` file under `client/`) as-is, `text/javascript`, `Cache-Control: no-cache`; the frontend serves it at `/portal/<slug>/sw.js`. Same gate and same 404 as above |
| `GET`  | `/plugins/portals`          | Signed in | The portals served right now, `[{ slug, title? }]` — what the menu editor offers as links. Same rule as `GET /plugins/:slug/portal` |
| `GET`  | `/plugins/:slug/admin-style` (+`/css`) | Signed in (any role) | Styling of a plugin's admin page for the generated `/admin/plugin/<slug>` page: `{ style, theme, stylesheet }` (never the manifest), and `/css` = its `client/admin/admin.css` (`Cache-Control: private, no-cache`). **Active** plugins only; anonymous → 401 for every slug, inactive or unknown → the same 404 |
| `POST` | `/plugins/upload`           | Admin | Install a plugin from ZIP (AST-scanned at install); an installed one answers `409 plugin_exists` with both versions |
| `POST` | `/plugins/:slug/update`     | Admin | Update an installed plugin in place from a ZIP (field `plugin`): staged and validated first, then swapped; keeps `data/`, tables, grants; reports `newPermissions` / `ungrantedPermissions` |
| `POST` | `/plugins/:slug/activate`   | Admin | Activate a plugin. An activation of a plugin with no grant record (or an empty one no administrator decided) grants its declared permissions and records them as the administrator's decision (the activation dialog); an API token is refused that activation (`403 rest_token_management_forbidden`, `data.params` lists the permissions) and may re-activate a plugin whose grants an administrator decided |
| `POST` | `/plugins/:slug/deactivate` | Admin | Deactivate a plugin                                 |
| `GET`  | `/plugins/:slug/status`     | Admin | Runtime health of a loaded isolate (state, restarts, last error); `404` if not a loaded isolate |
| `POST` | `/plugins/:slug/reload`     | Admin | Hot-reload an isolated plugin's child process (re-runs the full AST-scan pipeline) |
| `POST` | `/plugins/:slug/pack`       | Admin | **Development only** (`NODE_ENV=development`, else 404): build and package the plugin like `npm run pack:plugin`; returns the ZIP, or 422 with the refusal reason |
| `POST` | `/plugins/:slug/permissions` | Admin | Set the per-permission grants (Android-style, default-deny). Body `{ granted: ["scope:access", ...], network: boolean }`; re-spawns the isolate so a `network` grant takes effect. The set is recorded as the administrator's decision, so even an empty one survives a later activation. An API token may only revoke: a set that adds a grant the plugin does not hold is refused (`403 rest_token_management_forbidden`, `data.params` names the additions; nothing is written) |
| `GET`/`POST` | `/plugins/:slug/egress-hosts` | Admin | Read / set a plugin's outbound host allowlist (only meaningful once `network` is granted). Body `{ hosts: [...] }`; **empty** = every public host allowed, **non-empty** = default-deny except those hosts and their subdomains. Setting it re-spawns the isolate so the child re-installs the list. An API token may only narrow it: a host the current list does not cover, or an empty list replacing one (every public host, reported as `"*"`), is refused (`403 rest_token_management_forbidden`) |
| `GET`/`POST` | `/plugins/:slug/private-egress` | Admin | Read / replace the **private destinations** an administrator approved for a plugin: exact `host:port` entries (`[ipv6]:port` for IPv6, at most 4), the only non-public addresses a network-granted plugin may reach (for example a LAN SMTP relay). Body `{ destinations: [...] }`; an empty list withdraws every approval. It does not change the egress allowlist. Link-local (including `169.254.169.254`), unspecified and multicast addresses are dropped. Saving restarts the plugin and is recorded in the audit log (`plugin.private_egress`). An API token may only withdraw approvals (`403 rest_token_management_forbidden` otherwise) |
| `POST` | `/plugins/:slug/install-theme` | Admin | Install the companion theme a plugin bundles in its own `theme/` folder (optionally activating it); `404` if the plugin bundles none, `409` if the theme is already installed |
| `DELETE` | `/plugins/:slug`          | Admin | Uninstall a plugin. Body `{ password, dropData }`: password-confirmed, refuses an **active** plugin, always clears grants + crash strikes, and only when `dropData` is set drops the plugin's `wjp_<slug>_` tables and deletes the options it created, the account capabilities it declared and its private storage (`cleanup` reports `tablesDropped`, `tablesKept`, `optionsRemoved`, `accountCapabilitiesRevoked`, `storageRemoved`) |
| `GET`  | `/plugins/:slug/download`   | Admin | Download an installed plugin as a ZIP (`authenticateAllowQuery`: cookie/Bearer **or** a 60-second `?token=` query ticket for this path from `POST /auth/query-ticket`; a session JWT or API token in the query string is refused) — code only: no top-level `data/`, `node_modules/`, `.git`, OS junk or symlinks |
| `GET`  | `/plugins/:slug/port-conflicts` | Admin | Which process holds the ports the plugin's manifest claims, and whether WordJS can free them |
| `POST` | `/plugins/:slug/free-port`  | Admin | Body `{ port, allowDisable }`: disable the known system MTA squatting a **manifest-claimed** port (explicit consent required, else `409 CONSENT_REQUIRED`), then reload the plugin |
| `POST` | `/plugins/sample`           | Admin | Write the `hello-world` example plugin into `backend/plugins/` |
| `GET` | `/plugins/freed-services` | Admin | System mail services a `free-port` disabled: `{ services: [{ slug, port, service, label, at, pluginActive }] }` |
| `POST` | `/plugins/freed-services/restore` | Admin | Body `{ service, allowEnable: true }`: turn a recorded service back on (`systemctl enable --now`); `409` while its plugin is active or without consent, `404` for a service WordJS did not disable |
| `GET`  | `/plugins/menus`            | Auth  | Admin-menu items contributed by active plugins. Any logged-in user; visibility is filtered **per capability** (`item.cap`, default `manage_options`), so non-admin roles only see items whose capability they hold |
| `GET`  | `/themes`                   | No    | List available themes (public)                      |
| `POST` | `/themes/upload`            | Admin | Install a theme from ZIP; an installed one answers `409 theme_exists` |
| `POST` | `/themes/:slug/update`      | Admin | Update an installed theme in place from a ZIP (field `theme`, rooted at `<slug>/`): staged and checked first, then swapped; stays active, keeps customizer settings |
| `POST` | `/themes`                   | Admin | Create a theme from a declarative token contract (body carries `slug`, `tokens`, `styles`, …). `201 { slug, diagnostics }`; `400` with diagnostics on a compile error; `409` if the slug already exists |
| `PUT`  | `/themes/:slug`             | Admin | Rebuild an existing theme from its token contract. `200 { slug, version, diagnostics }`; `404` if unknown; `409` if the theme was not created by the WordJS writer |
| `POST` | `/themes/:slug/activate`    | Admin | Change active theme. Optional `grant: ["scope:access", …]` stores the permissions the administrator approved for the theme's `functions.js` before the switch; without it the theme's grants stay as they are |
| `GET`/`PUT` | `/themes/:slug/permissions` | Admin | Read / replace what a theme's `functions.js` may use: `{ slug, hasLogic, declared: [{ token, reason, grantable, granted, problem? }], granted, decided, logic }`. `PUT` takes `{ granted: [] }`; `400` for a permission the theme does not declare or a theme may not hold, `403` for an API token that adds one |
| `POST` | `/themes/default`           | Admin | Restore (force-overwrite) the default theme         |
| `DELETE` | `/themes/:slug`           | Admin | Delete a theme                                      |
| `GET`  | `/themes/:slug/download`    | Admin | Download a theme as a ZIP                           |
| `GET`  | `/themes/:slug/doctor`      | Admin | Token-contract diagnostics for a theme; returns `{ available: false }` (fail-open) when the token manifest is absent |
| `GET`  | `/themes/:slug/templates`   | Admin | Page templates the theme ships as `templates/*.json`: `{ slug, templates: string[] }` (file names without `.json`, sorted; empty list when the theme has no `templates/` dir). `400 { error }` for an invalid slug. Feeds the editor's `_wjs_template` picker |
| `GET`  | `/themes/mods/export`       | Admin | Download the **active** theme's customizer mods as a JSON file (`Content-Disposition: attachment; filename="<slug>-customizer-mods.json"`): `{ theme, exportedAt, mods }`, where `mods` is the sanitized `active_theme_mods` map, safe to re-import |
| `POST` | `/themes/mods/import`       | Admin | Import customizer mods for the active theme. Body is either a bare `{ "--wjs-*": "value" }` map or the export wrapper `{ theme, mods }`. Validated **strictly**: any non-`--wjs-*` key or unacceptable value fails the whole import with `400 { error, errors: [{ key, code, message }] }` and nothing is written; on success writes `active_theme_mods`, purges the public site and returns `200 { applied: true, count }` |
| `GET`  | `/setup/status`             | No    | `{ installed }`, plus `suggestedSiteUrl` (from `WORDJS_SITE_URL`, never a loopback address) before install. Reads no request host; behind the host gate once installed |
| `*`    | `/setup/migrate`            | —     | Removed: `410 rest_migrate_removed` for every method, nothing read or written. Change the address in Settings → Site address or with `npm run site` |
| `POST` | `/setup/check-token`        | No    | `{ valid }` for an install token, so the wizard can say on its first step that the token is wrong (CSRF-exempt like the other pre-install routes) |
| `POST` | `/setup/test-db`            | Token | Validate a DB connection before install (install-token gated) |
| `POST` | `/setup/install`            | Token | Run the installation wizard (install-token gated)   |
| `GET`  | `/export`                   | Admin, session | Download a logical site export (JSON). It carries every plugin's own tables verbatim — the secrets plugins keep there and never echo back (a payment plugin's Stripe key) included — so an API token is refused (`403 rest_token_management_forbidden`); the accounts it lists carry no password hash |
| `GET`  | `/export/wxr`               | Admin | Export as WordPress WXR (XML); carries no plugin table and stays open to an API token |
| `POST` | `/import`                   | Admin | Import a site from JSON (file upload or `data`)     |

> **Notices moved out of `/settings` (and why).** `/api/v1/notices` is the canonical path; `/api/v1/settings/notices` still resolves because the settings router **delegates to the same module** (one implementation, no drift). It had to move: `GET /settings/:key` is a wildcard registered before the old handler, Express matches in registration order, and the wildcard never consults the session — so every `GET /settings/notices` was answered as `key='notices'`, which is not in `PUBLIC_SETTINGS`, and returned `403 rest_forbidden` **to administrators**. The list was unfetchable, therefore the ids for `DELETE` were unknowable, therefore the autoloaded `admin_notices` option grew forever. A literal prefix must be mounted **before** a `/:param` sibling — the same remedy `routes/webhooks.ts` already applies.

> **Note:** A full **system-state backup** (code + assets + DB dump as a ZIP) is a separate engine under `/api/v1/backups/*` and `backend/src/core/backup.ts`, distinct from the logical `/export` above. All backup routes are admin-only (`backend/src/routes/backups.ts`): `GET /backups` (list), `POST /backups` (create), `GET /backups/:filename/download`, `POST /backups/:filename/restore`, `DELETE /backups/:filename`. An archive is a copy of the credentials at rest — the physical database snapshot holds the bcrypt password hashes, the two-factor seeds `user_meta` keeps in clear and the API token hashes, and the `plugins/` tree holds the plugins' secrets with the key files that decrypt them — so creating one and downloading one are refused to an API token (`403 rest_token_management_forbidden`; nothing is written or sent): what an interactive login needs never reaches a token. Scheduled backups run in the server's own cron (`wordjs_scheduled_backup`), not through this API, so no documented workflow depends on a token here; listing and deleting archives stay open to one. A restore replaces the accounts and roles with the snapshot's — and, from a full snapshot (the default), the passwords, two-factor enrolments, API tokens, plugin grants and registration settings too — so it is refused to an API token (`403 rest_token_management_forbidden`) and to a session started at an address other than the main one (`403 rest_account_bound_session`), like the account import. There is no backup upload endpoint: a restore reads only archives the server itself wrote to `backend/backups/`.

> **Install token (pre-install setup):** `POST /setup/install` and `POST /setup/test-db` run before the instance is configured (unauthenticated, CSRF-exempt), so they are gated by a **one-time install token** (`backend/src/core/install-token.ts`) — supply it via the `x-install-token` header or an `installToken` body field (constant-time compared; `403` on mismatch). The token is written to a `0600` file at boot (`backend/data/install-token`) and printed in the boot banner **only when stdout is a TTY or `WORDJS_PRINT_INSTALL_TOKEN=1`** — off a TTY (Docker, systemd, CI, anything piped) the banner prints `<siteUrl>/install` with no token in it and names that file to `cat` instead, so the bootstrap secret does not land in whatever aggregates the logs. When it is printed it is a ready-to-open link, `<siteUrl>/install#token=<token>` — in the URL **fragment**, which the browser never transmits and the URL spec strips from `Referer`, so it cannot land in access/proxy logs the way a `?token=` query string would. The install page reads the fragment first, still accepts a legacy `?token=` as a compatibility ramp, and scrubs the token out of the address bar either way. The token is also overridable via the `WORDJS_INSTALL_TOKEN` env var (≥ 16 chars — a shorter value is ignored and a random token generated instead). Both endpoints also early-return `400` once the site is installed, and the on-disk token mirror is cleared after a successful install. `GET /setup/status` is **not** token-gated; `/setup/migrate` is removed (`410 rest_migrate_removed`, nothing evaluated).

> **Plugin permissions (default-deny):** `POST /plugins/:slug/permissions` is the admin's source of truth for grants. An undeclared scope has no effect — `hasPermission` requires **both** the manifest declaration **and** the grant. Activating a plugin pre-grants exactly its manifest-**declared** permissions when it has no grant record, or an **empty** one that no administrator decided. They are persisted **before** the activation runs (so other backend nodes find them when they hear of the activation) and removed again if it fails its scan or start-up, so a plugin that never ran leaves behind no grant record. Every write through `POST /plugins/:slug/permissions` and the activation dialog's pre-grant are recorded as the administrator's decision for that plugin (in the grant store's own `@host` record), so a partial revoke **and** a revoke of every grant survive a later activation. An empty record nobody decided is seeded like a missing one: an in-place update stores one, with no administrator decision, for a plugin that has none (since 1.12.12, and still today, so the next boot's backfill cannot grant an active plugin what its new version declares), so on its own it does not mean an administrator revoked everything. Any other grant record an update finds, it leaves as it is. The decision is taken on the record read from the database under the plugin-policy lock, not on the node's in-memory copy. The boot backfill, which at every boot grants an active plugin with no grant record what its manifest declares, decides "no record" the same way, never replaces a stored record, and writes nothing while the grants cannot be read. `GET /plugins` gives the outcome for each plugin as `activationSeedsGrants` (true: activating now grants every declared permission; false: it changes no grant), which the activation dialog uses to show what confirming grants.
>
> **An API token never gives a plugin more than an administrator approved.** A grant outlives the credential that wrote it, so a `wjt_` token (even an administrator's, with global `write`) may take capabilities away — revoke grants, narrow the egress allowlist — but never add one: `POST /plugins/:slug/permissions` with a grant the plugin does not hold, `POST /plugins/:slug/egress-hosts` with a host the current list does not cover or with an empty list (every public host), and `POST /plugins/:slug/activate` when the activation would seed declared permissions are refused with `403 rest_token_management_forbidden` (`data.params` names what would have been added; nothing is written or activated). For a headless deploy: an administrator activates the plugin once from an interactive session (approving its permissions in the dialog); from then on a token may deactivate, update (`/marketplace/update` never rewrites the grants or the egress allowlist, and reactivates the plugin with the stored ones; the only grant write it makes is an empty record, which no administrator decided, for a plugin that has none, so the next boot's backfill cannot grant what the new version declares) and re-activate it — a plugin whose every grant an administrator revoked is re-activated with nothing granted. A plugin that declares no permissions activates from a token as before. Installing (`/plugins/upload`, `/marketplace/install`) grants nothing and stays open to tokens. A token's write to the grants or the egress allowlist is judged against what the database holds at the moment of the write, not against the copy each node keeps in memory (another node's revoke reaches that copy only at the next policy re-sync): the stored record is read fresh under the plugin-policy lock, and the narrowed record is written only if the row still holds what was read — or, when there was no row, only if there still is none. Every other policy write is made the same way. A token's activation starts the plugin with the stored grants and egress allowlist. Other reads on a node — the bridge's per-call checks, a reload, the admin screens — use that node's copy, which the re-sync keeps within about 10 seconds of the database (see `documentation/multi-node.md`).

### 6.3.1 Plugin Marketplace 🛒
Base path: `/api/v1/marketplace` (`backend/src/routes/marketplace.ts`). Plugins are distributed **outside** the core build: the catalog is a `marketplace-index.json` (+ one sha256'd ZIP per plugin) built by `backend/scripts/build-marketplace.js` from `marketplace/plugins/` and published as **GitHub Release assets** (uploaded by `.github/workflows/release.yml`). The built-in default source is `https://github.com/jaimemartinez/wordjs/releases/latest/download` — **not** a `raw.githubusercontent.com/.../marketplace/dist` URL, which 404s (`marketplace/dist/` is a gitignored build output, present only in dev checkouts). All routes are admin-only (`authenticate` + `isAdmin`).

| Method | Endpoint   | Auth  | Description                                                                 |
| :----- | :--------- | :---- | :-------------------------------------------------------------------------- |
| `GET`  | `/catalog` | Admin | Merged catalog (all configured sources) annotated with local state (`installed`, `active`, `installedVersion`, `updateAvailable`, `updatable`, `installedFrom`). Also returns a `sources[]` array with per-source `ok`/`count`/`added`/`error` status. `?refresh=1` bypasses the in-memory cache. `502` if the catalog can't be fetched |
| `POST` | `/install` | Admin | Body `{ id }`: downloads the catalog entry's ZIP (from the source that entry was listed under), **sha256-verifies** it against the catalog, and installs it through the **same pipeline as `POST /plugins/upload`** (`installPluginFromZip`: zip-bomb budget, Zip Slip, slug validation, manifest + AST scan). `404` if the id isn't in the catalog; `400` on filename/sha256 failure; `502` on download failure |
| `POST` | `/update`  | Admin | **Same handler as `/install`** (mounted on both paths so any client works). When the plugin is already installed, either path performs an **in-place update** via `runPluginUpdate` — preserving `data/`, the plugin's tables and its grants — and refuses an update whose catalog entry comes from a different source than the one the plugin was installed from |
| `GET`  | `/jobs/:id` | Admin | A background install or update: `POST /install` or `/update` with `background: true` answers `202 { job }` at once instead of holding the request open while the package downloads and installs (a proxy can cut a long request). The job has `state` (`running`, `done`), `step` (`queued`, `download`, `install`) and, once done, `result: { status, body }` — the exact answer the synchronous route would have given. In memory for an hour; `409 marketplace_job_running` while a job for the same plugin runs. The admin panel always installs this way.. `404 marketplace_job_not_found` for an unknown or expired id; starting one can answer `409 marketplace_job_running` (the plugin already has one) or `429 marketplace_jobs_full` |
| `POST` | `/adopt`   | Admin | Move an installed plugin whose recorded source is not this catalog's onto the catalog entry, with fresh consent. Body `{ id, mode, grants, keepData?, confirmSourceChange?, allowDowngrade? }`. `mode: "adopt"` (no recorded source, official catalog) keeps the data; `mode: "reinstall"` (any other source) needs `confirmSourceChange: true` and an explicit `keepData`. The old grants are replaced by `grants`. `409` when the ordinary update applies (`useUpdate`), for an older version without `allowDowngrade` (`downgradeRefused`) or an entry that needs a newer WordJS (`core_version_too_old`). Audited |
| `GET`  | `/sources` | Admin | The admin-configured source URLs (`{ configured, default, usingDefault }`) |
| `PUT`  | `/sources` | Admin | Body `{ sources: string[] }`: replace the source list. Each entry must be `https` (or `http://localhost` for dev), deduped, capped at 12; clears the catalog cache. Body `{ reset: true }` instead **forgets** the configured list entirely (back to the fallback chain) — distinct from saving an **empty** list, which is honored as "no sources at all" |
| `GET`  | `/themes/catalog` | Admin | The **theme** catalog, annotated with `installed`/`active`/`installedVersion`/`updateAvailable`. `?refresh=1`, `502` on failure |
| `POST` | `/themes/install` | Admin | Body `{ id }`: download + **sha256-verify** the catalog theme ZIP and install it through the hardened theme pipeline (`installThemeFromZip`) |
| `GET`/`PUT` | `/themes/sources` | Admin | Read / replace the **theme** source list (option `marketplace_theme_sources`) — independent from the plugin list, same `{ configured, default, usingDefault }` shape and same `reset` / empty-list semantics |

> **Catalog source resolution (admin-configurable, multi-source):** sources are resolved in order — (1) the `marketplace_sources` option, a JSON array of `https` catalogs managed from the Marketplace UI via `GET`/`PUT /marketplace/sources`; (2) the legacy single `marketplace_source` option (back-compat; may also be a local directory for dev / air-gapped installs); (3) the repo-local `marketplace/dist/` if present **and the install is a git checkout** (an installed site ignores a `dist` left on disk, so an old build never hides the official catalog); (4) the built-in GitHub release default. Every configured source is fetched and **merged** (dedup by plugin `id`, earlier sources win) with **per-source error isolation** — one unreachable URL is reported as `ok:false` but never hides the rest. Remote fetches are `https` only (`http` allowed for localhost), downloaded ZIPs are capped at 50 MB (the same ceiling as a plugin upload), and catalog filenames are validated against a strict `<slug>-<version>.zip` shape. Themes use the **same** chain against `marketplace-themes-index.json`, minus the legacy single-option step.

> **Catalog caching:** the merged catalog is cached in memory, keyed by the ordered source set. A **remote** source is keyed by its URL alone and keeps the **5-minute TTL** (the TTL is what protects the network). A **local** source is additionally stamped with its index file's **mtime + size**, so a `npm run build:marketplace` changes the key and the next browse reads fresh — without that, a stale index advertised a ZIP filename that no longer existed and the failure surfaced three steps later, at theme activation.

### 6.4 Analytics System 📊
| Method | Endpoint           | Auth  | Description                        |
| :----- | :----------------- | :---- | :--------------------------------- |
| `POST` | `/analytics/track` | No    | Log a page view or event. Own per-IP limiter (**60/min**), hard input bounds, and a retention prune — see below |
| `GET`  | `/analytics/stats` | Admin | Get aggregated stats for dashboard (`?period=weekly` \| `monthly`, default `weekly`): one `{ name, date, traffic, engagement }` per calendar day of the site, zeros included |
| `GET`  | `/analytics/report` | Admin | Traffic report of a period (`?from=YYYY-MM-DD&to=YYYY-MM-DD`, both optional and inclusive; default the last 30 days). See below |

> **`POST /analytics/track` writes a permanent row for an anonymous caller**, so it carries the same three-part posture as every other public write surface, not just the generic ceilings:
> *   **Its own per-IP bucket** (60/min, mounted on the exact route in `backend/src/index.ts`). Previously its only limits were `express.json`'s 10 MB body cap and the global `apiLimiter` (1000/15 min), which bound *traffic*, not stored bytes — roughly 40 GB/hour of undeletable rows from a single IP, and in monolith mode a full disk takes down backend, frontend and database together.
> *   **Hard input bounds checked before any DB work** (`backend/src/routes/analytics.ts`): the event type is an **allowlist** rather than a length check; `metadata` must be a flat object of ≤ 20 string/number/boolean values, key ≤ 60 chars, value ≤ 200 chars, ≤ 2 KB serialized. Violations answer a real `400 rest_invalid_param`. `resource` is the exception: a non-string is refused, but an over-long one is **truncated** to 255 chars rather than rejected — it does not choose the row's meaning and it is not the volume lever, while one ordinary campaign URL (UTM parameters plus an `fbclid`/`gclid`) sails past 255, and the beacon ignores the response, so refusing it silently deleted exactly the paid traffic.
> *   **Retention** (`backend/src/core/analytics-retention.ts`): a daily cron prunes rows older than the `analytics_retention_days` option (**default 90**; `0` disables pruning). The delete is driven by `created_at`, which `idx_analytics_date` already indexes, and runs in 5000-row batches so a long-neglected table drains across several passes instead of one write transaction that blocks every writer. A run stops at whichever cap it reaches first: **691,200 rows** — derived from the write side (the analytics limiter's 60 events/min/IP × 24 h × 8 concurrent abusive sources) so the prune can outrun the ingest — or **60 seconds** of wall clock. Stopping at a cap with rows still outside the window is recorded as `behind` in the module's `retentionState()` and warned about in the cron log, rather than passing for a healthy run. The option has no screen in the panel, and the settings API does not accept it.
> *   **Robots**: an event whose `User-Agent` names itself as a robot (a crawler, a link preview, a monitor) is answered `200` and not stored. The user agent itself is never stored.
> *   **What a row holds**: the type, the resource, the metadata sent, the time, and a keyed hash of the IP and the UTC date, which changes every day. No IP, user agent, referrer or account. WordJS's own beacon sends the path plus `utm_source`, `utm_medium` and `utm_campaign`, and nothing else of the query string; it does not report the admin, previews or the installer.

**`GET /analytics/report`** answers:

```json
{
  "from": "2026-12-17", "to": "2026-12-23", "days": 7,
  "timeZone": "America/Bogota", "retentionDays": 90,
  "totals": { "views": 512, "visitors": 198 },
  "previous": { "from": "2026-12-10", "to": "2026-12-16", "views": 430, "visitors": 170 },
  "series": [{ "date": "2026-12-17", "views": 70, "visitors": 31 }],
  "pages": [{ "path": "/blog", "views": 120, "visitors": 64 }],
  "campaigns": [{ "source": "newsletter", "campaign": "christmas", "views": 44 }],
  "listsFrom": "2026-12-17"
}
```

*   Dates are days of the site (its time zone). `to` is cut to today and `from` to the oldest day that is kept; `from` and `to` in the answer are the period actually covered. A value that is not a date, `from` after `to`, a period over 366 days, one older than what is kept, or a repeated parameter answers `400 rest_invalid_param`.
*   `visitors` is a sum of daily visitors: the hash changes every day, so one person on two days counts twice.
*   `previous` is the period of the same length just before; while `to` is today it stops at the same time of day. It is `null` when part of it is no longer kept.
*   `pages` and `campaigns` hold up to 20 entries each, for the days from `listsFrom`: past 200,000 views they cover only the most recent whole days. `totals` and `series` always cover the whole period.
*   Each answer is kept for a minute, per site.


### 6.5 Certificate Management (SSL) 🔒
Base path: `/api/v1/system/certs`

| Method | Endpoint          | Auth  | Description                                 |
| :----- | :---------------- | :---- | :------------------------------------------ |
| `GET`  | `/config`         | Admin | Get current SSL status and certificate info |
| `POST` | `/config`         | Admin | Update SSL toggle or Gateway port           |
| `POST` | `/check`          | Admin | Ensure a gateway certificate exists (generates self-signed if missing) |
| `POST` | `/auto-provision` | Admin | Request Let's Encrypt HTTP-01 certificate   |
| `POST` | `/dns-start`      | Admin | Start DNS-01 challenge (returns TXT record) |
| `POST` | `/dns-check`      | Admin | Verify DNS TXT record propagation           |
| `POST` | `/dns-finish`     | Admin | Complete DNS-01 challenge and save cert     |
| `POST` | `/upload-custom`  | Admin | Upload custom `.pem` files                  |
| `GET`  | `/acme-config`    | Admin | Auto-renewal settings (no secrets) + last renewal outcome + next scheduled run |
| `POST` | `/acme-config`    | Admin | Persist auto-renewal settings (email/domains/staging/challenge type); enabling kicks a background renewal check |
| `POST` | `/renew-now`      | Admin | Force an immediate renewal attempt (bypasses the not-due/disabled gates) |

Writes refuse an API token. `/config`, `/auto-provision`, `/dns-finish`, `/upload-custom` and `POST /acme-config` also take `currentPassword` (`403 rest_sudo_required` without it).

### 6.6 Database Admin / Engine Migration 🗄️
Base path: `/api/v1/db-migration`. This is **core infrastructure** (formerly the `db-migration` plugin, now `backend/src/core/db-admin/`) — it manages the DB lifecycle and migrates content between engines (e.g. SQLite ↔ PostgreSQL). All routes require `authenticate` + the `manage_options` capability. `POST /migrate` copies every table — password hashes, two-factor seeds, API token hashes and plugin secrets included — to the database server the request names and then runs the site on it, so it is also refused to an API token (`403 rest_token_management_forbidden`) and to a session started at an address other than the main one (`403 rest_account_bound_session`), before the request is read. A SQLite target is written to `data/wordjs-native.db` or `data/wordjs.db` (through a `.tmp` file swapped over it); when that file is the database the site is running on (a pinned `dbPath`), the migration is refused with `409 db_migration_target_is_active` before anything is read or written. `POST /cleanup` (`{ "file": "wordjs.db" | "wordjs-native.db" | "postgres-embed" }`) takes the same interactive-session gate, and refuses with `409 db_cleanup_active_database` any file of the database the site is running on: the configured file and its `-wal`, `-shm` and `-journal`, compared after resolving symlinks and junctions and, on Windows and macOS, without regard to letter case. A leftover file is deleted together with its `-wal`, `-shm` and `-journal`. `GET /status` lists as `legacyFiles` only the files the cleanup would accept.

| Method | Endpoint             | Auth          | Description                                            |
| :----- | :------------------- | :------------ | :---------------------------------------------------- |
| `GET`  | `/status`            | manage_options | Migration status + detected legacy DB files          |
| `POST` | `/migrate`           | manage_options, interactive session | Migrate site content to the target engine |
| `POST` | `/cleanup`           | manage_options, interactive session | Remove a leftover database file after a migration (never the active one) |

### 6.7 Revisions 📝
Base path: `/api/v1/revisions`. All routes require `authenticate`. Access is gated **per parent post**, with the parent's type family: reading takes the post's author while they hold `edit_<type>s`, or `edit_others_<type>s`; restore takes the post edit gate (`canEditPostRecord`) and answers `409 rest_post_trashed` for a trashed post; delete takes the post delete gate, judging a trashed post by the status it had before the trash.

| Method   | Endpoint                    | Auth                | Description                          |
| :------- | :-------------------------- | :------------------ | :----------------------------------- |
| `GET`    | `/post/:postId`             | owner / edit_others | List a post's revisions (paginated)  |
| `GET`    | `/:id`                      | owner / edit_others | Get a single revision                |
| `POST`   | `/:id/restore`              | owner+edit / edit_others | Restore a revision              |
| `DELETE` | `/:id`                      | owner+edit / edit_others | Delete a revision               |
| `GET`    | `/compare/:id1/:id2`        | owner / edit_others | Diff two revisions (both must be readable) |

> **A restore is a post write, and now says so.** `core/revisions.restoreRevision` used to write raw SQL inside a transaction and stop — no cache invalidation, no `post_updated`. That was not mere staleness but **incoherence**: `Post.toJSON()` reads the row from cache and the meta from the database, so the response to the restore itself mixed the pre-restore `title`/`content` with the post-restore `_puck_data`, and the request had just seeded that cache entry one call earlier even if it was cold. The public page never revalidated (`core/frontend-purge` hangs off `post_updated`) and the `post.updated` webhook never fired. Worst case was real data loss: the author reopened the editor, was served the **old** cached body, fixed a typo and saved the restore away. After the commit it now runs the same invalidation helpers as `Post.update` and dispatches `post_updated`, so a restore is indistinguishable from any other write to every downstream listener.

> **A restore only moves fields frozen into that snapshot.** F4 stores a protected, versioned manifest with the content schema version/fingerprint, codec and each declared field/storage target. Plugin fields with `revisioned: true` therefore need no core edit, and disabling or upgrading the plugin cannot reinterpret old history. Declared metadata absent from the snapshot is cleared; fields outside the frozen list remain untouched. Values are stored and re-inserted as raw `meta_value` bytes rather than round-tripped through `JSON.parse`/`String`. Revisions created before F4 have no manifest and always use the immutable compatibility set: title, content, excerpt, `_puck_data`, `_wjs_template`, `_thumbnail_id`, `seo_title`, `seo_description`, `og_image`, `noindex`.

> **Revision responses describe their restore boundary.** `GET /revisions/post/:postId` and `GET /revisions/:id` add `restore.compatible`, `legacy`, schema/codec versions, schema fingerprint and generated field descriptions. The editor uses this data for the destructive confirmation, including plugin fields and absent fields that will be cleared. An invalid or unavailable codec is listable but not restorable; restore returns `409` before writing.

### 6.8 Prometheus Metrics 📈
A Prometheus scrape endpoint is served at the **root path** `GET /metrics` (`backend/src/core/metrics.ts`). It exposes the default Node/process metrics (`wordjs_`-prefixed: CPU, RSS/heap, event-loop lag, GC, handles) plus a `wordjs_sse_clients` gauge (active SSE clients on this node), a `wordjs_ready` gauge, the HTTP families `wordjs_http_requests_total`, `wordjs_http_request_duration_seconds` and `wordjs_http_errors_total`, `wordjs_db_pool` and `wordjs_sandbox_state` (see `documentation/observability.md`).

| Method | Endpoint   | Auth         | Description                                  |
| :----- | :--------- | :----------- | :------------------------------------------- |
| `GET`  | `/metrics` | Scrape token | Prometheus text-format metrics for this node |

*   **Disabled by default:** the endpoint returns **`404`** unless a scrape token is configured at `config.metrics.token` (in `wordjs-config.json`) or via the `METRICS_TOKEN` env var. With no token, metrics are never exposed.
*   **Auth:** scrape with `Authorization: Bearer <token>` (**header-only** — a `?token=` query param is **not** accepted, to keep the long-lived secret out of access logs / history); a missing/incorrect token returns `401` (constant-time compare). It is mounted at root level — CSRF-free and not rate-limited.
*   **Routing:** exposed publicly through the gateway (in the backend's advertised route list) and in monolith mode (`BACKEND_PREFIXES`). Never reachable without the token regardless of mode.

### 6.9 WordPress Import (WXR) 📥
Base path: `/api/v1` (the routes below sit under `/import`). Migrates an existing WordPress site from its **WXR** export (the `Tools → Export → All content` `.xml` file). Routes are **admin-only** (`authenticate` + `isAdmin`); the run route is also `accountAuthorityOnly`, because it creates an account for every author it cannot match. The export is uploaded as a **`multipart/form-data`** request with the file in the **`file`** field (an XML MIME type or a `.xml` / `.wxr` name, max 100MB). Implemented by `backend/src/core/wxr-import.ts` (`analyzeWxr`/`importWxr`), `backend/src/core/wxr-media.ts` (attachment downloads), `backend/src/core/wxr-menus.ts` (navigation menus) and `backend/src/routes/import.ts`. The full guide is [wordpress-import.md](wordpress-import.md). The admin UI lives at `/admin/import` (sidebar "Import").

| Method | Endpoint                | Auth  | Description                                              |
| :----- | :---------------------- | :---- | :------------------------------------------------------ |
| `POST` | `/import/wordpress/analyze` | Admin | **Dry-run.** Parse the WXR and return entity counts; writes nothing |
| `POST` | `/import/wordpress`         | Admin | **Run the import** (idempotent / re-runnable); a long run answers `202` with a background `job`, one per site (`409 import_running` for another) |
| `GET`  | `/import/wordpress/jobs/:id` | Admin | Follow a background import: `running` with `progress`, `done` with `summary`, `failed` with `error` |

**Run-time form options** (multipart fields alongside `file`, only read by `POST /import/wordpress`):

| Field               | Default                          | Description                                                                 |
| :------------------ | :------------------------------- | :-------------------------------------------------------------------------- |
| `defaultAuthorId`   | the importing admin's user id    | Fallback author for items whose WP author can't be imported (positive integer; otherwise falls back to the caller) |
| `importComments`    | enabled (`"0"` to disable)       | Import post comments (threaded; spam/pingbacks skipped)                     |
| `media`             | `download`                       | What to do with attachment items: `download` fetches each file the export names and stores it in the media library (https only, 50 MB per file, 1 GB per run, SSRF-guarded) and rewrites in-content `/wp-content/uploads/` URLs — only for files that are on this install (stored by the run, or already there), so a failed download keeps its working source URL, and a re-run that stores them updates the posts an earlier run imported; `link` creates the records and keeps the remote URLs, downloading nothing; `skip` ignores attachments. Any other value counts as absent |
| `allowHttp`         | disabled (`"1"` to enable)       | Accept `http://` attachment sources. Does not relax the private/loopback/metadata address checks |
| `importAttachments` | —                                | **Legacy**, read only when `media` is absent: exactly `"0"` means `media=skip`; any other value, or the field omitted, means `media=download` |

**What it maps:** `wp:author` → users (created with a random password — imported users must reset to log in — or matched by login/email), categories → `category` terms (with parent hierarchy), tags → `post_tag` terms, and items → posts/pages with post meta, term relationships, and comments. Attachments go to the media library (per the `media` mode), and `nav_menu` terms plus their `nav_menu_item` entries become menus and menu items (imported unassigned to theme locations unless the export carries a JSON `nav_menu_locations` option). The import is **idempotent**: existing users/terms/posts/attachments/menus are matched and reused rather than duplicated (a re-run does not re-download files it already has), and original publish dates are preserved.

**`analyze` response** — counts only, nothing is written:
```json
{
  "success": true,
  "analysis": {
    "wxrVersion": "1.2",
    "site": { "title": "My Blog", "link": "https://old.example.com", "...": "..." },
    "counts": {
      "authors": 3,
      "categories": 8,
      "tags": 42,
      "customTerms": 0,
      "posts": 120,
      "pages": 5,
      "attachments": 60,
      "navItems": 4,
      "other": 0,
      "comments": 310
    }
  }
}
```

**`import` response** — a per-entity `created`/`skipped` (plus `matched` for authors) summary:
```json
{
  "success": true,
  "summary": {
    "site": { "title": "My Blog", "link": "https://old.example.com" },
    "authors": { "created": 2, "matched": 1 },
    "terms":   { "categories": 8, "tags": 42, "custom": 0 },
    "posts":   { "created": 118, "skipped": 2 },
    "pages":   { "created": 5, "skipped": 0 },
    "attachments": { "created": 59, "skipped": 1 },
    "comments":    { "created": 305, "skipped": 5 },
    "navItems":    { "skipped": 0 },
    "media": {
      "mode": "download",
      "downloaded": 59, "linked": 0, "skipped": 0, "failed": 1,
      "bytes": 41234567, "fetchedBytes": 41240000,
      "failures": [{ "url": "https://old.example.com/wp-content/uploads/2019/07/gone.png", "reason": "HTTP 404" }]
    },
    "menus": {
      "created": 2, "matched": 0,
      "items": { "created": 4, "skipped": 0 },
      "locations": { "assigned": 0, "unassigned": 2, "reason": "the WXR carried no readable nav_menu_locations option" }
    },
    "errors": []
  }
}
```

**Errors:** a missing upload returns `400 no_file`; an unreadable upload `400 read_failed`; a file that doesn't parse as a valid WXR returns `400 invalid_wxr`; an upload that is neither an XML MIME type nor named `.xml` / `.wxr` returns `415 rest_upload_invalid_type`. `POST /import/wordpress` (not `analyze`) refuses an API token with `403 rest_token_management_forbidden` and a session started at an address other than the main one with `403 rest_account_bound_session`, before the upload is read. Per-file media failures are listed (capped at 100) in `summary.media.failures`. Non-fatal per-item problems during a run are collected (capped at 100) in the summary's `errors[]` array rather than aborting the import.

### 6.10 Outgoing Webhooks 🪝
Base path: `/api/v1/webhooks` (`backend/src/routes/webhooks.ts`; core `backend/src/core/webhooks.ts`, models `Webhook.ts`/`WebhookDelivery.ts`). WordJS fans **site events** — posts/pages, comments, users, media, terms, menus, plugins, themes and settings (e.g. `post.published`, `comment.approved`, `media.uploaded`; the full catalogue and every payload are in **[webhooks.md](webhooks.md)**) — out to admin-registered HTTP endpoints. A subscription takes exact names, family wildcards (`post.*`) or `*`; `user.login` is **opt-in** (only an exact subscription receives it). Every delivery is **HMAC-signed** with the webhook's per-endpoint secret and **SSRF-safe** — the destination host is IP-validated **at delivery time**, so loopback / link-local (incl. the cloud-metadata address) / RFC1918 targets are rejected. The whole resource is **admin-only** (`authenticate` + `isAdmin`); all **mutations** are additionally **session-only** (an `Authorization: Bearer wjt_…` API token is rejected, so a leaked token can't plant an exfiltration endpoint or rotate a secret). Delivery is subscribed to content hooks and polled by `initWebhooks()` at boot.

| Method   | Endpoint                            | Auth  | Description                                                        |
| :------- | :---------------------------------- | :---- | :---------------------------------------------------------------- |
| `GET`    | `/events`                           | Admin | The subscribable event catalog: `{ events, groups: [{ entity, events }], optIn }` (`Webhook.EVENTS` / `EVENT_GROUPS`) |
| `GET`    | `/`                                 | Admin | List all webhooks                                                  |
| `POST`   | `/`                                 | Admin (session) | Create a webhook. Body `{ name?, url, events?, active? }`; the signing **secret is returned once** (`201`). Takes `currentPassword` (`403 rest_sudo_required` without it). Capped at 100 webhooks |
| `GET`    | `/:id`                              | Admin | Get one webhook                                                    |
| `PATCH`  | `/:id`                              | Admin (session) | Update `name`/`url`/`events`/`active`. Moving `url` takes `currentPassword` |
| `DELETE` | `/:id`                              | Admin (session) | Delete a webhook                                          |
| `POST`   | `/:id/rotate-secret`                | Admin (session) | Rotate the signing secret (returned **once**)            |
| `POST`   | `/:id/ping`                         | Admin (session) | Send a signed `ping` test delivery to this endpoint only and attempt it at once; returns `{ delivered, delivery }`. `409 rest_webhook_inactive` for a paused webhook |
| `GET`    | `/:id/deliveries`                   | Admin | Recent delivery attempts for a webhook (audit log)                 |
| `POST`   | `/deliveries/:deliveryId/redeliver` | Admin (session) | Re-queue a specific delivery for another attempt         |

### 6.11 Roles & Capabilities 🛡️
Base path: `/api/v1/roles` (`backend/src/routes/roles.ts`). Every route is `authenticate` + `isAdmin`. Roles live in the `wordjs_user_roles` option (§2.3).

| Method   | Endpoint        | Auth  | Description                                                                 |
| :------- | :-------------- | :---- | :-------------------------------------------------------------------------- |
| `GET`    | `/`             | Admin | All roles with their capability sets. A plugin-declared role also carries `source: "plugin"`, `plugin`, `description`, `pluginInstalled` and, once its plugin was deleted while users held it, `orphaned: true` |
| `GET`    | `/capabilities` | Admin | Every capability identifier known to the system (core + plugin-contributed) — the checklist the Roles UI renders |
| `GET`    | `/:slug`        | Admin | One role; `404 rest_role_invalid_id` if unknown                             |
| `POST`   | `/`             | Admin | Create **or overwrite** a role. Body `{ slug, name, capabilities }`; `400 rest_missing_param` without `slug`+`name`, `400 rest_invalid_param` for a slug such as `__proto__`; returns `201` with the stored role. A plugin-declared role keeps its provenance and may only hold `read`, `access_admin_panel` and capabilities in its plugin's namespace (`400 rest_role_plugin_capability`, nothing written); it cannot be renamed while its plugin is installed (`409 rest_role_plugin_managed`). A role that gains a privileged capability takes the step-up of §2.1 |
| `DELETE` | `/:slug`        | Admin | Delete a role. The five core roles (`administrator`, `editor`, `author`, `contributor`, `subscriber`) are refused with `400 rest_role_protected`; a plugin-declared role whose plugin is still installed with `409 rest_role_plugin_managed` |

### 6.12 Menus 🧭
Base path: `/api/v1/menus` (`backend/src/routes/menus.ts`). Reads are public (`optionalAuth`); every mutation is `authenticate` + `isAdmin`. Item URLs are scheme-validated on create **and** update (see the note in §6.2).

| Method   | Endpoint               | Auth   | Description                                                        |
| :------- | :--------------------- | :----- | :----------------------------------------------------------------- |
| `GET`    | `/`                    | Opt.   | List menus                                                         |
| `GET`    | `/locations`           | No     | The registered theme menu locations                                |
| `GET`    | `/:id`                 | Opt.   | One menu with its items. Public by design, assigned to a location or not: a NavMenu block can bind a menu **by id**, and the public pages fetch it anonymously |
| `GET`    | `/location/:location`  | Opt.   | The menu assigned to a location (what the public shell reads)      |
| `POST`   | `/`                    | Admin  | Create a menu. Body `{ name, slug?, description? }`                |
| `PUT`    | `/:id`                 | Admin  | Rename / re-slug a menu                                            |
| `DELETE` | `/:id`                 | Admin  | Delete a menu                                                      |
| `POST`   | `/:id/location`        | Admin  | Assign the menu to a location. Body `{ location }`                 |
| `POST`   | `/:id/items`           | Admin  | Add an item. Body `{ title, url, target, type, objectId, parent, order, classes }` |
| `PUT`    | `/items/:itemId`       | Admin  | Update one item (note: **not** nested under the menu id)           |
| `DELETE` | `/items/:itemId`       | Admin  | Delete one item                                                    |

### 6.13 Widgets & Sidebars 🧱
Base path: `/api/v1/widgets` (`backend/src/routes/widgets.ts`; core `backend/src/core/widgets.ts`, see §12). Reads are public; every mutation is `authenticate` + `isAdmin`.

| Method   | Endpoint                            | Auth  | Description                                                     |
| :------- | :---------------------------------- | :---- | :--------------------------------------------------------------- |
| `GET`    | `/`                                 | No    | Registered widget types (`id`, `name`, `description`, `fields` — the instance settings form, `null` when the widget declares none) |
| `GET`    | `/sidebars`                         | No    | Registered sidebars, each with its resolved widget instances     |
| `GET`    | `/sidebars/:id/render`              | No    | Server-rendered **HTML** of a sidebar (`text/html`, not JSON)    |
| `POST`   | `/sidebars/:id`                     | Admin | Add a widget instance to a sidebar. Body `{ widgetId, settings }`; `404` for an unregistered widget |
| `POST`   | `/sidebars/:id/reorder`             | Admin | Reorder a sidebar. Body `{ widgets: [instanceKey, …] }`          |
| `DELETE` | `/sidebars/:sidebarId/:instanceKey` | Admin | Remove one instance from a sidebar                              |
| `GET`    | `/:widgetId/instances/:instanceId`  | Admin | One instance's stored settings: `{ settings, fields }`            |
| `PUT`    | `/:widgetId/instances/:instanceId`  | Admin | Update one instance's settings. Body `{ settings }`; answers the settings as stored |

`/sidebars/:id/render` escapes every value the built-in widgets interpolate (term names, post titles and
slugs, widget titles); only the `text` and `custom_html` widgets, which are admin-configured, emit their
setting as markup. The response carries `Content-Security-Policy: default-src 'none'; style-src
'unsafe-inline'; sandbox` and `X-Content-Type-Options: nosniff`, so opening the URL directly runs no
script; the public frontend fetches it as text and sanitizes it before inserting it. Plugins cannot
filter it (`dynamic_sidebar` is a denied raw-HTML hook). Instance keys are `<widgetId>-<instanceId>`
and are resolved against the registered widget ids, so UUID instance ids and hyphenated widget ids work.

**Settings are the widget's declared fields.** Adding or updating an instance stores only the `fields` its
widget declares (§12.1), each coerced to its type and bounded (`number` clamped to `min`/`max`, `checkbox`
a boolean, text clipped); anything else in the body is dropped, and a body that is not an object is a `400`.
A widget registered without `fields` stores a plain JSON object of at most 100 KB. The **Widgets** admin
screen draws each instance's form from these fields.

### 6.14 Post Types 🗂️
Base path: `/api/v1/types` (`backend/src/routes/post-types.ts`). Reads take optional authentication: a type whose entries are public (not internal, declared publicly readable) is shown to everyone; any other type — internal, or declared non-public — only to callers who may edit its entries (the type's `edit_<type>s` or `edit_others_<type>s`). To anyone else it is left out of the lists and its single routes answer `404`. Mutations are `authenticate` + `isAdmin`.

| Method   | Endpoint  | Auth  | Description                                                                    |
| :------- | :-------- | :---- | :----------------------------------------------------------------------------- |
| `GET`    | `/`       | No    | Registered post types. Returns only types with `showInRest: true`; `?rest=false` inverts the filter and returns only the types **not** exposed in the REST API |
| `GET`    | `/schemas` | No   | The declarative F1 content schemas, filtered by the same `?rest=` rule as `GET /` |
| `GET`    | `/:name/schema` | No | The F1 content schema for one type; `404` when the type has none. Declared **before** `/:name` |
| `GET`    | `/:name`  | No    | One post type                                                                  |
| `POST`   | `/`       | Admin | Register a **custom** post type. Body `{ name, label?, labels?, supports?, taxonomies?, … }`; `400` without `name`, `409` if it already exists (`supports` defaults to `['title','editor']`) |
| `DELETE` | `/:name`  | Admin | Delete a custom post type; `400` for one that cannot be deleted (e.g. a built-in) |

### 6.15 Fonts 🔤
Base path: `/api/v1/fonts` (`backend/src/routes/fonts.ts`). Files live under `<uploads>/fonts/` and are served from `/uploads/fonts/<file>`.

| Method   | Endpoint      | Auth             | Description                                                                |
| :------- | :------------ | :--------------- | :-------------------------------------------------------------------------- |
| `GET`    | `/`           | Opt.             | Flat array of the installed fonts (`.ttf`/`.otf`/`.woff`/`.woff2`/`.eot`), each `{ filename, family, variant, url, size, modified, protected }` with family/variant parsed from the filename, sorted protected-first then family then variant. `url` is **origin-relative** (`/uploads/fonts/…`) on purpose — an absolute URL embeds the upload-era host and breaks `@font-face` on any other origin. This is the read the SSR `@font-face` injection and the editor font pickers use |
| `POST`   | `/`           | `manage_options` | Upload a font (`multipart`, single file); `201 { file, url }`, `400` without a file |
| `DELETE` | `/:filename`  | `manage_options` | Delete a font (basename-only, so no traversal); bundled system fonts are refused with `403` |

### 6.16 SEO Endpoints 🔎
Base path: `/api/v1/seo` (`backend/src/routes/seo.ts`). The three public documents are what the gateway (and the monolith's local middleware) rewrite the pretty root paths onto — `/sitemap.xml`, `/robots.txt` and `/feed` \| `/feed.xml` \| `/rss.xml`.

| Method | Endpoint         | Auth         | Description                                            |
| :----- | :--------------- | :----------- | :------------------------------------------------------ |
| `GET`  | `/sitemap.xml`   | No           | XML sitemap of published, non-password-protected content (a `urlset`, or a `sitemapindex` once the site outgrows one file) |
| `GET`  | `/sitemap-:kind-:page.xml` | No | One chunk of the sitemap index (`kind` is `posts`, `pages` or `terms`; at most 1000 URLs); `404` for a chunk the index does not list |
| `GET`  | `/robots.txt`    | No           | `robots.txt` (points at the sitemap)                   |
| `GET`  | `/feed.xml`      | No           | RSS feed (a password-protected post's summary is replaced by a placeholder, in every feed) |
| `GET`  | `/feed.atom`, `/feed.json` | No | The same latest-posts feed as Atom 1.0 / JSON Feed 1.1 |
| `GET`  | `/category/:slug/feed.xml`, `/tag/:slug/feed.xml`, `/author/:slug/feed.xml` | No | RSS feed of one category's / tag's / author's published posts |
| `GET`  | `/comments/feed.xml` | No       | RSS feed of the latest approved comments               |
| `GET`  | `/meta/:postId`  | `edit_posts` | The SEO meta an editor sees for one post. The post must also be one the caller may read exactly as `GET /posts/:id` decides (its type's read policy; for an attachment, the entry it hangs off) — otherwise the 404 of a missing post — and the excerpt-derived description is withheld from a caller who may read a password-protected entry but does not manage it |
| `GET`  | `/links`         | Administrator | The last check of links and images: `settings` (`external`, `weekly`, `nextRun`), `scan` (the check waiting or running, or `null`), `report` (times and counts, or `null`), `totals` per filter, and one page of `items`. Query: `filter` (`broken`, the default, `unverified` or `ignored`), `page`, `per_page` (20, at most 50) |
| `POST` | `/links/scan`    | Administrator | Ask for a check; the scheduler starts it within a minute. `202 { started }`, `started: false` when one was already waiting or running |
| `POST` | `/links/ignore`  | Administrator | `{ address, ignored }`: hide an address of the report, or show it again. `404` for an address the report does not have, `409` with 500 already ignored |
| `PUT`  | `/links/schedule` | Administrator | `{ weekly?, external? }`: the weekly check, and whether other sites are contacted |

The `/links` routes belong to each site of a network and always answer `Cache-Control: no-store`. An item's `state` is
`broken` (404, 410, an unknown host, or something this site does not have or has not published) or `unverified` (no
certain answer), with a `reason` and, for an HTTP answer, its `status`.

### 6.17 Health Probes ❤️
Two different things share the word "health". The **root** probes are for orchestrators and the gateway; the `/api/v1/health` pair is the app-level report.

| Method | Endpoint                | Auth  | Description                                                                 |
| :----- | :---------------------- | :---- | :-------------------------------------------------------------------------- |
| `GET`  | `/healthz`              | No    | Liveness (root path). Never touches the DB                                  |
| `GET`  | `/readyz`               | No    | Readiness (root path). `503` `setup_required` / `starting` / `not_ready` until the instance is installed, `appReady` is set, and the DB answers. The verdict is cached for about one second; a failure's detail is logged, not returned |
| `GET`  | `/health`               | No    | Root-path health summary                                                    |
| `GET`  | `/api/v1/health`        | No    | Database reachability (`{ status: 'ok' \| 'error', timestamp }`)            |
| `GET`  | `/api/v1/health/details`| Admin (network administrator on the main site of a network) | Full system status: `{ database, mtls, filesystem, sandbox, purge, contentOutbox, timestamp, audit }`. `sandbox.kernel` reports the native Landlock/AppContainer/Seatbelt state, `sandbox.network` the certified network-policy state, and `sandbox.permission` the Node capability floor. `purge.broken` lists the permanent failures that have killed on-demand cache invalidation in this process. `contentOutbox` reports the F3 durable event queue (`pending`, `processing`, `dead`, `oldestDue`, `delayedSeconds`) — `ERROR` on any dead row, `DEGRADED` past 300s of delay. `audit` reports the log-retention job (`retentionDays` the window the last run used, `behind` when it stopped at its row cap with rows still outside the window, `lastRunAt`, `lastRemoved`, `lastError`). See `documentation/deployment.md` |
| `GET`  | `/api/v1/health/site`   | Admin (same rule) | Site Health: `{ checks: [{ id, group, status, title, message, fix? }], summary, at, host }`, `status` one of `ok`, `warn`, `fail`, `info`, `fix` a link to the admin screen that solves it |
| `POST` | `/api/v1/health/sandbox/plugin-files/accept` | Admin (session) | Body `{ slug }`: record the current files of a plugin that was refused because its code changed since it was installed, so its next start goes ahead. Step-up of §2.1; `404` when no such plugin was refused. Audited as `plugin.files.accept` |

### 6.18 Hooks Introspection 🪝
Base path: `/api/v1/hooks` (`backend/src/routes/hooks.ts`). Both routes are `authenticate` + `isAdmin`. This is the **introspection** surface for the action/filter system of §3 — not to be confused with the outgoing `/webhooks` resource of §6.10.

| Method | Endpoint   | Auth  | Description                                              |
| :----- | :--------- | :---- | :-------------------------------------------------------- |
| `GET`  | `/`        | Admin | Every registered action/filter with its callbacks         |
| `GET`  | `/stream`  | Admin, interactive session | SSE stream of hook activity (`text/event-stream`). An API token is refused (`403 rest_token_management_forbidden`); at most 3 open streams per user and 20 per process (`429 rest_hook_stream_limit`) |

### 6.19 Notifications 🔔
Base path: `/api/v1/notifications` (`backend/src/routes/notifications.ts`). All routes require a session; the single-item mutators are **owner-scoped** (a uuid is not a capability), so a caller can only touch their own rows — plus broadcasts (`user_id = 0`), which any user may dismiss.

| Method   | Endpoint        | Auth                     | Description                                                        |
| :------- | :-------------- | :----------------------- | :----------------------------------------------------------------- |
| `GET`    | `/stream`       | `authenticateAllowQuery` | SSE push stream — accepts the cookie/Bearer **or**, for an `EventSource` client that has neither, a 60-second `?token=` query ticket for this path from `POST /api/v1/auth/query-ticket` (a session JWT or API token in the query string is refused) |
| `GET`    | `/`             | Yes                      | Bounded list of the caller's own notifications: unread first, plus the 5 most recent read. Broadcasts (`user_id = 0`) reach live SSE clients only and are not listed |
| `POST`   | `/:uuid/read`   | Yes                      | Mark one read; `404` if it isn't the caller's                      |
| `POST`   | `/read-all`     | Yes                      | Mark every one of the caller's notifications read                  |
| `DELETE` | `/:uuid`        | Yes                      | Delete one; `404` if it isn't the caller's                         |

The transports, cluster bus and plugin-facing `wordjs.notify(...)` bridge are documented in `documentation/notifications.md`.

### 6.20 Forms & Editing Presence 📝
Base paths `/api/v1/forms` (`backend/src/routes/forms.ts`) and `/api/v1/presence` (`backend/src/routes/presence.ts`).

| Method   | Endpoint              | Auth             | Description                                                            |
| :------- | :-------------------- | :--------------- | :---------------------------------------------------------------------- |
| `POST`   | `/forms/submit`       | No               | The **public** endpoint a page's form block posts to. Body `{ formName, pageId?, fields }` |
| `GET`    | `/forms/submissions`  | `manage_options` | Paginated submissions (`formName`, `page`, `per_page` — capped at 100)  |
| `DELETE` | `/forms/submissions/:id` | `manage_options` | Delete one submission                                               |
| `GET`    | `/forms/names`        | `manage_options` | The distinct form names seen so far (the viewer's filter picker)       |
| `POST`   | `/presence/:postId`   | Per-post edit gate | Editing-presence heartbeat (or `{ action: "leave" }`); answers with the **other** active editors. In-memory, 25s TTL. `400` for a malformed `postId`, `403 rest_forbidden` otherwise — see the note below |

> **Public-endpoint posture (`POST /forms/submit`), in order:** a per-IP rate limit (10/min, mounted in `backend/src/index.ts`); hard input bounds (≤30 fields, keys ≤60, values ≤5000 chars, ≤64KB total) checked **before** the honeypot so a bot sees byte-identical behavior either way; the `_hp` honeypot field, which returns the **exact** success payload while storing nothing; and tag-stripping of stored values so a submission can never carry markup into the admin viewer. Submissions can contain visitor PII, which is why the viewer is `manage_options` rather than an editor-level read.

> **Presence is a soft-lock signal, not co-editing.** State is per-process and in-memory on purpose, so on a multi-node backend each node only sees its own editors — the warning can *miss*, it can never false-positive.

> **Presence authorizes by the post, not by the capability family.** The heartbeat is gated on `authenticate` plus `isRestExposedPostType` + `canEditPostRecord(req.user, post)` (§6.2) — the same per-row gate `PUT /posts/:id` uses — not on the global `edit_posts` capability. A contributor holding `edit_posts` could otherwise sweep post ids to learn who had which private draft open, and inject their own display name into a post they cannot read. "No such post" and "you may not edit it" answer the **same** `403 rest_forbidden`, so the endpoint is not an existence oracle over other authors' drafts. `{ action: "leave" }` is handled **before** the gate: it can only remove the caller's own entry and always answers `{ ok: true, editors: [] }`, so refusing a withdrawal would only strand a stale name in everyone else's chip.

### 6.21 Internal (gateway-only) 🔒
The backend mounts **no** `/api/internal` router. The former `POST /api/internal/gateway-update` hook (a shared-secret port update nothing called) was removed; the path answers `404`. Everything the gateway and the nodes tell each other travels over the gateway's internal **mTLS** listener, authorized by the peer's cluster certificate (`gateway/src/identity.js`).

> **Not an endpoint:** the public site is rendered by Next.js in both split and monolith mode. The legacy Handlebars public renderer (`backend/src/routes/frontend.ts`) was never mounted and has been removed; every module under `backend/src/routes` is now one the server mounts.

<a id="site-address"></a>
### 6.22 Site address 🌐
Base path `/api/v1/site-address` (`backend/src/routes/site-address.ts`; the model and every rule live in `backend/src/core/site-address.ts` and `core/host-policy.js`). The main address, the other addresses the site answers on, and the IP policy. Operator guide: [site-address.md](site-address.md).

**Every route** — reads included, because the answer lists the server's own IP addresses — requires `authenticate` → `isAdmin` (role administrator) → `sessionOnly` (a `wjt_` API token gets `403 rest_token_management_forbidden`), plus the global CSRF and MFA-policy gates. **Every write** additionally requires `currentPassword` (`403 rest_bad_current_password`) and `rev`, the revision the client read (`409 rest_site_address_stale` when it moved). No value is ever taken from the request's `Host`.

| Method | Endpoint | Body | Description |
| :----- | :------- | :--- | :---------- |
| `GET`  | `/` | — | `{ rev, canonical, canonicalError, aliases[] (with lastSeen), envHosts, ipLiterals, ipLiteralsSource, ipSignIn, ownAddresses, ownAddressesFrom, ownAddressesReportedAt, devOrigins, dev, connectedVia: { host, cls }, recentlyRefused[], conflict, gatewayDrift, servingProblem, notices[], warnings[], lastChange }`. Every key is always present; `canonical`, `canonicalError`, `connectedVia`, `conflict`, `gatewayDrift`, `servingProblem`, `lastChange` and `ownAddressesReportedAt` are `null` when there is nothing to say. `servingProblem` is `{ mainAddress, serving, suggested, message }` when the main address names the gateway's own port with the protocol it does not serve (`suggested` is the address that answers); `canonicalError` is why `canonical` is null (`missing` or `invalid`); `conflict` is `{ config, db }` while an upgrade conflict is pending; `gatewayDrift` is `{ gateway, config }` when the gateway reports another main address; `notices` are the active banners (`missing-canonical`, `proxy-collapse`); `warnings` what the policy ignored in the config; `lastChange` the record of the last revision (`{ kind, via, by, at, rev, … }`). `ownAddresses` are the IP addresses `ipLiterals: own` answers: `ownAddressesFrom: 'gateway'` when a gateway fronts this backend and has reported its own (split and separate mode; the backend's gate, its session check and the sessions a narrowing ends use the same list), with `ownAddressesReportedAt` the time that report arrived, `'server'` for this machine's interfaces (the monolith, before the gateway's first report, or behind a gateway too old to report). `recentlyRefused` (at most 32, most recent first) merges this backend's gate with, in split and separate mode, what the gateway's edge refused, from its answer to the backend's last policy push; each entry is `{ host, count, firstSeen, lastSeen, hint, source }`, where `source` is `edge` (a public listener's edge check: the gateway, or the monolith's listener), `gate` (this backend's gate) or `both` |
| `PUT`  | `/canonical` | `{ url, oldAddress: 'keep' \| 'redirect' \| 'drop', currentPassword, rev, force? }` | Change the main address. The old one becomes an alias (`keep`, default), a redirecting alias, or is dropped; `frontendUrl` / `gatewayUrl` follow when they named exactly the old main address. Sending the current main address again is a no-op, except at `rev` 0 (an unresolved upgrade conflict), where it records that choice |
| `PUT`  | `/aliases` | `{ aliases: [{ url, mode?, label?, signIn?, expiresAt? }], currentPassword, rev, force?, confirmLocal? }` | Replace the whole list (at most 50). New tunnel names default to a 7-day expiry; a new `.local` name needs `confirmLocal: true` (`400 rest_site_address_confirm_local`) |
| `PUT`  | `/policy` | `{ ipLiterals: 'any' \| 'own' \| 'none', ipSignIn?, currentPassword, rev }` | Which IP literals are answered, and whether sessions may be started on them in production |

Write responses are `{ rev, warnings, unchanged? }` (a no-op answers `200 { unchanged: true }` and writes, audits and notifies nothing). Refusals: `400 rest_invalid_param` / `rest_invalid_site_address` (the value: `http(s)://host[:port]`, no path, user name, query, wildcard or list); `409 rest_site_address_in_use` with `data.dependents: [{ kind: 'gatewayUrl' | 'frontendUrl' | 'recent-use', host, detail }]` when a removed address is still in use (`force: true` overrides; the audit row carries `force: true` and `forcedPast`, what it went past); `503 rest_config_unreadable` (nothing written); `500 rest_site_address_rollback` (the database refused the mirrors and the config file was restored) or `500 rest_site_address_write_failed` (the config file could not be written; nothing changed). Every change writes `wordjs-config.json` and the `siteurl` / `home` / `site_address_rev` options together, pushes the policy to the gateway in split and separate mode, purges the frontend caches, audits `site.address.*` (one row per revision, with `rev`), and notifies every administrator (the notice says what changed: the IP rule and the sign-in-on-IP switch each in its own words, and an upgrade conflict the change ends with both of its addresses and the one links use now). Changes made with `npm run site` are audited the same way by the running backend, from the change log the config file carries; revisions that log no longer holds get one `site.address.gap` row. While an upgrade conflict is pending, any change ends it (the database mirrors then name the config's main address) and adds a `site.address.conflict_resolved` row.

`POST /api/v1/system/certs/config` (§6.5) additionally returns `canonicalUpgraded` (the same host moved from http to https and the main address followed), `canonicalDowngraded` (HTTPS was switched off in this request and the main address followed the gateway's own listener: same host and port, now http) or `suggestCanonical` (the gateway now reports another address; the certificates page opens the Change dialog prefilled with it).


### 6.23 AI agents & MCP 🤖
Operator guide and the full model: [ai-agents.md](ai-agents.md). An **agent connection** is a `Bearer wja_…` token bound to one user; it **requests** capabilities (`content:read`, `content:draft`, `content:publish`, `content:others`, `media:upload`, `taxonomy:write`, `comments:moderate`, `settings:read`), an administrator **grants** a subset, and every call runs as the bound user with capabilities **narrowed** to the grant (`backend/src/core/agent-capabilities.ts`) — never wider than the user. Audited as `agent.create` / `.grant` / `.revoke` / `.write` / `.denied`, plus `agent.settings` and `agent.publish_request.dismiss`. Creating or granting a connection, and turning publish confirmation off, follow the same two-factor rule as `POST /auth/tokens` (send `mfaCode`; `403 rest_mfa_required_for_tokens` / `rest_mfa_step_up_required`), and a network hand-off session is refused (`403 rest_network_handoff_session`).

| Method | Endpoint | Auth | Description |
| :----- | :------- | :--- | :---------- |
| `GET`    | `/agents` | Session + `manage_api_tokens` | Connections (administrators: all; others: their own), the capability vocabulary, `canGrant`, `mcpUrl` and `publishConfirmation` |
| `PUT`    | `/agents/settings` | Session + administrator | `{ publishConfirmation, mfaCode? }`: whether an agent's publish waits for a person. Turning it off needs the two-factor step-up. Audited as `agent.settings` |
| `GET`    | `/agents/publish-queue` | Session + administrator | Entries an agent asked to publish while confirmation was required, still waiting for a person (who publishes with the ordinary `PUT /posts/:id`) |
| `DELETE` | `/agents/publish-queue/:postId` | Session + administrator | Dismiss a waiting entry. Audited as `agent.publish_request.dismiss` |
| `POST`   | `/agents` | Session + `manage_api_tokens` | Create a **pending** connection. Body `{ name?, requested[], userId? (administrators only), expiresInDays? }`; the raw `wja_…` token is returned **once** (`201`). `400 rest_invalid_capability` / `rest_missing_param` / `rest_invalid_param` / `rest_agent_limit` (25 live per user); `expiresInDays` is whole days from 1 to 3650; `403 rest_token_bound_session` from a session on a secondary address |
| `PUT`    | `/agents/:id/grant` | Session + administrator | Replace the grant `{ granted[] }` — a subset of the request (`400 rest_grant_exceeds_request`); empty → pending; a revoked connection answers `409 rest_agent_revoked`; `403 rest_token_bound_session` from a session on a secondary address |
| `DELETE` | `/agents/:id` | Session + `manage_api_tokens` (owner or administrator) | Revoke — immediate and terminal |
| `GET`    | `/agents/:id/audit` | Session + `manage_api_tokens` (owner or administrator) | The connection's audit trail, newest first (`page`, `per_page`) |
| `POST`   | `/mcp` | `Bearer wja_…` only | MCP Streamable HTTP endpoint (JSON-RPC 2.0), stateless, JSON responses; clients send `Accept: application/json, text/event-stream`. `401` with `WWW-Authenticate: Bearer` for a missing/invalid/revoked token; `GET`/`DELETE` answer `405` |

A `wja_` token is refused by every REST route (the REST `authenticate` does not know the prefix), and a `wjt_` API token or a session cookie is refused by `/mcp`. Someone else's connection answers `404 rest_agent_not_found`. Agent tool calls run through the REST router in-process (`backend/src/core/rest-dispatch.ts`), so every REST rule, hook and audit row applies to them.

### 6.24 AI provider 🧠
Base path `/api/v1/ai` (`backend/src/routes/ai.ts`, `core/ai-provider.ts`). Operator guide: [ai-provider.md](ai-provider.md). The provider's API key is **write-only** — no route returns it.

| Method | Endpoint | Auth | Description |
| :----- | :------- | :--- | :---------- |
| `GET`  | `/status` | Signed in | `{ enabled, tasks }` — whether suggestions are available |
| `GET`  | `/settings` | Session + administrator | `{ provider, model, baseUrl, hasKey, keyHint, providers, anthropicModels }` |
| `PUT`  | `/settings` | Session + administrator | `{ provider: '' \| 'anthropic' \| 'openai-compatible', model?, baseUrl?, apiKey?, clearKey? }`; an empty `apiKey` keeps the stored key. `400 rest_invalid_param` for an unknown provider/model, credentials in the URL, or plain http to a non-loopback host. Audited as `ai.settings.update` (never the key) |
| `POST` | `/test` | Session + administrator | One tiny round trip: `{ ok, provider, model, ms }`, or the provider error |
| `POST` | `/suggest` | `edit_posts`/`edit_pages` (text tasks); `upload_files` + edit rights on the image (`alt_text`) | `{ task: 'excerpt' \| 'seo_description' \| 'alt_text', title?, content?, mediaId?, language? }` → `{ suggestion, model }`. Saves nothing. `409 ai_not_configured`, `422 ai_refused`, `429 ai_rate_limited` (20/min per user), `429 ai_provider_rate_limited`, `502 ai_provider_*` / `ai_empty`, `400 ai_nothing_to_summarise` / `ai_unsupported_media` (the codes are listed in [ai-provider.md](ai-provider.md#errors)) |

### 6.25 Multisite network 🏘️
Base path `/api/v1/network` (`backend/src/routes/network.ts`). Operator guide: [multisite.md](multisite.md). `GET /status` answers any signed-in user, and `/setup`, `/enable` and `/disable` (which work with the network off) an administrator of the main site; every other route is `authenticate` → `sessionOnly` (an API token gets `403 rest_token_management_forbidden`) → `requireNetworkAdmin`: `404 rest_no_route` with multisite off or off the main site, `403 rest_forbidden_network` for anyone but a network administrator. Every write re-authenticates with `currentPassword` in the body (`403 rest_bad_current_password`). Site-level refusals elsewhere in the API: a suspended site answers `503 rest_site_suspended` to every request, and on a site other than the main one the network-wide routes answer `404 rest_no_route` or, for a write to plugin code, theme files or the installer, `403 rest_network_only`.

| Method | Endpoint | Body | Description |
| :----- | :------- | :--- | :---------- |
| `GET`    | `/status` | — | `{ enabled, networkAdmin }` |
| `GET`    | `/setup` | — | What turning the network on needs: `{ enabled, ready, requirements, administrators, mfaEnrolled, driver, otherSites, restart }` |
| `POST`   | `/enable` | `{ admins: [userId], currentPassword, mfaCode? }` | Turn multisite on with those network administrators: `{ enabled: true, admins, restart }`. `409 network_already_enabled` |
| `POST`   | `/disable` | `{ currentPassword, mfaCode? }` | Turn it off: `{ enabled: false, restart }`. `409 network_not_enabled`, or `network_has_sites` while other sites exist |
| `GET`    | `/sites` | — | `{ sites: [{ id, slug, url, host, aliases, status, main, createdAt, updatedAt }], localAddresses }`, the main site first; never a file path |
| `POST`   | `/sites` | `{ slug, url, title, adminUsername, adminEmail, adminPassword, currentPassword }` | Provision a site end to end, or nothing: `201 { site }`. `400 network_invalid_url` / `network_invalid_slug` / `network_invalid_title` / `network_invalid_admin` / `network_weak_password`; `409 network_host_taken` / `network_slug_taken` |
| `POST`   | `/sites/:id/suspend` | `{ currentPassword }` | `{ site }`; the data is kept. `400 network_primary_site` for the main site, `404 network_site_not_found` |
| `POST`   | `/sites/:id/resume` | `{ currentPassword }` | `{ site }` |
| `POST`   | `/sites/:id/handoff` | `{ currentPassword }` | `{ url, expiresAt }`: a one-time link (60 s) into the site's admin as administrator, redeemed by `POST /auth/handoff` on the site. Recorded in the network log (`site.handoff.issued`, `.redeemed`, `.refused`) and the site's (`auth.network_handoff`). `400 network_primary_site`, `409 network_site_suspended`, `404 network_site_not_found` |
| `PUT`    | `/sites/:id/address` | `{ url, aliases, currentPassword }` | Change a site's main address and its other addresses: `{ site, warnings? }`. `400 network_invalid_url` / `network_invalid_alias` / `network_primary_site`, `409 network_host_taken` |
| `DELETE` | `/sites/:id` | `{ confirmSlug, currentPassword }` | Delete a **suspended** site and its data: `{ deleted: id }`. `400 network_confirm_mismatch`, `409 network_site_active` |
| `GET`    | `/certificates` | — | `{ autoIssue, edgeServes, certificates: [{ siteId, host, installed, notAfter, issuer, daysLeft, updatedAt }] }`; never a private key |
| `POST`   | `/sites/:id/certificate` | `{ currentPassword }` | Issue the site's certificate now (Let's Encrypt, HTTP-01): `{ certificate }`. `409 network_acme_unconfigured` / `network_acme_busy`, `502 network_acme_failed` |
| `PUT`    | `/sites/:id/certificate` | `{ certPem, keyPem, currentPassword }` | Install a certificate of your own: `{ certificate }`. `400 network_invalid_certificate` |
| `GET`    | `/quotas` | — | `{ defaultQuota, sites: [{ id, quota, effectiveQuota, used }] }`, in bytes |
| `PUT`    | `/quotas/default`, `/sites/:id/quota` | `{ bytes, currentPassword }` | Set the media quota new sites get, or one site's. `400 network_invalid_quota` |
| `GET`    | `/admins` | — | `{ administrators }`: the main site's administrators and which of them run the network |
| `POST`   | `/admins` | `{ userId, currentPassword }` | Make a main-site administrator a network administrator. `400 network_admin_not_administrator` |
| `DELETE` | `/admins/:id` | `{ currentPassword }` | Take it away. `404 network_admin_not_found`, `409 network_last_admin` |
| `GET`    | `/audit` | — (`?limit=` 1–500, default 100) | `{ entries }`, newest first — the network's own log (sites created, suspended, resumed; network administrators) |
| `GET`    | `/plugins` | — | `{ plugins: [{ slug, name, version, requestedPermissions, ceiling }] }`; `ceiling: null` = not offered to the sites |
| `PUT`    | `/plugins/:slug/ceiling` | `{ tokens: string[], currentPassword }` | Offer the plugin to the sites, at most these grant tokens (`"scope:access"` or `"network"`): `{ slug, ceiling }`. Restarts its workers on the other sites. `400 network_invalid_ceiling` / `plugin_invalid_slug`, `404 plugin_not_found` |
| `DELETE` | `/plugins/:slug/ceiling` | `{ currentPassword }` | Stop offering it: `{ slug, withdrawn, deactivatedOn }`; it is deactivated on every other site (their grants are kept) |

**Network administrators above the main site's administrators.** With multisite on, the network-wide actions on the main site take a network administrator, not just an administrator of the main site: plugin upload / update / delete / pack / sample / theme install / port and private-egress changes and the package download (activation, deactivation, grants, egress allowlist and reload stay the site's), theme file writes (upload, update, create, edit, delete, default), and the whole of `/marketplace`, `/backups`, `/db-migration`, `/site-address`, `/system/certs` and `/hooks`; a change to `redis_cache_enabled` (settings or a site import) is refused with `403 rest_network_only`. The others answer `403 rest_forbidden_network`. A listed network administrator's account — password, email, role, two-factor reset, AI agent connections, deletion, and its rewrite by a site import with `updateExisting` (skipped) — is changed only by a network administrator or the account itself (`403 rest_forbidden_network`). Deleting a main-site account removes it from the network administrators, and each network administrator row is bound to the account's login: at boot and after a backup restore it follows that login, and is dropped when the account is gone. A single site behaves exactly as before.

### 6.26 Media storage 🪣
Base path `/api/v1/media-storage` (`backend/src/routes/media-storage.ts`; core `core/media-storage.ts`, `core/media-storage-migrate.ts`). Operator guide: [media-storage.md](media-storage.md). Every route is `authenticate` + `isAdmin`. The secret access key and session token are **write-only** (answered as `…Set` flags and a last-four hint). An unsupported field value answers `400 rest_invalid_param` with `data.params`.

| Method | Endpoint | Body | Description |
| :----- | :------- | :--- | :---------- |
| `GET`  | `/` | — | The masked `mediaStorage` block (`driver`, `bucket`, `region`, `endpoint`, `prefix`, `publicUrl`, `keepLocalCopy`, `accessKeyIdHint`, `secretAccessKeySet`, `secretAccessKeyHint`, `sessionTokenSet`, `sources`, `effective`), plus the library `state`, the `migration` progress record and `running` |
| `PUT`  | `/` | Any of `driver` (`local` \| `s3`), `bucket`, `region`, `endpoint`, `prefix`, `publicUrl`, `accessKeyId`, `secretAccessKey`, `sessionToken`, `keepLocalCopy`, `clearCredentials` | Merge over the stored block and write `wordjs-config.json`; answers the `GET` shape. An empty secret keeps the stored one; `clearCredentials: true` removes the access key id, secret and session token. `400` for `driver: s3` with an incomplete configuration; `409 rest_media_storage_in_use` when switching to `local` while media is still in the bucket or an offload / restore run is in progress; `500 rest_config_write_failed` when the config file could not be written. Audited as `media.storage.update` (no credentials) |
| `POST` | `/test` | The unsaved fields, merged over the stored ones | Write and read back a 1×1 PNG probe: `{ ok, steps: [{ step, ok, detail }], probe, publicUrl }`; the admin's browser then loads `publicUrl`. A second call with `{ probe }` (plus the same fields) deletes that probe and answers `{ ok, steps }`; only probe names this route writes are accepted |
| `POST` | `/migrate` | `{ direction: "offload" \| "restore", deleteLocal?, restart? }` | Start (or resume) moving the existing library in the background: `202` with the current state at once; poll `GET /`. `400` without a complete saved S3 configuration, `409 rest_media_storage_busy` while another run is in progress. Audited as `media.storage.migrate` |

### 6.27 Server, Redis, cluster and updates 🖧
Base path `/api/v1/system` (`routes/server-settings.ts`, `redis-settings.ts`, `cluster.ts`, `update.ts`). Administrators of the main site; on a multisite network, network administrators. Every write needs an interactive session at the main address and `currentPassword`; **+2FA** marks the ones that also take `mfaCode` from an account with two-factor on. `restart` in an answer is `supervisor`, `watch`, `service` or `manual` (restart it by hand).

| Method | Endpoint | Body | Description |
| :----- | :------- | :--- | :---------- |
| `GET`  | `/server` | — | `{ trustProxy: { value, inForce, fromEnvironment, appliesToGateway }, logLevel: { value, inForce, fromEnvironment }, restart }` |
| `PUT`  | `/server` | `{ trustProxy?, logLevel?, currentPassword }` | Save to `wordjs-config.json` and restart the backend. `trustProxy`: `null` or a list of `loopback`, `linklocal`, `uniquelocal`, addresses and subnets; `logLevel`: `error`, `warn`, `info`, `debug` or `null` |
| `GET`  | `/server/logs` | — (`?level=`, `?q=`, `?limit=` 1–1000, default 200, `?after=<seq>`) | The last lines this process logged, secrets scrubbed, oldest first: `{ entries, capacity, kept, since, lastSeq, logLevel }`. Kept in memory, emptied at restart. Interactive session only |
| `GET`  | `/redis` | — | The Redis settings and what is in force; never the password |
| `POST` | `/redis/test` | `{ host, port, db, password?, currentPassword? }` | One `PING`, 3 s at most: `{ ok, reason? }` (`refused`, `timeout`, `auth`, `notfound`, `failed`). Without `password` it uses the stored one; for another server that takes `currentPassword` (`403 rest_sudo_required`) |
| `PUT`  | `/redis` | `{ enabled, host, port, db, password?, currentPassword }` | Save and restart. An omitted `password` keeps the stored one, an empty one removes it |
| `GET`  | `/cluster` | — | Nodes, join tokens, removed nodes and TCP forwards as the gateway knows them, and `mode`. Session only |
| `POST` | `/cluster/token` | `{ role, host?, ttlMinutes?, currentPassword, mfaCode? }` | Mint a join token (`backend` or `frontend`). **+2FA** |
| `PUT`  | `/cluster/forwards` | `{ forwards: [{ port, targetPort, proxyProtocol? }], currentPassword, mfaCode? }` | Replace the mail ports the gateway forwards (at most 20). `400 cluster_invalid_forward`. **+2FA** |
| `POST` | `/cluster/tokens/revoke` | `{ currentPassword }` | Revoke every unused join token |
| `POST` | `/cluster/nodes/remove` | `{ url, currentPassword, mfaCode? }` | Remove a node: `{ removed, routes }`, `404 cluster_node_not_found`. **+2FA** |
| `GET`  | `/update` | — | The running version, the releases available, whether this install can update itself, and the progress of an update. Session only |
| `POST` | `/update/check` | — | Read the releases again and answer the same |
| `POST` | `/update` | `{ tag, currentPassword, mfaCode? }` | `202 { to }`: update to that release in the background. **+2FA**. `400 update_invalid_tag` / `update_unknown_release`; `409` when it cannot (`update_docker`, `update_source_checkout`, `update_split_mode`, `update_not_writable`, `update_no_supervisor`, `update_not_a_release`), one is running (`update_busy`), the release is not newer (`update_not_newer`) or has no checksum (`update_unverified_release`) |

The `/cluster` writes answer `409 cluster_monolith` in the single-process monolith.

### 6.28 Account mail and email templates ✉️
Base paths `/api/v1/account-mail` (`backend/src/routes/account-mail.ts`) and `/api/v1/email-templates` (`backend/src/routes/email-templates.ts`). Administrator, interactive session. The rule on who may carry reset and verification links is in [security.md](security.md) §7.

| Method | Endpoint | Body | Description |
| :----- | :------- | :--- | :---------- |
| `GET`  | `/account-mail` | — | How account mail is routed; the SMTP password never comes back (`hasPassword`) |
| `PUT`  | `/account-mail/smtp` | Host, port, security (`tls`, `starttls`, `none`), username, password, from address and name, or `clear: true`; `currentPassword` | Configure the built-in SMTP transport. The password changes only when sent |
| `POST` | `/account-mail/test` | `{ to }` | Send a test message: `{ sent: true }` |
| `PUT`  | `/account-mail/provider` | `{ slug, allowed, currentPassword }` | Allow or stop a mail plugin carrying account mail |
| `GET`  | `/email-templates` | — | `{ templates, layout, languages, siteLanguage }` |
| `PUT`  | `/email-templates/layout` | `{ accentColor, backgroundColor, showLogo, … }` | The layout every message is sent in |
| `GET`  | `/email-templates/:id` | — | One message with its texts per language and its variables |
| `PUT`  | `/email-templates/:id/:lang` | `{ subject, body, actionLabel, currentPassword? }` | Save a language's text (`en`, `es`, `pt`). `currentPassword` for a security message |
| `POST` | `/email-templates/:id/reset` | `{ lang?, currentPassword? }` | Back to the built-in text, for one language or all |
| `POST` | `/email-templates/:id/preview` | `{ lang, …draft, layout? }` | Render the draft with sample data; saves nothing |
| `POST` | `/email-templates/:id/test` | `{ lang, …draft }` | Send it to your own address: `{ sent, queued, to }`. `409 email_no_address` when your account has none |

### 6.29 Redirects and missing pages ↪️
Old addresses that lead to new ones, and the addresses visitors asked for that do not exist (`routes/redirects.ts`, `core/redirects.ts`; screen: [Redirects](./admin-guide/redirects.md)). Every site has its own. Everything needs `manage_options` except the two public routes, and every change is audited.

| Method | Path | |
| :--- | :--- | :--- |
| `GET` | `/redirects/resolve?path=` | **Public.** `{ target, status }`, both `null` when the address is not redirected. The public site asks it before a 404. |
| `POST` | `/redirects/missing` | **Public**, 30 a minute per address. `{ path }`: the 404 page's report. Always `204`, counted or not. |
| `GET` | `/redirects` | `page`, `per_page` (max 100), `search`, `origin` (`manual`, `auto`, `import`) → `{ items, total, page, perPage }` |
| `POST` | `/redirects` | `{ source, target, status?, match? }`. `status` is `301` (default) or `302`, `match` is `exact` (default) or `prefix`. |
| `PUT` | `/redirects/:id` | Any of those, and `enabled`. A new target makes an automatic redirect a manual one. |
| `DELETE` | `/redirects/:id` | |
| `POST` | `/redirects/import` | `{ csv, dryRun? }` → `{ total, accepted, refusedCount, refused, sample }`. Up to 5000 rows. |
| `GET` | `/redirects/export` | The same CSV: `source,target,status,match` |
| `GET` | `/redirects/missing` | `page`, `per_page` → `{ items: [{ id, path, hits, firstSeen, lastSeen }], total, page, perPage }` |
| `DELETE` | `/redirects/missing`, `/redirects/missing/:id` | Empty the list, or remove one address |

- **A page always wins**: `resolve` answers `null` for an address a page serves, and `inactive: "live"` marks such a rule in the list. `inactive: "target"` marks an automatic rule whose entry is not public.
- **Refusals** are `400` with a code: `redirect_source_invalid`, `redirect_source_query`, `redirect_source_home`, `redirect_source_protected`, `redirect_source_file`, `redirect_target_invalid`, `redirect_loop`, `redirect_chain`, `redirect_status_invalid`, `redirect_match_invalid`, `redirect_limit`; a second rule for an address is `409 redirect_duplicate`. A refused CSV row carries the same codes.
- **Automatic rules** (`origin: "auto"`, `postId`) are written by `Post.update` in the transaction that changes the slug or parent. They store the entry, not its address, so `target` is always the current one.
- The public page answers `308` or `307`, cached like the page itself; a change purges the `redirects` tag.

---

## 8. Cron System ⏰

WordJS includes a robust scheduling system similar to `wp-cron`, located in `backend/src/core/cron.ts`.

### 8.1 Scheduling Events

All cron functions are **async** (they read/write the `cron` option) — always `await` them. `nextScheduled(hook, args?)` resolves to the next timestamp (ms) or `false` when nothing is scheduled.

```javascript
const { scheduleEvent, nextScheduled } = require('../../src/core/cron');
const { addAction } = require('../../src/core/hooks');

// Schedule a recurring event (guarded so it is registered only once)
if (!(await nextScheduled('my_plugin_daily_task'))) {
    await scheduleEvent(Date.now(), 'daily', 'my_plugin_daily_task');
}

// Hook into it
addAction('my_plugin_daily_task', () => {
    console.log("Running daily maintenance...");
});
```

The same functions are also exposed to core code as `global.wordjs.scheduleEvent`, `scheduleSingleEvent`, `unscheduleEvent` and `nextScheduled` (`backend/src/index.ts`). Inside a **sandboxed** plugin the only cron bridge is `await wordjs.cron.schedule(timestamp, recurrence, hook, args)` (`backend/src/core/plugin-worker.js`) — there is no `nextScheduled` counterpart, so guard against duplicate scheduling yourself (e.g. with a plugin option).

### 8.2 Available Intervals
*   `hourly`
*   `twicedaily`
*   `daily`
*   `weekly`

---

## 10. Shortcodes 🧩

Shortcodes allow users to inject dynamic content into posts/pages using `[tag]` syntax. Handled by `backend/src/core/shortcodes.ts`.

### 10.1 Registering a Shortcode
```javascript
const { addShortcode } = require('../../src/core/shortcodes');

addShortcode('youtube', (attrs, content) => {
    const id = attrs.id || '';
    return `<iframe src="https://www.youtube.com/embed/${id}"></iframe>`;
});
```
Usage in Editor: `[youtube id="dQw4w9WgXcQ"]`

Matching is a single linear pass over the content (it runs on every post serialization, for the content
and the excerpt), and at most `MAX_SHORTCODES_PER_DOCUMENT` (2000) shortcodes are expanded or stripped
per document; any beyond that are left as written. Inner content cannot contain `[`, so shortcodes do not
nest: in `[a][b]x[/b][/a]`, `[a]` renders with empty content.

---

## 11. Custom Backups & System State 📦

WordJS features a **Backup** engine located in `backend/src/core/backup.ts`. Unlike traditional CMS backups that only save the database, WordJS bundles your content and extensions alongside the database. It deliberately does **not** back up code or config: overwriting `src/`, `package.json`, `.env`, or `wordjs-config.json` from a restored (and potentially crafted) zip would be an RCE / JWT-secret-swap primitive, so restore refuses to extract them.

### 11.1 What is included?
The backup zip file contains an **allowlist of three content roots** plus the database — not the whole backend tree.
*   **Content:** `uploads/` (images, videos).
*   **Extensions:** `plugins/`, `themes/`.
*   **Database (logical):** A logical dump (`wordjs-content.json`) is generated and added to ensure data integrity across versions.
*   **Database (physical):** For SQLite drivers, a consistent physical snapshot of the live `.db` is also added (as `database/wordjs.db`); for Postgres and MySQL a `pg_dump` / `mysqldump` is added under `database/` when the host has the tool, and otherwise WordJS's own portable dump of every table (`database/portable.jsonl`, `core/portable-dump.ts`) — so backups work, from the panel and on schedule, without the client tools installed. A backup that cannot capture the database still fails rather than ship an incomplete archive, and `POST /backups` answers `500 backup_failed` with the reason. Either covers the tables the logical export does not (analytics, notifications, plugin tables, `schema_migrations`).

**Not included:**
*   **Code & config:** `src/`, `server.js`, `package.json`, `.env`, `wordjs-config.json` — intentionally excluded (see above). `languages/` is also not backed up.
*   `node_modules/`: Re-generated via `npm install`.
*   `backups/`: Preventing recursive loops.
*   `logs/`, `os-tmp/`, `.git/`.

### 11.2 Key Functions
*   `createBackup()`: Zips the three content roots (`uploads/`, `plugins/`, `themes/`), adds the logical dump and a physical `.db` snapshot, and generates a timestamped ZIP.
*   `restoreBackup(filename)`:
    1.  **Files:** Extracts **only** entries under the `uploads/`, `plugins/`, and `themes/` allowlist (each path-contained against traversal, all proved before the first write); any `src/`, config, or other entry is skipped, never overwriting code or config.
    2.  **Database:** Restores the physical snapshot when the archive carries one (the SQLite file, the `pg_dump` / `mysqldump`, or the portable dump — every table's rows put back in one transaction, all or nothing, on the engine it was made on). Otherwise it wipes the content tables and rebuilds them with `importSite()`, accounts included (`importUsers` + `updateExisting`).
    Either way the site's accounts and roles become the snapshot's (the physical path also brings back their passwords, two-factor enrolments and API tokens, the plugin grants and the registration settings; the logical one wipes the options and imports the snapshot's settings), which is why `POST /backups/:filename/restore` takes the caller's password (`currentPassword`, plus `mfaCode` with two-factor authentication; `403 rest_sudo_required` asks for it) and is for an interactive administrator only: an API token gets `403 rest_token_management_forbidden` and a session started at an address other than the main one `403 rest_account_bound_session`.
*   `listBackups()`: Returns available backup files from `backend/backups/` (newest first).
*   `deleteBackup(filename)`: safely removes a backup file.
*   `pruneBackups(keep?)`: **Retention pruning.** Keeps only the newest `keep` backups and deletes the rest. `createBackup()` calls it automatically after every backup so scheduled/auto backups don't fill the disk unbounded. When `keep` is omitted it is read from the `backup_retention` option (**default 7**); set `backup_retention` to `0` (or any value ≤ 0) to disable pruning and keep all backups.

> **Retention:** Backups live **on-host** in `backend/backups/`; when an `s3` block (or the `WORDJS_S3_*` variables) is configured, each new archive is also uploaded off-host (`backend/src/core/s3-offload.ts`), and a failed upload keeps the local copy. The only automatic cleanup is the retention prune above.

### 11.3 Import/Expert (Logical Data Only)
Located in `backend/src/core/import-export.ts`.
*   `exportSite(options)`: Generates the JSON dump used inside full backups.
*   `exportToWXR()`: A separate exporter that returns the WordPress WXR (XML) representation.
*   `importSite(data, options)`: The engine that consumes the JSON dump to populate the DB.

---

## 12. Widgets System 🧱

The Widgets API (`backend/src/core/widgets.ts`) allows plugins to register dynamic content blocks for Sidebars and Footers.

### 12.1 Registering a Widget
```javascript
const { registerWidget } = require('../../src/core/widgets');

// Signature: registerWidget(id, name, options)
registerWidget('clock_widget', 'Analog Clock', {
    description: 'Displays the current time',
    // The instance settings form (Widgets admin screen). Types: text, textarea, html, number, checkbox.
    fields: [
        { name: 'title', label: 'Title', type: 'text', max: 200 },
        { name: 'timezone', label: 'Time zone', type: 'text', default: 'UTC' },
        { name: 'seconds', label: 'Show seconds', type: 'checkbox', default: false },
    ],
    render: (settings) => `<div class="clock">...</div>` // settings: { title, timezone, seconds }
});
```

`render(settings)` receives exactly the stored fields; `title`, when present, is printed escaped above
the widget by the sidebar. Escape everything else you interpolate.


## 13. Developing Extensions

### 13.1 Creating Endpoints
Use the `asyncHandler` wrapper to automatically catch Promise rejections.

```javascript
const express = require('express');
const { asyncHandler } = require('../../middleware/errorHandler');

router.get('/my-endpoint', asyncHandler(async (req, res) => {
    const data = await complexDbOp();
    res.json(data);
}));
```

### 13.2 Security Best Practices
*   **Sanitize:** Use `sanitize-html` for any HTML input.
*   **Validate:** Check all `req.body` params.
*   **Zip Slip:** Use the provided validation middleware for file uploads.
*   **Rate Limit:** Apply `uploadLimiter` for any file handling routes.

---

## 14. Developer Cheatsheet (Cookbook) 🧑‍🍳

Quick copy-paste snippets for common tasks.

### 14.1 How to... Add a New API Endpoint
Plugins never touch the host Express app: every plugin declares `"isolated": true` and runs in a forked worker (`backend/src/core/plugin-worker.js`), so `require('express')` / `require('../../src/core/appRegistry')` is not part of the contract. Routes are registered through the `wordjs` bridge, which the worker passes to your entry point as the argument of `exports.init(wordjs)`. The host mounts every route under `/api/v1/plugin/<your-slug>/…` — there is no way to choose another prefix — and only if the admin has granted the plugin `express:register_route` (declare it in your manifest's `permissions`); otherwise the registration is refused and logged as `denied route registration: express:register_route not granted`. Route paths may contain only static segments, `:params` and at most two `*` wildcards (max 200 chars); the HTTP verb must be one of `get|post|put|patch|delete|options|head|all`.

In your plugin's `index.js` (runs inside the sandbox):
```javascript
exports.init = (wordjs) => {
    // Public endpoint → GET /api/v1/plugin/<your-slug>/hello
    wordjs.http.route('get', '/hello', (req, res) => {
        res.json({ message: 'Hello World!' });
    });

    // Protected admin endpoint → POST /api/v1/plugin/<your-slug>/secret
    // { auth: true, admin: true } makes the HOST run the real authenticate / isAdmin
    // middleware before the request is forwarded to your handler.
    wordjs.http.route('post', '/secret', { auth: true, admin: true }, (req, res) => {
        res.json({ secret: 'Only admins see this' });
    });
};
```
The handler runs in the worker with a serialized request `{ method, path, query, params, body, user }` and replies with `res.status().json()`, `res.send()` or `res.end()`. Core code (not plugins) still adds routers in `backend/src/routes/index.ts`; there `authenticate` comes from `backend/src/middleware/auth.ts` and `isAdmin` from `backend/src/middleware/permissions.ts` (`auth.ts` does not export it).

### 14.2 How to... Save/Load Settings
Use the global Options API. Both functions are **async** — always `await` them (or chain `.then`); calling them without `await` gives you a Promise, not the value.
```javascript
const { getOption, updateOption } = require('../../src/core/options');

// Save
await updateOption('my_plugin_color', '#ff0000');

// Load (with default)
const color = await getOption('my_plugin_color', '#000000');
```
> Inside a sandboxed (isolated) plugin, use the bridge instead — it is async too:
> `await wordjs.options.set('my_plugin_color', '#ff0000')` / `const color = await wordjs.options.get('my_plugin_color', '#000000')`.
> Both paths require the `settings:read` / `settings:write` grants.

### 14.3 How to... Hook into Events
Run code when something happens (e.g., a post is saved).
```javascript
const { addAction } = require('../../src/core/hooks');

addAction('wp_insert_post', (postId, data) => {
    console.log(`Post saved: ${data.post_title}`);
    // Do custom logic here (e.g. send email)
});
```

### 14.4 How to... Fetch Data in React (Admin)
**CRITICAL:** The auth token is an **HttpOnly cookie** (`wordjs_token`) — it is **not** in `localStorage` and cannot be read from JS. Send it by passing `credentials: 'include'` so the browser attaches the cookie.

A **mutating** cookie-carrying request (`POST`/`PUT`/`PATCH`/`DELETE`) additionally needs the double-submit header, or it is refused with `403 rest_csrf_token` (§2.4): spread `csrfHeaders()` from `frontend/src/lib/csrf.ts` into its headers — the central `api()` client already does, and `applyCsrfHeader(xhr)` is the `XMLHttpRequest` twin (call it **after** `xhr.open()`).
```javascript
const getData = async () => {
    const res = await fetch('/api/v1/plugin/<your-slug>/hello', {
        credentials: 'include' // sends the HttpOnly wordjs_token cookie
    });
    const data = await res.json();
    console.log(data);
};
```
