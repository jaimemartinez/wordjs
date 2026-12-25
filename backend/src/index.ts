/**
 * WordJS - Main Application Entry Point (Reloaded)
 * A WordPress-like CMS built with Node.js
 */

import type { Request, Response, NextFunction } from 'express';

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const log = require('./core/module-logger').moduleLogger('index');

// Load environment variables
require('dotenv').config();

// Import configuration
const config = require('./config/app');

// STRUCTURED LOGGING — installed immediately after the config that decides its level, and before any
// other module in this file has had a chance to print. Backend modules log through core/module-logger;
// the bridge routes what is left on console.log/info/warn/error/debug (the allowlisted call sites and
// anything a dependency prints) through core/logger too, marked `legacy: true`, so boot output is JSON
// with a level and a timestamp from the very first line. See documentation/observability.md.
//
// NOT under `node --test`: the unit suites read node:test's own output off this stream, and turning
// every console line into JSON makes a failing assertion unreadable. NODE_ENV is not set to 'test' by
// the test scripts, so NODE_TEST_CONTEXT (which the runner sets in every test child) is the gate that
// actually fires — the NODE_ENV check is kept for a harness that does set it.
const { consoleBridge } = require('./core/logger');
if (config.nodeEnv !== 'test' && !process.env.NODE_TEST_CONTEXT) consoleBridge();
// The last lines, in memory, for Security → Server → Recent log (core/recent-logs).
require('./core/recent-logs').install();

/**
 * WHERE THIS INSTALLATION LIVES ON DISK — the anchor every relative path in this file resolves
 * against, and NOT the directory the process happens to have been started in.
 *
 * THE CLASS (round-2 re-verify of #27): a path two modules must agree on was COMPUTED TWICE, once
 * against `__dirname` and once against the cwd, so the answer depended on how the service was
 * launched. Every member bit the same way — silently:
 *   · `path.resolve(config.mtls.*)` here vs `clusterCertPaths()` in core/frontend-purge (which
 *     anchors to the installation, where core/certManager actually writes the certificates). From any
 *     cwd but `backend/`, THIS file found no certificates: the backend served plain HTTP, advertised
 *     itself as http://, and registered with the gateway over the PUBLIC port with
 *     `rejectUnauthorized: false` — while the purge transport, reading the same config key, happily
 *     did mTLS. Half the cluster identity working and half degraded to cleartext, with no message.
 *   · `path.resolve('./themes' | './plugins' | './public')` here vs core/io-guard's SERVED_ROOTS,
 *     which anchors to the installation. When they disagree the served tree is one the write guard
 *     does not recognise, so the "published ∩ plugin-writable" channel #3 closed reopens.
 * `installPath()` is the single answer, and backend/src/tests/install-root-paths.test.ts reads this
 * file and fails on any relative path resolved without it. An ABSOLUTE configured path is returned
 * untouched, exactly as before — operators who set one keep it.
 *
 * WORDJS_BACKEND_ROOT overrides the anchor for a test that stages a whole installation in a temp
 * directory; core/frontend-purge honours the same variable so the two can never diverge.
 */
const INSTALL_ROOT: string = process.env.WORDJS_BACKEND_ROOT
    ? path.resolve(String(process.env.WORDJS_BACKEND_ROOT))
    : path.resolve(__dirname, '..');
const installPath = (p: string): string => path.resolve(INSTALL_ROOT, String(p));

// When embedded in the single-process monolith (../monolith.js sets WORDJS_EMBEDDED=1), this module
// is required to obtain the configured Express app and mounted in-process — it must NOT self-listen on
// config.port nor self-register with the gateway. Split mode (run via backend/server.js → dist/index.js)
// leaves WORDJS_EMBEDDED unset, so all behavior below is byte-for-byte unchanged.
const EMBEDDED = process.env.WORDJS_EMBEDDED === '1';

// SECURITY: Initialize IO Guard before anything else
require('./core/io-guard');

// SECURITY: Install runtime module interception for fs/child_process
const { installSecureRequire } = require('./core/secure-require');
installSecureRequire();

// SECURITY: Install CrashGuard runtime blame handlers for async error tracking
const CrashGuard = require('./core/crash-guard');
CrashGuard.installRuntimeBlameHandlers();

const { initSqlJsDb, initializeDatabase, db, saveDatabase } = require('./config/database');

// Import middleware
const { notFound, errorHandler } = require('./middleware/errorHandler');

// Import routes
const routes = require('./routes');

// Import core modules
const { initDefaultOptions } = require('./core/options');
const { doAction } = require('./core/hooks');
const { setApp } = require('./core/appRegistry');

// Create Express app
const app = express();

// Register app for plugins to access
setApp(app);

const { rateLimit, MemoryStore } = require('express-rate-limit');
const { clientIpBucket, resolveTrustProxy, untrustedProxyWarning } = require('./core/client-ip');

// TRUST PROXY — from the single source of truth, NOT a hard-coded `1`. In the monolith there is no
// fronting proxy, so trusting one X-Forwarded-For hop trusted a header the CLIENT wrote: an attacker
// rotated it to mint a fresh rate-limit / lockout bucket per request. resolveTrustProxy() returns
// `false` (trust nothing → key on the TCP peer) in embedded mode, `1` behind the gateway, or the
// operator's explicit WORDJS_TRUST_PROXY / config value. See core/client-ip.ts.
app.set('trust proxy', resolveTrustProxy());

// The honest per-request key for EVERY IP-based limiter below. Keying through clientIp() rather than
// leaving express-rate-limit's default req.ip means the bucket can never diverge from the trust
// decision, even if later middleware rewrites req.ip. And it is the address's rate-limit identity
// (clientIpBucket): an IPv6 client is its /64, or rotating the low 64 bits of an address it owns would
// mint a fresh bucket per request.
const ipKey = (req: any) => clientIpBucket(req);

// REQUEST CORRELATION AND HTTP METRICS — THE FIRST MIDDLEWARE ON THE APP, ahead of helmet, CORS, the
// cookie parser and every limiter. It mints (or validates and echoes) X-Request-Id and opens the
// AsyncLocalStorage that core/logger reads, so EVERY line any later middleware produces — a helmet
// rejection, a CORS denial, a 429, a handler's own log, a 500 from the error handler — carries the id
// that ties it to the rest of that request. Mounted any later, the lines emitted before it are exactly
// the ones with no id, which is the opposite of what correlation is for.
//
// httpMetrics rides the same mount so it reads the SAME `startedAt` the access line uses: one clock per
// request, so the latency histogram and the log can never disagree. Both are pure observers — they add
// one response header and register one `finish` listener, and neither can end a response.
const { requestContext } = require('./middleware/request-context');
const siteContext = require('./core/site-context');
const { httpMetrics } = require('./core/metrics');
app.use(requestContext, httpMetrics);
// Say so, once, when a reverse proxy on this machine is in front that nothing trusts (core/client-ip.ts).
app.use(untrustedProxyWarning(log));

// Security Headers
const helmet = require('helmet');
app.use(helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }, // Allow images to be loaded by frontend
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            // The only HTML this origin serves is the Swagger UI page at `${prefix}/docs`, and every script
            // on it is a file (swagger-ui-express emits its init code as swagger-ui-init.js, not inline), so
            // no inline script is allowed. No script here is ever built from a string, so no 'unsafe-eval':
            // a theme is a token contract that ships no JavaScript, and a plugin's admin bundle is
            // executed by the FRONTEND, under the frontend's own header (frontend/src/lib/contentSecurityPolicy.ts).
            scriptSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
            imgSrc: ["'self'", "data:", "blob:", "https:", "*"], // Allow images from everywhere (CMS content)
            // Audio/video: this origin, plus the ONE origin media is offloaded to (core/media-storage),
            // read per response so a change in Settings → Media storage applies without a restart.
            mediaSrc: ["'self'", () => require('./core/media-storage').resolveMediaStorage().publicOrigin || "'self'"],
            connectSrc: ["'self'", "*"], // Allow API calls
            objectSrc: ["'none'"], // Protect against Flash/Applet injections
            upgradeInsecureRequests: [], // Auto-upgrade http to https
        },
    },
}));
app.disable('x-powered-by');

// THE HOST GATE — which of the site's addresses this request was sent to, and whether the site answers
// there at all. Mounted right after helmet and BEFORE CORS, cookies, the limiters and CSRF, so an
// address the site does not answer is refused (421 rest_host_not_allowed, no-store, no redirect and no
// hint of the real address) before anything else spends work on it or puts a header on the response.
// The algorithm and its eight steps live in core/host-policy hostGateFactory; the policy it applies is
// the one process-wide provider middleware/auth.ts owns (siteHostPolicy), so the gate, CORS, CSRF, the
// cookie rules and /setup can never read two different answers.
//
// What is NOT gated is exactly what the old migration guard never saw (static trees, ACME, probes —
// core/host-policy EXEMPT_PATHS). Unlike that guard, /api/v1/setup/* IS gated once the site is
// installed: it was the guard's blind spot, and the one route there that outlived the install
// (/migrate) was a password oracle on any host.
//
// `req.siteHost` is informational. No authorisation decision reads it; an accepted address grants
// nothing (links, cookie domains and allow-lists never come from it).
const hostPolicy: typeof import('./core/host-policy') = require('./core/host-policy');
const { siteHostPolicy } = require('./middleware/auth');

/**
 * The two conditions the gate reports, as persistent admin notices (core/admin-notices upserts by id,
 * queues until the database is reachable and never throws at its caller). The gate itself reports each
 * once per process; the notice is what an operator who never reads the boot log still meets.
 */
const SITE_ADDRESS_NOTICES: Record<string, { id: string; level: 'error' | 'warning'; title: string; message: string }> = {
    'missing-canonical': {
        id: 'site.address.missing-canonical',
        level: 'error',
        title: 'The site has no valid main address.',
        message: 'siteUrl in wordjs-config.json is missing or invalid, so every address is answered and links may point to the wrong place. Set it in Settings → Site address, or on the server with: npm run site -- canonical https://your-domain',
    },
    'proxy-collapse': {
        id: 'site.address.proxy-collapse',
        level: 'warning',
        title: 'A reverse proxy is hiding the address visitors use.',
        message: 'Requests from other machines reach WordJS with a localhost Host, so the address check cannot see which name they used. Make the proxy forward the browser\'s Host (nginx: proxy_set_header Host $host).',
    },
};
function raiseSiteAddressNotice(kind: string): void {
    const notice = SITE_ADDRESS_NOTICES[kind];
    if (!notice) return;
    try {
        require('./core/admin-notices').pushAdminNotice(notice).catch(() => { /* a lost notice must never break a request */ });
    } catch { /* same: the gate's own log line still carries the message */ }
}

app.use(hostPolicy.hostGateFactory({
    getPolicy: siteHostPolicy.get,
    // Through the module object on every call (as the install funnel below does), so a test that
    // stages an installed site by replacing configManager.isInstalled reaches the gate too.
    isInstalled: () => require('./core/configManager').isInstalled(),
    onNotice: raiseSiteAddressNotice,
    logger: require('./core/module-logger').moduleLogger('core/host-policy'),
}));
// The same provider, published for the monolith's edge check (phase 2): it must judge the address
// with the policy the backend applies, not a copy built from another read of the config.
app.hostPolicy = siteHostPolicy;

// MULTISITE: from here on every request runs as the site it was addressed to (core/site-resolver,
// documentation/multisite-design.md) — CORS, cookies, limiters, every route, every database query. A
// no-op on a single site.
app.use(require('./core/site-resolver').siteResolver({ getPolicy: siteHostPolicy.get }));
const multisiteGuards = require('./core/multisite-guards');

// CORS — zero-config by design. A request's credentialed cross-origin access is granted only when it
// is one of:
//   1) an explicitly CONFIGURED public origin (siteUrl / frontendUrl, set post-setup). gatewayUrl is
//      deliberately NOT one (REDTEAM R3): it is the address this backend's own SSR and control plane
//      dial, never a page a browser runs, and keeping it here left a retired domain with credentialed
//      CORS long after a move. Aliases are never added: every accepted address is its own origin;
//   2) SAME-ORIGIN — the monolith serves the frontend AND the API from ONE origin (incl. behind a
//      reverse proxy), so the install wizard and app calls are same-origin. Detected by matching the
//      Origin's host:port AND scheme to the address the request was sent to (core/host-policy
//      requestAuthority / trustedScheme — Host, or X-Forwarded-Host/-Proto only from a trusted hop).
//      `Host` is set by the browser to the REAL target and is a forbidden header for fetch/XHR, so
//      cross-origin JS cannot forge it: a cross-site attacker's request carries Origin=attacker but
//      Host=victim and never matches. host:port, not hostname: a page on https://example.com:8443 is
//      another origin and must not get a credentialed read of https://example.com. And the scheme
//      (REDTEAM R14): http://example.com is another origin than https://example.com — a network
//      attacker who can inject into the plain-http page must not be handed the https API's answers;
//   3) a loopback origin (localhost, 127/8, [::1]), in development only.
// Reflecting an ARBITRARY origin with credentials:true would be an account-takeover hole, so anything
// else gets no CORS headers (the browser blocks it). We omit the header instead of throwing, so a
// blocked cross-origin probe doesn't spam the logs.
const CORS_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
// X-CSRF-Token is the double-submit token the CSRF gate REQUIRES on every cookie-authenticated
// mutation (middleware/auth.ts). A custom header makes the request preflighted, and a header missing
// from Access-Control-Allow-Headers fails that preflight — so on a deployment where the admin runs on
// an allow-listed but DIFFERENT origin from the backend, omitting it here would make every mutation
// unreachable in the browser, before the gate could even see it. The listing does not weaken anything:
// only an origin that already passed the check above is ever answered with these headers.
const CORS_HEADERS = ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Install-Token', 'X-CSRF-Token', 'X-Collab-Epoch'];
app.use(cors((req: any, done: any) => {
    const base = { credentials: true, methods: CORS_METHODS, allowedHeaders: CORS_HEADERS };
    const allow = () => done(null, { ...base, origin: true });   // reflect this origin + allow credentials
    const deny = () => done(null, { ...base, origin: false });   // no ACAO → browser blocks (no throw)

    const origin: string | undefined = req.headers.origin;
    if (!origin) return allow(); // no Origin: curl / server-to-server / same-origin navigation — nothing to gate

    // (1) configured public origins — the MAIN site's: on another site of a multisite network they are a
    // different site's pages, and only that site's own origin (2) is allowed.
    if (!multisiteGuards.onSecondarySite() && [config.site.url, config.frontendUrl].filter(Boolean).indexOf(origin) !== -1) return allow();

    let originUrl: URL;
    try { originUrl = new URL(origin); } catch { return deny(); }
    // Through the one parser, so `EXAMPLE.com.` and `example.com` are the same host on both sides and an
    // unparseable authority (`null`, file://, a userinfo trick) matches nothing.
    const originAuthority = hostPolicy.parseHost(originUrl.host);
    if (!originAuthority) return deny();
    const policy = siteHostPolicy.get();

    // (2) same-origin: host:port and scheme of the address this request was actually sent to. Behind the
    // gateway (changeOrigin:true) `Host` is the internal upstream (127.0.0.1:PORT), and matching on it
    // would treat ANY `http://127.0.0.1[:port]` page as same-origin; requestHost() takes the forwarded
    // host from that trusted hop instead — the same derivation csrfProtection uses, so the two agree.
    // An absent or malformed host is undefined and matches nothing.
    const requestHost = hostPolicy.requestHost(req, policy);
    if (requestHost !== undefined
        && hostPolicy.serialize(originAuthority) === requestHost
        && originUrl.protocol === `${hostPolicy.trustedScheme(req, policy)}:`) return allow();

    // (3) development: any loopback origin, whatever its port ([::1] included — the old comparison
    // against the bare string '::1' could never match, because URL hostnames keep IPv6 brackets).
    if (policy.dev && hostPolicy.isLoopbackAuthority(originAuthority)) return allow();

    return deny();
}));

