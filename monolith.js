#!/usr/bin/env node
/**
 * WordJS — Single-process "monolith" entrypoint.
 *
 * Runs the backend Express app (with its in-process isolated plugins) AND the Next.js frontend AND the
 * gateway's still-needed cross-cutting concerns in ONE Node process, on ONE public port — instead of
 * the 3-service split (gateway :3000 + backend :4000 + frontend :3001). Both modes share the SAME
 * backend/wordjs-config.json, ./data DB, uploads/themes/plugins, secrets and public origin
 * (https://localhost:3000), so you can switch between them at any time:
 *
 *   monolith:  npm run dev:mono   |  npm run build:mono && npm run start:mono
 *   split:     npm run dev        |  npm start
 *
 * The two modes are mutually exclusive (both bind the public port). No data migration to switch.
 *
 * Usage: node monolith.js [dev|prod]   (default: prod)
 */

// Preflight: WordJS needs Node >= 22 (graphql 17 and the native modules declare it; Node 20 is EOL). Failing here with a clear message
// beats the cryptic EBADENGINE/native-binding crash a newcomer would otherwise hit mid-boot.
(() => {
    const maj = Number(process.versions.node.split('.')[0]);
    if (maj < 22) {
        console.error(`\n✖ WordJS requires Node.js >= 22 — you are running ${process.versions.node}.`);
        console.error('  Install Node 22 LTS or 24 LTS (https://nodejs.org) and try again.\n');
        process.exit(1);
    }
})();

const path = require('path');
const fs = require('fs');

const ROOT = __dirname;
const BACKEND = path.join(ROOT, 'backend');
const FRONTEND = path.join(ROOT, 'frontend');
const GATEWAY = path.join(ROOT, 'gateway');

const dev = (process.argv[2] || '').toLowerCase() === 'dev';

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; } };
const appConfig = readJson(path.join(BACKEND, 'wordjs-config.json'));
const gwConfig = readJson(path.join(GATEWAY, 'gateway-config.json'));

const PUBLIC_PORT = Number(process.env.PORT) || appConfig.gatewayPort || gwConfig.gatewayPort || 3000;
// Internal loopback HTTP port the frontend's SSR fetches hit (avoids self-signed TLS verification
// server-side). Reuses the backend's configured port, which is NOT bound in embedded mode.
// WORDJS_LOOPBACK_PORT: run a second monolith beside a dev one (parallel worktrees, prod
// validation on another port) without fighting over the fixed backend loopback.
const LOOPBACK_PORT = Number(process.env.WORDJS_LOOPBACK_PORT) || appConfig.port || 4000;

/**
 * Process-wide wiring the embedded backend and Next both read. Applied by the entrypoint only:
 * requiring this file for `isBackendPath` (the dispatcher-parity test does exactly that) must not
 * chdir the caller's process or pin its NODE_ENV.
 */
function applyMonolithEnvironment() {
    process.env.NODE_ENV = dev ? 'development' : 'production';
    // Tell the backend NOT to self-listen/self-register, and the frontend to use monolith wiring.
    process.env.WORDJS_EMBEDDED = '1';
    process.env.WORDJS_MODE = 'mono';
    process.env.WORDJS_MONO_ORIGIN = `http://127.0.0.1:${LOOPBACK_PORT}`;
    // Whether the OPERATOR chose the public port (PORT in the environment): Admin → Security can then only
    // show it, since the next start would pick that variable again over anything the panel saves. PORT is
    // overwritten just below with the port in force, so this is the only place that still knows.
    if (Number(process.env.PORT)) process.env.WORDJS_MONO_PORT_PINNED = '1';
    process.env.PORT = String(PUBLIC_PORT);
    // Backend resolves config/uploads/themes/plugins/data/certs relative to cwd, exactly like
    // `cd backend && npm start` does in split mode.
    process.chdir(BACKEND);
}

