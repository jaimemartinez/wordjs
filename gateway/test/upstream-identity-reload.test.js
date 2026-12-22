'use strict';
/**
 * THE GATEWAY PICKS UP ITS CLUSTER IDENTITY WHEN IT APPEARS OR IS RENEWED.
 *
 * A fresh split install starts the gateway before the node has its cluster certificate. The workers used
 * to read the identity once, at start-up, so they had none; the first time the backend restarted into
 * mutual TLS (restoring a backup, turning the network on, switching engine) every proxied call was
 * refused with CERTIFICATE_REQUIRED, a permanent 502, until the gateway was restarted by hand.
 * reloadingAgents (src/proxy-config.js) reads the files again whenever they change.
 *
 * MUTATION PROOF: build the agents once (return the first result forever) → "files written after start"
 * and "a renewed certificate" fail; drop the createSecureContext check → "a key that does not match"
 * fails (the broken pair replaces the working agents).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');

const clusterCa = require('../src/cluster-ca');
const { reloadingAgents } = require('../src/proxy-config');

function tmpCerts() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wjs-gw-reload-'));
    const ca = clusterCa.ensureClusterCA(path.join(dir, 'ca'));
    const paths = {
        caPath: path.join(dir, 'cluster-ca.crt'),
        keyPath: path.join(dir, 'gateway-internal.key'),
        certPath: path.join(dir, 'gateway-internal.crt'),
    };
    const issue = (cn = 'gateway') => clusterCa.issueIdentity({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, cn });
    const write = (id) => {
        fs.writeFileSync(paths.caPath, ca.caCertPem);
        fs.writeFileSync(paths.keyPath, id.keyPem);
        fs.writeFileSync(paths.certPath, id.certPem);
    };
    // mtime resolution differs between file systems: move it on explicitly so a rewrite is always seen.
    let tick = Date.now() / 1000;
    const touch = () => {
        tick += 10;
        for (const p of Object.values(paths)) fs.utimesSync(p, tick, tick);
    };
    return { dir, ca, paths, issue, write, touch, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('files written after start: the identity is loaded once they exist', () => {
    const c = tmpCerts();
    try {
        const events = [];
        const source = reloadingAgents(c.paths, { checkEveryMs: 0, onLoad: (how) => events.push(how) });
        assert.strictEqual(source.current(), null, 'no identity yet: nothing to present');
        c.write(c.issue());
        const agents = source.current();
        assert.ok(agents && agents.forRole('backend'), 'the identity written later is used');
        assert.deepStrictEqual(events, ['loaded']);
        assert.strictEqual(source.current(), agents, 'unchanged files keep the same agents (and their keep-alive pools)');
    } finally { c.cleanup(); }
});

test('a renewed certificate replaces the agents', () => {
    const c = tmpCerts();
    try {
        c.write(c.issue());
        const events = [];
        const source = reloadingAgents(c.paths, { checkEveryMs: 0, onLoad: (how) => events.push(how) });
        const first = source.current();
        c.write(c.issue());
        c.touch();
        const second = source.current();
        assert.ok(second && second !== first, 'new agents for the renewed identity');
        assert.deepStrictEqual(events, ['loaded', 'reloaded']);
    } finally { c.cleanup(); }
});

test('a key that does not match the certificate (half-way through a write) keeps the previous agents', () => {
    const c = tmpCerts();
    try {
        c.write(c.issue());
        const errors = [];
        const source = reloadingAgents(c.paths, { checkEveryMs: 0, onError: (e) => errors.push(e) });
        const good = source.current();
        fs.writeFileSync(c.paths.keyPath, c.issue().keyPem); // new key, old certificate
        c.touch();
        assert.strictEqual(source.current(), good, 'the working identity stays');
        assert.strictEqual(errors.length, 1, 'the broken pair is reported once');
        assert.strictEqual(source.current(), good, 'and not retried until the files change again');
        assert.strictEqual(errors.length, 1);
        c.write(c.issue());
        c.touch();
        assert.notStrictEqual(source.current(), good, 'the completed write is picked up');
    } finally { c.cleanup(); }
});

test('the files are checked at most once per interval', () => {
    const c = tmpCerts();
    try {
        let now = 1000;
        let stats = 0;
        const countingFs = { ...fs, statSync: (...a) => { stats++; return fs.statSync(...a); } };
        const source = reloadingAgents(c.paths, { checkEveryMs: 2000, now: () => now, fs: countingFs });
        source.current();
        const after = stats;
        now += 1999;
        source.current();
        assert.strictEqual(stats, after, 'no stat inside the interval');
        now += 1;
        c.write(c.issue());
        assert.ok(source.current(), 'checked again once the interval is over');
        assert.ok(stats > after);
    } finally { c.cleanup(); }
});

test('live: a backend that requires a client certificate accepts the call once the identity appears', async () => {
    const c = tmpCerts();
    const backendId = c.issue('backend');
    const server = https.createServer({
        key: backendId.keyPem, cert: backendId.certPem, ca: c.ca.caCertPem,
        requestCert: true, rejectUnauthorized: true,
    }, (req, res) => res.end(`hello ${req.socket.getPeerCertificate().subject.CN}`));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const call = (agent) => new Promise((resolve, reject) => {
        const req = https.get({ host: '127.0.0.1', port, path: '/', agent: agent || undefined, ca: c.ca.caCertPem, servername: 'backend' }, (res) => {
            let body = '';
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve(body));
        });
        req.on('error', reject);
    });
    try {
        const source = reloadingAgents(c.paths, { checkEveryMs: 0 });
        assert.strictEqual(source.current(), null);
        // What the worker did before: no identity, so no client certificate, and the backend refuses.
        await assert.rejects(call(new https.Agent({ ca: c.ca.caCertPem })));
        c.write(c.issue('gateway'));
        const agent = source.current().forRole('backend');
        assert.strictEqual(await call(agent), 'hello gateway');
    } finally {
        await new Promise((r) => server.close(r));
        c.cleanup();
    }
});