// Cookie Parser (for HttpOnly auth cookies)
const cookieParser = require('cookie-parser');
app.use(cookieParser());
// …and IMMEDIATELY the type boundary for what it produced. cookie-parser applies JSONCookies
// unconditionally, so `Cookie: wordjs_token=j:[1]` arrives as an Array and every `token.startsWith(...)`
// in the auth middlewares threw an unhandledRejection with NO response written — an anonymous, free,
// remote hang on every route with optionalAuth/authenticate. Mounted here, before ANY router, so the
// guarantee is "no router can ever see a non-string cookie" rather than "the readers we remembered
// check their type". See the long note in middleware/auth.ts:sanitizeCookies.
const { sanitizeCookies } = require('./middleware/auth');
app.use(sanitizeCookies);

// Rate Limiters
// Multi-node: when Redis is configured, back the limiters with a SHARED Redis store so the cap is
// enforced across ALL nodes (otherwise the effective global limit is N× the configured value, e.g.
// brute-force protection weakens with each replica). Falls back to the in-process MemoryStore when
// Redis isn't configured (single node).
function limiterStore(prefix: string): any {
    try {
        const cache = require('./core/cache');
        const client = cache.getClient();
        if (!client) return undefined;
        const { RedisStore } = require('rate-limit-redis');
        const store = new RedisStore({ sendCommand: (...args: any[]) => client.call(...args), prefix });
        // The store loads its scripts at construction. With Redis not reachable yet (a boot during an
        // outage) those loads reject, and nothing awaits them until the first request — an unhandled
        // rejection. The store reloads a script on its next failed use, so the first failure is noise.
        for (const p of [store.incrementScriptSha, store.getScriptSha]) {
            if (p && typeof p.catch === 'function') p.catch(() => { /* reloaded on first use */ });
        }
        return store;
    } catch (e: any) {
        log.warn({ err: e }, '[rate-limit] Redis store unavailable, using in-memory');
        return undefined;
    }
}

// (#19) The path a limiter mounted at config.api.prefix actually sees. Express strips the mount from
// req.url, so inside such a middleware `req.path` is ALREADY api-relative ('/collab/12/ops') — but a
// guard that silently depends on that is the exact fixture-vs-producer trap this repo keeps hitting.
// Derive it from originalUrl (the full path, query stripped) and fall back to req.path, so the answer
// is the same whether the predicate runs mounted, unmounted or from a test.
const apiRelativePath = (req: any): string => {
    const full = String(req.originalUrl || req.url || '').split('?')[0];
    if (full.startsWith(config.api.prefix)) return full.slice(config.api.prefix.length) || '/';
    return String(req.path || '/');
};
const isCollabPath = (req: any): boolean => /^\/collab(\/|$)/.test(apiRelativePath(req));

// The API and upload limiters' stores are held here so work a request does past its one counted hit — the
// REST sub-requests of a GraphQL query, each further file of a multipart GraphQL upload — is charged to
// the same bucket (core/limiter-charge).
const apiLimiterStore = limiterStore('rl:api:') || new MemoryStore();
const uploadLimiterStore = limiterStore('rl:upload:') || new MemoryStore();
const UPLOADS_PER_HOUR = 50; // per IP
const chargerFor = (store: any, max: number) => async (req: Request, hits: number) => {
    let total = 0;
    for (let i = 0; i < hits; i++) total = Number((await store.increment(ipKey(req))).totalHits);
    return total <= max;
};

// A read this site's own frontend makes while rendering a page (frontend lib/server-api ssrReadProof). They all
// come from one address, whoever the visitor is, so they get their own, much larger budget.
const SSR_READ_BUDGET_FACTOR = 50;
function isVerifiedSsrRead(req: Request): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const presented = req.get('x-wordjs-ssr');
    if (!presented) return false;
    const secret = require('./core/configManager').getConfig()?.revalidateSecret;
    if (!secret) return false;
    const crypto = require('crypto');
    const expected = crypto.createHmac('sha256', String(secret)).update('wordjs-ssr-read-v1').digest();
    const given = Buffer.from(String(presented), 'hex');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const apiLimiter = rateLimit({
    // Same numbers as before (1000 / 15 min); they now live in config so an operator — or the
    // performance bench, which cannot measure a route the limiter is answering for — can raise them
    // without editing this file. config/app clamps both, so a typo cannot switch the limiter off.
    windowMs: config.api.rateLimit.windowMs,
    max: (req: Request) => (isVerifiedSsrRead(req) ? config.api.rateLimit.max * SSR_READ_BUDGET_FACTOR : config.api.rateLimit.max),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => (isVerifiedSsrRead(req) ? `ssr:${ipKey(req)}` : ipKey(req)),
    store: apiLimiterStore,
    passOnStoreError: true, // if the Redis store errors (outage), ALLOW the request rather than 500 the whole API
    // (#19) COLLABORATION DOES NOT SHARE THIS BUDGET. Inline editing is DEFAULT ON and commits one
    // transaction per keystroke, so its scheduler emits ~10 POST/s to /collab/:id/ops BY DESIGN. At
    // 1000 requests / 15 min (1.11 req/s) a single author exhausted the window after ~2 minutes of
    // typing — and from then on EVERY /api/v1/* call answered 429, including PUT /posts/:id, the
    // manual Save the client advertises in every collaboration notice as the safety net. The traffic
    // the feature generates was disabling the fallback for the feature. Collab has its own in-band
    // gate (collab-rooms' rateGate, per connection) plus the dedicated per-IP backstop below.
    skip: isCollabPath,
    message: { error: 'Too many requests, please try again later.' }
});

// (#19) The per-IP backstop for /api/v1/collab, DERIVED from collab-rooms' own CONFIG rather than a
// fresh hand-written number. That matters: the one time a collaboration constant was re-typed by hand
// somewhere else (the 900 ms retry as "1000 ms"), the two drifted and the client waited on a number
// the server never used. CONFIG.MAX_OPS_PER_SEC is the sustained op rate the server COMMITS to
// accepting on one connection, and a frame may legitimately carry a single op, so that is also the
// per-connection ceiling on frame POSTs; CONFIG.MAX_CONNS_PER_USER is how many connections one person
// may hold at once. Their product over the window is the most a well-behaved client can produce — a
// coarse anti-flood net only. The BINDING rate control stays rateGate inside collab-rooms, which is
// per connection, token-bucketed, and the only place that can answer with the RATE_RETRY_MS the
// client derives its wait from.
const COLLAB_WINDOW_MS = 60 * 1000;
// The client's flush scheduler period (frontend/src/lib/verso/collab/client.ts DEFAULTS.flushMs). A
// connection emits AT MOST one POST per period no matter how fast the author types — the ops of a
// period are batched into one frame — so this, not the op rate, is what a per-REQUEST limiter must be
// dimensioned against.
const COLLAB_CLIENT_FLUSH_MS = 100;
// Explicit slack for the traffic that is not the ops flush: presence beats, coalesced resyncs,
// retries, and a couple of browser tabs. Named so a future change argues about a factor instead of
// re-deriving a magic number.
const COLLAB_SLACK = 2;
// A hard ceiling that does not move when the CONFIG constants do. The derivation is a description of
// legitimate traffic; this is the statement that no derivation may exceed it.
const COLLAB_ABSOLUTE_MAX = 5000;
let _collabMax: number | null = null;
const collabWindowMax = (): number => {
    if (_collabMax !== null) return _collabMax;
    // Lazy: core/collab-rooms pulls in the DB layer, and this module is evaluated before config/database
    // is initialized. Cached after the first request so it is not a per-request require().
    const { CONFIG } = require('./core/collab-rooms');
    // WHY NOT MAX_OPS_PER_SEC × MAX_CONNS_PER_USER. That product (50 × 10 × 60 = 30 000/min ≈ 500
    // req/s) was malformed as a per-IP request ceiling in three separate ways: it multiplies a
    // PER-CONNECTION op rate by a PER-USER connection cap and then applies the result to an IP that
    // several users share; it counts OPS, while the limiter counts REQUESTS and the client batches a
    // whole flush period into ONE request; and at 450× the global bucket it replaced, it removed the
    // only per-IP brake the audit counted on when it accepted the #20 resync amplifier as bounded
    // ("the op bucket AND the global per-IP limiter"). /collab is skipped by the global limiter, so
    // this IS that brake now.
    //
    // Dimension it against the FRAMES a well-behaved client emits instead: one POST per flush period
    // per connection, times the connections one author can legitimately hold on a post, times the
    // window, times the slack above — then clamp. 10 req/s × 3 tabs × 60 s × 2 = 3600/min, i.e. ~6×
    // the ~600/min a continuously-typing author actually produces, and ~8× tighter than the global
    // bucket per unit time instead of 450× looser.
    const framesPerSec = Math.ceil(1000 / COLLAB_CLIENT_FLUSH_MS);
    const derived = Math.ceil(framesPerSec * CONFIG.MAX_CONNS_PER_USER_POST * (COLLAB_WINDOW_MS / 1000) * COLLAB_SLACK);
    _collabMax = Math.min(derived, COLLAB_ABSOLUTE_MAX);
    return _collabMax as number;
};
const collabLimiter = rateLimit({
    windowMs: COLLAB_WINDOW_MS,
    max: (req: any) => collabWindowMax(),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipKey,
    store: limiterStore('rl:collab:'),
    passOnStoreError: true,
    message: { error: 'Too many collaboration requests, please try again later.' }
});

// (#21) POST /analytics/track is anonymous, unauthenticated and writes a PERMANENT row per call. Its
// only ceilings were generic (express.json's 10mb and the global apiLimiter's 1000/15min), which cap
// TRAFFIC, not stored bytes — roughly 40 GB/hour of undeletable rows from one IP, and in monolith mode
// a full disk takes down backend, frontend and database together. Give it the same shape every other
// anonymous public surface has (forms/submit, setup, auth): its own tight per-IP bucket, mounted on
// the exact route. The hard input bounds and the retention prune live in routes/analytics.ts and
// core/analytics-retention.ts — a limiter alone only slows an unbounded table down.
const analyticsLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 60, // one page view per second per IP, sustained — far above any real browsing session
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipKey,
    store: limiterStore('rl:analytics:'),
    passOnStoreError: true,
    message: { error: 'Too many tracking events, please try again later.' }
});

// POST /redirects/missing: the 404 page's own anonymous beacon. It writes at most one row per address, in a
// table bounded in core/redirects; this bounds the calls. One 404 every two seconds is far above any visitor.
const missingPagesLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipKey,
    store: limiterStore('rl:missing-pages:'),
    passOnStoreError: true,
    message: { error: 'Too many reports, please try again later.' }
});

const authLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 10, // Limit each IP to 10 attempts per hour on the abuse-prone unauthenticated endpoints
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipKey,
    // Sign-in/installation doors keep counting through a Redis outage (core/limiter-fallback-store).
    store: require('./core/limiter-fallback-store').withMemoryFallback(limiterStore('rl:auth:')),
    passOnStoreError: false,
    message: { error: 'Too many attempts, please try again later.' }
});

// Login/MFA per-IP backstop. Unlike authLimiter this counts ONLY FAILED attempts
// (skipSuccessfulRequests) and at a much higher cap, so several users behind one public IP who log in
// fine are NEVER throttled — fixing the "shared IP locks everyone out" complaint — while a single IP
// spraying passwords across many accounts is still bounded. The fine-grained escalating lockout is
// per-(IP+account) inside routes/auth.ts; this is only the coarse anti-spray net.
const loginIpLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: config.auth.loginIpFailPerHour,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipKey,
    // Sign-in/installation doors keep counting through a Redis outage (core/limiter-fallback-store).
    store: require('./core/limiter-fallback-store').withMemoryFallback(limiterStore('rl:loginip:')),
    passOnStoreError: false,
    skipSuccessfulRequests: true, // only failed logins count toward the cap
    message: { error: 'Too many failed login attempts from your network, please try again later.' }
});

const uploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: UPLOADS_PER_HOUR,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipKey,
    store: uploadLimiterStore,
    passOnStoreError: true,
    message: { error: 'Too many file uploads, please try again later.' }
});
require('./core/limiter-charge').registerLimiterCharge('api', chargerFor(apiLimiterStore, config.api.rateLimit.max));
require('./core/limiter-charge').registerLimiterCharge('upload', chargerFor(uploadLimiterStore, UPLOADS_PER_HOUR));

// Public form submissions (POST /forms/submit is unauthenticated and bot-attractive): a per-IP cap far
// tighter than the global apiLimiter, but generous for a human filling a contact form.
const formsSubmitLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 10, // Limit each IP to 10 form submissions per minute
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipKey,
    store: limiterStore('rl:forms:'),
    passOnStoreError: true,
    message: { error: 'Too many form submissions, please try again later.' }
});

const setupLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 min
    max: 20, // tight cap on the PUBLIC install / test-db endpoints (pre-config, unauthenticated)
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: ipKey,
    // Sign-in/installation doors keep counting through a Redis outage (core/limiter-fallback-store).
    store: require('./core/limiter-fallback-store').withMemoryFallback(limiterStore('rl:setup:')),
    passOnStoreError: false,
    message: { error: 'Too many setup attempts, please try again later.' }
});

// The MCP endpoint (routes/mcp.ts) gets its own bucket, keyed by the AGENT TOKEN (hashed — never the raw
// secret in a store key) rather than the IP: one machine commonly runs several agents, and one agent loop
// must not starve the others or the admin's own browser behind the same IP. Requests with no agent token
// fall back to the IP key (they are refused by the route anyway). It is on top of the global per-IP
// apiLimiter, and per-agent tool-call/write windows inside core/mcp-server bound a single request's fan-out.
const mcpLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 240,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => {
        // The same reader agentAuth uses, so the bucket is keyed by exactly the token that authenticates.
        const t = require('./middleware/auth').bearerToken(req);
        if (t && t.startsWith('wja_')) {
            return 'agent:' + require('crypto').createHash('sha256').update(t).digest('hex').slice(0, 32);
        }
        return ipKey(req);
    },
    store: limiterStore('rl:mcp:'),
    passOnStoreError: true,
    message: { jsonrpc: '2.0', error: { code: -32029, message: 'Too many requests from this agent, please slow down.' }, id: null }
});
// ONE PATH, ONE SPELLING — mounted before every limiter below. Each per-route limiter is a PREFIX mount
// ('/api/v1/auth/login', '/api/v1/media', …), and a prefix mount matches path SEGMENTS literally: an
// extra slash ('/api/v1//auth/login', '/api/v1/auth//login') matches none of them, yet the router that
// finally serves the request trims the empty segment away and reaches the very same handler. So every
// throttle in this section could be stepped around by doubling a slash. Collapsing runs of '/' in the
// PATH (never the query string) makes the request look the same to every mount after it; originalUrl
// follows, so code that derives a sub-path from it (pathAfterApiPrefix, apiResourceOf) agrees too.
const collapseSlashes = (u: string): string => {
    const q = u.indexOf('?');
    const p = q === -1 ? u : u.slice(0, q);
    if (p.indexOf('//') === -1) return u;
    return p.replace(/\/{2,}/g, '/') + (q === -1 ? '' : u.slice(q));
};
app.use((req: Request, _res: Response, next: NextFunction) => {
    req.url = collapseSlashes(req.url);
    req.originalUrl = collapseSlashes(req.originalUrl);
    next();
});
app.use(`${config.api.prefix}/mcp`, mcpLimiter);

// (#19) Collaboration's own budget, mounted BEFORE the global limiter — which now skips these paths
// (see apiLimiter.skip). Both halves are required: mounting a second limiter does not exempt a
// request from the first, and skipping without a replacement would leave the busiest write endpoint
// on the server with no per-IP ceiling at all.
app.use(`${config.api.prefix}/collab`, collabLimiter);

// Apply global API limiter
app.use(config.api.prefix, apiLimiter);

// Login + MFA verify use the FAILED-only per-IP backstop (loginIpLimiter) so shared-IP users who
// authenticate successfully never consume the budget; the escalating per-(IP+account) lockout in
// routes/auth.ts is the primary brute-force control.
app.use(`${config.api.prefix}/auth/login`, loginIpLimiter);
// The second-factor verify (POST /auth/mfa) is part of the unauthenticated login and must be throttled
// per-IP like /auth/login. This was once a bare `app.use()` PREFIX mount, which also swallowed the
// authenticated self-service routes (/auth/mfa/status polled on every account-page load, plus /setup,
// /enable, /disable, /backup-codes, /policy): a logged-in user enabling then disabling their own 2FA
// burned the shared 10/hr/IP budget and locked THEMSELVES out of login. The fix at the time was an
// exact-path `app.post('/auth/mfa')`.
// (#11) …but the exact-path mount left the ENROLLMENT routes completely unthrottled: '/auth/mfa'
// never matches '/auth/mfa/setup' or '/auth/mfa/enable', which are precisely the two calls that turn
// a hijacked session into a permanent account lockout (setup hands back the TOTP secret in clear, so
// the attacker's first enable code is always correct and the per-account 'mfa:' bucket — which only
// arms on WRONG codes — never fires either). Cover the whole subtree, but only for STATE-CHANGING
// methods: the read routes are GET /mfa/status (polled on every account-page load) and GET
// /mfa/policy, and swallowing those under a shared 10/hr/IP budget is the regression the exact-path
// mount was introduced to fix. loginIpLimiter also has skipSuccessfulRequests, so a user who
// legitimately enables then disables their own 2FA still consumes nothing.
const MFA_SUBTREE = `${config.api.prefix}/auth/mfa`;
app.use(MFA_SUBTREE, (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    return loginIpLimiter(req, res, next);
});
app.use(`${config.api.prefix}/auth/register`, authLimiter);
app.use(`${config.api.prefix}/auth/forgot-password`, authLimiter); // public, unauthenticated — throttle abuse
app.use(`${config.api.prefix}/auth/reset-password`, authLimiter);
app.use(`${config.api.prefix}/auth/confirm-email-change`, authLimiter); // public token-consume
app.use(`${config.api.prefix}/auth/verify-email`, authLimiter); // public token-consume — throttle abuse
app.use(`${config.api.prefix}/media`, uploadLimiter);
// A GraphQL upload (the multipart request spec, `uploadMedia`) is POST /media dispatched in process, which
// does not pass the mount above again: the same budget applies to the multipart GraphQL request itself.
app.use(`${config.api.prefix}/graphql`, (req: Request, res: Response, next: NextFunction) =>
    (req.method === 'POST' && /^multipart\/form-data/i.test(String(req.headers['content-type'] || '')) ? uploadLimiter(req, res, next) : next()));
app.use(`${config.api.prefix}/themes/upload`, uploadLimiter);
app.use(`${config.api.prefix}/plugins/upload`, uploadLimiter);
app.use(`${config.api.prefix}/plugins/:slug/update`, uploadLimiter);
app.use(`${config.api.prefix}/themes/:slug/update`, uploadLimiter);
app.use(`${config.api.prefix}/backups`, uploadLimiter); // Apply limiter to backups too
// #26: /setup/migrate used to authenticate attacker-supplied admin credentials, an oracle this strict
// authLimiter (10/hr/IP) capped. The route is now a 410 stub that evaluates no credential (routes/setup.ts);
// the mount stays for ONE release, so a client still hammering the old door keeps the old budget instead of
// silently gaining a looser one. Registered before the /setup setupLimiter, which also still applies.
app.use(`${config.api.prefix}/setup/migrate`, authLimiter);
app.use(`${config.api.prefix}/setup`, setupLimiter); // tight cap on the public install/test-db endpoints
// Exact-path mount (like /auth/mfa above) so the admin's authenticated /forms/submissions viewer never
// consumes the public submit budget.
app.post(`${config.api.prefix}/forms/submit`, formsSubmitLimiter);
// (#21) Same exact-path shape for the anonymous tracking beacon, so the admin's authenticated
// GET /analytics/stats never draws on the public write budget.
app.post(`${config.api.prefix}/analytics/track`, analyticsLimiter);
app.post(`${config.api.prefix}/redirects/missing`, missingPagesLimiter);
// POST /comments is the third anonymous public write, and until now the loosest: `optionalAuth` lets a
// guest post and the only ceiling was the global apiLimiter (1000/15min), ~100× looser than the two
// mounts above. Its limiter is BUILT AND MOUNTED on the router's own `router.post('/')` declaration
// (routes/comments.ts, THE COMMENT ABUSE POSTURE) rather than here, for two reasons stated in full
// there: an app-level mount runs before that router's optionalAuth, so the authenticated tier would
// never apply and a prefix mount would charge a moderator's POST /comments/:id/approve to the public
// budget; and a second `app.post('${prefix}/comments')` here would be a new endpoint declaration in the
// F0 REST inventory. What stays here is the part this file owns for EVERY limiter — the shared Redis
// store, without which a multi-node install enforces N× the configured cap.
require('./routes/comments').useCommentLimiterStore(limiterStore('rl:comments:'));
// Plugin activate/deactivate/reload (each spawns a sandboxed child): limiter built on the router, store here.
require('./routes/plugins').usePluginLifecycleLimiterStore(limiterStore('rl:plugin-lifecycle:'));

// SECURITY: CSRF Protection for all API routes
const { csrfProtection } = require('./middleware/auth');
app.use(config.api.prefix, csrfProtection);

// Parse JSON bodies
// Plugin webhook routes (core/plugin-webhooks) also get the body EXACTLY as received, because their
// sender signed those bytes; every other request keeps only the parsed value.
app.use(express.json({ limit: '10mb', verify: require('./core/plugin-webhooks').captureWebhookRawBody }));

// Parse URL-encoded bodies
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve static files
// Serve static files (Deny dotfiles like .git, .env)
// SECURITY: uploaded files are user-controlled, so an attacker could upload an .html/.svg and have it
// execute as a same-origin document (stored XSS) when viewed. Set X-Content-Type-Options: nosniff on
// everything, and force NON-image files to download as an opaque attachment (application/octet-stream
// + Content-Disposition: attachment) so they can never run as a document in this origin. Images keep
// their inline Content-Type so the admin/media UI can still display them.
// SECURITY (defense-in-depth on top of upload-time mime validation): the ONLY real risk when serving
// user uploads from this origin is a file that executes AS A DOCUMENT (.html/.js/.xml → stored XSS).
// Use a DENYLIST of those executable types (forced to download as an opaque attachment) and serve
// EVERYTHING ELSE inline with its correct Content-Type — images, FONTS (.ttf/.woff…), pdf, audio/video,
// json, etc. are not executable as a same-origin document, and forcing them to octet-stream/attachment
// broke legitimate rendering (logos, theme fonts). SVG is special: served as image/svg+xml so it renders
// as a logo/icon, with a sandbox CSP so a direct navigation can't run any embedded script either.
const EXECUTABLE_DOC_EXTS = new Set(['.html', '.htm', '.xhtml', '.xht', '.shtml', '.shtm', '.js', '.mjs', '.cjs', '.xml', '.svgz']);
// AVIF/WebP negotiation runs BEFORE the static handler: for browsers that accept a modern format it serves
// a cached, transcoded derivative (same URL, ~50% fewer bytes); on any error / unsupported / non-raster it
// falls through to express.static below, which serves the original exactly as before.
const { imageNegotiation } = require('./middleware/image-negotiation');
// MULTISITE: another site of the network serves /uploads from ITS OWN root (core/private-media
// publicUploadsRoot), and a miss there never falls through to the main site's tree below. With S3 media
// storage it is redirected to the bucket exactly as on the main site (the same uploadsRedirect, mounted
// at the end of this chain) — that site's uploads go to the bucket too — and only then is it a 404.
const siteUploadHandlers = new Map<string, any[]>();
const secondarySiteUploadsRedirect = require('./core/media-storage').uploadsRedirect();
app.use('/uploads', (req: Request, res: Response, next: NextFunction) => {
    if (!multisiteGuards.onSecondarySite()) return next();
    const root = require('./core/private-media').publicUploadsRoot();
    let handlers = siteUploadHandlers.get(root);
    if (!handlers) {
        handlers = [imageNegotiation(root), express.static(root, UPLOADS_STATIC_OPTIONS)];
        siteUploadHandlers.set(root, handlers);
    }
    const [negotiate, serve] = handlers;
    negotiate(req, res, (err?: any) => {
        if (err) return next(err);
        serve(req, res, (err2?: any) => {
            if (err2) return next(err2);
            secondarySiteUploadsRedirect(req, res, (err3?: any) => (err3 ? next(err3) : res.status(404).end()));
        });
    });
});
app.use('/uploads', imageNegotiation(config.uploads.dir));
// `config.uploads.dir` is OPERATOR-configured and is resolved the same way by every writer
// (routes/media.ts, models/Media.ts, core/backup.ts) and by core/io-guard's configuredUploadsRoot(),
// so this one deliberately stays on the cwd-relative resolution they share — moving only the READ
// side would publish a directory nothing writes to. Aligning the whole set is the follow-up noted in
// backend/src/tests/install-root-paths.test.ts.
const UPLOADS_STATIC_OPTIONS = {
    dotfiles: 'deny' as const,
    // Media filenames are UUID-unique (never overwritten at the same URL), so they are safe to cache
    // aggressively + immutable — a re-upload gets a new URL. Huge repeat-visit / Core-Web-Vitals win.
    maxAge: '365d',
    immutable: true,
    setHeaders: (res: Response, filePath: string) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const ext = path.extname(filePath).toLowerCase();
        // A raster image's URL may serve AVIF/WebP to capable browsers (imageNegotiation above), so a shared
        // cache must key the ORIGINAL response on Accept too — otherwise it could hand an AVIF to a browser
        // that didn't ask for it (or vice-versa).
        if (ext === '.jpg' || ext === '.jpeg' || ext === '.png') res.setHeader('Vary', 'Accept');
        if (ext === '.svg') {
            res.setHeader('Content-Type', 'image/svg+xml');
            res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
            return;
        }
        if (EXECUTABLE_DOC_EXTS.has(ext)) {
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Content-Disposition', 'attachment');
        }
    }
};
app.use('/uploads', express.static(path.resolve(config.uploads.dir), UPLOADS_STATIC_OPTIONS));
// MEDIA OFFLOAD (core/media-storage). A file this node does not hold on disk, with an s3 media store
// configured, is answered with a redirect to its public bucket/CDN URL. That is what keeps every
// reference ever written — /uploads/... in post HTML, in persisted srcsets, in theme settings — working
// on ANY node without a shared uploads directory. It runs only after express.static missed, so a local
// file (local storage, keepLocalCopy, a restore) is still served from disk exactly as before. 302, not
// 301: a restore brings the file back to /uploads, and a permanent redirect would outlive it.
app.use('/uploads', require('./core/media-storage').uploadsRedirect());
// app.use('/admin', express.static(path.resolve('./admin'))); // Removed legacy admin
// Theme/plugin assets CAN change in place on update, so cache 1h (not immutable) — the browser reuses
// them for an hour, then ETag-revalidates (cheap 304). Big win without risking stale code after an update.
// THE /themes TWIN OF #3 — NOW CLOSED, not merely declared.
//
// The previous pass forced executable documents to download and left the rest: `express.static` over
// the WHOLE theme tree. That still handed out `GET /themes/default/functions.js` — the theme's SERVER
// code, verbatim, to anyone — and, because a theme's own directory is writable by the theme, it still
// answered `GET /themes/<x>/leak.txt` for whatever a theme (or, before the io-guard change, ANY
// plugin) chose to drop there. Forcing a download prevents execution as a document; it prevents
// neither source disclosure nor exfiltration.
//
// So /themes is now the same shape as /plugins: an ALLOWLIST, declared once in core/io-guard
// (isThemeServedRelPath — stylesheets, the JSON compositions, fonts, images, media; never .js, never
// .html partials, never .md/.map/source), resolved with safe-path.resolveWithin, and READ-ONLY to the
// theme (isPathSafe denies a theme writing anything that predicate would publish). One declaration
// answers both "may this be served?" and "may the theme write it?", so the two cannot drift.
const THEMES_ROOT = installPath('themes');
const { resolveWithin, isThemeSlug } = require('./core/safe-path');
const { isThemeServedRelPath } = require('./core/io-guard');
app.use('/themes', (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let segs: string[];
    try {
        // req.path is post-mount and NOT percent-decoded; decode each segment exactly once, then let
        // resolveWithin reject anything that is not a plain segment ('..', '/', '\', 'C:', NUL, …).
        segs = req.path.split('/').filter(Boolean).map((s: string) => decodeURIComponent(s));
    } catch {
        return res.status(404).end();
    }
    if (segs.length < 2) return res.status(404).end();
    if (!isThemeSlug(segs[0])) return res.status(404).end();
    if (!isThemeServedRelPath(segs.slice(1).join('/'))) return res.status(404).end();
    const abs = resolveWithin(THEMES_ROOT, ...segs);
    if (!abs) return res.status(404).end();

    const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' };
    if (path.extname(abs).toLowerCase() === '.svg') {
        // Same treatment /uploads gives it: renders as a logo/icon, but a direct navigation can
        // never run an embedded script.
        headers['Content-Type'] = 'image/svg+xml';
        headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }
    // Theme assets change in place on update → 1h + ETag revalidation (unchanged policy). Path is
    // RELATIVE to the root for the same reason as /plugins below: with no root, `send` judges
    // dotfiles against the whole absolute path and a dot-directory in the install path 404s the site.
    res.sendFile(path.relative(THEMES_ROOT, abs), { root: THEMES_ROOT, dotfiles: 'deny', maxAge: '1h', headers }, (err: any) => {
        if (!err) return;
        if (res.headersSent) { try { res.end(); } catch { /* client gone */ } return; }
        const missing = err.status === 403 || err.status === 404
            || err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR';
        res.status(missing ? 404 : 500).end();
    });
});