// Requests with these path prefixes go to the backend Express app; everything else goes to Next.
// (/healthz is answered directly in dispatch() for liveness; /readyz goes to the backend's deep check.)
// '/public' = backend static assets (wordjs-ui.css framework, shared css/js) — without it the UI
// framework stylesheet 404s in monolith mode (in split mode the gateway routes /public).
const BACKEND_PREFIXES = ['/api', '/public', '/uploads', '/themes', '/plugins', '/.well-known', '/health', '/readyz', '/metrics'];
// The /api paths the App Router owns. This used to be the literal `/api/revalidate` written out here,
// and the literal is exactly the problem: the same exception had to exist in frontend/backend-proxy-
// target.js (the split-replica dispatcher) and in the gateway's, and it existed in NEITHER, so the
// on-demand purge worked in monolith mode and silently 404'd in the other two. One list, three
// dispatchers — gateway/test/dispatcher-parity.test.js walks all three and demands one verdict.
const { isNextOwnedApiPath } = require('./frontend/backend-proxy-target.js');
// A browser that cancels a request must not end the process: every listener below is guarded.
const { installClientAbortGuard } = require('./frontend/client-abort.js');
// The configured media/CDN origin joins the page CSP's img-src/media-src at response time.
const { installMediaCsp } = require('./frontend/media-csp.js');
// A page's permanent redirect is asked for again, not remembered by the browser for good.
const { installRedirectCaching } = require('./frontend/redirect-caching.js');
const isBackendPath = (url) => {
    const u = (url || '/').split('?')[0];
    if (isNextOwnedApiPath(u)) return false;
    return BACKEND_PREFIXES.some((p) => u === p || u.startsWith(p + '/'));
};
// The edge half of the site's host policy, shared with the gateway worker so the 421 page, the
// redirect-alias 308 and the refused WebSocket cannot differ between deployment shapes. Built-ins only
// (plus the gateway's byte-identical host-policy.js), so requiring this file still boots nothing.
const hostEdge = require('./gateway/src/host-edge.js');
const hostPolicy = require('./gateway/src/host-policy.js');
// The gateway's reading of the `ssl` switch, so Admin → Security means the same thing in both modes.
const tlsMode = require('./gateway/src/tls-mode.js');

// Skip compression for SSE streams (parity with the gateway's shouldCompress). `compression` is
// required inside main() (see applyMonolithEnvironment), so it is passed in rather than closed over.
const shouldCompress = (compression) => (req, res) => {
    if (res.getHeader('Content-Type') === 'text/event-stream') return false;
    return compression.filter(req, res);
};

// Present the SAME public certificate the gateway uses, so switching modes is seamless for the browser.
// async because selfsigned.generate() returns a Promise in v5+ (see the awaited call below).
async function resolveSSL() {
    if (process.env.WORDJS_HTTP === '1') return null;
    try {
        const ssl = gwConfig.ssl;
        // The switch Admin → Security writes (QA M2-15). Switched off explicitly (`false` or
        // `{ enabled: false }`), the monolith serves HTTP even with a certificate on disk — the gateway
        // reads it the same way (gateway/src/tls-mode.js). A config that never set it keeps the old
        // reading: a stored or auto-generated pair is served.
        if (ssl !== undefined && !tlsMode.sslSwitchedOn(ssl)) return null;
        if (ssl && ssl.key && ssl.cert) {
            const keyPath = path.resolve(GATEWAY, ssl.key);
            const certPath = path.resolve(GATEWAY, ssl.cert);
            if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
                return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
            }
        }
        // Auto self-signed, shared with the gateway at gateway/ssl-auto.*
        const autoKey = path.join(GATEWAY, 'ssl-auto.key');
        const autoCert = path.join(GATEWAY, 'ssl-auto.crt');
        if (fs.existsSync(autoKey) && fs.existsSync(autoCert)) {
            return { key: fs.readFileSync(autoKey), cert: fs.readFileSync(autoCert) };
        }
        if (ssl === true || (ssl && ssl.enabled) || gwConfig.sslAuto) {
            const selfsigned = require('selfsigned');
            // Put localhost + every non-internal LAN IP in the cert SANs, so the dev server (and its
            // subresources — fonts/images loaded by the page or the Puck preview iframe) validate when
            // browsed via https://<lan-ip>:3000, not only https://localhost. A CN=localhost-only cert
            // fails for the LAN IP (ERR_CERT_*). Still self-signed → trust ssl-auto.crt once to silence
            // the warning, but now it MATCHES the host you browse to.
            const os = require('os');
            const altNames = [
                { type: 2, value: 'localhost' },
                { type: 7, ip: '127.0.0.1' },
                { type: 7, ip: '::1' },
            ];
            try {
                for (const ifaces of Object.values(os.networkInterfaces())) {
                    for (const i of (ifaces || [])) {
                        if (!i.internal && i.address && (i.family === 'IPv4' || i.family === 4)) altNames.push({ type: 7, ip: i.address });
                    }
                }
            } catch { /* network enumeration best-effort */ }
            // CRITICAL: selfsigned.generate() is ASYNC (returns a Promise) in v5+. Without await,
            // pems.private/pems.cert are undefined → https.createServer serves no certificate and
            // every TLS handshake fails (sslv3 alert handshake_failure). Matches cert-manager/gateway.
            const pems = await selfsigned.generate(
                [{ name: 'commonName', value: 'localhost' }],
                { days: 365, keySize: 2048, extensions: [{ name: 'subjectAltName', altNames }] }
            );
            // SECURITY (H8): the private key must not be world-readable. writeFileSync's mode is
            // ignored if the file already exists, so also chmod 0600 right after (best-effort —
            // chmod is a no-op/throws on some Windows setups and must not crash).
            try {
                fs.writeFileSync(autoKey, pems.private, { mode: 0o600 });
                try { fs.chmodSync(autoKey, 0o600); } catch { /* chmod unsupported (e.g. Windows) */ }
                fs.writeFileSync(autoCert, pems.cert);
            } catch { /* read-only fs ok */ }
            return { key: pems.private, cert: pems.cert };
        }
    } catch (e) {
        console.warn('[monolith] SSL resolve failed, falling back to HTTP:', e.message);
    }
    return null;
}

