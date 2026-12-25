'use strict';
/**
 * Replacing the workers (src/worker-reload.js) answers every connection the gateway accepted.
 *
 * The primary hands accepted connections to its workers. A worker killed outright was still on that list
 * for a moment: a connection given to it was never answered (a TLS probe hung until its timeout during a
 * certificate switch), and a request in progress was cut.
 *
 * MUTATION PROOF: replace `retire(worker)` in reload() by `worker.kill()` and drop the forks — the slow
 * request ends in ECONNRESET.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { fork } = require('node:child_process');
const http = require('node:http');
const harness = require('./support/gateway-process');

describe('replacing the gateway workers', () => {
    const GRACE_MS = 1500;
    let port;
    let primary;

    const ask = (m) => new Promise((resolve) => { primary.once('message', resolve); primary.send(m); });
    const get = (reqPath) => harness.request({ port, path: reqPath });

    before(async () => {
        port = await harness.freePort();
        primary = fork(path.join(__dirname, 'support', 'reload-cluster.js'), [], {
            // Round-robin on every platform: the scheduling the gateway has on Linux and macOS.
            env: { ...process.env, NODE_CLUSTER_SCHED_POLICY: 'rr', RELOAD_TEST_PORT: String(port), RELOAD_TEST_GRACE_MS: String(GRACE_MS) },
        });
        await harness.eventually('the cluster answers', async () => (await get('/')).status === 200, 20000);
    });
    after(() => { if (primary && primary.connected) primary.disconnect(); });

    it('lets a request in progress finish, and new workers answer the next ones', async () => {
        const old = (await ask('pids')).pids;
        const slow = get('/slow');
        await harness.sleep(200);
        const replaced = (await ask('reload')).pids;
        assert.strictEqual(replaced.length, old.length, 'one replacement per worker, started at once');
        assert.ok(replaced.every((pid) => !old.includes(pid)), 'the old workers left the list before anything else');
        const r = await slow;
        assert.strictEqual(r.body, 'slow done', `the request in progress was cut: ${r.error}`);
        await harness.eventually('a new worker answers', async () => replaced.includes(Number((await get('/')).body)), 20000);
    });

    it('no connection accepted during a reload is left without an answer', async () => {
        let left = 0;
        let sent = 0;
        const probe = () => new Promise((resolve) => {
            sent += 1;
            const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false, timeout: 10000 }, (res) => { res.resume(); res.on('end', resolve); });
            req.on('timeout', () => { left += 1; req.destroy(); });
            req.on('error', resolve); // refused while the new workers start: answered at once, not left waiting
        });
        const running = [];
        for (let round = 0; round < 3; round += 1) {
            for (let i = 0; i < 60; i += 1) {
                running.push(probe());
                if (i === 20) await ask('reload');
                await harness.sleep(3);
            }
            await harness.eventually('the cluster answers again', async () => (await get('/')).status === 200, 20000);
        }
        await Promise.all(running);
        assert.strictEqual(left, 0, `${left} of ${sent} connections got no answer`);
        assert.strictEqual(primary.exitCode, null, 'the primary is still running');
    });

    it('a stream that never ends does not keep an old worker past the grace, and nothing extra is spawned', async () => {
        const closed = new Promise((resolve) => {
            http.get({ host: '127.0.0.1', port, path: '/stream', agent: false }, (res) => { res.resume(); res.on('close', resolve); }).on('error', resolve);
        });
        await harness.sleep(300);
        const before = await ask('pids');
        await ask('reload');
        await closed; // ended by the grace: the stream itself would stay open for ever
        await harness.sleep(300);
        const now = await ask('pids');
        assert.strictEqual(now.pids.length, before.pids.length);
        assert.strictEqual(now.respawned, 0, 'a replaced worker exiting spawns nothing more');
    });
});