const PLUGINS_ROOT = installPath('plugins');
// NO SLUG→FOLDER REWRITE HERE ANY MORE. A middleware in front of this mount used to rewrite a leading
// admin-page slug (manifest.frontend.adminPage.slug, e.g. "youtube") to the plugin's folder
// ("youtube-videos") by scanning every INSTALLED manifest, because the admin page fetched
// /plugins/<slug>/manifest.json and /plugins/<slug>/client/admin/admin.css by slug. Neither file is on
// this mount now — the page asks the authenticated GET /api/v1/plugins/:slug/admin-style{,/css}, which
// resolves the slug among ACTIVE plugins only — and nothing else addresses a plugin file by its admin
// slug: enqueued assets (core/plugin-assets) and Verso block CSS (pluginBundleLoader) use the folder.
// The rewrite was an anonymous oracle of its own: it resolved the slug of an INACTIVE plugin, and an
// installed folder answered from one existsSync while an unknown segment paid a readdir plus a parse of
// every manifest on disk. With it gone, the work below no longer depends on what is installed.
//
// SECURITY (#3): this used to be `express.static(path.resolve('./plugins'))`, i.e. the ENTIRE plugin
// tree published to the anonymous internet — source, tests, .map files, and every plugin's data/ dir
// (mail-server's attachments + bayes.json were reachable on a CLEAN INSTALL). Combined with the fact
// that a plugin may write its own directory with NO permission grant, that mount ANNULLED the whole
// network-containment model: the `network` permission, the egress allowlist's loopback/RFC1918/
// metadata blocks and the native kernel socket policy all police the SOCKET, and none can see a plugin
// writing leak.txt and an attacker fetching https://site/plugins/<slug>/leak.txt. `dotfiles:'deny'`
// only ever hid names starting with a dot.
//
// It is now an ALLOWLIST, declared once in core/io-guard (isPluginServedRelPath) so that "what is
// published" and "what the plugin may not write" are the same statement: plugins/<slug>/public/ with
// a servable extension, plus dist/component.bundle.css (the Verso block stylesheet public pages and
// the editor link). Everything else — data/, code, the manifest, the admin stylesheet, .map,
// node_modules — is a 404.
//
// …AND ONLY FOR A PLUGIN THAT IS SWITCHED ON. The allowlist says which PATHS; core/plugin-serving says
// which PLUGINS, with the same predicates the bundle routes use: public/** only while the plugin is
// ACTIVE, dist/ only while it is active AND granted browser:script (exactly the gate of
// /api/v1/plugins/:slug/bundle, whose stylesheet this is). Before, every INSTALLED plugin answered
// here, inactive or not, so probing /plugins/<slug>/… was an anonymous inventory of the install —
// including plugins deactivated precisely because they are vulnerable. A refusal is the same bare 404
// as a missing file, produced after the same work: the gate (one cached option read) runs for every
// candidate path BEFORE the filesystem is touched, so "installed but inactive" and "never installed"
// cost the same and look the same.
//
// The check is performed on the SAME value that is served. express.static re-parses and re-decodes
// req.url itself, so a gate placed in front of it validates a string the file layer may read
// differently (this repo has shipped that exact parser differential more than once). Instead the
// segments are decoded ONCE, proved with safe-path.resolveWithin, and the RESOLVED absolute path is
// what res.sendFile receives.
// (resolveWithin is required above, with the /themes twin that uses the same containment proof.)
const { isPluginServedRelPath, PLUGIN_BUNDLE_DIR, PLUGIN_SERVED_FILES } = require('./core/io-guard');
// Read through the module object at request time, so the live active list and grant store decide.
const pluginServing = require('./core/plugin-serving');
// The /uploads denylist minus JS: a plugin asset .js is admin-installed, AST-scanned code that the
// structured enqueue bridge (core/plugin-assets.ts) exists to emit as <script src>, and with nosniff
// an octet-stream would simply refuse to load. Uploads are visitor-controlled bytes, so they keep the
// stricter rule. .html is not reachable here at all — it is off the extension allowlist AND now
// unwritable (io-guard's EXECUTABLE_CODE_EXT), so this is belt-and-braces.
const PLUGIN_ATTACH_EXTS = new Set(Array.from(EXECUTABLE_DOC_EXTS).filter((e: string) => e !== '.js' && e !== '.mjs' && e !== '.cjs'));
app.use('/plugins', (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    // Multisite: each site serves the public files of the plugins active on IT (plugin-serving asks the
    // current site's active set), so no special case is needed here.
    let segs: string[];
    try {
        // req.path is post-mount and NOT percent-decoded; decode each segment exactly once, then let
        // resolveWithin reject anything that is not a plain segment ('..', '/', '\', 'C:', NUL, …).
        segs = req.path.split('/').filter(Boolean).map((s: string) => decodeURIComponent(s));
    } catch {
        return res.status(404).end(); // malformed percent-escape → not a path we could have published
    }
    if (segs.length < 2) return res.status(404).end();
    const folder = segs[0];
    if (!/^[a-zA-Z0-9_-]+$/.test(folder)) return res.status(404).end();
    const rel = segs.slice(1).join('/');
    if (!isPluginServedRelPath(rel)) return res.status(404).end();
    const abs = resolveWithin(PLUGINS_ROOT, ...segs);
    if (!abs) return res.status(404).end();

    // dist/ and any public/ JavaScript run in a browser: the bundle's gate (browser:script). The rest
    // of public/**: active only. One rule, stated in core/plugin-serving pluginPathServable.
    const isBundleOutput = segs[1] === PLUGIN_BUNDLE_DIR;
    const servable: Promise<boolean> = pluginServing.pluginPathServable(folder, rel, PLUGIN_BUNDLE_DIR);
    servable.then((ok: boolean) => {
        if (!ok) return res.status(404).end();

        const ext = path.extname(abs).toLowerCase();
        const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' };
        if (PLUGIN_ATTACH_EXTS.has(ext)) {
            headers['Content-Type'] = 'application/octet-stream';
            headers['Content-Disposition'] = 'attachment';
        }
        // CACHING.
        //  · The fixed, host-known files (io-guard PLUGIN_SERVED_FILES — today dist/component.bundle.css)
        //    and the rest of dist/: `no-cache` + the ETag `send` computes. Their URLs carry no version,
        //    and the block stylesheet is generated from the same UI sources as the bundle it styles,
        //    which is already `no-cache`: an hour of a cached stylesheet next to a fresh bundle is a
        //    screen without its new classes after every plugin update. It is also the policy of the
        //    bundle routes the file belongs to, so a deactivation or a browser:script revoke is seen at
        //    the next load (a cheap 304 while nothing changed).
        //  · public/**: 1h + ETag revalidation, as before — these are linked from every public page. A
        //    deactivated plugin's tags leave the page at once (core/plugin-assets emits active plugins
        //    only), so what remains is that a cache which already holds a copy may answer for it until
        //    the hour is up.
        const revalidate = isBundleOutput || PLUGIN_SERVED_FILES.indexOf(rel) !== -1;
        const cache = revalidate
            ? { cacheControl: false, headers: { ...headers, 'Cache-Control': 'no-cache' } }
            : { maxAge: '1h', headers };
        //
        // REGRESSION FIXED: this passed the ABSOLUTE path with no `root`. In that mode `send` splits the
        // WHOLE absolute path and `dotfiles: 'deny'` rejects the request if ANY component starts with a
        // dot — so on an install under `~/.wordjs`, `/opt/.apps/wordjs`, or a CI checkout beneath
        // `~/.cache/…`, every plugin asset (the component stylesheet, every public/ file) answered 404
        // deterministically. express.static never had that behaviour because it evaluates the parts
        // RELATIVE to the mount root. Giving `send` the root back restores that: dotfiles is judged on
        // the served subtree, which is the only place a dot segment could ever be attacker-influenced —
        // and `isPluginServedRelPath` already rejects every dot segment before we get here.
        res.sendFile(path.relative(PLUGINS_ROOT, abs), { root: PLUGINS_ROOT, dotfiles: 'deny', ...cache }, (err: any) => {
            if (!err) return;
            if (res.headersSent) { try { res.end(); } catch { /* client gone */ } return; }
            const missing = err.status === 403 || err.status === 404
                || err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR';
            res.status(missing ? 404 : 500).end();
        });
    }, () => {
        // The predicates fail closed on their own (an unreadable active list reads as "nothing is
        // active"); anything that still throws is a refusal too, never a file.
        if (!res.headersSent) res.status(404).end();
    });
});
// Serve .well-known (ACME support) - Allow dotfiles. NEVER cache challenge tokens (short-lived, per-order).
app.use('/.well-known', express.static(installPath('public/.well-known'), { dotfiles: 'allow' }));
// Multisite: an HTTP-01 answer written on ANOTHER node (core/site-certs keeps them in the shared network
// store), for the CA request the edge sent here. Reached only after the local file missed.
app.get('/.well-known/acme-challenge/:token', (req: Request, res: Response, next: NextFunction) => {
    if (!siteContext.multisiteEnabled()) return next();
    require('./core/site-certs').challengeAnswer(String(req.params.token)).then((answer: string | null) => {
        if (answer === null) return next();
        res.set('Cache-Control', 'no-store');
        res.type('text/plain').send(answer);
    }, () => next());
});

// Framework assets (wordjs-ui.css etc.) change only on a WordJS update → 1d + ETag revalidation.
// DEV: force revalidation (ETag makes it a cheap 304) — wordjs-ui.css and friends change during
// development but keep the same ?v= until a release bumps ASSET_VERSION, so a 1-day freshness
// window serves day-old block styles to both the canvas iframe and the public preview.
app.use('/public', express.static(installPath('public'), {
    dotfiles: 'deny',
    maxAge: config.nodeEnv === 'development' ? 0 : '1d',
    setHeaders: config.nodeEnv === 'development'
        ? (res: Response) => res.setHeader('Cache-Control', 'no-cache')
        : undefined,
}));