/**
 * The edge address check for the public listener, judged with the policy the BACKEND applies
 * (`app.hostPolicy`, the provider its own gate, CORS and CSRF read) rather than a second copy built from
 * another read of the config. `isInstalled` keeps the install wizard reachable on any address, as the
 * backend gate does; `refused` is the backend's tracker, so Settings → Site address lists the pages
 * refused here alongside the API requests its gate refused. Returns null — nothing enforced — for a
 * backend that publishes no policy.
 *
 * The edge also answers `scheme(req)`: the scheme a TRUSTED hop in front of the monolith reports (see
 * trustedForwardedScheme), which the dispatcher pins instead of its own listener's.
 */
function createMonolithEdge({ backendApp, isInstalled, refused, logger }) {
    const provider = backendApp && backendApp.hostPolicy;
    if (!provider || typeof provider.get !== 'function') return null;
    const getPolicy = () => provider.get();
    const edge = hostEdge.createHostEdge({ getPolicy, isInstalled, refused, logger: logger || console });
    return Object.assign(edge, { scheme: (req) => trustedForwardedScheme(req, getPolicy) });
}

/**
 * How the CLIENT reached the site, when a trusted hop says so — else null (the listener's own scheme
 * applies). The production shape is a TLS-terminating proxy or ingress in front of a plain-http
 * container listener (WORDJS_HTTP=1): pinning X-Forwarded-Proto to the listener's 'http' made the backend
 * believe every request was cleartext even from a proxy the operator declared in trustProxy, so the
 * sign-in rule refused every https alias and WORDJS_ALLOWED_HOSTS entry (REDTEAM R12) and no
 * configuration could change it. The trust decision is host-policy's own (trustedHop / trustedScheme,
 * with the backend's policy), so the monolith believes exactly the hops the backend would: a client
 * nobody declared still gets the listener's scheme, whatever it claims.
 */
function trustedForwardedScheme(req, getPolicy) {
    let pol;
    try {
        pol = getPolicy();
    } catch {
        return null;
    }
    if (!pol || hostPolicy.trustedHop(req, pol) === null) return null;
    return hostPolicy.trustedScheme(req, pol);
}

/**
 * X-Forwarded-Host for the in-process backend and Next: the address the edge judged, and only when it
 * came from a TRUSTED hop's X-Forwarded-Host (host-policy requestAuthority — a proxy in trustProxy, a
 * loopback hop). When the edge judged Host — every direct client — the header is removed, so a client's
 * own value never survives and the backend, whose rule is the edge's, reads the same Host itself.
 *
 * Not a copy of Host, as it used to be: the backend shares this request's socket (nothing relayed it),
 * and a present X-Forwarded-Host from a trusted hop is how host-policy knows a hop relayed the Host it
 * received — which decides who sent a loopback name (looksLikeProxyCollapse).
 */
function pinForwardedHost(req) {
    const judged = hostEdge.judgedAddress(req);
    if (judged && judged.source === 'x-forwarded-host') req.headers['x-forwarded-host'] = judged.raw;
    else delete req.headers['x-forwarded-host'];
}

/**
 * The public listener's request handler — the REAL one main() mounts, exported so a test can drive it
 * with stand-ins for the backend app and Next. The order is the contract:
 *
 *   TRACE/TRACK 405 → /healthz → per-client cap → EDGE address check → forwarded-header pins → SEO
 *   rewrites → dispatch
 *
 * The edge runs BEFORE the pins: they rewrite X-Forwarded-Host to the address the edge judged, and a
 * reverse proxy's own X-Forwarded-Host is one of the signals (REDTEAM R4) that an IP-literal Host is the
 * proxy's upstream address rather than the one the browser used. And before the rewrites, so it judges
 * the URL the client asked for: /sitemap.xml on a foreign name gets the page, not the API's JSON.
 *
 * The per-client cap (`limiter`, gateway/src/rate-limit.js createRequestLimiter) is the gateway's public
 * limiter for this shape: without it pages, /uploads, /themes and /public had no per-client bound here
 * (the backend's limiter covers the API prefixes only). It runs before the edge so requests for foreign
 * names count too. `clientOf(req)` returns `{ client, forwarded }`: the address the backend itself
 * believes (its trust-proxy setting), and, when no proxy is trusted, the first X-Forwarded-For entry
 * for the shared-proxy allowance. /healthz stays exempt so liveness probes are never throttled, and so is
 * whatever `limiterExempt(req)` accepts (main() passes Next's own dev-server traffic in dev mode only).
 */
