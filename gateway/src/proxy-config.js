const httpProxy = require('http-proxy');
const https = require('https');
const http = require('http');
const fs = require('fs');
const tls = require('tls');

// changeOrigin:true => upstream receives the TARGET's Host; xfwd:true preserves the original
// client Host as X-Forwarded-Host (the backend's address gate reads x-forwarded-host first).
//
// xfwd treats an EMPTY X-Forwarded-Host as missing and writes the Host header in its place, so the
// gateway removes the Host of a request its edge judged host-less before proxying it (host-edge
// pinForwardedHeaders): the upstream then judges what the edge judged. WebSocket upgrades need nothing:
// http-proxy's WebSocket pass never writes X-Forwarded-Host.
function createProxyServer() {
    return httpProxy.createProxyServer({ xfwd: true, changeOrigin: true });
}

// Connection reuse to upstreams. Without an agent, http-proxy opens (and closes) a fresh TCP
// connection per proxied request — and on the mTLS path that is a FULL handshake per request
// (30 assets = 30 handshakes). keepAlive pools the sockets; the TLS identity/verification
// options are untouched.
const KEEPALIVE = { keepAlive: true, keepAliveMsecs: 15000, maxSockets: 128, maxFreeSockets: 32 };

// Shared agent for plain-HTTP upstreams (pre-mTLS bootstrap, HTTP-mode peers).
const httpKeepAliveAgent = new http.Agent(KEEPALIVE);

// Verify the upstream server cert (rejectUnauthorized:true) against the cluster CA. Targets are
// addressed by IP (https://127.0.0.1:PORT) while internal certs carry service CNs, so we override
// ONLY the hostname check with checkServerIdentity: accept a cert that (a) chains to our CA —
// enforced by rejectUnauthorized:true + ca — AND (b) carries the CN of the ROLE the gateway meant to
// reach. Every node's cert chains to the same CA, so "any cluster CN" would let one role answer for
// another; the expected identity is therefore bound per agent, one agent per role (upstreamAgents).
// Separate agents also keep the keep-alive pools apart: a socket verified as one role is never reused
// for a request meant for another.
function createUpstreamAgent({ ca, key, cert }, allowedCNs) {
    const allowed = Array.isArray(allowedCNs) ? allowedCNs.map(String) : [];
    if (!allowed.length) throw new Error('createUpstreamAgent: the expected upstream identity (CN) is required');
    return new https.Agent({
        ...KEEPALIVE,
        ca, key, cert,
        rejectUnauthorized: true,
        checkServerIdentity: (host, peerCert) => {
            const cn = peerCert && peerCert.subject && peerCert.subject.CN;
            if (typeof cn === 'string' && allowed.includes(cn)) return undefined; // accepted
            return new Error(`Gateway: upstream cert CN '${cn}' is not the expected identity (${allowed.join(', ')})`);
        }
    });
}

// The roles a registered target can belong to (routing.ROLE_ROUTES). One verifying agent per role.
const UPSTREAM_ROLES = ['backend', 'frontend'];

/**
 * One agent per upstream role, and `forRole(role)` to pick the one whose certificate check expects that
 * role. An unknown role gets NO agent (null): the caller then refuses the request instead of sending it
 * with a check that would accept any identity.
 */
function upstreamAgents(creds) {
    const agents = Object.create(null);
    for (const role of UPSTREAM_ROLES) agents[role] = createUpstreamAgent(creds, [role]);
    return {
        forRole: (role) => (typeof role === 'string' && agents[role]) || null,
        agents,
    };
}

/**
 * Agents built from the cluster identity files ON DISK, rebuilt when those files appear or change.
 *
 * Building them once at start-up broke every fresh split install: the gateway starts before the node has
 * its cluster certificate, so it had no client identity, and when the backend first restarted into
 * mutual TLS (restoring a backup, turning the network on, switching engine) every proxied call was
 * refused with CERTIFICATE_REQUIRED until somebody restarted the gateway by hand. A renewed certificate
 * had the same problem. The files are checked at most every `checkEveryMs` (stat only); a set that does
 * not load (a key and certificate that do not match yet, half-way through a write) keeps the previous
 * agents and is tried again as soon as the files change once more.
 *
 * `build(creds)` makes the agents from {ca, key, cert}: upstreamAgents by default.
 */
function reloadingAgents({ caPath, keyPath, certPath }, opts = {}) {
    const fsImpl = opts.fs || fs;
    const build = typeof opts.build === 'function' ? opts.build : upstreamAgents;
    const checkEveryMs = Number.isFinite(opts.checkEveryMs) ? opts.checkEveryMs : 2000;
    const now = typeof opts.now === 'function' ? opts.now : Date.now;
    let current = null;
    let signature = null;
    let checkedAt = -Infinity;
    const stamp = () => {
        try {
            return [caPath, keyPath, certPath].map((p) => {
                const st = fsImpl.statSync(p);
                return `${st.mtimeMs}:${st.size}`;
            }).join('|');
        } catch {
            return null; // a file is missing: keep what we have (nothing, before the node joins)
        }
    };
    const refresh = () => {
        checkedAt = now();
        const sig = stamp();
        if (sig === null || sig === signature) return;
        signature = sig;
        try {
            const creds = {
                ca: fsImpl.readFileSync(caPath),
                key: fsImpl.readFileSync(keyPath),
                cert: fsImpl.readFileSync(certPath),
            };
            // Throws when the key does not belong to the certificate (or a file is not PEM yet).
            tls.createSecureContext(creds);
            const previous = current;
            current = build(creds);
            if (typeof opts.onLoad === 'function') opts.onLoad(previous ? 'reloaded' : 'loaded');
        } catch (e) {
            if (typeof opts.onError === 'function') opts.onError(e);
        }
    };
    return {
        current() {
            if (now() - checkedAt >= checkEveryMs) refresh();
            return current;
        },
    };
}

module.exports = { createProxyServer, createUpstreamAgent, upstreamAgents, reloadingAgents, UPSTREAM_ROLES, httpKeepAliveAgent };