// WORDJS_QUERY_STATS=1: append the DB-query count each request consumed (perf harness — the
// driver increments a global counter). Opt-in by env in ANY mode: the meaningful numbers come
// from PRODUCTION builds (dev caches lie). Approximate under concurrency; exact when benching
// one request at a time, which is how the per-endpoint budget is measured.
// The method and path are the client's: each is reduced to one inert line (core/log-safe).
const { logSafe } = require('./core/log-safe');
if (process.env.WORDJS_QUERY_STATS === '1') {
    app.use((req: Request, res: Response, next: NextFunction) => {
        const start = (globalThis as any).__wjsQueryCount || 0;
        res.on('finish', () => {
            const n = ((globalThis as any).__wjsQueryCount || 0) - start;
            log.info({ method: logSafe(req.method), path: logSafe(req.path), queries: n }, `${logSafe(req.method)} ${logSafe(req.path)} → ${n} queries`);
        });
        next();
    });
}

// Request logging in development
if (config.nodeEnv === 'development' && process.env.WORDJS_QUERY_STATS !== '1') {
    app.use((req: Request, res: Response, next: NextFunction) => {
        log.debug({ method: logSafe(req.method), path: logSafe(req.path) }, `${logSafe(req.method)} ${logSafe(req.path)}`);
        next();
    });
}

// Health check endpoint. Public and outside the API limiter, so it answers from a cached, deadline-bound
// database probe (core/readiness databaseHealth): its cost is bounded by time, not by request rate.
app.get('/health', async (req: Request, res: Response) => {
    const db = await require('./core/readiness').databaseHealth();
    res.json({
        status: db === 'ok' ? 'ok' : 'error',
        timestamp: new Date().toISOString(),
        details: config.nodeEnv === 'development' ? { db, driver: config.dbDriver } : undefined
    });
});

// Orchestrator-grade liveness/readiness probes. Registered at ROOT (above the install guard, the
// API rate limiter and CSRF, which are all scoped to config.api.prefix) so they are unauthenticated,
// CSRF-free and never 503'd by the setup guard. Set true at the end of initialize().
let appReady = false;
// Plugin isolates are forked one at a time (CrashGuard must be able to attribute a boot crash to
// ONE plugin), so with several plugins that phase dominates boot. The listener now opens BEFORE it
// in non-embedded modes, which means core routes serve while plugins are still coming up — and a
// request for a plugin route in that window must say "not yet", not "does not exist". The flag lives
// in core/plugins-ready because a fresh install (routes/setup.ts) has to release it too.
const pluginsReady = require('./core/plugins-ready');

// Liveness — the process is up and the event loop is responsive. Deliberately does NOT touch the DB.
/**
 * @swagger
 * /healthz:
 *   get:
 *     summary: Liveness probe
 *     description: Registered at the ROOT, above the install guard, the API rate limiter and CSRF, so it is unauthenticated, CSRF-free and never turned into a 503 by the setup guard. It deliberately does NOT touch the database - a liveness probe that fails while the database is slow restarts the one process that was not broken. Ask /readyz whether this instance can serve traffic.
 *     tags: [System]
 *     servers:
 *       - url: /
 *         description: Served at the server ROOT, not under the /api/v1 prefix this document's default server names.
 *     security: []
 *     responses:
 *       200:
 *         description: The process is up and the event loop is answering
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [ok]
 *                 uptime:
 *                   type: number
 *                   description: Seconds since this process started.
 *                 pid:
 *                   type: integer
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 */
app.get('/healthz', (req: Request, res: Response) => {
    res.json({ status: 'ok', uptime: process.uptime(), pid: process.pid, timestamp: new Date().toISOString() });
});

// Prometheus metrics (default Node/process metrics + app gauges). DISABLED unless a scrape token is
// configured (config.metrics.token), so metrics are never exposed publicly by default. Scrape with
// `Authorization: Bearer <token>` — HEADER ONLY. Root-level so it's CSRF-free and not rate-limited.
/**
 * @swagger
 * /metrics:
 *   get:
 *     summary: Prometheus scrape endpoint (default Node and process metrics plus app gauges)
 *     description: DISABLED unless a scrape token is configured, and the disabled answer is an empty 404 - an install that has not opted in exposes no metrics and does not advertise the endpoint either. When a token IS configured it is read from the Authorization header ONLY, as a Bearer credential, and compared in constant time; a token in the query string is not accepted, because that leaks a long-lived secret into access logs, Referer headers and browser history. Registered at the ROOT, so it is CSRF-free and not rate-limited.
 *     tags: [System]
 *     servers:
 *       - url: /
 *         description: Served at the server ROOT, not under the /api/v1 prefix this document's default server names.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The metrics exposition, in the Prometheus text format the registry declares
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 *       401:
 *         description: The Authorization header is absent or does not match the configured scrape token. Empty body.
 *       404:
 *         description: No scrape token is configured, so metrics are switched off. Empty body, and indistinguishable from a route that does not exist.
 *       500:
 *         description: The metrics registry could not be rendered. Empty body.
 */
app.get('/metrics', async (req: Request, res: Response) => {
    const token = config.metrics && config.metrics.token;
    if (!token) return res.status(404).end();
    // Header-only: a `?token=` query string leaks the long-lived secret into access logs / Referer /
    // browser history — matches the gateway's header-only management-secret policy. Prometheus supports
    // header-based auth natively (authorization / bearer_token_file), so no scrape config needs the query.
    const provided = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(String(provided)); const b = Buffer.from(String(token));
    if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) return res.status(401).end();
    try {
        const { metricsText, contentType } = require('./core/metrics');
        res.set('Content-Type', contentType);
        res.end(await metricsText());
    } catch (e: any) {
        res.status(500).end();
    }
});

// Readiness — installed, fully booted, and the database answers. Returns 503 (not 200) when not
// ready, so an orchestrator/load-balancer holds traffic until the instance can actually serve it.
/**
 * @swagger
 * /readyz:
 *   get:
 *     summary: Readiness probe
 *     description: Installed, fully booted, and the database answers. Registered at the ROOT, above the install guard, the API rate limiter and CSRF. Not-ready is a 503 rather than a 200 with a flag, so an orchestrator or load balancer holds traffic back until the instance can really serve it. The checks object is returned on every path, including the error path, so the reason is never only in the status.
 *     tags: [System]
 *     servers:
 *       - url: /
 *         description: Served at the server ROOT, not under the /api/v1 prefix this document's default server names.
 *     security: []
 *     responses:
 *       200:
 *         description: Installed, booted, and the database answered
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [ready]
 *                 checks:
 *                   type: object
 *                   properties:
 *                     installed:
 *                       type: boolean
 *                     booted:
 *                       type: boolean
 *                     db:
 *                       type: string
 *                       enum: [unknown, ok, error]
 *       503:
 *         description: Not ready. status is setup_required when the install has never been completed, starting while the instance is still booting, and not_ready when the database does not answer or the check itself threw - in which case error carries the reason.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [setup_required, starting, not_ready]
 *                 checks:
 *                   type: object
 *                   properties:
 *                     installed:
 *                       type: boolean
 *                     booted:
 *                       type: boolean
 *                     db:
 *                       type: string
 *                       enum: [unknown, ok, error]
 *                 error:
 *                   type: string
 */
// The verdict is cached ~1 s and shared by concurrent callers (core/readiness.ts): this route is
// unauthenticated and rate-limit exempt, so its cost must not scale with the request rate. A failure's
// detail is logged, never sent.
// The database check has a deadline (WORDJS_READINESS_TIMEOUT_MS, 3 s by default): a query that never
// answers is reported 503 instead of leaving /readyz pending forever.
const readinessModule = require('./core/readiness');
const readiness = readinessModule.createReadinessProbe({
    isInstalled: () => require('./core/configManager').isInstalled(),
    isBooted: () => appReady,
    isDraining: () => require('./core/graceful-shutdown').isDraining(),
    checkDatabase: (opts: { timeoutMs: number }) => require('./core/system-health').checkDatabase(opts),
    timeoutMs: readinessModule.readinessTimeoutMs(process.env),
    onError: (err: unknown) => log.warn({ err }, '/readyz: readiness check failed'),
});
app.get('/readyz', async (req: Request, res: Response) => {
    const { statusCode, body } = await readiness();
    res.status(statusCode).json(body);
});

// THE INSTALL FUNNEL — before installation, every request outside the static trees, /health and the
// wizard's own /setup endpoints answers 503 setup_required (the client's one navigation: to /install).
// It used to be half of the "installation and migration guard"; the other half, the 409
// migration_required for a host other than siteUrl, is gone: the host gate above decides which
// addresses the site answers, and nothing here reads the request's host any more.
app.use((req: Request, res: Response, next: NextFunction) => {
    if (
        req.path.startsWith('/uploads') ||
        req.path.startsWith('/themes') ||
        req.path.startsWith('/plugins') ||
        req.path === '/health' ||
        req.path === '/favicon.ico' ||
        req.path.startsWith(`${config.api.prefix}/setup`)
    ) {
        return next();
    }
    if (!require('./core/configManager').isInstalled()) {
        return res.status(503).json({
            error: 'setup_required',
            message: 'WordJS is not installed.',
            redirect: '/install'
        });
    }
    next();
});

// Admin-enforced MFA-by-role gate: blocks a past-grace, un-enrolled cookie session (of a policy-required
// role) from everything but the enrollment/session allowlist. Mounted AFTER csrf + the setup gate and
// BEFORE the routers; a no-op (one cached option read) when no role requires MFA.
// A plugin route requested while the isolates are still forking gets an honest 503 + Retry-After
// instead of a 404 that reads as "this endpoint does not exist" (and would be cached as such by a
// CDN). Scoped to /plugin/* only: every core route is fully functional at this point.
app.use(`${config.api.prefix}/plugin`, (req: Request, res: Response, next: NextFunction) => {
    // Multisite: every site's worker of a plugin mounts the same paths, and each mount answers only its own
    // site's requests (core/plugin-isolate siteGate); a plugin not active on this site has no mount that
    // answers here, so its routes fall through to the 404 below.
    if (pluginsReady.arePluginsReady()) return next();
    res.setHeader('Retry-After', '5');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({
        code: 'plugins_starting',
        message: 'Plugins are still starting. Retry in a moment.',
        data: { status: 503 },
    });
});

const { mfaComplianceGate } = require('./middleware/auth');
app.use(config.api.prefix, mfaComplianceGate);

// Anonymous public JSON gets an edge-cacheable Cache-Control (a CDN/nginx finally has something
// to hold; s-maxage is shared-cache-only so browsers are untouched). Applied at SEND time, and
// only when everything is provably public: read method, allowlisted content prefix, no resolved
// user, no credentials on the request, no Set-Cookie on the response, 2xx, and no header already
// chosen by the route. Anything authenticated or personalized never gets it.
// Not `plugins/assets`: that list is what puts a plugin's <script> on every public page, and it changes
// the moment a plugin is deactivated or loses assets:write. A shared copy would keep a revoked plugin's
// script in front of visitors where no purge reaches (the route sends `private, no-cache` itself).
const PUBLIC_CACHEABLE_RE = /^\/(settings|posts|menus|fonts|categories|tags|comments|seo)(\/|$)/;
app.use(config.api.prefix, (req: Request, res: Response, next: NextFunction) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && PUBLIC_CACHEABLE_RE.test(req.path)) {
        const origJson = res.json.bind(res);
        (res as any).json = (data: any) => {
            const credentialed = (req as any).user
                || req.headers.authorization
                || (req.headers.cookie || '').includes('wordjs_token');
            if (!credentialed
                && !res.getHeader('Set-Cookie')
                && !res.getHeader('Cache-Control')
                && res.statusCode >= 200 && res.statusCode < 300) {
                res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
            } else if (credentialed && !res.getHeader('Cache-Control')) {
                // The SAME URLs answer differently per reader (a members-only entry's full body, a draft the
                // reader may edit): a credentialed answer is never for a shared cache, and a cache that keys
                // on the URL alone must not hand it to the next anonymous visitor.
                res.setHeader('Cache-Control', 'private, no-cache');
                res.vary('Cookie');
                res.vary('Authorization');
            }
            return origJson(data);
        };
    }
    next();
});

// API routes
app.use(config.api.prefix, routes);

// API info at /api endpoint  
/**
 * @swagger
 * /api:
 *   get:
 *     summary: Product banner and pointer to the versioned API
 *     description: A root-level banner naming the product, its API version and the ABSOLUTE URL of the versioned API, so a client that only knows the site's origin can discover where the API itself lives. Unauthenticated, and outside the /api/v1 prefix.
 *     tags: [System]
 *     servers:
 *       - url: /
 *         description: Served at the server ROOT, not under the /api/v1 prefix this document's default server names.
 *     security: []
 *     responses:
 *       200:
 *         description: The product banner
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 name:
 *                   type: string
 *                 description:
 *                   type: string
 *                 version:
 *                   type: string
 *                 api:
 *                   type: string
 *                   description: The absolute base URL of the versioned REST API.
 */
app.get('/api', (req: Request, res: Response) => {
    res.json({
        name: 'WordJS',
        description: 'A WordPress-like CMS built with Node.js',
        version: config.api.version,
        api: `${config.site.url}${config.api.prefix}`
    });
});

// (No /api/internal router: its one hook, a secret-gated gateway-port update nothing ever called, was
// removed. The gateway's control plane is its own mTLS listener; a path here is answered 404.)

// NOTE: the public site is rendered by the Next.js frontend in BOTH split and monolith mode (the
// gateway/monolith only route /api,/uploads,/themes,/plugins,/.well-known,/healthz,/readyz,/metrics to
// the backend; everything else → Next.js). The legacy Handlebars catch-all renderer that used to sit
// here (routes/frontend.ts) was unreachable in both modes, then unmounted, and is now deleted: it still
// resolved a bare slug post-before-page and could not render a single entry, and dead code that keeps an
// old read rule is a twin waiting to be re-mounted (tests/route-modules-mounted.test.ts).

// Add analytics route
app.use('/api/v1/analytics', require('./routes/analytics'));