function createDispatch({ backendApp, handle, proto, edge, limiter, clientOf, limiterExempt }) {
    return (req, res) => {
        // Hardening (audit F-09): answer TRACE/TRACK with 405 instead of letting Next handle it as a page
        // (a Cross-Site-Tracing primitive; no WordJS route needs it). Gateway parity — see gateway/src/index.js.
        if (req.method === 'TRACE' || req.method === 'TRACK') {
            res.writeHead(405, { 'Allow': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' });
            return res.end('Method Not Allowed');
        }
        // Liveness probe — answer directly so it works even if the backend app is wedged (gateway parity).
        if ((req.url || '/').split('?')[0] === '/healthz') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'ok', role: 'monolith', pid: process.pid, timestamp: new Date().toISOString() }));
        }
        if (limiter && !(typeof limiterExempt === 'function' && limiterExempt(req))) {
            const who = (typeof clientOf === 'function' && clientOf(req)) || { client: req.socket && req.socket.remoteAddress };
            if (!limiter.allow(who.client, who.forwarded)) {
                res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(limiter.retryAfterSeconds()) });
                return res.end(JSON.stringify({ error: 'Too many requests, please try again later.' }));
            }
        }
        // An address the site does not answer: 421 page (or the API's JSON), redirect alias: 308, repeated
        // or malformed Host: 400 — for pages and static files too, which the backend gate never saw.
        if (edge && edge.handle(req, res)) return;
        // Read BEFORE the pins overwrite it: a trusted proxy's X-Forwarded-Proto (TLS terminated in front
        // of a plain-http listener), else this listener's scheme.
        const scheme = (edge && typeof edge.scheme === 'function' && edge.scheme(req)) || proto;
        // Pin forwarded headers so backend CSRF/origin sees the address the edge judged (gateway parity).
        pinForwardedHost(req);
        // Multisite: the site the edge judged, for Next to render (never a client's own value).
        hostEdge.pinSiteHeader(req);
        req.headers['x-forwarded-proto'] = scheme;
        // SEO rewrites (gateway parity).
        if (req.url === '/sitemap.xml') req.url = '/api/v1/seo/sitemap.xml';
        else if (req.url === '/robots.txt') req.url = '/api/v1/seo/robots.txt';
        else if (req.url === '/feed' || req.url === '/feed.xml' || req.url === '/rss.xml') req.url = '/api/v1/seo/feed.xml';
        if (isBackendPath(req.url)) return backendApp(req, res);
        installMediaCsp(res);
        installRedirectCaching(res);
        return handle(req, res);
    };
}

// The only WebSocket WordJS serves in this process: Next's development HMR channel (the App Router
// client dials `/_next/hmr?id=…`; Next 16 serves no other HMR path). Matched EXACTLY, query string
// aside: Next's own upgrade handler serves that path and returns, but runs every other upgrade through
// its routes — rewrites included, and the build bakes `/api/:path*` (and the other backend prefixes) →
// http://localhost:<gatewayPort>, which in this shape is THIS listener — and leaves a socket open when
// nothing matches.
const NEXT_HMR_PATHS = Object.freeze(['/_next/hmr']);
const isNextHmrPath = (url) => NEXT_HMR_PATHS.includes(String(url || '/').split('?')[0]);

/**
 * WebSocket upgrades. They bypass the request handler, so the edge check runs here as well: an upgrade
 * to an address the site does not answer gets one 421 on the socket and nothing else. Of the rest, only
 * Next's development HMR channel is handed on (`hmr`, null in production); every other upgrade is closed.
 * The backend serves no WebSocket, and Next serves none in production — the only thing its upgrade
 * handler could do there is proxy a rewrite back into this listener, which re-entered it forever (one
 * anonymous `new WebSocket('/api/…')` became an endless loop of loopback connections).
 *
 * This must be the ONLY 'upgrade' listener on the public server: see createPublicServer.
 */
