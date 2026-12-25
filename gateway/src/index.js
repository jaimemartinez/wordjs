// Preflight: the WordJS stack needs Node >= 22 (graphql 17 and the native modules declare it). Fail with a clear
// message instead of the cryptic EBADENGINE/native-binding crash a newcomer would hit mid-boot.
(() => {
    const maj = Number(process.versions.node.split('.')[0]);
    if (maj < 22) {
        console.error(`\n✖ WordJS requires Node.js >= 22 — you are running ${process.versions.node}.`);
        console.error('  Install Node 22 LTS or 24 LTS (https://nodejs.org) and try again.\n');
        process.exit(1);
    }
})();

const crypto = require('crypto');
require('dotenv').config();
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const proxyAddr = require('proxy-addr');
const morgan = require('morgan');
const { accessLogFormat, redactUrl } = require('./access-log');
const compression = require('compression');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const helmet = require('helmet');
const cluster = require('cluster');
const os = require('os');
const winston = require('winston');
require('winston-daily-rotate-file');

const fs = require('fs');
const path = require('path');

const { createWorkerReload } = require('./worker-reload');
const { createProxyServer, createUpstreamAgent, reloadingAgents, httpKeepAliveAgent } = require('./proxy-config');
const { helmetOptions } = require('./security-headers');
const clusterCa = require('./cluster-ca');
const purge = require('./purge');
const identity = require('./identity');
// The routing decision (which registered node serves a request) and the role→routes map it shares
// with /register. Extracted so both are reachable from a test — see src/routing.js.
const routing = require('./routing');
// What a registration may write into the registry — above all the group LABEL the routing owner check
// later trusts, which must come from the authenticated identity and never from the request body.
const registration = require('./registration');
// The edge half of the site's host policy: which addresses this listener answers, the forwarded-header
// pins, and the policy the backend pushes (src/host-edge.js; the decision itself is src/host-policy.js,
// byte-identical to the backend's).
const hostEdge = require('./host-edge');
const siteCerts = require('./site-certs');
// The one reading of gateway-config.json's `ssl` block (primary, workers and control plane alike).
const tlsMode = require('./tls-mode');
// TCP ports forwarded to the backend node (Admin → Servers), e.g. SMTP in separate mode.
const tcpForward = require('./tcp-forward');
const upstreamDown = require('./upstream-down');
// A browser that cancels a request must not end a worker: every listener below is guarded.
const { installClientAbortGuard, isClientAbort } = require('./client-abort');

// mTLS cluster-cert directory. SEPARATE mode: `scripts/cluster.js init` writes the gateway's certs to
// gateway/certs. LOCAL split (one machine, `npm start`): the install generates the cluster certs into
// backend/certs (backend/core/certManager) and nothing populates gateway/certs — so fall back there when
// gateway/certs hasn't been provisioned. Without this the internal mTLS + enroll listeners never start
// and every proxied route 404s (nodes can't register). Resolved once; a fresh install must regenerate
// certs before the gateway boots (or restart the gateway after the install wizard).
const GW_CERTS = path.resolve(__dirname, '../certs');
const BE_CERTS = path.resolve(__dirname, '../../backend/certs');
const CERTS_DIR = fs.existsSync(path.join(GW_CERTS, 'gateway-internal.crt')) ? GW_CERTS : BE_CERTS;

// LOG_LEVEL / logging.level and trustProxy / WORDJS_TRUST_PROXY (src/runtime-settings.js). The logger
// exists before the config block below, so the file is read here once for these two keys.
const runtimeSettings = require('./runtime-settings');
const earlyConfig = (() => {
    try { return JSON.parse(fs.readFileSync(path.resolve(__dirname, '../gateway-config.json'), 'utf8')) || {}; } catch { return {}; }
})();
const LOG_LEVEL = runtimeSettings.resolveLogLevel(process.env, earlyConfig);
const TRUST_PROXY = runtimeSettings.resolveTrustProxy(process.env, earlyConfig);

// --- LOGGER SETUP ---
const logger = winston.createLogger({
    level: LOG_LEVEL.level,
    silent: LOG_LEVEL.silent,
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
    ),
    transports: [
        new winston.transports.Console({
            format: winston.format.combine(
                winston.format.colorize(),
                winston.format.simple()
            )
        }),
        new winston.transports.DailyRotateFile({
            filename: 'logs/gateway-%DATE%.log',
            datePattern: 'YYYY-MM-DD',
            zippedArchive: true,
            maxSize: '20m',
            maxFiles: '14d'
        })
    ]
});

// Strip CR/LF and other control chars from an UNTRUSTED value before interpolating it into a log line,
// so a crafted cert CN / request URL / advertiseHost can't forge or split log entries (CWE-117 log
// injection). The explicit \r / \n class is the recognized line-break barrier.
const logSafe = (v) => String(v).replace(/\r\n|\r|\n/g, ' ');


// --- GATEWAY CONFIG ---
const REGISTRY_FILE = path.resolve(__dirname, '../gateway-registry.json');
const REGISTRY_TEMP = path.resolve(__dirname, '../gateway-registry.json.tmp');
// The host policy the backend last pushed (POST /host-policy). Written by the primary, read by every
// worker by modification time. Absent = never pushed = the edge enforces nothing.
const HOST_POLICY_FILE = path.resolve(__dirname, '../gateway-host-policy.json');

/**
 * Write gateway-config.json owner-only. It holds gatewaySecret and revalidateSecret. writeFileSync's
 * `mode` applies only when the file is created, so an existing file is chmod'ed as well (a no-op on
 * Windows, where POSIX modes do not apply).
 */