// DB administration (schema migrations) — core infrastructure, formerly the db-migration plugin.
// Mounted here in the host (it runs around the DB lifecycle at boot; can't be isolated in a worker).
require('./core/db-admin').register(app);

// Backups. Mounted with the app (it used to be mounted late in initialize(), so an app built without the
// boot had no /backups at all and its guards went untested). Multisite: every site has its own backups
// (core/backup) — the main site's stay with the network administrators (they carry the network's plugin
// and theme code); another site's are that site's administrators' and hold that site only.
app.use(`${config.api.prefix}/backups`, multisiteGuards.networkAdminOnMainSite);
app.use(`${config.api.prefix}/backups`, require('./routes/backups'));

// Note: 404 and error handlers are registered in initialize() after plugins load

/**
 * Initialize the application
 */
/**
 * Boot. Runs as the main site (site 1): every database read and write of the boot sequence is the main
 * site's. In a multisite network the other sites are prepared on their first request (core/site-resolver)
 * and by background work (core/network-sites forEachSecondarySite).
 */
async function initialize() {
    return siteContext.runWithSite(siteContext.PRIMARY_SITE_ID, () => initializeMainSite());
}

async function initializeMainSite() {
    log.info('🚀 Starting WordJS...');
    log.info(`   Environment: ${config.nodeEnv}`);

    // On-demand frontend cache purge. Registered UNCONDITIONALLY and FIRST: a fresh boot goes
    // through the uninstalled branch and then installs IN-PROCESS, so the installer's option/post
    // writes fire their hooks immediately — registering this inside the installed branch meant the
    // very first install purged nothing and the public shell served DEFAULT settings until the ISR
    // TTL (the CI split-leg red). Registration is passive; pre-install purge attempts no-op
    // (no config → no secret → nothing sent).
    require('./core/frontend-purge').initFrontendPurge();

    // Scheduled ("future") publishing: register the publish_future_post flip handler so a post whose
    // scheduled time arrives is transitioned to 'publish' by the cron event Post.create/update armed.
    // Registered unconditionally alongside the purge hook (it only reacts to cron events).
    require('./core/scheduled-publish').initScheduledPublish();

    // (#21) Analytics retention: register the prune handler for the daily cron event armed below.
    // Registered unconditionally alongside the two above (it only reacts to a cron event).
    require('./core/analytics-retention').initAnalyticsRetention();
    require('./core/record-retention').initRecordRetention();
    require('./core/link-check').initLinkCheck();

    // Check Installation Status
    const { isInstalled } = require('./core/configManager');

    // 404 + error handlers, then the LISTENER — both BEFORE plugins now, so core routes serve while
    // the isolates are still forking (they fork one at a time; CrashGuard must be able to blame ONE
    // plugin for a boot crash, so that phase cannot be parallelised). Plugin routes register later
    // and would land BEHIND these two handlers, so loadActivePlugins is followed by
    // fixMiddlewareOrder(), the same stack-reordering this codebase already uses for runtime
    // activation. Requests for a plugin route in the window hit the /plugin/* 503 guard above.
    // EMBEDDED (monolith) is unaffected: it owns the single listener and boots its own way.
    app.use(notFound);
    app.use(errorHandler);

    // Start server (skipped when embedded — the monolith owns the single listener)
    if (!EMBEDDED) {
    // ONE resolver for the cluster material, shared with the purge transport (core/frontend-purge),
    // so the listener, the /register client and the purge legs can never again disagree about where
    // this node's identity lives. It anchors relative paths to the INSTALLATION — where certManager
    // writes them — instead of to the cwd; see INSTALL_ROOT at the top of this file for the class.
    const { clusterCertPaths } = require('./core/frontend-purge');
    const { ca: caPath, key: keyPath, cert: certPath } = clusterCertPaths(config);

    const serverProtocol = (fs.existsSync(certPath) && fs.existsSync(keyPath) && fs.existsSync(caPath)) ? 'https' : 'http';
    let server;

    if (serverProtocol === 'https') {
        const https = require('https');
        const httpsOptions = {
            key: fs.readFileSync(keyPath),
            cert: fs.readFileSync(certPath),
            ca: fs.readFileSync(caPath),
            requestCert: true,
            rejectUnauthorized: true // ENFORCE mTLS: Only allow certs signed by our CA
        };
        server = https.createServer(httpsOptions, app);
        // SECURITY: mTLS proves the peer holds a CLUSTER-CA-signed cert, but rejectUnauthorized alone does
        // NOT prove it is the GATEWAY. The backend API is only ever meant to be reached THROUGH the gateway
        // (which connects with its gateway-internal client cert). Without a CN gate, a lower-trust cluster
        // member — e.g. a compromised frontend node holding CN=frontend, or a self-enrolled attacker — could
        // open a DIRECT connection to backend:PORT and bypass the entire gateway edge, forging
        // X-Forwarded-For / X-Forwarded-Host to defeat the per-IP login throttle, CSRF same-origin and the
        // host gate (all of which trust the gateway to pin those headers). Pin the peer identity to the
        // gateway, mirroring the gateway's own CN allow-lists (proxy-config createUpstreamAgent /
        // requireIdentity). Enforced at the TLS layer so a rogue peer is dropped before any HTTP is parsed.
        const ALLOWED_PEER_CNS = new Set(['gateway-internal', 'gateway']);
        server.on('secureConnection', (tlsSocket: any) => {
            let cn: any;
            try {
                const cert = tlsSocket.getPeerCertificate && tlsSocket.getPeerCertificate();
                cn = cert && cert.subject ? cert.subject.CN : undefined;
            } catch { cn = undefined; }
            if (!ALLOWED_PEER_CNS.has(String(cn))) {
                log.warn(`🛡️  mTLS: rejected direct peer CN='${cn}' — only the gateway may address the backend.`);
                try { tlsSocket.destroy(); } catch { /* already gone */ }
            }
        });
    } else {
        const http = require('http');
        server = http.createServer(app);
    }
    // A browser that cancels a request must not end the process (core/client-abort).
    require('./core/client-abort').installClientAbortGuard(server);
    // A termination signal drains this listener instead of cutting its requests (core/graceful-shutdown).
    require('./core/graceful-shutdown').trackServer(server);

    // Bind IPv4 loopback when host is a loopback NAME: Node resolves 'localhost' to ::1 (IPv6) on a
    // dual-stack box, but in split mode the backend advertises 127.0.0.1 (IPv4) to the gateway (below), so
    // binding ::1 leaves the gateway's IPv4 proxy unable to connect — every proxied route then 404s (the
    // local-split gateway bug). Explicit IPs (0.0.0.0 in separate mode, a LAN IP) pass through unchanged.
    const bindHost = (config.host === 'localhost' || config.host === '::1') ? '127.0.0.1' : config.host;
    // Outlive any fronting proxy's idle timeout (nginx default 60s; gateway keep-alive agents): with
    // Node's 5s default the server races the proxy's socket reuse and drops requests mid-flight.
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    // Multisite: the listener (and so every connection it accepts) belongs to NO site — each request is
    // given its own by core/site-resolver, and anything that loses that context fails rather than
    // landing on the main site. The listen callback below is boot work, the main site's.
    siteContext.runWithSite(null, () => server.listen(config.port, bindHost, () => siteContext.runWithSite(siteContext.PRIMARY_SITE_ID, () => {
        log.info(`✅ WordJS Backend is running via ${serverProtocol.toUpperCase()}!`);
        log.info(`✅ WordJS Backend is running via ${serverProtocol.toUpperCase()}!`);
        if (serverProtocol === 'https') {
            log.info('   🛡️  Security: mTLS (Identity Enforcement) is ACTIVE');
            log.info('   🪪  Identity: backend');
        }
        log.info({ serverProtocol }, `   🌐 URL: ${serverProtocol}://${config.host}:${config.port}`);
        log.info({ serverProtocol }, `   📡 API: ${serverProtocol}://${config.host}:${config.port}${config.api.prefix}`);

        // Register with Gateway
        // Register with Gateway with Auto-Discovery (Zero Config)
        const registerWithGateway = async () => {
            const http = require('http');
            const https = require('https');

            // Use Internal Management Port for mTLS registration
            const gatewayInternalPort = config.gatewayInternalPort || 3100;
            const gatewayPort = config.gatewayPort || 3000;

            // Certs for calling Gateway (Client mTLS).
            //
            // Re-read on EVERY attempt, not once at boot. On a fresh split install all three services
            // start before the wizard has issued any certificate; reading once left clientOpts empty for
            // the life of the process, so the retry loop kept POSTing /register in the clear to the
            // PUBLIC port (which has no such route → 404) and the backend never registered even after
            // setup wrote its identity to disk.
            let clientOpts: Record<string, any> = {};
            let announcedMtls = false;
            const refreshClientOpts = () => {
                if (!(fs.existsSync(keyPath) && fs.existsSync(certPath) && fs.existsSync(caPath))) {
                    clientOpts = {};
                    return;
                }
                if (!announcedMtls) {
                    log.info('   🛂 mTLS: Using client certificates for Gateway registration...');
                    announcedMtls = true;
                }
                clientOpts = {
                    key: fs.readFileSync(keyPath),
                    cert: fs.readFileSync(certPath),
                    ca: fs.readFileSync(caPath),
                    rejectUnauthorized: true,
                    // The hostname AND the gateway's identity: every cluster leaf carries the loopback SANs.
                    checkServerIdentity: require('./core/cert-manager').checkGatewayIdentity
                };
            };
            refreshClientOpts();

            const services = [
                {
                    name: 'backend',
                    // Advertise a routable address so a gateway on another host can reach this node.
                    // Defaults to 127.0.0.1 (single host); set advertiseHost per-node for multi-node.
                    url: `${serverProtocol}://${config.advertiseHost || '127.0.0.1'}:${config.port}`,
                    // Must mirror what this process actually mounts (see the express.static mounts above).
                    // `/public` was missing: the backend serves the block CSS framework
                    // (public/css/wordjs-ui.css — every wp-block-* rule) and the vendored Font Awesome
                    // from there, but never advertised the prefix, so behind the gateway those requests
                    // fell through to the frontend catch-all `/` and 404'd. Public pages then rendered
                    // with no block styling and no icons in every gateway-fronted deployment.
                    routes: ['/api', '/uploads', '/themes', '/plugins', '/public', '/.well-known', '/healthz', '/readyz', '/metrics']
                }
            ];

            const tryRegister = (protocolName: any, serviceData: any) => {
                return new Promise((resolve, reject) => {
                    const protocol = protocolName === 'https' ? https : http;
                    const data = JSON.stringify(serviceData);
                    const targetHost = config.gatewayHost || 'localhost';

                    // Port logic: If we have mTLS certs, we use the INTERNAL management port.
                    // Otherwise we fallback to the public gateway port.
                    const useMtls = Object.keys(clientOpts).length > 0;
                    const targetPort = useMtls ? gatewayInternalPort : gatewayPort;
                    const targetProtocol = useMtls ? https : protocol;

                    const req = targetProtocol.request({
                        hostname: targetHost,
                        port: targetPort,
                        path: '/register',
                        method: 'POST',
                        // ONE of the two shapes, never both: the literal `rejectUnauthorized: false`
                        // used to sit here ABOVE the spread, so verification was only enabled because
                        // clientOpts happens to carry `rejectUnauthorized: true` and object key order
                        // let it win. Correctness must not depend on that: reorder the two lines, or
                        // drop that key from refreshClientOpts, and this leg silently starts accepting
                        // any certificate while still looking like mTLS. Spelled out instead:
                        //  - cluster identity on disk → clientOpts (ca + key + cert + verification ON),
                        //  - none yet → the pre-enrolment bootstrap against the PUBLIC gateway port,
                        //    where there is no cluster CA to verify against and the front-door cert is
                        //    typically self-signed. That is the ONLY case verification is relaxed.
                        ...(useMtls ? clientOpts : { rejectUnauthorized: false }),
                        headers: {
                            'Content-Type': 'application/json',
                            'Content-Length': data.length,
                            'x-gateway-secret': process.env.GATEWAY_SECRET || (config.gatewaySecret) || 'secure-your-gateway-secret'
                        },
                        timeout: 2000
                    }, (res: any) => {
                        if (res.statusCode === 200) {
                            const actualProto = useMtls ? 'HTTPS (mTLS)' : protocolName.toUpperCase();
                            log.info(`✅ ${serviceData.name} Registered with Gateway via ${actualProto}`);
                            resolve(protocolName);
                        } else {
                            reject(new Error(`Status ${res.statusCode}`));
                        }
                    });

                    req.on('error', (e: any) => reject(e));
                    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
                    req.write(data);
                    req.end();
                });
            };

            // Compare the gateway's own idea of the site's address with the main address.
            //
            // It COMPARES; it no longer writes. This used to copy the gateway's siteUrl straight into
            // `siteurl`/`home`, so a second writer of the site's identity ran on every boot — and since the
            // gateway recomputes its URL from its own port and TLS switch, a restart could silently move
            // every emailed link. core/site-address noteGatewaySiteUrl decides instead: the same host going
            // http → https is applied (audited) at once, because leaving reset links on http:// after SSL
            // was switched on discloses tokens (REDTEAM R1); anything else is shown to the administrator.
            //
            // ONLY OVER AN AUTHENTICATED CHANNEL. THE CLASS: a decision taken from data a PEER
            // supplied, when a verified attribute is available — here, the peer's cluster certificate.
            // Without mTLS this request goes to the gateway's PUBLIC port with `rejectUnauthorized: false`,
            // i.e. to whoever answers on that address. The pre-enrolment bootstrap exists so a fresh install
            // can REGISTER; it is not an identity whose answer may move the site's address, so this leg
            // simply does not run until the cluster identity is on disk.
            const syncFromGateway = async () => {
                const useMtls = Object.keys(clientOpts).length > 0;
                if (!useMtls) return;
                const protocol = https;
                const targetPort = gatewayInternalPort;

                return new Promise<void>((resolve) => {
                    const req = protocol.request({
                        hostname: config.gatewayHost || 'localhost',
                        port: targetPort,
                        path: '/info',
                        method: 'GET',
                        // Same rule as /register above (twin leg, same peer, same port): verification
                        // is decided here, once, not by which key the spread happens to overwrite.
                        ...(useMtls ? clientOpts : { rejectUnauthorized: false }),
                        headers: {
                            'x-gateway-secret': process.env.GATEWAY_SECRET || (config.gatewaySecret) || 'secure-your-gateway-secret'
                        },
                        timeout: 5000
                    }, (res: any) => {
                        let body = '';
                        res.on('data', (chunk: any) => body += chunk);
                        res.on('end', async () => {
                            if (res.statusCode === 200) {
                                try {
                                    const info = JSON.parse(body);
                                    if (info.siteUrl) {
                                        // Registration can finish before the database is up; the
                                        // comparison needs the reconciled addresses, so it waits for them.
                                        const siteAddress = require('./core/site-address');
                                        await siteAddress.whenReconciled();
                                        await siteAddress.noteGatewaySiteUrl(info.siteUrl);
                                    }
                                } catch (e) {
                                    log.warn({ err: e }, '[Sync] Could not compare the gateway\'s site address');
                                }
                            }
                            resolve();
                        });
                    });
                    req.on('error', (e: any) => {
                        log.warn({ err: e }, '[Sync] Could not reach Gateway for URL sync');
                        resolve();
                    });
                    req.end();
                });
            };

            // Attempt registration with retry logic
            let waitingForIdentityReported = false;
            const registerAll = async () => {
                refreshClientOpts(); // certs may have been issued since the last attempt (see above)
                // `/register` exists only on the gateway's internal mTLS listener and requires a cluster
                // identity. Without one (a split install before the wizard has run) every attempt went to
                // the PUBLIC port, which has no such route: a 405 every few seconds and a log full of
                // "Waiting for Gateway to register backend..." until the install finished (FALLOS 109).
                // Until then the gateway reaches this backend through its pre-install bootstrap route, so
                // there is nothing to send: look for the certificates quietly and register as soon as
                // setup writes them - the same rule as the frontend (src/instrumentation.ts).
                if (Object.keys(clientOpts).length === 0) {
                    if (!waitingForIdentityReported) {
                        waitingForIdentityReported = true;
                        log.info('⏳ No cluster certificate yet - the backend registers with the gateway once setup issues one.');
                    }
                    setTimeout(registerAll, 3000);
                    return;
                }
                let preferredProto = (config.gatewaySsl && config.gatewaySsl.enabled) ? 'https' : 'http';
                let fallbackProto = preferredProto === 'https' ? 'http' : 'https';
                let allSuccess = true;

                for (const service of services) {
                    try {
                        await tryRegister(preferredProto, service);
                    } catch (e) {
                        try {
                            await tryRegister(fallbackProto, service);
                            preferredProto = fallbackProto;
                        } catch (e2) {
                            log.warn({ name: service.name }, `⏳ Waiting for Gateway to register ${service.name}...`);
                            allSuccess = false;
                        }
                    }
                }

                if (!allSuccess) {
                    // exponential backoff: quick retries while the gateway is coming up, 5s steady-state
                    _regAttempt++;
                    setTimeout(registerAll, Math.min(5000, [250, 1000, 2000][_regAttempt - 1] ?? 5000));
                } else {
                    log.info('🏁 All services successfully registered with Gateway.');
                    await syncFromGateway();
                    // Arm the gateway's address check with the addresses this backend answers (core/
                    // site-address): the push at the end of the boot reconcile may have run before the
                    // gateway listened, and a gateway on a fresh machine has no policy stored. Before
                    // install it is told not to enforce. Never fatal; a failure is logged there.
                    await require('./core/site-address').armGateway().catch(() => null);
                    // ...and keep re-sending them: nothing here notices a gateway restart, and one that
                    // comes back without its stored policy (a new container) would otherwise answer every
                    // address until THIS process restarted. The answers also carry what the gateway's
                    // edge refused, for Settings → Site address.
                    require('./core/site-address').startGatewaySync();
                }
            };

            // First attempt immediately — the fixed 1.5s pause meant "backend up, site 404" on
            // every split boot even when the gateway was already listening.
            let _regAttempt = 0;
            registerAll();
        };

        // Monolith serves everything from one process/port — there is no gateway to register with.
        // Without this guard the no-cert fallback targets gatewayPort's default (3000 = our own
        // public port), and the retry loop POSTs /register at ourselves every 5s forever.
        if (process.env.WORDJS_MODE !== 'mono') registerWithGateway();

        log.info({ apiPrefix: config.api.prefix }, `📖 API Endpoints under ${config.api.prefix}: auth/register, auth/login, posts, users, categories, tags, comments, media, settings, plugins, themes`);
        // `config.site` is {url,name,description} — it has no frontendUrl, so this printed a literal
        // "undefined/admin" on every split/separate boot. The public origin lives at the top level.
        const publicUrl = config.frontendUrl || config.siteUrl || config.site?.url;
        if (publicUrl) {
            log.info(`🎨 Admin Panel: ${publicUrl}/admin`);
            log.info(`🏠 Public Site: ${publicUrl}`);
        }
    })));
    }

    if (isInstalled()) {
        // Initialize Database
        log.info('📦 Initializing database...');
        // The driver manager automatically loads the correct driver from config
        const { init, initializeDatabase } = require('./config/database');
        await init();

        // --- Multi-node boot guard ---------------------------------------------------------------
        // Serialize the schema-migration + default-seeding section across replicas so concurrent
        // boots can't double-apply migrations or create duplicate admin/category/option rows. The
        // lease is heartbeat-renewed so a slow migration is never preempted mid-seed; if we can't get
        // the lock (another node is initializing the shared DB) we FAIL CLOSED so the supervisor
        // retries rather than seeding concurrently. No-op (always held) on SQLite (single host).
        const distLock = require('./core/dist-lock');
        await distLock.ensureLockTable();
        const bootLock = await distLock.acquireBlocking('wordjs:boot', { ttlMs: 60000, renewMs: 20000, timeoutMs: 300000 });
        if (!bootLock.held) {
            throw new Error('Boot lock not acquired (another node is initializing the shared database); restarting to retry.');
        }

        await initializeDatabase();

        // Initialize default options
        log.info('⚙️  Setting up default options...');
        await initDefaultOptions(config);

        // Zero config: turning the network on or off from the panel restarts every backend node by itself
        // (core/restart). Follow the other nodes' announcements, and a switch made while this node was down
        // (Postgres/MySQL keep it in the shared network store; core/network-setup).
        require('./core/restart').followClusterRestarts();
        try {
            await require('./core/network-setup').followStoredSwitch();
        } catch (e: any) {
            log.warn(`Multisite: could not check the network switch recorded by the other nodes (${e && e.message}).`);
        }

        // Multisite: keep site 1's record in the network store in step with its main address. The other
        // sites open on their first request. A store that cannot be read leaves only the main site
        // answered (the host policy then lists no other site), which is the fail-closed direction.
        if (siteContext.multisiteEnabled()) {
            try {
                const network = require('./core/network');
                // Postgres/MySQL: connect to the shared store and follow the other nodes' changes to it.
                await network.ready({ watch: true });
                // A site suspended, resumed or deleted on another node stops/starts/forgets it here too.
                require('./core/network-sites').followRegistryChanges();
                // The other sites' plugin and theme workers stop when the site is idle (core/site-workers).
                require('./core/site-workers').startReaper();
                // The monolith serves the sites' certificates itself (gateway/src/site-certs.js reads them
                // from disk): bring them from the shared store, where any node may have issued one.
                if (process.env.WORDJS_EMBEDDED === '1') {
                    require('./core/site-certs').syncSiteCertificatesToEdge()
                        .catch((e: any) => log.warn(`Multisite: the sites' certificates could not be installed: ${e && e.message}`));
                }
                const main = network.normalizeSiteUrl(config.siteUrl);
                if (main) await network.registerPrimarySite(main.url);
                log.info(`🌐 Multisite: ${network.listSites().length} site(s) in the network.`);
                // Every network administrator row still names an account of the main site, and the same one.
                await require('./core/network-auth').recheckNetworkAdmins();
            } catch (e: any) {
                log.error(`❌ Multisite: the network store could not be opened (${e && e.message}); only the main site is answered.`);
            }
        }

        // Initialize cache setting now that the DB and options are ready
        // (moved out of options.ts import-time to avoid a startup race).
        await require('./core/options').initCacheSetting();

        // Prime the L1 option cache with every autoload row in one query — /settings and the other
        // hot option readers then serve from memory instead of one SELECT per option per request.
        const preloaded = await require('./core/options').preloadAutoloadedOptions();
        if (preloaded) log.info(`⚡ Option cache primed: ${preloaded} autoloaded options`);

        // Multisite + S3 media storage: each site other than site 1 has its own key space in the bucket
        // (core/media-storage). Objects a site stored before that move into it, once per site, in the
        // background (core/media-storage-migrate migrateSiteKeys; a no-op once done, or with no bucket).
        if (siteContext.multisiteEnabled()) {
            require('./core/media-storage-migrate').migrateSiteKeys()
                .then((r: any) => { for (const s of r.sites) log.info(`🪣 Media storage: site ${s.siteId} keys moved (${s.copied} copied, ${s.removed} old removed, ${s.failed} failed)`); })
                .catch((e: any) => log.warn(`Media storage: the move into per-site key spaces did not finish: ${e && e.message}`));
        }

        // The site's addresses: bring wordjs-config.json (the master) and the `siteurl`/`home` mirrors
        // into agreement — the legacy upgrade, a change `npm run site` made while the server was down —
        // then keep watching the file so a change made at the server applies within seconds. Never
        // fatal: a site that cannot reconcile keeps serving exactly as before and says why.
        try {
            const siteAddress = require('./core/site-address');
            const { state } = await siteAddress.reconcileAtBoot();
            if (state !== 'ok') log.info(`🌐 Site address: ${state}`);
            siteAddress.startWatching();
        } catch (e: any) {
            log.error({ err: e }, '❌ Site address reconciliation failed');
        }

        // Load the per-plugin permission grants (Android-style, default-deny). Then a non-breaking
        // backfill: grandfather the manifest-declared permissions of plugins that are ACTIVE and have
        // no grant record, so flipping to default-deny doesn't break a running site — new activations
        // stay default-deny. Best-effort; never blocks boot. It runs at EVERY boot over the manifests on
        // disk, which is why an in-place update gives a plugin with no grant record an empty one first
        // (plugin-permissions ensureGrantRecord).
        try {
            await require('./core/plugin-permissions').loadGrants();
            await require('./core/plugin-permissions').loadEgressHosts();
            const { getActivePlugins, getAllPlugins } = require('./core/plugins');
            const active: string[] = await getActivePlugins();
            const all: any[] = await getAllPlugins();
            const entries = all
                .filter((p: any) => active.includes(p.slug))
                .map((p: any) => ({
                    slug: p.slug,
                    requested: Array.from(new Set((p.permissions || [])
                        .map((perm: any) => (perm && perm.scope) ? (perm.scope === 'network' ? 'network' : `${perm.scope}:${perm.access || 'read'}`) : null)
                        .filter(Boolean))) as string[],
                }));
            await require('./core/plugin-permissions').backfillActive(entries);
            // One-time upgrade step for the browser:script capability: plugins that were already active
            // and already shipped browser code keep their admin pages, hooks and blocks (the bundle routes
            // now serve only granted plugins). Runs once — recorded in the grant store, and at install time
            // on a site the installer created — only ever adds that one token, and never to a plugin whose
            // grants an administrator has decided. See core/plugins.ts migrateBrowserCapabilityGrants.
            await require('./core/plugins').migrateBrowserCapabilityGrants();
        } catch (e: any) {
            log.warn({ err: e }, '[PluginPermissions] load/backfill skipped');
        }

        // Initialize Analytics Table
        await require('./models/Analytics').init();




        const { initPostTypes, initTaxonomies } = require('./core/post-types');
        await initPostTypes();
        // Seed built-in taxonomies (category, post_tag) + any persisted custom ones.
        await initTaxonomies();

        // Sync roles to ensure capabilities are up to date
        const { loadRoles, syncRoles } = require('./core/roles');
        await loadRoles();
        // The installed plugin ids let the sync also cut a plugin role's capability that sits inside
        // ANOTHER installed plugin's (nested) namespace — see core/plugin-roles.ts.
        await syncRoles(config.roles, require('./core/plugins').listInstalledPluginIds());

        // Initialize Core Admin Menus
        const { initCoreMenus } = require('./core/adminMenu');
        initCoreMenus();

        // Create default admin user if no users exist
        const User = require('./models/User');
        const userCount = await User.count();

        if (userCount === 0) {
            // A site that reaches this point is already reachable (in split/separate it is published
            // through the gateway), so the bootstrap administrator must NOT have a guessable password.
            // This used to hardcode admin/admin123 and print it as a suggestion — on an enrolled cluster
            // node, which skipped the wizard, that shipped a live site with known credentials.
            // The password is random, written 0600 next to the install token, and printed once.
            const nodeCrypto = require('crypto');
            const nodeFs = require('fs');
            const nodePath = require('path');
            // base64url of 24 bytes: no shell-hostile characters, ~192 bits.
            const password = nodeCrypto.randomBytes(24).toString('base64url');

            log.info('👤 No users found — creating the bootstrap administrator...');
            await User.create({
                username: 'admin',
                email: 'admin@example.com',
                password,
                displayName: 'Administrator',
                role: 'administrator'
            });

            const dataDir = nodePath.resolve(__dirname, '../data');
            const pwFile = nodePath.join(dataDir, 'initial-admin-password');
            let stored: string;
            // Whether the 0600 file — the channel that replaces printing the password on a headless
            // deploy — actually exists. If it does not, printing is the ONLY channel left and the
            // account would otherwise be unrecoverable, so the gate below falls open.
            let pwFileWritten = false;
            try {
                if (!nodeFs.existsSync(dataDir)) nodeFs.mkdirSync(dataDir, { recursive: true });
                nodeFs.writeFileSync(pwFile, `${password}\n`, { mode: 0o600 });
                pwFileWritten = true;
                stored = `\n   (also written to ${pwFile}, mode 0600 — delete it once you have signed in)`;
            } catch (e: any) {
                // Never block boot on this: with no file, the password IS printed above (see the gate)
                // whatever stdout is, because the alternative is an administrator account nobody can
                // ever sign in to.
                stored = `\n   (could not write ${pwFile}: ${e && e.message} — copy the password from this log)`;
            }
            console.log('');
            console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
            console.log('🔑 Bootstrap administrator created — this is shown ONCE:');
            console.log('');
            console.log(`      user:     admin`);
            // Printed ONLY to a real terminal (or under WORDJS_PRINT_INSTALL_TOKEN=1, or when the 0600
            // file could not be written and printing is the last channel). This banner goes through the
            // console bridge into JSON on stdout, which operators are told to ship to a log aggregator —
            // so on every headless deploy this line put a live administrator password into a searchable
            // log store, next to the URL of the site it opens.
            const showPassword = !pwFileWritten || require('./core/install-token').shouldPrintBootstrapSecret();
            console.log(`      password: ${showPassword ? password : '(not printed — stdout is not a terminal; read the file named below)'}`);
            console.log(`${stored}`);
            console.log('');
            console.log(showPassword
                ? '   ⚠️  Sign in and change it. Anyone who can read this log can use it.'
                : '   ⚠️  Sign in and change it, then delete the file above.');
            console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
            console.log('');
        }

        // Create default category if none exist
        const Term = require('./models/Term');
        const categoryCount = await Term.count({ taxonomy: 'category' });

        if (categoryCount === 0) {
            log.info('📁 Creating default category...');
            // Await so the insert completes INSIDE the boot-lock critical section (matching the awaited
            // User.create above). On Postgres multi-node the boot lock serializes default seeding; if the
            // lease were released (line below) before this insert committed, a second node could pass its
            // own categoryCount check and create a duplicate 'Uncategorized' (no UNIQUE backstop). (DATA-03)
            await Term.create({
                name: 'Uncategorized',
                taxonomy: 'category',
                slug: 'uncategorized',
                description: 'Default category'
            });
        }

        // THEME HEALTH — VERIFY AND WARN. Boot must not write inside themes/.
        //
        // This used to be an unconditional createDefaultTheme(): the comment said "if none exist" and
        // the code checked nothing, so every restart rewrote files in a directory the user owns. Five
        // of them (partials/{header,footer}.html, templates/{index,single,archive}.html) were written
        // with a bare fs.writeFileSync, so hand edits to them did not survive a restart. Of twelve CMSs
        // surveyed, none re-creates theme files at runtime; they ship a fallback, refuse to delete it,
        // and degrade. Provisioning now happens only where a user asked for it — the install wizard and
        // POST /api/v1/themes/default. Both problems below are non-fatal by design: the site still
        // renders (the framework's own :root tokens in public/css/wordjs-ui.css are the floor), so the
        // job here is to make the degradation LOUD instead of silent.
        //
        // WARN ONLY WHERE THERE IS SOMETHING TO DO. A site may legitimately not have themes/default at
        // all — deleteTheme() permits removing it when it is neither active nor the last theme — so
        // "the default theme does not exist" is not a fault and must not be reported on every restart:
        // a warning that fires forever on a legal configuration teaches the admin to ignore the
        // console, and then the real one below goes unread too. defaultThemeNeedsAttention() keeps the
        // case no supported operation can produce (the directory is there but incomplete → corruption);
        // absent-and-active is reported by the active-theme warning instead, which names the slug.
        const { verifyDefaultTheme, defaultThemeNeedsAttention, isActiveThemeMissing, getCurrentTheme } = require('./core/themes');
        const defaultTheme = verifyDefaultTheme();
        if (defaultThemeNeedsAttention(defaultTheme)) {
            log.warn(`⚠️  The bundled default theme is missing ${defaultTheme.missing.join(', ')}: ${defaultTheme.dir}`);
            log.warn('   An incomplete theme directory is not something WordJS creates — restore it with:');
            log.warn('     POST /api/v1/themes/default   (admin — "Restore default theme")');
        }
        if (await isActiveThemeMissing()) {
            const slug = await getCurrentTheme();
            log.warn(`⚠️  The active theme "${slug}" is NOT installed — no theme.json was found for it.`);
            log.warn('   The public site is rendering with the framework default tokens only.');
            log.warn('   Activate an installed theme (POST /api/v1/themes/:slug/activate) or restore');
            log.warn('   the bundled default (POST /api/v1/themes/default).');
        }

        // Seeding done — release the boot guard (stops the heartbeat + frees the lease) so waiting
        // nodes proceed; the rest of init (plugins, cron) is per-node. On a throw before here the
        // process exits, its heartbeat timer dies with it, and the lease expires within ~ttl.
        await bootLock.release();

        // Reconcile any plugin update that was killed mid-flight (old code stashed, new code not yet
        // installed) BEFORE loading plugins — so a plugin is never loaded from a half-updated directory.
        try {
            const { recoverInterruptedPluginUpdates } = require('./routes/plugins');
            await recoverInterruptedPluginUpdates();
        } catch (e: any) {
            log.warn({ err: e }, '[boot] plugin-update recovery skipped');
        }


        // Load active plugins
        log.info('🔌 Loading plugins...');
        const { loadActivePlugins } = require('./core/plugins');
        await loadActivePlugins();
        // Plugin routes registered above sit BEHIND the 404/error handlers (which are now installed
        // before this point so the server could start listening early) — push those two back to the
        // end of the stack, exactly as runtime activation already does.
        try { require('./core/plugins').fixMiddlewareOrder(); } catch (e: any) {
            log.warn({ err: e }, '[boot] middleware reorder skipped');
        }
        pluginsReady.markPluginsReady();

        // Email-provider posture: the core cannot send mail itself; a plugin must register a host-wide
        // sender (email:provider capability). Checked HERE — after plugins load — because that is when a
        // provider would have registered. When none did, password recovery fails closed and silently, so
        // we say so once at boot (boot-time twin of the admin `email_provider_available` settings flag and
        // the active-theme / sandbox-hardening warnings). Guarded so it can never break boot.
        try {
            // Password recovery and verification use ACCOUNT mail (core/account-mail): the built-in SMTP
            // transport, or a mail provider plugin an administrator allowed by name.
            if (!(await require('./core/account-mail').accountMailReady())) {
                log.warn('⚠️  Account email cannot be sent — password-reset and verification links have no transport.');
                log.warn('   Self-service PASSWORD RECOVERY is therefore unavailable: /auth/forgot-password');
                log.warn('   fails closed and users cannot reset their own passwords.');
                log.warn('   Configure the built-in SMTP transport in Admin → Settings → Account email');
                log.warn('   (or allow a mail provider plugin there).');
            }
        } catch (e: any) {
            log.warn({ err: e }, '[boot] email-provider check skipped');
        }

        // DEV hot-reload: watch each active isolated plugin's dir and re-spawn its child process
        // on change (re-runs the AST scan). Hard no-op outside development; guarded so a watcher
        // failure can never break boot.
        try {
            const { startPluginDevWatch } = require('./core/plugin-dev-watch');
            await startPluginDevWatch();
        } catch (e: any) {
            log.warn({ err: e }, '[plugin-dev-watch] not started');
        }

        // Plugin-sandbox hardening: run the kernel-hardening probe at boot (fire-and-forget) and LOG the
        // resulting state, so the OS-backstop posture is visible even when no isolated plugin has loaded
        // yet — the probe is otherwise lazy (first isolate load). Boot-time twin of the active-theme
        // warning and of the admin-visible `sandbox_hardening_*` settings flags.
        try {
            const iso = require('./core/plugin-isolate');
            iso.probeKernelHardening().then(() => {
                // What the banner may say about plugins depends on the launch posture: REFUSED under the
                // default fail-closed policy, unconfined only when that policy is off or exempt.
                const banner = iso.sandboxBootBanner(iso.getSandboxHardeningState(), iso.isolatedLaunchPosture());
                for (const l of banner.lines) log[banner.level === 'warn' ? 'warn' : 'info'](l);
                // The privilege the backend ITSELF was started with (root, AmbientCapabilities=). Logged
                // after the probe settles, because what the warning may truthfully say about
                // plugins depends on whether the sandbox is active. No-op off Linux and when nothing is held.
                try { require('./core/host-privilege').warnHostPrivilegeAtBoot(); } catch { /* diagnostic only */ }
            }).catch(() => { /* the probe never throws; guard anyway so boot is unaffected */ });
        } catch (e: any) {
            log.warn({ err: e }, '[boot] sandbox hardening probe skipped');
        }

        // Cron, the coherence and cluster buses, the webhook dispatcher and the content outbox. One
        // module (core/runtime-services) because POST /setup/install starts the same services in a
        // process that booted in setup mode — otherwise a fresh site ran without them until a restart.
        await require('./core/runtime-services').startRuntimeServices();

        // Initialize Robust Theme Engine
        log.info('🎨 Initializing Theme Engine...');
        const themeEngine = require('./core/theme-engine');
        await themeEngine.init();

        // Republish the ACTIVE theme's manifest `layout` into active_theme_layout. switchTheme already
        // writes it when an admin activates a theme, but the option goes stale on every path that
        // changes the layout WITHOUT a switch — a theme update, an edit to theme.json, a restore. This
        // is the reconciliation for those.
        //
        // Safe to run on every boot because it is IDEMPOTENT: active_theme_layout is on the
        // frontend-purge allowlist, so a needless write would evict the public cache on each restart.
        // syncActiveThemeLayout compares in the serialized form and writes only on a real change.
        // Best-effort — a themes-dir hiccup must never stop the server from finishing its boot.
        try {
            await require('./core/themes').syncActiveThemeLayout();
        } catch (e: any) {
            log.warn({ err: e }, '⚠️  Could not reconcile the active theme layout');
        }

        // Fire init action
        await doAction('init');
    } else {
        log.info('⚠️  WordJS is NOT installed. Starting in SETUP MODE.');
        log.info('   Waiting for interactive installation via Frontend...');

        // SECURITY: mint + print the one-time install token. The pre-install setup endpoints
        // (/setup/install, /setup/test-db) require it, so a not-yet-installed instance can't be
        // taken over by whoever reaches it first. Held in memory only; a fresh token is minted on
        // each boot while the instance remains uninstalled.
        require('./core/install-token').generateInstallToken();

        // No plugins load here, so the /plugin/* guard stays shut until POST /setup/install releases it
        // (routes/setup.ts) — in this process, without a restart.
    }


    // Boot complete (DB + plugins + theme engine ready, or setup-mode). /readyz flips to ready.
    appReady = true;
    // An update applied from Admin → Updates brought this process up: it is done (core/updater). The
    // monolith's supervisor rolls back one that crashes instead (scripts/update-rollback.js).
    try { require('./core/updater').markBootCompleted(); } catch (e: any) { log.warn(`update state not recorded: ${e && e.message}`); }

    // Return the configured app so the monolith entrypoint can mount it in-process.
    return app;
}