function createUpgradeHandler({ hmr, edge }) {
    return (req, socket, head) => {
        if (edge && edge.handleUpgrade(req, socket)) return;
        if (hmr && isNextHmrPath(req.url)) return hmr(req, socket, head);
        socket.destroy();
    };
}

/**
 * What Next.js receives as its `httpServer` (a documented NextServerOptions field): a plain emitter that
 * no socket ever reaches. Next's custom-server wrapper attaches its OWN 'upgrade' listener, on the first
 * request, to `options.httpServer || req.socket.server` (setupWebSocketHandler in
 * next/dist/server/next.js) — without this, to the public server itself, where it handled every upgrade
 * a second time with no edge check. Its listener lands here instead, and `forwardUpgrade(sink)` is how
 * the monolith's own handler hands it the HMR channel in development.
 */
function createNextUpgradeSink() {
    return new (require('events').EventEmitter)();
}

/** The Next.js app main() runs, its WebSocket listener pointed at `upgrades` (createNextUpgradeSink). */
function createNextServer(createNext, { dev, dir, upgrades }) {
    return createNext({ dev, dir, httpServer: upgrades });
}

/** Hand an upgrade to whatever listens on `sink` (Next's HMR handler), or close it when nothing does. */
function forwardUpgrade(sink) {
    return (req, socket, head) => {
        if (!sink.emit('upgrade', req, socket, head)) socket.destroy();
    };
}

/**
 * The public server, on which every upgrade goes to `upgradeHandler` and nothing else. The Next.js sink
 * is what keeps Next's listener off it today; this is what keeps it so if a later Next version attaches
 * anywhere else.
 *
 * The guarantee is the server's own emit: an 'upgrade' event is delivered to `upgradeHandler` alone,
 * whatever else is registered, so no listener can run first or instead — not even one attached during
 * the very request that a pipelined upgrade follows in the same socket read (Node emits that upgrade
 * synchronously after the request, before any later tick). Any other 'upgrade' listener added to the
 * server is then moved onto the sink, behind the monolith's handler (that is how a Next that ignored
 * httpServer would still get its HMR channel in development), and reported once.
 */
function createPublicServer({ ssl, requestListener, upgradeHandler, sink, logger }) {
    const log = logger || console;
    const server = installClientAbortGuard(ssl ? require('https').createServer(ssl, requestListener) : require('http').createServer(requestListener));
    const emit = server.emit;
    server.emit = function emitWithOneUpgradeHandler(event, ...args) {
        if (event !== 'upgrade') return emit.call(this, event, ...args);
        upgradeHandler(...args);
        return true;
    };
    let reported = false;
    server.on('newListener', (event, listener) => {
        if (event !== 'upgrade' || listener === upgradeHandler) return;
        process.nextTick(() => {
            server.removeListener('upgrade', listener);
            sink.on('upgrade', listener);
            if (!reported) {
                reported = true;
                log.warn('[monolith] another module attached an \'upgrade\' listener to the public server; it now sits behind the monolith\'s upgrade handler, which alone decides what reaches it.');
            }
        });
    });
    // Registered as well: Node treats a request as an upgrade only while the server has an 'upgrade'
    // listener.
    server.on('upgrade', upgradeHandler);
    return server;
}

/**
 * The opt-in ACME HTTP-01 + HTTPS-redirect listener: serves challenge tokens from `challengeBase` and
 * redirects everything else to https on `port`. The redirect names an address the site answers — the
 * request's own when accepted, else the main address — never a raw Host (host-edge acmeRedirectLocation).
 */
function createAcmeHandler({ challengeBase, port, getPolicy, isInstalled }) {
    return (req, res) => {
        try {
            const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
            if (reqPath.startsWith('/.well-known/acme-challenge/')) {
                const file = path.join(challengeBase, path.basename(reqPath));
                if (file.startsWith(challengeBase + path.sep) && fs.existsSync(file)) {
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    return res.end(fs.readFileSync(file));
                }
                // Not a local file: an answer kept in the network's shared store (multisite, several
                // nodes) is served by the backend over HTTPS — the redirect below takes the CA there.
            }
            const location = hostEdge.acmeRedirectLocation(req, { getPolicy, isInstalled, port });
            if (!location) {
                res.writeHead(400, { 'Content-Type': 'text/plain' });
                return res.end('Bad Request');
            }
            res.writeHead(301, { Location: location });
            res.end();
        } catch (e) { try { res.writeHead(500); res.end(); } catch (_) { /* ignore */ } }
    };
}