function writeGatewayConfig(configPath, data) {
    fs.writeFileSync(configPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    try { fs.chmodSync(configPath, 0o600); } catch { /* best effort */ }
}

const GATEWAY_CONFIG_PATH = path.resolve(__dirname, '../gateway-config.json');

/**
 * The primary's in-memory config made to match gateway-config.json again, and returned.
 *
 * The primary reads the file once, at boot, but it is not the file's only writer: on a fresh split install
 * the wizard writes gatewaySecret, siteUrl and the mTLS paths into it AFTER the gateway has started. Every
 * control-plane write used to serialize the boot-time object, so the first certificate upload or TLS switch
 * after an install erased what the installer had written (the gateway lost its secret and its address).
 * Reads that answer from the config and every write below go through here first.
 */
function syncConfigFromDisk() {
    try {
        const onDisk = JSON.parse(fs.readFileSync(GATEWAY_CONFIG_PATH, 'utf8'));
        if (onDisk && typeof onDisk === 'object' && !Array.isArray(onDisk)) {
            for (const k of Object.keys(config)) if (!(k in onDisk) && k !== 'sslAuto') delete config[k];
            Object.assign(config, onDisk);
        }
    } catch { /* no file, or unreadable: keep what is in memory */ }
    return config;
}

/** What a write puts in gateway-config.json: the config without the primary's runtime-only flag. */
function configToWrite() {
    const { sslAuto, ...toWrite } = config;
    return toWrite;
}

/**
 * The http(s) ORIGIN `value` names (scheme, host, optional port — nothing else), or null. The site
 * address the backend pushes over /config-update is persisted into gateway-config.json and read back
 * at every boot, so only a well-formed origin is ever written there.
 */
function siteOriginOrNull(value) {
    if (typeof value !== 'string' || value.length > 2048) return null;
    let u;
    try { u = new URL(value); } catch { return null; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return null;
    return u.origin;
}

/** True when `origin` is exactly what siteOriginOrNull produces for itself (a canonical origin). */
function isValidSiteOrigin(origin) {
    return typeof origin === 'string' && siteOriginOrNull(origin) === origin;
}

/** A TCP port 1-65535 from a request value, or null. */
function portOrNull(value) {
    const n = typeof value === 'number' ? value : (typeof value === 'string' && /^[0-9]{1,5}$/.test(value) ? Number(value) : NaN);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

let configSecret = null;
let configPort = 3000;
let config = {};

try {
    const configPath = path.resolve(__dirname, '../gateway-config.json');
    if (fs.existsSync(configPath)) {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        configSecret = config.gatewaySecret;
        if (config.gatewayPort) configPort = parseInt(config.gatewayPort, 10);
        const internalPort = config.gatewayInternalPort || (configPort + 100);
        global.INTERNAL_PORT = internalPort;

        if (tlsMode.sslSwitchedOn(config.ssl)) {
            if (config.ssl.key && config.ssl.cert) {
                global.sslOptions = {
                    key: config.ssl.key,
                    cert: config.ssl.cert
                };
            } else {
                config.sslAuto = true;
            }
        }
    }
} catch (e) {
    logger.error(`[Gateway] Config Load Error: ${e.message}`);
}

// No port in gateway-config.json yet (before the install): the site config's gatewayPort, as the install and
// the monolith use it (see listen-port.js).
{
    let siteConfig = null;
    try {
        const sitePath = path.resolve(__dirname, '../../backend/wordjs-config.json');
        if (fs.existsSync(sitePath)) siteConfig = JSON.parse(fs.readFileSync(sitePath, 'utf8'));
    } catch { /* unreadable: the gateway's own reading stands */ }
    const listen = require('./listen-port').resolveListenPort(config, siteConfig);
    if (listen.source === 'wordjs-config') {
        configPort = listen.port;
    }
}

const FINAL_PORT = configPort;
const GATEWAY_SECRET = configSecret || 'secure-your-gateway-secret';
if (!configSecret) {
    // SECURITY: the public default secret lets anyone call authenticated gateway endpoints /
    // register rogue services. Must be set in gateway-config.json before production.
    logger.warn('[Gateway] ⚠️ SECURITY: no gatewaySecret configured — using the PUBLIC default. Set gatewaySecret in gateway-config.json before deploying.');
}

// --- SSL AUTO-GENERATION ---
const SSL_AUTO_KEY = path.resolve(__dirname, '../ssl-auto.key');
const SSL_AUTO_CERT = path.resolve(__dirname, '../ssl-auto.crt');

async function ensureSSLCerts(config) {
    // Only when TLS is switched on: `{ enabled: false }` has no key either, and the pair generated then
    // was served at the next restart by workers that ignored the switch.
    if (config && tlsMode.needsAutoPair(config.ssl)) {
        if (fs.existsSync(SSL_AUTO_KEY) && fs.existsSync(SSL_AUTO_CERT)) return;
        try {
            const selfsigned = require('selfsigned');
            logger.info('[Gateway] Generating self-signed SSL certificate...');
            const pems = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], { days: 365 });
            // SECURITY (H8): the private key must not be world-readable. writeFileSync's mode is
            // ignored if the file already exists, so also chmod 0600 right after (best-effort —
            // chmod is a no-op/throws on some Windows setups and must not crash boot).
            fs.writeFileSync(SSL_AUTO_KEY, pems.private, { mode: 0o600 });
            try { fs.chmodSync(SSL_AUTO_KEY, 0o600); } catch (e) { /* chmod unsupported (e.g. Windows) */ }
            fs.writeFileSync(SSL_AUTO_CERT, pems.cert);
            logger.info('[Gateway] Self-signed SSL certificate generated.');
        } catch (err) {
            logger.error('[Gateway] Failed to generate SSL certs: ' + err.message);
        }
    }
}

// Optional: bind a plain-HTTP listener (default OFF) that answers ACME HTTP-01 challenges and
// 301-redirects everything else to HTTPS. Enable it in the admin panel (Security → Auto-renewal →
// port 80 listener), or set acme.http01Port (e.g. 80) in gateway-config.json. Needed because Let's Encrypt validates HTTP-01 on port 80, which the HTTPS
// gateway does not otherwise bind. Reads challenge tokens straight from the backend webroot (where
// cert-manager writes them). Started in the primary only, so there is exactly one :80 listener.
const BACKEND_CONFIG_PATH = path.resolve(__dirname, '../../backend/wordjs-config.json');

/** The acme block in force: gateway-config.json's when it names a port, else the backend config's. */
function readAcmeConfig() {
    let acme = config.acme || {};
    if (!acme.http01Port) {
        try {
            if (fs.existsSync(BACKEND_CONFIG_PATH)) {
                const beCfg = JSON.parse(fs.readFileSync(BACKEND_CONFIG_PATH, 'utf8'));
                if (beCfg.acme && beCfg.acme.http01Port) acme = beCfg.acme;
            }
        } catch (e) { /* ignore — listener stays off */ }
    }
    return acme;
}

let acmeListener = { port: 0, srv: null };

/**
 * Bind (or re-bind, or stop) the ACME listener to the port the config names now. The admin UI
 * (Security → Auto-renewal) writes the acme block to the BACKEND config (backend/wordjs-config.json),
 * not gateway-config.json, so that file is watched: a port set, changed or cleared in the panel applies
 * within seconds, without restarting the gateway (zero config). Same host only: a gateway on another
 * machine (separate mode) reads its own gateway-config.json `acme` block, at boot.
 */
function maybeStartAcmeHttpListener() {
    applyAcmeHttpListener();
    try {
        fs.watchFile(BACKEND_CONFIG_PATH, { interval: 3000 }, () => applyAcmeHttpListener());
    } catch (e) { /* no backend config on this host */ }
}

function applyAcmeHttpListener() {
    const acme = readAcmeConfig();
    const port = Number(acme.http01Port || 0);
    if (port === acmeListener.port) return;
    if (acmeListener.srv) {
        try { acmeListener.srv.close(); } catch (e) { /* already closed */ }
        logger.info(`[Gateway] ACME HTTP-01 listener on :${acmeListener.port} stopped`);
    }
    acmeListener = { port, srv: null };
    if (!port) return;
    const http = require('http');
    // Default webroot = the backend's public dir (../../backend/public relative to gateway/src).
    const webroot = path.resolve(__dirname, '../../', acme.webroot || 'backend/public');
    const challengeBase = path.join(webroot, '.well-known', 'acme-challenge');
    // This listener runs in the PRIMARY, which has no edge of its own: it reads the pushed policy the
    // same way a worker does, so it redirects only to addresses the workers answer.
    const pushedPolicy = hostEdge.createPushedPolicySource({ file: HOST_POLICY_FILE, logger });
    const srv = http.createServer((req, res) => {
        try {
            const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
            if (reqPath.startsWith('/.well-known/acme-challenge/')) {
                const token = path.basename(reqPath); // strips any path-traversal segments
                const file = path.join(challengeBase, token);
                if (token && file.startsWith(challengeBase + path.sep) && fs.existsSync(file)) {
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    return res.end(fs.readFileSync(file));
                }
                // Not on THIS disk: with several backend nodes (or a multisite network, whose answers are
                // kept in the shared network store) the order may have been started elsewhere. Fall
                // through to the HTTPS redirect below: the CA follows it (without checking the
                // certificate, by design of HTTP-01) to the HTTPS edge, whose backends all answer it.
            }
            // Never a raw Host in the Location: an address the site answers, else the main address
            // (src/host-edge.js acmeRedirectLocation; the old `Host.split(':')[0]` echoed any name and
            // cut an IPv6 literal down to `[`).
            const location = hostEdge.acmeRedirectLocation(req, { getPolicy: pushedPolicy.get, port: FINAL_PORT, forwardedHostIsMarker: false });
            if (!location) {
                res.writeHead(400, { 'Content-Type': 'text/plain' });
                return res.end('Bad Request');
            }
            res.writeHead(301, { Location: location });
            res.end();
        } catch (e) {
            try { res.writeHead(500); res.end(); } catch (_) { /* ignore */ }
        }
    });
    installClientAbortGuard(srv);
    srv.on('error', (e) => logger.error(`[Gateway] ACME HTTP-01 listener on :${port} failed: ${e.message}`));
    srv.listen(port, () => logger.info(`[Gateway] ACME HTTP-01 + HTTPS-redirect listener on :${port}`));
    acmeListener.srv = srv;
}

if (cluster.isPrimary) {
    // A one-machine split install updated from Admin → Updates: restart onto the new code once it is in
    // place (scripts/update-follow.js; only under scripts/start-split.js, which restarts this process).
    try {
        const follow = path.join(__dirname, '..', '..', 'scripts', 'update-follow.js');
        if (fs.existsSync(follow)) require(follow).followUpdates({ root: path.join(__dirname, '..', '..'), name: 'gateway' });
    } catch (e) { logger.warn(`[Gateway] could not follow panel updates: ${e && e.message}`); }
    const numCPUs = os.cpus().length;
    logger.info(`[Gateway] Starting on port ${FINAL_PORT}...`);
    logger.info(`[Gateway] ${runtimeSettings.trustProxyBootLine(TRUST_PROXY)}`);

    (async () => {
        await ensureSSLCerts(config);

        // Limit workers in dev to avoid resource exhaustion and port confusion
        const maxWorkers = config.nodeEnv === 'development' ? Math.min(numCPUs, 4) : Math.min(numCPUs, 16);
        logger.info(`[Gateway] Primary ${process.pid} is running. Spawning ${maxWorkers} workers...`);
        for (let i = 0; i < maxWorkers; i++) cluster.fork();

        // The control-plane listeners need the cluster mTLS material, which on a FRESH split install does
        // not exist yet: gateway, backend and frontend all start together and the certs are only issued
        // when the operator finishes the wizard. Starting once at boot meant the gateway stayed without
        // an internal listener forever, the backend could never register, and every route 404'd until
        // someone restarted the process by hand. Poll until the certs land, then start.
        waitForClusterCertsThen(() => {
            startInternalServer();
            startEnrollServer();
        });
        maybeStartAcmeHttpListener();
    })();

    // What every worker's edge refused (src/host-edge.js createReportingRefusals), merged here, where the
    // control plane lives: the backend's POST /host-policy gets it back, for Settings → Site address.
    const edgeRefusals = hostEdge.createRefusalAggregate();
    // The protocol each worker reports it serves (GET /info → Admin → Security), src/tls-mode.js.
    const workerTransport = tlsMode.createTransportAggregate();
    // target url → when the cluster certificate it registered with expires (GET /cluster).
    const nodeCertExpiry = new Map();

    // Workers a reload already replaced (src/worker-reload.js): their exit is expected and spawns nothing.
    const workerReload = createWorkerReload({
        cluster,
        onRetire: (worker) => { edgeRefusals.remove(worker.id); workerTransport.remove(worker.id); },
    });

    cluster.on('exit', (worker) => {
        if (workerReload.exited(worker)) return;
        logger.error(`[Gateway] Worker ${worker.process.pid} died. Respawning...`);
        edgeRefusals.remove(worker.id);
        workerTransport.remove(worker.id);
        cluster.fork();
    });

    let registry = new Map();
    // Which peer identity (cert CN) owns each registered target url. PERSISTED alongside the registry (see
    // save/loadRegistry) so a gateway PRIMARY restart doesn't forget it — otherwise a compromised frontend
    // could re-evict the backend's restored loopback /api (routes:[]) and route /api/v1/auth to itself
    // (adversarial re-verify #3, "ownership amnesia"). Enforced in the mTLS /register handler.
    const targetOwner = new Map();
    // Nodes an administrator took out of the cluster from the panel (src/cluster-admin.js): refused at
    // /register until a new join token is minted for their host.
    const clusterAdmin = require('./cluster-admin');
    const removedNodes = clusterAdmin.removedStore(path.resolve(__dirname, '../cluster-removed.json'));

    const saveRegistry = () => {
        try {
            const data = {};
            registry.forEach((value, key) => {
                const metricsObj = {};
                if (value.metrics) value.metrics.forEach((m, url) => { metricsObj[url] = m; });
                // Persist the owning CN for each target so ownership survives a primary restart.
                const owners = {};
                value.targets.forEach((url) => { if (targetOwner.has(url)) owners[url] = targetOwner.get(url); });
                data[key] = { name: value.name, targets: Array.from(value.targets), owners, metrics: metricsObj };
            });
            fs.writeFileSync(REGISTRY_TEMP, JSON.stringify(data, null, 2));
            fs.renameSync(REGISTRY_TEMP, REGISTRY_FILE);
        } catch (e) { logger.error(`[Gateway] Registry Save Error: ${e.message}`); }
    };

    const loadRegistry = () => {
        try {
            if (fs.existsSync(REGISTRY_FILE)) {
                const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
                Object.entries(data).forEach(([key, value]) => {
                    const metrics = new Map();
                    if (value.metrics) Object.entries(value.metrics).forEach(([url, m]) => metrics.set(url, m));
                    // The persisted `name` is NOT trusted: a file written by a pre-fix gateway carries
                    // whatever label the peer sent, and that label is what the proxy's owner check
                    // reads. Re-derive it from the route (registration.groupOwner) instead.
                    registry.set(key, { name: registration.groupOwner(key), targets: new Set(value.targets), index: 0, metrics });
                    // Re-seed target ownership so a restored /api→backend target still can't be evicted by
                    // another identity after a primary restart.
                    if (value.owners) Object.entries(value.owners).forEach(([url, cn]) => targetOwner.set(url, cn));
                });
            }
        } catch (e) {
            console.error('[Gateway] Failed to load registry:', e.message);
        }
    };

    loadRegistry();

    // The ports this gateway forwards to the backend node (src/tcp-forward.js). Applied at boot from
    // gateway-config.json and changed from the panel (POST /tcp-forwards on the control plane below).
    // The target host is always a registered backend node, healthy ones first.
    const backendHosts = () => {
        const group = registry.get('/api');
        if (!group || !group.targets) return [];
        const urls = [...group.targets];
        const healthy = urls.filter((u) => !group.metrics || !group.metrics.get || (group.metrics.get(u) || {}).status !== 'Failing');
        const hosts = [];
        for (const u of (healthy.length ? healthy : urls)) {
            try { hosts.push(new URL(u).hostname.replace(/^\[|\]$/g, '')); } catch { /* not a URL */ }
        }
        return hosts;
    };
    // `tcpForwardBind` (gateway-config.json) narrows the forwards to one address of this machine; unset,
    // they listen where the public listener does (every interface).
    const forwardBind = tcpForward.bindAddress(config.tcpForwardBind);
    if (config.tcpForwardBind && !forwardBind) logger.warn('[Gateway] [Forward] tcpForwardBind is not an IP address — listening on every interface');
    const forwarder = tcpForward.createForwarder({ backendHosts, logger, bindHost: forwardBind });
    const reservedPorts = () => [FINAL_PORT, parseInt(config.gatewayInternalPort, 10) || 3100,
        parseInt(config.gatewayEnrollPort, 10) || ((parseInt(config.gatewayInternalPort, 10) || 3100) + 1),
        Number((config.acme || {}).http01Port) || 0].filter(Boolean);
    {
        const boot = tcpForward.sanitizeForwards(Array.isArray(config.tcpForwards) ? config.tcpForwards : [], reservedPorts(),
            tcpForward.sanitizeMailPorts(config.tcpForwardMailPorts));
        if (boot.error) logger.warn(`[Gateway] [Forward] tcpForwards in gateway-config.json ignored: ${boot.error}`);
        else if (boot.value.length) forwarder.apply(boot.value);
    }

    const registrySnapshot = () => {
        const data = {};
        registry.forEach((v, k) => {
            const metricsObj = {};
            if (v.metrics) v.metrics.forEach((m, url) => { metricsObj[url] = m; });
            data[k] = { name: v.name, targets: Array.from(v.targets), metrics: metricsObj };
        });
        return data;
    };

    const sendRegistryTo = (worker) => {
        try { worker.send({ type: 'REGISTRY_UPDATE', registry: registrySnapshot() }); }
        catch (e) { logger.warn(`[Gateway] could not push the registry to worker ${worker.process && worker.process.pid}: ${e.message}`); }
    };

    const broadcastRegistry = () => {
        for (const id in cluster.workers) sendRegistryTo(cluster.workers[id]);
    };

    // PUSH THE PRIMARY'S VIEW AT EVERY WORKER THE MOMENT IT COMES ONLINE — including the ones the
    // `exit` handler above respawns. Without it the file is a PARALLEL SOURCE OF TRUTH with no expiry:
    // broadcastRegistry only ran from handleRegistration and from the health sweep when `changed`, and
    // `changed` only flips on a status TRANSITION — while loadRegistry restores the stored metrics, so
    // a healthy cluster produces no transition and never broadcasts. A worker could therefore route on
    // gateway-registry.json alone until some peer happened to re-register, which in separate mode
    // means "until a machine somebody else owns reboots".
    cluster.on('online', (worker) => sendRegistryTo(worker));

    // Prepare mTLS Agent for Health Checks
    const MTLS_CA = path.join(CERTS_DIR, 'cluster-ca.crt');
    const MTLS_KEY = path.join(CERTS_DIR, 'gateway-internal.key');
    const MTLS_CERT = path.join(CERTS_DIR, 'gateway-internal.crt');
    // Per-role verifying agents (src/proxy-config.js): a target is probed as the role that owns it.
    // Read from disk again whenever the cluster identity appears or is renewed (reloadingAgents).
    const healthAgentSource = reloadingAgents({ caPath: MTLS_CA, keyPath: MTLS_KEY, certPath: MTLS_CERT }, {
        onLoad: (how) => logger.info(`[Gateway] Primary mTLS agent ${how} for health checks.`),
        onError: (e) => logger.error(`[Gateway] Failed to load mTLS agent: ${e.message}`),
    });

    // Health Checks
    setInterval(async () => {
        let changed = false;

        // Dedupe identical target URLs across routes: probe each distinct URL over the network only
        // once per sweep, sharing the in-flight axios promise.
        const inflight = new Map();
        const probeUrl = (url, role) => {
            const key = `${role} ${url}`;
            if (!inflight.has(key)) {
                const start = Date.now();
                const isHttps = url.startsWith('https:');
                const healthAgents = isHttps ? healthAgentSource.current() : null;
                const httpsAgent = isHttps ? (healthAgents && healthAgents.forRole(role)) : null;
                if (isHttps && !httpsAgent) {
                    inflight.set(key, Promise.resolve({ ok: false, error: new Error(`no verified identity for role '${role}'`) }));
                    return inflight.get(key);
                }
                inflight.set(key, axios.get(`${url}/health`, {
                    timeout: 5000,
                    httpsAgent,
                    maxRedirects: 0, // a node's answer never sends this probe somewhere else
                    validateStatus: (status) => status < 500 // Accept 4xx as "alive" if path missing
                }).then((res) => {
                    // The certificate the node answered with: when it expires, for Admin → Servers (QA
                    // X1-08). Read here as well as at /register, so a node that registered before this
                    // gateway last started still shows it.
                    try {
                        const peer = isHttps && res && res.request && res.request.socket && res.request.socket.getPeerCertificate();
                        if (peer && peer.valid_to) nodeCertExpiry.set(url, new Date(peer.valid_to).toISOString());
                    } catch { /* not a TLS socket */ }
                    return { ok: true, latency: Date.now() - start };
                },
                        (e) => ({ ok: false, error: e })));
            }
            return inflight.get(key);
        };

        // Probe a single (route, url) target. Updates group.metrics in place and flips the shared
        // `changed` flag on ANY status transition (Healthy<->Failing) or on eviction, so workers are
        // re-broadcast promptly and stop selecting a target that just started failing.
        const checkOne = async (group, prefix, url) => {
            if (!group.metrics) group.metrics = new Map();
            const prevStatus = group.metrics.get(url)?.status;
            // Probed as the role that owns the ROUTE (the identity the proxy will demand of it).
            const result = await probeUrl(url, registration.groupOwner(prefix, targetOwner.get(url)));
            if (result.ok) {
                group.metrics.set(url, { status: 'Healthy', latency: result.latency, failCount: 0 });
                if (prevStatus && prevStatus !== 'Healthy') changed = true;
            } else {
                const e = result.error;
                const m = group.metrics.get(url) || { failCount: 0 };
                m.status = 'Failing';
                m.failCount++;
                m.lastError = e.message;

                // Log the first failure to help debugging
                if (m.failCount === 1) {
                    logger.warn(`[Gateway] Health Check Failed for ${group.name} (${url}): ${e.message}`);
                }

                group.metrics.set(url, m);
                if (prevStatus !== 'Failing') changed = true;
                if (m.failCount >= 3) {
                    logger.error(`[Gateway] Service ${group.name} at ${url} EXPIRED. Removing.`);
                    group.targets.delete(url);
                    if (group.metrics) group.metrics.delete(url);
                    // The ROUTE STAYS, empty (audit #22). It used to be deleted here "mirroring
                    // handleRegistration", and deleting it is what turned a transient outage into a
                    // routing change: with no '/api' entry, longest-prefix fell through to the
                    // frontend's '/' catch-all and every /api/* request — POST /auth/login with the
                    // password in the body, session cookies, Authorization headers, uploads — was
                    // proxied to the frontend node for the ~90 s the backend took to come back.
                    // An eviction is a health statement about a TARGET, not a withdrawal of the
                    // node's claim to the route; only a re-registration (handleRegistration, an
                    // authenticated and owner-checked act) may change who owns what. resolveTarget's
                    // `final.length === 0` guard answers null for the empty group, so the caller
                    // degrades to the loopback bootstrap or a 502 — never to somebody else's node.
                    changed = true;
                }
            }
        };

        // Run all probes CONCURRENTLY so the sweep takes ~one timeout instead of the sum of them.
        // metrics are per-group, so every (route, url) pair must be checked — but a given URL is only
        // probed over the network once per sweep: checkOne reuses the in-flight axios promise per URL.
        const probes = [...registry.entries()].flatMap(([prefix, group]) =>
            Array.from(group.targets).map(url => checkOne(group, prefix, url))
        );
        await Promise.all(probes);

        if (changed) { saveRegistry(); broadcastRegistry(); }
    }, 30000);

    const handleRegistration = (service, cn) => {
        // The registry write itself lives in src/registration.js so a test can drive it. What matters
        // here: the group's `name` — the label routing.resolveTarget authorizes with — is derived from
        // the prefix's owner and the AUTHENTICATED cn, never from `service.name`, which a peer sends.
        registration.applyRegistration(registry, targetOwner, service, cn);
        saveRegistry();
        broadcastRegistry();
        logger.info(`[Gateway] Service registered: ${logSafe(cn || '(unauthenticated)')} -> ${logSafe(service.url)}`);
    };

    /**
     * The frontend cache-purge shared secret, minting + persisting it on first use.
     *
     * It is CLUSTER-WIDE state, so the gateway owns it exactly like gatewaySecret: enrollment hands the
     * same value to every node (the frontend verifies purges with it; a co-located backend signs them
     * with it) and the /purge fan-out below presents it to each frontend. Owning it here is what lets a
     * frontend node authenticate a purge from its OWN config instead of reading the backend's config
     * file off a disk it does not share.
     */
    const ensureRevalidateSecret = () => {
        if (config.revalidateSecret) return String(config.revalidateSecret);
        // The installer may have written one since this primary started.
        syncConfigFromDisk();
        if (config.revalidateSecret) return String(config.revalidateSecret);
        const secret = require('crypto').randomBytes(32).toString('hex');
        config.revalidateSecret = secret;
        try {
            writeGatewayConfig(GATEWAY_CONFIG_PATH, configToWrite());
        } catch (e) {
            // Not fatal, but a secret we cannot persist would differ on the next boot and every purge
            // would 403 — say so loudly rather than failing mysteriously later.
            logger.error(`[Gateway] could not persist revalidateSecret: ${e.message} — purges will stop working after a restart.`);
        }
        return secret;
    };

    // Helper to restart workers (used by both message handler and internal API)
    const RELOAD_AFTER_ANSWER_MS = 1000;
    const restartGateway = () => {
        logger.info('[Gateway] 🔄 Reloading workers...');
        workerReload.reload();
    };

    cluster.on('message', (worker, message) => {
        // A replaced worker finishing its last requests no longer speaks for the public listener.
        if (workerReload.isRetired(worker)) return;
        // NOTE: the former REGISTER_SERVICE branch was removed — nothing emits it, and it was an
        // UNAUTHENTICATED path into handleRegistration. All registration now flows through the mTLS
        // /register endpoint (identity-, route-, host- and owner-checked).
        if (message.type === 'RESTART_GATEWAY') {
            restartGateway();
        } else if (message && message.type === hostEdge.REFUSALS_MESSAGE) {
            edgeRefusals.update(worker.id, message.refused);
        } else if (message && message.type === tlsMode.TRANSPORT_MESSAGE) {
            workerTransport.update(worker.id, message.https === true);
        }
    });

    /**
     * Run `start` as soon as the gateway's own mTLS identity exists, checking every few seconds.
     *
     * Runs immediately when the certs are already there (an installed site, or `cluster.js init`), so
     * this only costs anything on a not-yet-installed instance. It gives up after ~30 min so a
     * misconfigured box doesn't poll forever.
     */
    function waitForClusterCertsThen(start) {
        const required = ['cluster-ca.crt', 'gateway-internal.key', 'gateway-internal.crt']
            .map((f) => path.join(CERTS_DIR, f));
        const ready = () => required.every((p) => fs.existsSync(p));

        if (ready()) return start();

        logger.warn('[Gateway] cluster mTLS identity not present yet — the control plane will start as soon as setup issues it.');
        const EVERY_MS = 3000;
        const DEADLINE = Date.now() + 30 * 60 * 1000;
        const timer = setInterval(() => {
            if (ready()) {
                clearInterval(timer);
                logger.info('[Gateway] cluster mTLS identity detected — starting the control plane.');
                start();
            } else if (Date.now() > DEADLINE) {
                clearInterval(timer);
                logger.warn('[Gateway] still no cluster mTLS identity after 30 min — giving up. Finish setup, or run: node scripts/cluster.js init');
            }
        }, EVERY_MS);
        timer.unref?.();
    }

    function startInternalServer() {
        const MTLS_CA = path.join(CERTS_DIR, 'cluster-ca.crt');
        const MTLS_KEY = path.join(CERTS_DIR, 'gateway-internal.key');
        const MTLS_CERT = path.join(CERTS_DIR, 'gateway-internal.crt');

        if (fs.existsSync(MTLS_CA) && fs.existsSync(MTLS_KEY) && fs.existsSync(MTLS_CERT)) {
            try {
                const https = require('https');
                const internalApp = express();
                internalApp.use(express.json());

                // Extracted to src/identity.js so the cluster control plane's ONE authorization
                // primitive is reachable from a test (gateway/test/cluster-secret.test.js drives it
                // over a real mTLS handshake). Behaviour is unchanged for every call site below.
                const requireIdentity = (allowedCns) => identity.requireIdentity(allowedCns, logger, removedNodes.hasCertificate);

                // A registering node may only claim routes that belong to its ROLE (its cert CN) — mTLS
                // proves *who* the peer is, but without this it could serve *anything*. The exploit: a
                // compromised/least-privileged `frontend` node registers `/api/v1/auth` → the proxy's
                // longest-prefix match then routes 100% of login/reset traffic to it (credential capture).
                // These sets mirror exactly what the backend (index.ts) and frontend (instrumentation.ts)
                // legitimately declare, so authorized registration is unaffected; anything else is refused.
                // They now live in src/routing.js because the PROXY enforces the same map at request time
                // (audit #22: the guard protected the registration while the routing granted what the
                // registration denied). One definition, both gates.
                const ROLE_ROUTES = routing.ROLE_ROUTES;
                // Does the peer's certificate cover `host` (a SAN entry, its CN, or loopback)? Binds a registered
                // target to the identity the peer actually proved so it can't point a route at an external box.
                // Loopback passes here because registration.targetProblem has already refused it from any peer
                // that is not on this machine (a loopback target names the GATEWAY's own ports); same-host
                // cross-service eviction is caught by the ownership check below.
                const certCoversHost = (cert, host) => {
                    if (!host) return false;
                    const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
                    if (h === '127.0.0.1' || h === 'localhost' || h === '::1') return true;
                    if (cert && cert.subject && String(cert.subject.CN).toLowerCase() === h) return true;
                    const san = (cert && cert.subjectaltname) || ''; // "DNS:host, IP Address:1.2.3.4"
                    return san.split(',').some(e => { const v = e.trim(); const i = v.indexOf(':'); return (i >= 0 ? v.slice(i + 1) : v).trim().toLowerCase() === h; });
                };
                // The certificate each node last registered with, so removing the node can revoke it.
                const nodeCertificates = new Map();
                internalApp.post('/register', requireIdentity(['backend', 'frontend']), (req, res) => {
                    const cert = req.socket.getPeerCertificate();
                    const cn = cert && cert.subject && cert.subject.CN;
                    const allowed = ROLE_ROUTES[cn];
                    const declared = Array.isArray(req.body && req.body.routes) ? req.body.routes : [];
                    // A registration with NO routes only ever EVICTS (handleRegistration removes the url from
                    // every group and re-adds nothing) — a legitimate service always declares its routes.
                    // Reject it so it can't be used as a pure-eviction primitive.
                    if (!declared.length) {
                        logger.warn(`[Gateway] [Internal] REGISTER DENIED: identity '${logSafe(cn)}' declared no routes (eviction-only)`);
                        return res.status(400).json({ error: 'At least one route must be declared.' });
                    }
                    const bad = declared.filter(r => !allowed || !allowed.has(r));
                    if (!allowed || bad.length) {
                        logger.warn(`[Gateway] [Internal] REGISTER DENIED: identity '${logSafe(cn)}' may not serve route(s): ${logSafe(bad.join(', ') || '(no routes declared)')}`);
                        return res.status(403).json({ error: 'One or more declared routes are not permitted for this identity.', routes: bad });
                    }
                    // The target URL must be well-formed and its HOST covered by the peer's certificate, so a peer
                    // can't register a target pointing at an attacker box or another host's address.
                    // ONE value from here on: `targetUrl` is what is validated, what ownership is looked
                    // up by, and what is written into the registry. A raw `req.body.url` that is not a
                    // string would otherwise be checked as an object (unowned) and stored as its
                    // stringification (somebody else's target) — the guard inspecting a different value
                    // than the sink receives.
                    // It is the CANONICAL origin (registration.normalizeTarget): spelling variants of one
                    // listener — a trailing path, `localhost` for `127.0.0.1`, an explicit default port —
                    // are one target, so none of them can slip past the ownership check below.
                    const target = registration.normalizeTarget(typeof (req.body && req.body.url) === 'string' ? req.body.url : '');
                    const problem = registration.targetProblem(target, req.socket.remoteAddress);
                    if (problem === 'loopback-from-remote') {
                        logger.warn(`[Gateway] [Internal] REGISTER DENIED: identity '${logSafe(cn)}' from ${logSafe(req.socket.remoteAddress)} declared a loopback target; only a node on this machine may`);
                        return res.status(403).json({ error: 'A loopback target may only be registered by a node on the gateway machine. Advertise the address of this node instead.' });
                    }
                    if (problem === 'plain-http-remote') {
                        logger.warn(`[Gateway] [Internal] REGISTER DENIED: identity '${logSafe(cn)}' declared a plain-HTTP target on another machine '${logSafe(target.url)}'`);
                        return res.status(403).json({ error: 'A node on another machine must serve HTTPS with its cluster certificate. Restart it so it listens with mTLS.' });
                    }
                    const targetUrl = target ? target.url : '';
                    const host = target ? target.host : null;
                    if (!host || !certCoversHost(cert, host)) {
                        logger.warn(`[Gateway] [Internal] REGISTER DENIED: identity '${logSafe(cn)}' target host '${logSafe(host || '(invalid url)')}' not covered by its certificate`);
                        return res.status(403).json({ error: 'Target URL host is invalid or not covered by your certificate identity.' });
                    }
                    // Taken out of the cluster from the admin panel: not put back by its own heartbeat.
                    // Compared on the canonical socket, like ownership: a re-spelled URL is the same node.
                    if (removedNodes.has(targetUrl) || removedNodes.list().some((u) => {
                        const r = registration.normalizeTarget(u);
                        return r && r.socket === target.socket;
                    })) {
                        logger.warn(`[Gateway] [Internal] REGISTER DENIED: '${logSafe(targetUrl)}' was removed from the cluster by an administrator`);
                        return res.status(403).json({ error: 'This node was removed from the cluster. Mint a new join token to admit it again.', code: 'node_removed' });
                    }
                    if (cert.fingerprint256) nodeCertificates.set(targetUrl, cert.fingerprint256);
                    // Ownership: a peer may only (re)register a target url that is unowned or already its own — it
                    // can NEVER touch (and thus evict) another identity's target (e.g. the backend's /api, which
                    // otherwise let a frontend evict it and capture /api/v1/auth via the `/` catch-all).
                    const owner = registration.conflictingOwner(targetOwner, targetUrl, cn);
                    if (owner) {
                        logger.warn(`[Gateway] [Internal] REGISTER DENIED: identity '${logSafe(cn)}' may not register target '${logSafe(targetUrl)}' owned by '${logSafe(owner)}'`);
                        return res.status(403).json({ error: 'That target is registered by another identity.' });
                    }
                    // Only the VALIDATED values travel on: the routes that passed ROLE_ROUTES and the
                    // url whose host the certificate covers. `req.body.name` is dropped entirely — the
                    // group's label is derived from the route and the authenticated CN.
                    handleRegistration({ url: targetUrl, routes: declared }, cn);
                    // When the node's cluster certificate expires, for Admin → Servers (QA X1-08).
                    if (cert && cert.valid_to) nodeCertExpiry.set(targetUrl, new Date(cert.valid_to).toISOString());
                    res.json({ success: true });
                });

                // Cluster cache purge: fan a backend's { tags, paths } out to EVERY registered frontend.
                //
                // The backend cannot do this itself across machines — it does not know where the frontend
                // nodes live (its frontendUrl is the gateway's public origin, whose /api prefix routes
                // straight back to the backend) and there may be N replicas. The registry right here is
                // the authority, so the gateway resolves the targets and delivers. See src/purge.js.
                //
                // Authorization is the same mTLS identity the rest of this listener requires: only a peer
                // holding a cluster-CA cert with CN=backend can reach it, and the only thing it can ask
                // for is cache INVALIDATION — never content injection.
                // Purges go to frontend nodes only, so the only identity accepted is CN=frontend. Rebuilt
                // when the cluster identity on disk is renewed (reloadingAgents).
                const purgeAgentSource = reloadingAgents({ caPath: MTLS_CA, keyPath: MTLS_KEY, certPath: MTLS_CERT }, {
                    build: (creds) => createUpstreamAgent(creds, ['frontend']),
                    onError: (e) => logger.error(`[Gateway] Failed to load the purge mTLS agent: ${e.message}`),
                });
                const purgeUpstreamAgent = () => {
                    const agent = purgeAgentSource.current();
                    if (!agent) throw new Error('no cluster identity to reach the frontend nodes with');
                    return agent;
                };
                internalApp.post('/purge', requireIdentity(['backend']), async (req, res) => {
                    // Express 4 does not catch async rejections, and this handler runs in the PRIMARY —
                    // which, unlike the workers, installs no unhandledRejection net. A purge must never be
                    // able to take the gateway down; answer 500 and let the backend degrade to TTL.
                    try {
                        const payload = purge.sanitizePurgePayload(req.body);
                        if (!payload.tags.length && !payload.paths.length) {
                            return res.status(400).json({ error: 'At least one tag or path must be given.' });
                        }
                        const targets = purge.collectFrontendTargets(registry);
                        if (!targets.length) {
                            // Not an error: a cluster whose frontend is down or has not registered yet
                            // simply keeps serving TTL-fresh content. Say it so it is diagnosable.
                            logger.warn('[Gateway] [Purge] no frontend node registered — content stays TTL-fresh');
                            return res.json({ targets: 0, delivered: 0, failed: 0 });
                        }
                        const out = await purge.fanOutPurge({
                            targets,
                            payload,
                            secret: ensureRevalidateSecret(),
                            agent: purgeUpstreamAgent()
                        });
                        if (out.failed) {
                            const why = out.results.filter((r) => !r.ok).map((r) => `${r.url} → ${r.status || r.error}`).join(', ');
                            logger.warn(`[Gateway] [Purge] ${out.delivered}/${targets.length} frontend node(s) purged; ${out.failed} could not be reached (they stay TTL-fresh): ${logSafe(why)}`);
                        } else {
                            logger.info(`[Gateway] [Purge] ${out.delivered}/${targets.length} frontend node(s) purged (${payload.tags.length} tag(s), ${payload.paths.length} path(s))`);
                        }
                        res.json({ targets: targets.length, delivered: out.delivered, failed: out.failed });
                    } catch (e) {
                        logger.error(`[Gateway] [Purge] failed: ${e.message}`);
                        if (!res.headersSent) res.status(500).json({ error: 'purge failed' });
                    }
                });

                // Self-repair for a cluster enrolled BEFORE the purge secret existed: a frontend node
                // that boots with cluster identity but no `revalidateSecret` asks for it here, over
                // this same mTLS channel, instead of waiting for an operator to re-enroll it. See
                // src/purge.js for why a CN=frontend certificate is the authorization.
                purge.mountRevalidateSecret(internalApp, { ensureSecret: ensureRevalidateSecret, logger });

                // New Info Endpoint
                internalApp.get('/info', requireIdentity(['backend']), (req, res) => {
                    syncConfigFromDisk();
                    const info = {
                        gatewayPort: config.gatewayPort || 3000,
                        sslEnabled: tlsMode.sslSwitchedOn(config.ssl),
                        siteUrl: config.siteUrl,
                        certInfo: null,
                        // What the workers REPORT they serve (each says so once it listens), so the panel shows
                        // the protocol visitors actually get, not only the switch: 'https', 'http', 'mixed'
                        // while workers reload, or null before any worker has reported.
                        serving: workerTransport.summary()
                    };

                    // Determine active cert path - ONLY from config, not from old auto-generated files
                    let certPath = null;
                    if (config.ssl && typeof config.ssl === 'object' && config.ssl.cert) {
                        certPath = path.resolve(__dirname, '../' + config.ssl.cert);
                    }

                    if (certPath && fs.existsSync(certPath)) {
                        try {
                            const { X509Certificate } = require('crypto');
                            const certBuffer = fs.readFileSync(certPath);
                            const x509 = new X509Certificate(certBuffer);

                            info.certInfo = {
                                commonName: x509.subject.split('\n').find(s => s.startsWith('CN='))?.replace('CN=', '') || 'Unknown',
                                issuer: x509.issuer.split('\n').find(s => s.startsWith('CN='))?.replace('CN=', '') || 'Unknown',
                                validFrom: x509.validFrom,
                                validTo: x509.validTo,
                                fingerprint: x509.fingerprint256 || x509.fingerprint,
                                serialNumber: x509.serialNumber,
                                type: (x509.issuer === x509.subject) ? 'self-signed' : 'custom' // Simplified type check
                            };
                            // Detect Let's Encrypt from the FULL issuer DN: real LE leaves carry
                            // "Let's Encrypt" in the issuer O= (the CN is the intermediate, e.g. R10/E5),
                            // and staging uses "(STAGING) Let's Encrypt". info.certInfo.issuer above is
                            // the CN only, so test the raw x509.issuer here.
                            if (/let'?s encrypt/i.test(x509.issuer) || /\(STAGING\)/i.test(x509.issuer)) info.certInfo.type = 'letsencrypt';
                        } catch (e) {
                            info.certInfo = { error: 'Failed to parse certificate', details: e.message };
                        }
                    } else if (info.sslEnabled) {
                        info.certInfo = { type: 'none', message: 'SSL enabled but no certificate found' };
                    }

                    res.json(info);
                });

                // What a node on another machine needs to keep its own copy of the edge wiring current: the
                // site address the backend last pushed, the public port, and the protocol the workers serve.
                // A frontend node polls it (frontend/src/lib/edgeSync.ts) and rewrites its siteUrl /
                // gatewaySsl / internalApiUrl itself, so changing the address or the TLS switch from the
                // panel no longer leaves every other machine pointing at the old one (zero config).
                internalApp.get('/edge-info', requireIdentity(['frontend', 'backend']), (req, res) => {
                    syncConfigFromDisk();
                    res.set('Cache-Control', 'no-store');
                    res.json({
                        siteUrl: isValidSiteOrigin(config.siteUrl) ? config.siteUrl : null,
                        gatewayPort: parseInt(config.gatewayPort, 10) || FINAL_PORT,
                        sslEnabled: tlsMode.sslSwitchedOn(config.ssl),
                        serving: workerTransport.summary(),
                    });
                });

                // ── The cluster from the admin panel (backend routes/cluster.ts → here, backend identity) ──────
                // What `scripts/cluster.js info | tokens | token | revoke-tokens` show and do, plus taking a
                // node out. The backend has already checked who asks (password + two-factor code).
                const TOKENS_FILE = path.resolve(__dirname, '../cluster-tokens.json');
                const clusterInitialized = () => fs.existsSync(path.join(CERTS_DIR, 'cluster-ca.key'));
                // The nodes with the expiry of the certificate each presented when it registered (null for a
                // node not seen since this gateway started), and the gateway's own identity (QA X1-08).
                const nodesWithCerts = () => clusterAdmin.describeNodes(registry, targetOwner)
                    .map((n) => ({ ...n, certExpiresAt: nodeCertExpiry.get(n.url) || null }));
                const certExpiry = (file) => {
                    try { return new Date(new (require('crypto').X509Certificate)(fs.readFileSync(file)).validTo).toISOString(); } catch { return null; }
                };
                const gatewaySelf = () => ({
                    advertiseHost: config.gatewayAdvertiseHost || null,
                    port: parseInt(config.gatewayPort, 10) || FINAL_PORT,
                    serving: workerTransport.summary(),
                    certExpiresAt: certExpiry(MTLS_CERT),
                    caExpiresAt: certExpiry(MTLS_CA),
                });
                const caFingerprintNow = () => clusterCa.caFingerprint(fs.readFileSync(path.join(CERTS_DIR, 'cluster-ca.crt'), 'utf8'));
                internalApp.get('/cluster', requireIdentity(['backend']), (req, res) => {
                    if (!clusterInitialized()) return res.json({ initialized: false, gateway: gatewaySelf(), nodes: nodesWithCerts(), tokens: [], removed: removedNodes.list(), forwards: forwarder.status() });
                    res.json({
                        initialized: true,
                        advertiseHost: config.gatewayAdvertiseHost || null,
                        enrollPort: config.gatewayEnrollPort || ((config.gatewayInternalPort || 3100) + 1),
                        caFingerprint: caFingerprintNow(),
                        gateway: gatewaySelf(),
                        nodes: nodesWithCerts(),
                        tokens: clusterCa.tokenStore(TOKENS_FILE).list().filter((t) => !t.used && !t.expired),
                        removed: removedNodes.list(),
                        forwards: forwarder.status(),
                    });
                });
                // The ports forwarded to the backend node, as listening now, and replacing them (the backend
                // has already checked who asks: an administrator, with their password).
                internalApp.get('/tcp-forwards', requireIdentity(['backend']), (req, res) => {
                    res.json({ forwards: forwarder.status() });
                });
                internalApp.post('/tcp-forwards', requireIdentity(['backend']), (req, res) => {
                    syncConfigFromDisk();
                    // The backend names the port its inbound SMTP listener holds, when it is not one of the
                    // standard mail ports; that is the only other port a forward may reach.
                    const mailPorts = tcpForward.sanitizeMailPorts(req.body && req.body.mailPorts);
                    const checked = tcpForward.sanitizeForwards(req.body && req.body.forwards, reservedPorts(), mailPorts);
                    if (checked.error) return res.status(400).json({ error: checked.error, code: 'cluster_invalid_forward' });
                    try {
                        config.tcpForwards = checked.value;
                        // Kept with the forwards that use it, so the next boot accepts what was accepted now.
                        const used = mailPorts.filter((p) => checked.value.some((f) => f.targetPort === p));
                        if (used.length) config.tcpForwardMailPorts = used; else delete config.tcpForwardMailPorts;
                        writeGatewayConfig(GATEWAY_CONFIG_PATH, configToWrite());
                    } catch (e) {
                        return res.status(500).json({ error: `could not save the forwards: ${e.message}` });
                    }
                    forwarder.apply(checked.value);
                    logger.info(`[Gateway] [Forward] ${checked.value.length} forward(s) set from the admin panel`);
                    // Binding is asynchronous: give the listeners a moment so the answer says what happened.
                    setTimeout(() => res.json({ forwards: forwarder.status() }), 300);
                });
                internalApp.post('/cluster/token', requireIdentity(['backend']), (req, res) => {
                    if (!clusterInitialized()) return res.status(409).json({ error: 'This gateway has no cluster CA yet.', code: 'cluster_not_initialized' });
                    const role = req.body && req.body.role;
                    if (role !== 'backend' && role !== 'frontend') return res.status(400).json({ error: 'role is backend or frontend', code: 'cluster_invalid_role' });
                    const ttl = clusterAdmin.ttlMinutes(req.body.ttlMinutes);
                    if (ttl === null) return res.status(400).json({ error: `ttlMinutes is a whole number from 1 to ${clusterAdmin.MAX_TTL_MIN}`, code: 'cluster_invalid_ttl' });
                    const host = clusterAdmin.pinnedHost(req.body.host);
                    if (host === undefined) return res.status(400).json({ error: 'host is an IP address or a DNS name', code: 'cluster_invalid_host' });
                    const token = clusterCa.tokenStore(TOKENS_FILE).mint(role, { ttlMs: ttl * 60000, host });
                    const readmitted = host ? removedNodes.clearHost(host) : 0;
                    const enrollPort = config.gatewayEnrollPort || ((config.gatewayInternalPort || 3100) + 1);
                    const gatewayHost = config.gatewayAdvertiseHost || '127.0.0.1';
                    // Only values the gateway chose are logged (the request's own fields are in the backend's audit log).
                    const roleLabel = role === 'backend' ? 'backend' : 'frontend';
                    logger.info(`[Gateway] [Cluster] join token minted from the admin panel: role=${roleLabel} ${host ? 'host-pinned' : 'unpinned'}`);
                    res.json({
                        token, role, host, readmitted,
                        expiresAt: new Date(Date.now() + ttl * 60000).toISOString(),
                        command: clusterAdmin.joinCommand({ role, gatewayHost, enrollPort, token, caFingerprint: caFingerprintNow(), host }),
                    });
                });
                internalApp.post('/cluster/tokens/revoke', requireIdentity(['backend']), (req, res) => {
                    clusterCa.tokenStore(TOKENS_FILE).revokeAll();
                    logger.info('[Gateway] [Cluster] every outstanding join token revoked from the admin panel');
                    res.json({ revoked: true });
                });
                internalApp.post('/cluster/nodes/remove', requireIdentity(['backend']), (req, res) => {
                    const url = String((req.body && req.body.url) || '');
                    // The node as the registry knows it: what is removed and logged is the registry's own value.
                    const known = clusterAdmin.describeNodes(registry, targetOwner).find((n) => n.url === url);
                    if (!known) return res.status(404).json({ error: 'No registered node has that address.', code: 'cluster_node_not_found' });
                    const nodeUrl = known.url;
                    // A request through this very node removing it is still fine: the registry changes for the
                    // NEXT requests; the backend answering now finishes its answer.
                    const routes = clusterAdmin.removeNode(registry, targetOwner, nodeUrl);
                    removedNodes.add(nodeUrl);
                    // Its certificate goes with it: one node, whichever port it comes back on.
                    if (nodeCertificates.has(nodeUrl)) removedNodes.addCertificate(nodeCertificates.get(nodeUrl));
                    saveRegistry();
                    broadcastRegistry();
                    logger.info(`[Gateway] [Cluster] a ${known.role === 'frontend' ? 'frontend' : 'backend'} node was removed from the admin panel (${Number(routes)} route(s))`);
                    res.json({ removed: nodeUrl, routes });
                });

                // New Cert Upload Endpoint
                internalApp.post('/cert-upload', requireIdentity(['backend']), (req, res) => {
                    const { key, cert } = req.body;
                    if (!key || !cert) return res.status(400).json({ error: 'Key and Cert required' });

                    try {
                        const importedDir = path.resolve(__dirname, '../ssl/live/imported');
                        // SECURITY (H8): the dir holds a private key — keep it owner-only (0700).
                        if (!fs.existsSync(importedDir)) fs.mkdirSync(importedDir, { recursive: true, mode: 0o700 });

                        const keyPath = path.join(importedDir, 'privkey.pem');
                        const certPath = path.join(importedDir, 'fullchain.pem');

                        // SECURITY (H8): write the private key owner-only. writeFileSync's mode is
                        // ignored if the file already exists, so also chmod 0600 right after
                        // (best-effort — chmod is a no-op/throws on some Windows setups).
                        fs.writeFileSync(keyPath, key, { mode: 0o600 });
                        try { fs.chmodSync(keyPath, 0o600); } catch (e) { /* chmod unsupported (e.g. Windows) */ }
                        fs.writeFileSync(certPath, cert);

                        // Update Config. The certificate is STORED; the on/off switch stays as it was
                        // (tls-mode normalizeSsl): installing a certificate on a gateway that serves HTTP
                        // behind a proxy must not switch it to HTTPS and cut the proxy off. HTTPS is turned
                        // on explicitly (POST /config-update sslEnabled, Admin → Security).
                        syncConfigFromDisk();
                        config.ssl = tlsMode.normalizeSsl(config.ssl);
                        config.ssl.key = './ssl/live/imported/privkey.pem';
                        config.ssl.cert = './ssl/live/imported/fullchain.pem';

                        if (config.ssl.enabled) {
                            global.sslOptions = {
                                key: config.ssl.key,
                                cert: config.ssl.cert
                            };
                        }

                        // Save Config
                        writeGatewayConfig(GATEWAY_CONFIG_PATH, configToWrite());

                        // Restart Workers directly (we are in Primary process) — a moment after answering:
                        // the answer travels back to the panel THROUGH a worker, and reloading them at once
                        // cut it off (QA X1-02: "the call returns no body").
                        setTimeout(restartGateway, RELOAD_AFTER_ANSWER_MS);

                        logger.info('[Gateway] [Internal] Certificate uploaded and config updated.');
                        res.json({ success: true });
                    } catch (e) {
                        logger.error(`[Gateway] [Internal] Cert Upload Error: ${e.message}`);
                        res.status(500).json({ error: e.message });
                    }
                });

                // Multisite: one certificate per site address, selected by SNI (src/site-certs.js). Stored
                // owner-only next to the main certificate; the workers pick it up without a restart.
                internalApp.post('/site-cert', requireIdentity(['backend']), (req, res) => {
                    const { host, key, cert } = req.body || {};
                    try {
                        const stored = siteCerts.writeSiteCert(siteCerts.defaultSitesDir(), host, key, cert);
                        if (stored === 'written') logger.info(`[Gateway] [Internal] Site certificate installed for ${String(siteCerts.cleanHost(host)).replace(/\n/g, '').replace(/\r/g, '')}.`);
                        res.json({ success: true, stored });
                    } catch (e) {
                        res.status(400).json({ error: e.message });
                    }
                });
                internalApp.post('/site-cert-remove', requireIdentity(['backend']), (req, res) => {
                    const { host } = req.body || {};
                    if (!siteCerts.cleanHost(host)) return res.status(400).json({ error: 'not a site address' });
                    const removed = siteCerts.removeSiteCert(siteCerts.defaultSitesDir(), host);
                    if (removed) logger.info(`[Gateway] [Internal] Site certificate removed for ${String(siteCerts.cleanHost(host)).replace(/\n/g, '').replace(/\r/g, '')}.`);
                    res.json({ success: true, removed });
                });

                // New Config Update Endpoint
                internalApp.post('/config-update', requireIdentity(['backend']), (req, res) => {
                    const { port, sslEnabled, siteUrl } = req.body || {};

                    // Everything below is persisted to gateway-config.json: refuse a malformed value here
                    // rather than writing it and failing at the next boot.
                    const newPort = port ? portOrNull(port) : null;
                    if (port && newPort === null) return res.status(400).json({ error: 'port must be an integer between 1 and 65535' });
                    const newOrigin = siteUrl ? siteOriginOrNull(siteUrl) : null;
                    if (siteUrl && !isValidSiteOrigin(newOrigin)) return res.status(400).json({ error: 'siteUrl must be an http(s) origin' });
                    // A switch is a boolean: the string "false" is truthy and used to turn HTTPS on.
                    if (typeof sslEnabled !== 'undefined' && typeof sslEnabled !== 'boolean') return res.status(400).json({ error: 'sslEnabled must be true or false' });

                    try {
                        // Update Config Object — the file's current content, not the boot-time copy.
                        syncConfigFromDisk();
                        const oldPort = parseInt(config.gatewayPort, 10) || FINAL_PORT;
                        if (newPort !== null) config.gatewayPort = newPort;
                        // `ssl: false` stays OFF ({ enabled: false }). It used to become `{}`, which every
                        // reader takes as "on, auto-generate": a mere change of the site address turned
                        // HTTPS on at the next restart (tls-mode normalizeSsl).
                        config.ssl = tlsMode.normalizeSsl(config.ssl);
                        if (typeof sslEnabled !== 'undefined') config.ssl.enabled = !!sslEnabled;

                        // Update siteUrl logic (Gateway side)
                        if (newOrigin && isValidSiteOrigin(newOrigin)) {
                            config.siteUrl = newOrigin;
                        } else if (config.siteUrl && (newPort !== null || typeof sslEnabled !== 'undefined')) {
                            // The backend sent no address: follow the port / TLS change only when the address
                            // names this gateway's own listener (tls-mode followGatewaySiteUrl), never the
                            // address of a proxy or tunnel in front of it.
                            config.siteUrl = tlsMode.followGatewaySiteUrl(config.siteUrl, {
                                oldPort,
                                newPort: parseInt(config.gatewayPort, 10) || oldPort,
                                https: config.ssl.enabled,
                            });
                        }

                        // Save Config
                        writeGatewayConfig(GATEWAY_CONFIG_PATH, configToWrite());

                        // Restart Workers directly (we are in Primary process) — a moment after answering:
                        // the answer travels back to the panel THROUGH a worker, and reloading them at once
                        // cut it off (QA X1-02: "the call returns no body").
                        setTimeout(restartGateway, RELOAD_AFTER_ANSWER_MS);

                        logger.info('[Gateway] [Internal] Configuration updated via API.');
                        res.json({ success: true, siteUrl: config.siteUrl });
                    } catch (e) {
                        logger.error(`[Gateway] [Internal] Config Update Error: ${e.message}`);
                        res.status(500).json({ error: e.message });
                    }
                });

                // The site's addresses, pushed by the backend (CN=backend only) for the edge check every
                // worker runs. Stored in HOST_POLICY_FILE; workers notice the new modification time on
                // their own, so - unlike /config-update - nothing is restarted. The answer carries what
                // the workers' edge refused. See src/host-edge.js.
                hostEdge.mountHostPolicyPush(internalApp, { requireIdentity, file: HOST_POLICY_FILE, logger, refusals: () => edgeRefusals.list() });

                const internalOptions = {
                    key: fs.readFileSync(MTLS_KEY),
                    cert: fs.readFileSync(MTLS_CERT),
                    ca: fs.readFileSync(MTLS_CA),
                    requestCert: true,
                    rejectUnauthorized: true
                };

                const gatewayInternalPort = config.gatewayInternalPort || 3100;
                // SECURITY: the internal control plane (cert-upload / config-update / worker-restart) is
                // only reached by the local backend, so bind loopback by default rather than every
                // interface. Multi-node deployments may set gatewayInternalBind to a specific
                // cluster/advertise interface; do NOT default to 0.0.0.0.
                const gatewayInternalBind = config.gatewayInternalBind || '127.0.0.1';
                installClientAbortGuard(https.createServer(internalOptions, internalApp)).listen(gatewayInternalPort, gatewayInternalBind, () => {
                    logger.info(`[Gateway] [Internal] 🛡️ SECURE mTLS Internal Server on ${gatewayInternalBind}:${gatewayInternalPort}`);
                });
            } catch (e) { logger.error(`[Gateway] [Internal] Error: ${e.message}`); }
        } else {
            logger.warn(`[Gateway] [Internal] ⚠️ mTLS certificates not found. Server NOT STARTED.`);
        }
    }

    // Token-enrollment listener (bootstrap trust). A brand-new backend/frontend node has no client cert
    // yet, so it cannot use the mTLS /register path above. Instead it makes ONE tokened call here: it
    // presents a single-use join token (minted by `cluster:token`) plus a CSR, and receives a signed
    // CN=<role> identity cert + the cluster CA back. From then on it uses that identity for mTLS
    // registration/health/proxy. This is a SEPARATE https listener that does NOT request a client cert
    // (the enrolling node has none) — the token is the authorization; the mTLS /register server stays
    // strict (rejectUnauthorized:true) and untouched.
    function startEnrollServer() {
        const CA_CRT = path.join(CERTS_DIR, 'cluster-ca.crt');
        const CA_KEY = path.join(CERTS_DIR, 'cluster-ca.key');
        const SRV_KEY = path.join(CERTS_DIR, 'gateway-internal.key');
        const SRV_CRT = path.join(CERTS_DIR, 'gateway-internal.crt');
        if (![CA_CRT, CA_KEY, SRV_KEY, SRV_CRT].every((p) => fs.existsSync(p))) {
            logger.warn('[Gateway] [Enroll] ⚠️ cluster CA/identity not found — token enrollment DISABLED. Run: node scripts/cluster.js init');
            return;
        }
        const https = require('https');
        const caCertPem = fs.readFileSync(CA_CRT, 'utf8');
        const caKeyPem = fs.readFileSync(CA_KEY, 'utf8');
        const store = clusterCa.tokenStore(path.resolve(__dirname, '../cluster-tokens.json'));

        const enrollApp = express();
        enrollApp.use(express.json({ limit: '64kb' }));
        // Tokens are high-entropy + single-use + TTL-bound; a modest rate limit caps brute-force noise.
        enrollApp.use(rateLimit({ windowMs: 60000, max: 30, standardHeaders: true, legacyHeaders: false }));

        enrollApp.get('/enroll/health', (req, res) => res.json({ ok: true, role: 'gateway-enroll' }));
        enrollApp.post('/enroll', (req, res) => {
            const { role, token, advertiseHost, csr } = req.body || {};
            if (!role || !token || !csr) return res.status(400).json({ error: 'role, token and csr are required' });
            if (!['backend', 'frontend'].includes(role)) return res.status(400).json({ error: 'invalid role' });
            const chk = store.consume(token, role);
            if (!chk.ok) {
                logger.warn(`[Gateway] [Enroll] REJECT ${role} from ${req.socket.remoteAddress}: ${chk.reason}`);
                return res.status(403).json({ error: chk.reason });
            }
            try {
                // SECURITY (#11): CN is forced to the token's role (not the CSR). The SAN must NOT be
                // attacker-controlled — a join-token holder could otherwise put ANY host in advertiseHost and
                // mint a cluster-CA cert that impersonates the gateway to the frontend (on-path MITM of SSR
                // traffic). The authoritative host is the one the TOKEN pinned; if the token pinned a host,
                // the client's advertiseHost must equal it. If the token did NOT pin one, we only allow a SAN
                // for the address the node is actually connecting FROM — never an arbitrary declared host.
                const peerHost = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
                let sanHost;
                if (chk.host) {
                    if (advertiseHost && advertiseHost !== chk.host) {
                        logger.warn(`[Gateway] [Enroll] DENIED ${logSafe(role)}: advertiseHost '${logSafe(advertiseHost)}' != token-pinned host '${logSafe(chk.host)}'`);
                        return res.status(400).json({ error: 'advertiseHost does not match the host pinned by the enrollment token.' });
                    }
                    sanHost = chk.host;
                } else {
                    if (advertiseHost && advertiseHost !== peerHost) {
                        logger.warn(`[Gateway] [Enroll] DENIED ${logSafe(role)}: unpinned token; advertiseHost '${logSafe(advertiseHost)}' != connecting address '${logSafe(peerHost)}'`);
                        return res.status(400).json({ error: 'This token did not pin an advertise host; mint a host-pinned token, or connect from the advertised host.' });
                    }
                    sanHost = advertiseHost || peerHost;
                }
                const sans = [sanHost].filter(Boolean);
                const certPem = clusterCa.signCsr({ caKeyPem, caCertPem, csrPem: csr, cn: role, sans });
                logger.info(`[Gateway] [Enroll] ISSUED CN=${role} advertiseHost=${advertiseHost || '-'} to ${req.socket.remoteAddress}`);
                return res.json({
                    cert: certPem,
                    ca: caCertPem,
                    // What the node is told (src/cluster-admin.js enrollmentConfig): the gateway secret
                    // goes to a BACKEND node only.
                    config: clusterAdmin.enrollmentConfig(role, {
                        gatewaySecret: GATEWAY_SECRET,
                        gatewayPort: config.gatewayPort || 3000,
                        gatewayInternalPort: config.gatewayInternalPort || 3100,
                        siteUrl: config.siteUrl || null,
                        // Cache-purge secret. It rides the ENROLLMENT channel precisely so a frontend on
                        // its own machine can authenticate purges from its own wordjs-config.json — the
                        // old code read it out of the backend's config file, which only exists when the
                        // two share a disk, so cross-machine purges could never be authenticated.
                        revalidateSecret: ensureRevalidateSecret()
                    })
                });
            } catch (e) {
                logger.error(`[Gateway] [Enroll] signing failed: ${e.message}`);
                return res.status(500).json({ error: 'certificate signing failed' });
            }
        });

        const enrollPort = config.gatewayEnrollPort || ((config.gatewayInternalPort || 3100) + 1);
        const bind = config.gatewayInternalBind || '127.0.0.1';
        // Present the CHAIN (identity cert + cluster CA), not just the leaf: a joining node has no trust
        // anchor yet, so it reads the CA out of this handshake, accepts it only if its SHA-256 equals the
        // --ca-hash the operator pinned, and then makes the tokened call verified against it
        // (scripts/node-join.js). The CA certificate is public; its key never leaves CERTS_DIR.
        const srvChain = `${fs.readFileSync(SRV_CRT, 'utf8').trim()}\n${caCertPem.trim()}\n`;
        const srv = installClientAbortGuard(https.createServer({ key: fs.readFileSync(SRV_KEY), cert: srvChain }, enrollApp));
        srv.on('error', (e) => logger.error(`[Gateway] [Enroll] listener error on ${bind}:${enrollPort}: ${e.message}`));
        srv.listen(enrollPort, bind, () => logger.info(`[Gateway] [Enroll] 🎟️  token-enrollment server on ${bind}:${enrollPort}`));
    }

} else {
    // WORKER PROCESS

    // SAFETY NET: Prevent unhandled errors from crashing the worker
    process.on('uncaughtException', (err) => {
        logger.error(`[Gateway] Worker ${process.pid} Uncaught Exception: ${err.message}`);
        if (err.code === 'ECONNABORTED' || err.code === 'EPIPE' || isClientAbort(err)) {
            // These are common network errors, log them but don't exit
            return;
        }
        // For other fatal errors, we should probably exit and let cluster respawn
        console.error(err);
        process.exit(1);
    });

    process.on('unhandledRejection', (reason, promise) => {
        logger.error(`[Gateway] Worker ${process.pid} Unhandled Rejection at: ${promise} reason: ${reason}`);
    });

    const app = express();
    // Which fronting proxy the public listener believes for the client address (unset: none, the socket
    // peer is the client). req.ip — the rate limit's key — and the X-Forwarded-For the backend reads
    // both follow it (src/runtime-settings.js).
    app.set('trust proxy', TRUST_PROXY);
    const trustsProxy = runtimeSettings.trustsAnyProxy(TRUST_PROXY);
    const warnUntrustedProxy = runtimeSettings.createUntrustedProxyWarning(TRUST_PROXY, logger);
    let workerRegistry = new Map();

    // THE WORKER IS THE PROCESS THAT ROUTES, so it is the process whose registry view must be DERIVED
    // — and it has TWO sources: the file it reads at boot (below) and the primary's broadcast. Both go
    // through the SAME normalizer, routing.hydrateRegistry, which re-derives the group label from the
    // prefix instead of spreading whatever `name` the source carried. The `{ ...v }` these two call
    // sites used to share is exactly how the #22 fix stopped one process short: the primary's loader
    // re-derived the label, the worker copied the file's, and the worker is the one resolveTarget runs
    // in — the value that was checked and the value that was used were different objects. A THIRD
    // source added later must call hydrateRegistry too; gateway/test/worker-registry.test.js reads
    // this file and fails if any registry Map in the worker is built any other way.
    const loadWorkerRegistry = () => {
        try {
            if (fs.existsSync(REGISTRY_FILE)) {
                const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
                workerRegistry = routing.hydrateRegistry(data, workerRegistry);
            }
        } catch (e) {
            console.error('[Gateway Worker] Failed to load worker registry:', e.message);
        }
    };

    process.on('message', (message) => {
        if (message.type === 'REGISTRY_UPDATE') {
            workerRegistry = routing.hydrateRegistry(message.registry, workerRegistry);
        }
    });

    loadWorkerRegistry();

    const proxy = createProxyServer();

    const MTLS_CA = path.join(CERTS_DIR, 'cluster-ca.crt');
    const MTLS_KEY = path.join(CERTS_DIR, 'gateway-internal.key');
    const MTLS_CERT = path.join(CERTS_DIR, 'gateway-internal.crt');

    // One verifying agent per upstream ROLE (src/proxy-config.js upstreamAgents): an https target is
    // only accepted when its certificate names the role that owns the route the request resolved to.
    // Read from disk, and read again whenever the cluster identity appears or is renewed: a worker that
    // started before the node had its certificate used to stay without one, and every call to a backend
    // that had since turned mutual TLS on failed with CERTIFICATE_REQUIRED (reloadingAgents).
    const proxyAgentSource = reloadingAgents({ caPath: MTLS_CA, keyPath: MTLS_KEY, certPath: MTLS_CERT }, {
        onLoad: (how) => logger.info(`[Gateway] Worker ${process.pid} mTLS ${how === 'loaded' ? 'ENABLED' : 'identity reloaded'} for upstream.`),
        onError: (e) => logger.error(`[Gateway] Worker ${process.pid} could not load the mTLS identity: ${e.message}`),
    });
    proxyAgentSource.current();
    // The agent for one resolved upstream: plain keep-alive for http, the role's verifying agent for
    // https — and null (refuse) for an https target whose role has no agent. The one exception is the
    // pre-install bootstrap on a gateway that has no cluster identity yet: there is nothing to verify
    // with, and it only ever dials this machine's loopback (false = Node's default agent, as before).
    const agentFor = (upstream) => {
        if (!upstream.target.startsWith('https:')) return httpKeepAliveAgent;
        const proxyAgents = proxyAgentSource.current();
        if (proxyAgents) return proxyAgents.forRole(upstream.role) || null;
        return upstream.bootstrap ? false : null;
    };
    // The TLS options for one proxied call. http-proxy turns a false `secure` into a per-request
    // rejectUnauthorized of false; the verifying agent's own options happen to win Node's merge, so the
    // check still ran, but only because of that merge order. The option is therefore left unset (http-proxy
    // then asks for verification too), and only the identity-less pre-install bootstrap — no cluster CA to
    // verify against, loopback only — turns verification off, explicitly and here alone.
    const tlsFor = (agent) => (agent === false ? { secure: false } : {});

    const requireAuth = (req, res, next) => {
        // Never accept the shipped public default as valid auth: an unconfigured gateway must not
        // expose management endpoints to anyone who knows the default string.
        if (GATEWAY_SECRET === 'secure-your-gateway-secret') {
            return res.status(503).json({ error: 'Gateway management disabled: configure gatewaySecret.' });
        }
        // Header ONLY — the secret must not travel in the query string (it leaks via access logs,
        // Referer headers and browser history). Compare in constant time to avoid a timing oracle.
        const provided = req.headers['x-gateway-secret'] || '';
        const a = Buffer.from(String(provided));
        const b = Buffer.from(GATEWAY_SECRET);
        if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        next();
    };

    // THE EDGE ADDRESS CHECK - first, before anything spends work on the request or proxies it. An
    // address the site does not answer gets the static 421 page (or the API's JSON 421), a redirect
    // alias gets its 308, a repeated or malformed Host gets 400 (src/host-edge.js). The policy is the
    // one the backend pushed; until it pushes, nothing is enforced. forwardedHostIsMarker is off here
    // because frontend nodes address this listener by IP for SSR and relay the public host in
    // X-Forwarded-Host, which pinForwardedHeaders discards before it could reach anyone (unless the node
    // is a hop host-policy trusts, as the backend would). What it refuses is reported to the primary, which
    // hands it to the backend (Settings → Site address, Recently refused): the backend never sees it.
    const edgePolicy = hostEdge.createPushedPolicySource({ file: HOST_POLICY_FILE, logger });
    const edgeRefused = hostEdge.createReportingRefusals({
        send: (message) => { if (typeof process.send === 'function' && process.connected) process.send(message); },
    });
    // Multisite: the registered frontend nodes are relays for the address of their server-side reads
    // (host-edge.js relayAuthority), so another site of the network renders with its own data.
    const relayPeers = () => hostEdge.frontendRelayPeers(workerRegistry, routing.prefixOwner, () => {
        const pol = edgePolicy.get();
        return pol && typeof pol.ownAddresses === 'function' ? pol.ownAddresses() : [];
    });
    // The proof a frontend node's relayed reads carry (hostEdge.relayProof), from the cluster's revalidate
    // secret. The primary may mint that secret after this worker started, so it is re-read from disk —
    // at most every few seconds, and only while it is missing.
    let relayKeyCache = { value: null, checkedAt: 0 };
    const relayKey = () => {
        if (relayKeyCache.value) return relayKeyCache.value;
        if (Date.now() - relayKeyCache.checkedAt < 5000) return null;
        const secret = config.revalidateSecret || syncConfigFromDisk().revalidateSecret;
        relayKeyCache = { value: hostEdge.relayProof(secret ? String(secret) : ''), checkedAt: Date.now() };
        return relayKeyCache.value;
    };
    const edge = hostEdge.createHostEdge({ getPolicy: edgePolicy.get, logger, forwardedHostIsMarker: false, refused: edgeRefused, relayPeers, relayKey });
    app.use((req, res, next) => {
        if (!edge.handle(req, res)) next();
    });

    // CSP restored (was `contentSecurityPolicy: false`): mirror the backend's policy shape so the gateway's
    // own responses carry the same headers the app already tolerates (Next/Puck need unsafe-inline/eval).
    // Proxied responses keep the upstream's own CSP — the upstream writes headers last, so its policy wins.
    app.use(helmet(helmetOptions));
    // The gateway secret is no longer accepted in the query string (header-only now), so there is no
    // credential to redact and we log every request — the old skip let an attacker suppress logging
    // for any request just by appending ?secret=. The line format (src/access-log.js) is `combined` with
    // query VALUES redacted and the Referer dropped: reset/verification links carry their token there.
    app.use(morgan(accessLogFormat, {
        stream: { write: (msg) => logger.info(msg.trim()) }
    }));
    const shouldCompress = (req, res) => {
        if ((req.headers['accept'] || '').includes('text/event-stream') || res.getHeader('Content-Type') === 'text/event-stream') {
            return false;
        }
        return compression.filter(req, res);
    };
    app.use(compression({ filter: shouldCompress }));

    // Public-listener rate limit (audit 2026-08-08 P1): the edge was unbounded — only enrollment was
    // capped. Coarse per-IP cap mirroring the backend's limiter; fails OPEN on store loss (logged in
    // rate-limit.js), and keys on the socket peer (Express default trust proxy = false) so a client
    // cannot rotate X-Forwarded-For past it. Mounted before routing so it covers proxied traffic too.
    const { createPublicLimiter } = require('./rate-limit');
    app.use((req, res, next) => { warnUntrustedProxy(req); next(); });
    const ssrReadProof = () => {
        const secret = config.revalidateSecret;
        return secret ? crypto.createHmac('sha256', String(secret)).update('wordjs-ssr-read-v1').digest() : null;
    };
    const isSsrRead = (req) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return false;
        const expected = ssrReadProof();
        const given = Buffer.from(String(req.headers['x-wordjs-ssr'] || ''), 'hex');
        return !!expected && given.length === expected.length && crypto.timingSafeEqual(given, expected);
    };
    app.use(createPublicLimiter(config, logger, { isSsrRead }));

    app.get('/gateway-status', requireAuth, (req, res) => {
        res.send('<h1>Gateway Active</h1>');
    });

    // Longest-prefix selection, OWNER-AWARE, in src/routing.js (audit #22). The inline version this
    // replaced routed by prefix length alone, so an evicted '/api' let the frontend's '/' catch-all
    // inherit the entire API surface — credentials included — for as long as the backend was down.
    const getTarget = (url) => routing.resolveUpstream(workerRegistry, url);

    /**
     * Pre-install bootstrap route to the services on THIS machine.
     *
     * Split mode starts gateway + backend + frontend together on a box that has never been set up. With
     * no cluster identity issued, the mTLS control plane cannot start, so neither service can register,
     * so the registry is empty and EVERY route 404s — including the install wizard the operator needs in
     * order to create those very certificates. That deadlock made a fresh split install impossible.
     *
     * It only ever points at 127.0.0.1 on THIS host (no remote surface), and only engages while the
     * service that owns the route has not registered even once. So on a healthy cluster — including a
     * dedicated separate-mode gateway whose peers live on other machines — an unknown path still 404s
     * as before; this never becomes a blanket "proxy everything to localhost".
     */
    // The ports come from the gateway config, else from THIS install's backend config (split mode: one
    // tree, one config in backend/), else the defaults. With the defaults alone, a second install on the
    // same host routed to the FIRST install's services before its own setup (QA S3-18).
    const siblingConfig = (() => {
        try { return JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../backend/wordjs-config.json'), 'utf8')) || {}; }
        catch { return {}; }
    })();
    const portOf = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 65536 ? Number(v) : null);
    const BOOTSTRAP_PORT = {
        backend: config.backendPort || portOf(siblingConfig.port) || 4000,
        frontend: config.frontendPort || portOf(siblingConfig.frontendPort) || 3001,
    };
    // Each peer picks HTTPS-with-mTLS or plain HTTP ONCE, at its own startup, from whether its identity
    // is on disk. In split mode all three start together, so the same look taken HERE, at gateway
    // startup, matches what they chose. Deciding per request instead would be wrong for exactly the
    // window this bootstrap exists to cover: the installer writes the certificates while the peers are
    // already running as plain HTTP, and a request sent as TLS into that socket dies with ECONNRESET.
    const IDENTITY = {
        backend: path.resolve(__dirname, '../../backend/certs/backend.crt'),
        frontend: path.resolve(__dirname, '../../frontend/certs/frontend.crt')
    };
    const bootScheme = {
        backend: fs.existsSync(IDENTITY.backend) ? 'https' : 'http',
        frontend: fs.existsSync(IDENTITY.frontend) ? 'https' : 'http'
    };
    const bootstrapUrl = (service) => `${bootScheme[service]}://127.0.0.1:${BOOTSTRAP_PORT[service]}`;
    // …and if that snapshot is ever wrong (peers started at different times), flip on the first
    // connection-level failure so the next request lands instead of failing forever.
    const flipScheme = (target) => {
        for (const service of Object.keys(bootScheme)) {
            if (target === bootstrapUrl(service)) {
                bootScheme[service] = bootScheme[service] === 'https' ? 'http' : 'https';
                logger.warn(`[Gateway] bootstrap target for ${service} spoke the other protocol — retrying as ${bootScheme[service]}`);
                return true;
            }
        }
        return false;
    };
    // Which local service owns this path — the SAME classification the proxy uses (routing.js), not a
    // second hand-kept prefix list. The old copy dropped '/public' (so the UI framework stylesheet
    // bootstrapped to Next and 404'd) and did not know '/api/revalidate' is a Next route, which is the
    // dispatcher-drift class the audit found in all three dispatchers at once.
    //
    // "Has not registered even once" is a LATCH, not a look at the targets of the moment: the health
    // sweep empties a group whose node stops answering (a restart, an OOM), and re-engaging the
    // bootstrap then would send the route — passwords and cookies included, in plain HTTP on a gateway
    // that booted before the local certificates existed — to whatever process holds that local port.
    // Once the role's group exists (persisted, empty or not), an outage is answered 503 instead.
    const bootstrapTarget = (url) => {
        const service = routing.requiredRoleForPath(url) === 'backend' ? 'backend' : 'frontend';
        if (routing.roleEverRegistered(workerRegistry, service)) return null;
        return { target: bootstrapUrl(service), role: service, bootstrap: true };
    };
    // A path whose role has registered, with no target to serve it right now: the service is down.
    const registeredButDown = (url) => {
        const service = routing.requiredRoleForPath(url) === 'backend' ? 'backend' : 'frontend';
        return routing.roleEverRegistered(workerRegistry, service);
    };

    // Liveness probe — answered by the gateway itself (edge is up), independent of any backend.
    // /readyz is intentionally NOT handled here so it proxies through to the backend's deep check.
    app.get('/healthz', (req, res) => {
        res.json({ status: 'ok', role: 'gateway', pid: process.pid, timestamp: new Date().toISOString() });
    });

    // SEO Rewrites: Map root sitemap/robots to backend SEO endpoints
    app.get('/sitemap.xml', (req, res, next) => {
        req.url = '/api/v1/seo/sitemap.xml';
        next();
    });

    app.get('/robots.txt', (req, res, next) => {
        req.url = '/api/v1/seo/robots.txt';
        next();
    });

    app.get(['/feed', '/feed.xml', '/rss.xml'], (req, res, next) => {
        req.url = '/api/v1/seo/feed.xml';
        next();
    });

    app.use((req, res) => {
        // Hardening (audit F-09): answer TRACE/TRACK at the edge with 405 instead of proxying them upstream.
        // TRACE echoes the request (a Cross-Site-Tracing primitive) and no WordJS route needs it.
        if (req.method === 'TRACE' || req.method === 'TRACK') {
            res.setHeader('Allow', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
            return res.status(405).send('Method Not Allowed');
        }
        // SECURITY (CSRF / host-trust): the client must NOT control X-Forwarded-Host or -Proto. The
        // backend believes both from this hop (its address gate, CSRF same-origin check, Secure-cookie
        // and sign-in rules), and http-proxy's xfwd keeps a client-supplied XFH and APPENDS to a
        // client-supplied XFP. So XFH is pinned to the address the edge judged (this listener's Host, or
        // the X-Forwarded-Host of a hop host-policy trusts, as the backend would), and the client's
        // XFP/XFPort are dropped for xfwd to write the listener's own (src/host-edge.js).
        // (The internal mTLS listener is a separate app, reached only by cert-authenticated peers.)
        hostEdge.pinForwardedHeaders(req);
        // Only a proxy the operator trusts may name the request; a client's id must not reach the backend's logs.
        if (!trustsProxy) delete req.headers['x-request-id'];
        const upstream = getTarget(req.url) || bootstrapTarget(req.url);
        const agent = upstream ? agentFor(upstream) : undefined;
        if (upstream && agent === null) {
            logger.error(`[Gateway] no verified upstream identity for ${logSafe(upstream.target)} (role ${logSafe(String(upstream.role))}) — refusing to proxy`);
            return upstreamDown.sendUpstreamFailure(req, res, 'error');
        }
        if (upstream) {
            const target = upstream.target;
            // Only a GET streams: on anything else the header would just buy an hour on the socket.
            const isSSE = req.method === 'GET' && (req.headers['accept'] || '').includes('text/event-stream');
            // Behind a trusted proxy the backend is told the client Express resolved, not the proxy.
            if (trustsProxy) runtimeSettings.stateForwardedHeaders(req, req.ip);

            // Query values are redacted exactly as in the access log: reset, verification and invitation links
            // carry their one-time token there, and debug logs are retained and shared like any other.
            logger.debug(`[Gateway] Proxying ${logSafe(req.method)} ${logSafe(redactUrl(req.url))} to ${logSafe(target)}`);
            proxy.web(req, res, {
                ...(trustsProxy ? { xfwd: false } : {}),
                target,
                agent: agent || undefined,
                ...tlsFor(agent),
                // Increase timeout for SSE (1 hour); the AI routes wait for the provider (runtime-settings.js)
                timeout: isSSE ? 3600000 : runtimeSettings.proxyTimeoutFor(req.url, process.env),
                proxyTimeout: isSSE ? 3600000 : runtimeSettings.proxyTimeoutFor(req.url, process.env)
            }, (err) => {
                if (!res.headersSent) {
                    const code = err.code || 'UNKNOWN';
                    // Don't log ECONNRESET for SSE as it's common on client close
                    if (isSSE && (code === 'ECONNRESET' || code === 'EPIPE')) return;

                    logger.error(`[Gateway] Proxy Error [${target}] [${code}]: ${err.message}`);
                    // A bootstrap target that answered with the other protocol (plain request into a
                    // TLS socket, or the reverse) fails at the connection level. Flip the remembered
                    // scheme so the next request reaches it instead of failing forever.
                    if (code === 'ECONNRESET' || code === 'EPROTO' || /wrong version number/i.test(err.message || '')) {
                        flipScheme(target);
                    }
                    // The upstream address and the error text stay in the log above; the client only learns
                    // that the upstream could not answer.
                    // A browser navigation gets a page, an API client the JSON it parses (src/upstream-down.js).
                    upstreamDown.sendUpstreamFailure(req, res, code === 'ECONNREFUSED' ? 'down' : 'error');
                }
            });
        } else if (registeredButDown(req.url)) {
            upstreamDown.sendUpstreamFailure(req, res, 'down');
        } else { res.status(404).json({ error: 'Not Found' }); }
    });

    proxy.on('error', (err, req, res) => {
        // Note: per-request error callbacks are passed to proxy.web()/proxy.ws(), so this
        // global handler is a safety net. The second arg may be an HTTP response (web) or a
        // raw socket (ws). Only writeHead(502) on a real response; destroy a socket.
        if (res && typeof res.writeHead === 'function') {
            logger.error(`[Gateway] Proxy Error: ${err && err.message}`);
            if (!res.headersSent) {
                try {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Proxy Error', message: 'The upstream service could not complete the request.' }));
                } catch (e) {
                    logger.error(`[Gateway] Could not send proxy error response: ${e.message}`);
                }
            }
        } else if (res && typeof res.destroy === 'function') {
            try { res.destroy(); } catch (e) { /* socket already gone */ }
        }
    });

    let server;

    // Tell the primary which protocol this worker's public listener speaks (GET /info shows it).
    const reportTransport = (isHttps) => {
        try {
            if (typeof process.send === 'function' && process.connected) process.send({ type: tlsMode.TRANSPORT_MESSAGE, https: !!isHttps });
        } catch (e) { /* the primary is going away */ }
    };

    // Workers read config directly from file (global.sslOptions is not shared between processes)
    let workerSslOptions = null;
    try {
        const configPath = path.resolve(__dirname, '../gateway-config.json');
        if (fs.existsSync(configPath)) {
            const workerConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            // The switch first, then the pair (tls-mode servingKeyPair): the same reading as the primary.
            // Workers used to test for key/cert BEFORE the switch, so `{ enabled: false, key, cert }` served
            // HTTPS while the primary, the logs and the panel all said HTTP, and the panel could not turn
            // TLS off once a certificate was stored. With the switch on and no pair configured, the
            // auto-generated pair the primary writes before forking (ensureSSLCerts) is served.
            const pair = tlsMode.servingKeyPair(workerConfig.ssl, path.resolve(__dirname, '..'));
            if (pair) {
                workerSslOptions = { key: pair.key, cert: pair.cert };
            } else if (tlsMode.sslSwitchedOn(workerConfig.ssl)) {
                logger.warn(`[Gateway] Worker ${process.pid}: ssl is enabled but no key/cert is configured and ssl-auto.* is absent — serving HTTP`);
            }
        }
    } catch (e) {
        logger.error(`[Gateway] Worker ${process.pid} failed to load SSL config: ${e.message}`);
    }

    if (workerSslOptions) {
        try {
            const https = require('https');
            const options = {
                key: fs.readFileSync(path.resolve(__dirname, '../' + workerSslOptions.key)),
                cert: fs.readFileSync(path.resolve(__dirname, '../' + workerSslOptions.cert)),
                // Multisite: a site's own certificate when the client names its address (src/site-certs.js);
                // the certificate above for every other name, as before.
                SNICallback: siteCerts.createSniSelector({ logger }).SNICallback,
            };
            server = https.createServer(options, app).listen(FINAL_PORT, () => {
                logger.info(`[Gateway] Worker ${process.pid} on ${FINAL_PORT} (HTTPS)`);
                reportTransport(true);
            });
        } catch (e) {
            logger.error(`[Gateway] Worker ${process.pid} SSL Error: ${e.message}`);
            server = app.listen(FINAL_PORT, () => { logger.info(`[Gateway] Worker ${process.pid} on ${FINAL_PORT} (HTTP - SSL ERROR)`); reportTransport(false); });
        }
    } else {
        server = app.listen(FINAL_PORT, () => { logger.info(`[Gateway] Worker ${process.pid} on ${FINAL_PORT} (HTTP)`); reportTransport(false); });
    }
    installClientAbortGuard(server);

    // Outlive any fronting proxy's idle timeout (nginx default 60s): with Node's 5s default the
    // server races the proxy's socket reuse and drops requests mid-flight.
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;

    // Without a trusted proxy the upgrade cap keys on the socket peer; a CDN or reverse proxy in front then
    // makes the whole site one peer. The limiter widens that peer's budget with the number of distinct
    // forwarded clients behind it (bounded) and the operator is told, once, to trust the proxy.
    const upgradeLimiter = require('./rate-limit').createUpgradeLimiter(config, {
        onShared: (peer, n) => warnUntrustedProxy.sharedAddress(peer, n),
    });
    // An upgrade the upstream never answers would hold a socket of that role's pool for ever: http-proxy sets no
    // timeout here and does not watch the client before the 101. A handshake gets a few seconds, and ends with
    // its client either way.
    const UPGRADE_HANDSHAKE_MS = 5000;
    proxy.on('proxyReqWs', (proxyReq, _req, clientSocket) => {
        const deadline = setTimeout(() => proxyReq.destroy(), UPGRADE_HANDSHAKE_MS);
        if (deadline.unref) deadline.unref();
        const settled = () => clearTimeout(deadline);
        proxyReq.once('upgrade', settled);
        proxyReq.once('response', settled);
        proxyReq.once('close', settled);
        clientSocket.once('close', () => { settled(); proxyReq.destroy(); });
    });

    server.on('upgrade', (req, socket, head) => {
        // Upgrades never pass through the Express chain above, so the edge check and the forwarded-header
        // pins are applied here too: a WebSocket to an address the site does not answer is refused, and
        // http-proxy's WebSocket pass - which leaves X-Forwarded-Host exactly as the client sent it -
        // never relays a forged one.
        if (edge.handleUpgrade(req, socket)) return;
        hostEdge.pinUpgradeHeaders(req);
        // Upgrades skip Express, so req.ip is computed here with the same trust function.
        const upgradeClient = trustsProxy ? proxyAddr(req, app.get('trust proxy fn')) : (req.socket && req.socket.remoteAddress);
        if (trustsProxy) runtimeSettings.stateForwardedHeaders(req, upgradeClient, { upgrade: true });
        // Upgrades also skip the public limiter mounted on the Express chain, so they get their own
        // per-client cap (src/rate-limit.js createUpgradeLimiter).
        if (!trustsProxy) warnUntrustedProxy(req);
        const forwardedClient = trustsProxy ? '' : runtimeSettings.firstForwardedFor(req.headers['x-forwarded-for']);
        if (!upgradeLimiter.allow(upgradeClient, forwardedClient)) {
            try { socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch (e) { /* socket already gone */ }
            return;
        }
        // The same pre-install bootstrap as the HTTP path. Without it, a fresh split install in dev had its
        // Next.js HMR socket (/_next/hmr) destroyed until the frontend registered — which it cannot do
        // before the wizard has issued the cluster identity — so the wizard page never became interactive.
        // The scheme is not flipped on a WebSocket error: a client closing the socket also ends in
        // ECONNRESET there, and the HTTP path already corrects a wrong scheme on the page load.
        const upstream = getTarget(req.url) || bootstrapTarget(req.url);
        const agent = upstream ? agentFor(upstream) : null;
        if (upstream && agent !== null) {
            const target = upstream.target;
            proxy.ws(req, socket, head, { ...(trustsProxy ? { xfwd: false } : {}), target, agent: agent || undefined, ...tlsFor(agent) }, (err) => {
                // Skip benign client-close noise (ECONNRESET/EPIPE), like the HTTP/SSE path; guard err deref.
                if (err && err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
                    logger.error(`[Gateway] WebSocket Error [${target}]: ${err && err.message}`);
                }
                socket.destroy();
            });
        } else {
            socket.destroy();
        }
    });

    server.on('error', (err) => {
        logger.error(`[Gateway] Server Error: ${err.message}`);
    });
}