// Handle uncaught exceptions
// An exception that escapes while the host serves a plugin's bridged call is contained by CrashGuard (it
// logs it with the plugin's name); one plugin's request must not take every site down. Everything else
// exits — as the host, so a plugin context still active on this path cannot veto the exit (FALLOS 113).
process.on('uncaughtException', (error) => {
    if (CrashGuard.pluginScopedUncaught()) return;
    // A client that walked away (core/client-abort) is not a fault of this process: keep serving.
    if (require('./core/client-abort').isClientAbort(error)) {
        log.warn({ err: error }, 'A client closed its connection mid-request (ignored)');
        return;
    }
    log.error({ err: error }, 'Uncaught Exception');
    CrashGuard.exitAsHost(1);
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
    log.error({ err: reason }, 'Unhandled Rejection');
});

// Graceful shutdown: /readyz turns 503, the listeners stop accepting and the requests in flight finish
// before the database is flushed (core/graceful-shutdown). The monolith's listeners share this process
// and are tracked by monolith.js.
require('./core/graceful-shutdown').installSignalHandlers({ flush: () => saveDatabase() });

// Start the application — only when run directly (split mode via backend/server.js). When required by
// the monolith (WORDJS_EMBEDDED=1), the entrypoint calls initialize() itself after mounting.
if (require.main === module && !EMBEDDED) initialize().catch((error) => {
    log.error({ err: error }, '❌ Failed to initialize');

    // Auto-Fallback Logic
    const fs = require('fs');
    const path = require('path');
    // The config file is configManager's declaration, not a second one: restoring a backup over a
    // DIFFERENT path than the one the process reads is a fallback that silently does nothing.
    const { CONFIG_FILE: configFile } = require('./core/configManager');
    const backupFile = configFile.replace(/\.json$/, '.backup.json');

    if (fs.existsSync(backupFile)) {
        log.warn('⚠️  Startup Failed! Attempting automatic fallback to previous configuration...');
        try {
            // Restore config
            fs.copyFileSync(backupFile, configFile);
            log.info('✅ Configuration restored from backup.');

            // Force Restart by touching this file
            const time = new Date();
            fs.utimesSync(__filename, time, time);
            log.info('🔄 Triggering server restart...');
        } catch (e) {
            log.error({ err: e }, '❌ Fallback failed');
        }
    }

    process.exit(1);
});

module.exports = app;
// Expose the async initializer so the monolith entrypoint can boot DB + plugins + theme engine
// without the self-listen/self-register block (which is guarded by EMBEDDED above).
module.exports.initialize = initialize;
// Which API paths get the shared-cache default when the route chose no Cache-Control — exported so a
// test can hold the list to what may be shared (public-surface-hardening.test.ts).
module.exports.PUBLIC_CACHEABLE_RE = PUBLIC_CACHEABLE_RE;