async function main() {
    // 0) The process-wide wiring (env + cwd) the steps below depend on. Same order as before: it ran
    //    at module load when this file could only ever be the entrypoint.
    applyMonolithEnvironment();
    const helmet = require('helmet');
    const compression = require('compression');

    // 1) Next.js FIRST. Next installs a require-hook that overrides Module._resolveFilename/_load and
    //    does NOT know ts-node's `.ts` extension. If ts-node is registered before Next, Next's hook
    //    clobbers it and the backend's runtime `require('../core/x')` of a .ts file fails with
    //    MODULE_NOT_FOUND. Loading Next first means ts-node (registered in step 2) sits ON TOP of
    //    Next's hook and wins for `.ts`, delegating everything else back to Next. (In split mode this
    //    never bites because Next runs in its own process.)
    const nextLib = require(require.resolve('next', { paths: [FRONTEND] }));
    const createNext = nextLib.default || nextLib;
    // Next attaches its own 'upgrade' listener to `httpServer`: the sink, never the public server (see
    // createNextUpgradeSink). Its HMR channel is reached through the monolith's handler, in dev only.
    // (nextApp.getUpgradeHandler() is not that channel: in Next 16 it resolves to NextNodeServer's
    // handleUpgrade, which is empty — HMR only ever worked through the listener Next attached itself.)
    const nextUpgrades = createNextUpgradeSink();
    const nextApp = createNextServer(createNext, { dev, dir: FRONTEND, upgrades: nextUpgrades });
    // prepare() MUST run before getRequestHandler (Next 16 throws otherwise).
    await nextApp.prepare();
    const handle = nextApp.getRequestHandler();

    // 2) Backend Express app (compiled dist in prod; ts-node in dev) — registered AFTER Next so the
    //    ts-node resolver overlays Next's hook. Module load installs io-guard, secure-require,
    //    crash-guard and anchors plugin routes (setApp). It does NOT listen (EMBEDDED).
    let backendApp;
    // The tree the backend was loaded from (compiled dist, or src under ts-node): the edge below reads
    // the backend's OWN configManager and host-policy modules from it — the same instances, not copies.
    let backendTree;
    const distEntry = path.join(BACKEND, 'dist', 'index.js');
    if (!dev && fs.existsSync(distEntry)) {
        backendTree = path.join(BACKEND, 'dist');
        backendApp = require(distEntry);
    } else if (!dev) {
        // Production never runs the TypeScript sources: their plugin worker starts without the production
        // sandbox flags. A missing dist/ is a build that failed or never ran.
        throw new Error('backend/dist/index.js is missing: run `npm run build:mono` (or `npm run build` in backend/) before `node monolith.js prod`.');
    } else {
        // Development: the explicit opt-in that lets the source-only Windows plugin worker run without an
        // AppContainer (backend core/plugin-isolate sourceWorkerExempt; never with NODE_ENV=production).
        if (process.env.NODE_ENV !== 'production' && !process.env.WORDJS_DEV_SANDBOX_EXEMPT) process.env.WORDJS_DEV_SANDBOX_EXEMPT = '1';
        require(require.resolve('ts-node/register', { paths: [BACKEND] }));
        backendTree = path.join(BACKEND, 'src');
        backendApp = require(path.join(BACKEND, 'src', 'index.ts'));
    }
    // 3) Boot DB + plugins + theme engine (returns the same app). EMBEDDED skips listen + gateway register.
    if (typeof backendApp.initialize === 'function') {
        await backendApp.initialize();
    }

    // 4) Public server: cross-cutting middleware (ported from the gateway worker) + path dispatch.
    const ssl = await resolveSSL();
    // Multisite: each site's own certificate, selected by SNI (gateway/src/site-certs.js — the backend
    // writes them there in embedded mode); the certificate above for every other name.
    if (ssl) ssl.SNICallback = require('./gateway/src/site-certs.js').createSniSelector({}).SNICallback;
    const proto = ssl ? 'https' : 'http';

    // Raw connect-style chain — deliberately NOT an Express app. The root's Express is v5 while the
    // backend is v4; running the request through a v5 app first leaves req.query unset for the v4
    // backend (different query handling) → 500s. helmet and compression are connect-compatible and
    // run fine on the bare Node request without touching req.query, so the backend's own Express
    // parses a clean request.
    const helmetMw = helmet({ contentSecurityPolicy: false });
    const compressionMw = compression({ filter: shouldCompress(compression) });
    const configManager = require(path.join(backendTree, 'core', 'configManager'));
    const isInstalled = () => configManager.isInstalled();
    const edge = createMonolithEdge({
        backendApp,
        isInstalled,
        refused: require(path.join(backendTree, 'core', 'host-policy')).refusedHosts,
    });
    if (!edge) console.warn('[monolith] the backend publishes no host policy (app.hostPolicy): pages are answered on every address.');
    // Per-client cap on the public listener (gateway parity: the gateway's createPublicLimiter). The
    // client is the address the backend believes (its `trust proxy`), so both count the same visitor.
    const clientIpTools = require(path.join(backendTree, 'core', 'client-ip'));
    const runtimeSettings = require('./gateway/src/runtime-settings.js');
    const proxyAddr = require(require.resolve('proxy-addr', { paths: [BACKEND] }));
    const limiter = require('./gateway/src/rate-limit.js').createRequestLimiter(appConfig);
    const clientOf = (req) => {
        const trusts = clientIpTools.trustProxyConfigured();
        const trustFn = typeof backendApp.get === 'function' ? backendApp.get('trust proxy fn') : null;
        const client = trusts && typeof trustFn === 'function' ? proxyAddr(req, trustFn) : (req.socket && req.socket.remoteAddress);
        return { client, forwarded: trusts ? '' : runtimeSettings.firstForwardedFor(req.headers['x-forwarded-for']) };
    };
    // In dev mode Next serves every module as its own chunk and keeps HMR traffic going, so one page load
    // is hundreds of /_next requests from the same address: a normal editing session (or the E2E suite)
    // runs into the cap. Production serves a few bundled files there and counts them like everything else.
    const limiterExempt = dev ? (req) => /^\/(?:_next\/|__nextjs)/.test((req.url || '/').split('?')[0]) : null;
    const dispatch = createDispatch({ backendApp, handle, proto, edge, limiter, clientOf, limiterExempt });
    const requestListener = (req, res) =>
        helmetMw(req, res, () => compressionMw(req, res, () => dispatch(req, res)));

    const http = require('http');
    // Next dev HMR is the only WebSocket served here; everything else is refused or closed, and nothing
    // else may listen for upgrades on this server (createPublicServer).
    const server = createPublicServer({
        ssl,
        requestListener,
        upgradeHandler: createUpgradeHandler({ hmr: dev ? forwardUpgrade(nextUpgrades) : null, edge }),
        sink: nextUpgrades,
    });
    // Let ACME auto-renewal hot-swap the live TLS cert in-process (no restart). cert-manager calls
    // this after writing a renewed cert in embedded mode. Only meaningful when serving HTTPS.
    // What this listener speaks, for Admin → Security (cert-manager getMonolithConfig): the switch says
    // what was asked, this says what is served.
    global.__WORDJS_MONO_SERVING__ = ssl ? 'https' : 'http';
    if (ssl) {
        global.__WORDJS_RELOAD_TLS__ = (key, cert) => {
            try { server.setSecureContext({ key, cert }); console.log('[monolith] TLS certificate hot-reloaded.'); }
            catch (e) { console.warn('[monolith] TLS hot-reload failed:', e.message); }
        };
    }
    // Outlive any fronting proxy's idle timeout (nginx default 60s): with Node's 5s default the
    // server races the proxy's socket reuse and drops requests mid-flight.
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    // SIGTERM drains these listeners instead of cutting their requests: the backend loaded above owns
    // the signal handlers (backend core/graceful-shutdown), and this process is the same process.
    const { trackServer } = require(path.join(backendTree, 'core', 'graceful-shutdown'));
    trackServer(server);
    server.listen(PUBLIC_PORT, () => {
        console.log('');
        console.log(`✅ WordJS MONOLITH (${dev ? 'dev' : 'prod'}) — one process on ${proto}://localhost:${PUBLIC_PORT}`);
        console.log('   backend + frontend + isolated plugins in-process · no gateway, no extra ports');
        // The split commands for the mode this process runs in: `npm run dev` is the development stack.
        console.log(dev
            ? '   switch to split anytime: npm run dev'
            : '   switch to split anytime: npm start   (production: gateway + backend + frontend)');
    });

    // 5) Loopback-only HTTP listener for the frontend's server-side (SSR) API calls — keeps SSR on
    //    plain HTTP so self-signed TLS never blocks it. Not exposed (127.0.0.1).
    // Closed after the public listener on shutdown: the pages it is still rendering call this API.
    trackServer(installClientAbortGuard(http.createServer(backendApp)), { closeLast: true }).listen(LOOPBACK_PORT, '127.0.0.1', () => {
        console.log(`   ↳ internal SSR API: http://127.0.0.1:${LOOPBACK_PORT} (loopback only)`);
    });

    // 6) Optional ACME HTTP-01 + HTTPS-redirect listener (opt-in: Security → Auto-renewal in the admin
    //    panel, stored as acme.http01Port in wordjs-config.json). Let's Encrypt validates HTTP-01 on port
    //    80, which the HTTPS public listener does not bind. Serves challenge tokens from backend/public,
    //    redirects the rest. The panel re-binds it through __WORDJS_SET_ACME_HTTP01_PORT__ (backend
    //    routes/certs.ts), so a port set, changed or cleared there applies without a restart.
    if (ssl) {
        const challengeBase = path.resolve(BACKEND, 'public', '.well-known', 'acme-challenge');
        const provider = backendApp.hostPolicy;
        let acmeListener = { port: 0, srv: null };
        const setAcmePort = (raw) => {
            const port = Number(raw || 0);
            if (port === acmeListener.port) return;
            if (acmeListener.srv) {
                try { acmeListener.srv.close(); } catch { /* already closed */ }
                console.log(`[monolith] ACME HTTP-01 listener on :${acmeListener.port} stopped.`);
            }
            acmeListener = { port, srv: null };
            if (!port) return;
            const srv = installClientAbortGuard(http.createServer(createAcmeHandler({
                challengeBase,
                port: PUBLIC_PORT,
                getPolicy: provider && typeof provider.get === 'function' ? () => provider.get() : () => null,
                isInstalled,
            })));
            srv.on('error', (e) => console.warn(`[monolith] ACME HTTP-01 listener on :${port} failed: ${e.message}`));
            srv.listen(port, () => console.log(`   ↳ ACME HTTP-01 + HTTPS-redirect on :${port}`));
            acmeListener.srv = srv;
        };
        global.__WORDJS_SET_ACME_HTTP01_PORT__ = setAcmePort;
        setAcmePort(appConfig.acme && appConfig.acme.http01Port);
    }
}

// Entrypoint only. Required as a module (dispatcher-parity and monolith-edge tests), this file boots
// nothing and exports the REAL predicate and handlers main() mounts — a test that re-implemented them
// would prove nothing.
if (require.main === module) {
    if (process.env.WORDJS_SUPERVISED === '1' || process.env.WORDJS_NO_SUPERVISOR === '1') {
        main().catch((e) => { console.error('❌ Monolith failed to start:', e); process.exit(1); });
    } else {
        superviseMonolith();
    }
}

/**
 * Run the monolith as a child of this process and start it again when it asks for a restart.
 *
 * A few settings are read once, at boot (the database driver, multisite), and the admin panel changes them
 * (zero config: never "now restart the server by hand"). The app asks for the restart by exiting with
 * RESTART_EXIT_CODE (backend core/restart.ts); any other exit ends this process with the same code, so
 * Docker's restart policy, Kubernetes and systemd see crashes and stops exactly as before. Termination
 * signals are passed on to the child. WORDJS_NO_SUPERVISOR=1 runs the monolith in this process instead.
 */
function superviseMonolith() {
    const { spawn } = require('child_process');
    const RESTART_EXIT_CODE = 75;
    let child = null;
    let stopping = false;
    const start = () => {
        child = spawn(process.execPath, [...process.execArgv, __filename, ...process.argv.slice(2)], {
            stdio: 'inherit',
            env: { ...process.env, WORDJS_SUPERVISED: '1' },
        });
        child.on('exit', (code, signal) => {
            if (code === RESTART_EXIT_CODE && !stopping) {
                console.log('🔄 [monolith] restarting to apply a change made in the admin panel...');
                setTimeout(start, 250);
                return;
            }
            // An update made from Admin → Updates whose new version did not come up: put the previous
            // version back and start it (backend/scripts/update-rollback.js; once per update).
            if (!stopping) {
                try {
                    const rollback = require(path.join(BACKEND, 'scripts', 'update-rollback.js'));
                    if (rollback.rollBack({ file: rollback.defaultStateFile(BACKEND), root: ROOT })) {
                        setTimeout(start, 250);
                        return;
                    }
                } catch (e) { console.error('[monolith] update rollback check failed:', e && e.message); }
            }
            process.exit(code === null ? (signal ? 1 : 0) : code);
        });
        child.on('error', (e) => { console.error('❌ Monolith failed to start:', e); process.exit(1); });
    };
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
        process.on(sig, () => {
            stopping = true;
            // Ctrl+C in a Windows console already reaches the child (same console); a kill there is not graceful.
            if (process.platform === 'win32' && sig === 'SIGINT') return;
            try { if (child) child.kill(sig); } catch { /* already gone */ }
        });
    }
    start();
}

module.exports = {
    BACKEND_PREFIXES,
    isBackendPath,
    createMonolithEdge,
    createDispatch,
    NEXT_HMR_PATHS,
    createUpgradeHandler,
    createNextUpgradeSink,
    createNextServer,
    forwardUpgrade,
    createPublicServer,
    createAcmeHandler,
    main,
    superviseMonolith,
};
