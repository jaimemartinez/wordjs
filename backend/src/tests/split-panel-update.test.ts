/**
 * Admin → Updates on a one-machine split install (QA S2-13).
 *
 * The panel refused every split install ("update each machine from a terminal"), although the root
 * `npm start` runs all three processes from the same folder. Now scripts/start-split.js supervises them
 * (restart code 75 for each, the gateway included) and marks them with WORDJS_SPLIT_SUPERVISOR=1; the
 * backend may then run the upgrade, and the gateway and the frontend restart onto the new code once
 * backend/data/update-state.json records it (scripts/update-follow.js). The backend's supervisor puts
 * the previous version back when the new one does not come up, as the monolith's does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const REPO = path.resolve(__dirname, '..', '..', '..');
const split = require(path.join(REPO, 'scripts', 'start-split.js'));
const follow = require(path.join(REPO, 'scripts', 'update-follow.js'));

test('the root npm start is the split supervisor, which restarts each process on request', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.start, 'node scripts/start-split.js');
    assert.deepEqual(split.SERVICES.map((s: any) => s.name), ['GATEWAY', 'BACKEND', 'FRONTEND']);
    const gw = split.SERVICES[0];
    const be = split.SERVICES[1];
    assert.deepEqual(split.nextAction(gw, 75, null, { stopping: false, crashes: 0 }), { action: 'restart', delay: 250 });
    assert.deepEqual(split.nextAction(be, 75, null, { stopping: false, crashes: 0 }), { action: 'restart', delay: 250 });
    // A crashed gateway comes back with a backoff; the self-supervised ones ending means the install stops.
    assert.equal(split.nextAction(gw, 1, null, { stopping: false, crashes: 2 }).action, 'restart');
    assert.equal(split.nextAction(gw, 1, null, { stopping: false, crashes: 2 }).delay, 4000);
    assert.deepEqual(split.nextAction(be, 1, null, { stopping: false, crashes: 0 }), { action: 'stop', code: 1 });
    // A stop asked for by a signal stops everything, whatever the code.
    assert.deepEqual(split.nextAction(gw, 75, null, { stopping: true, crashes: 0 }), { action: 'stop', code: 75 });
    assert.equal(split.backoffMs(10), 30000);
});

test('the gateway and the frontend restart once an update is recorded, only under the supervisor', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wjs-follow-'));
    const file = path.join(root, 'backend', 'data', 'update-state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const write = (s: any) => fs.writeFileSync(file, JSON.stringify(s));
    try {
        write({ state: 'done', appliedAt: '2026-12-01T00:00:00.000Z', toTag: 'v2.11.29' });
        assert.equal(follow.followUpdates({ root, env: {}, intervalMs: 5, onRestart: () => assert.fail('not supervised') })(), undefined);

        let restarted = 0;
        const stop = follow.followUpdates({ root, env: { WORDJS_SPLIT_SUPERVISOR: '1' }, intervalMs: 5, onRestart: () => { restarted++; } });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(restarted, 0, 'the update that was already there when it started is not a reason');
        write({ state: 'running', step: 'download' });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(restarted, 0, 'not while the overlay runs');
        write({ state: 'applied', appliedAt: '2026-12-22T10:00:00.000Z', toTag: 'v2.11.30' });
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(restarted, 1);
        stop();

        // The backend marking the new version done is the same update, not another one.
        assert.equal(follow.updateStamp(file), 'applied:2026-12-22T10:00:00.000Z:v2.11.30');
        write({ state: 'done', appliedAt: '2026-12-22T10:00:00.000Z', toTag: 'v2.11.30' });
        assert.equal(follow.updateStamp(file), 'applied:2026-12-22T10:00:00.000Z:v2.11.30');
        write({ state: 'rolled_back', finishedAt: '2026-12-22T10:05:00.000Z' });
        assert.equal(follow.updateStamp(file), 'rolled_back:2026-12-22T10:05:00.000Z');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('wired into the gateway, the frontend and the backend supervisor', () => {
    const gw = fs.readFileSync(path.join(REPO, 'gateway', 'src', 'index.js'), 'utf8');
    assert.match(gw, /if \(cluster\.isPrimary\) \{[\s\S]{0,600}update-follow\.js[\s\S]{0,200}followUpdates\(\{ root: path\.join\(__dirname, '\.\.', '\.\.'\), name: 'gateway' \}\)/);
    const fe = fs.readFileSync(path.join(REPO, 'frontend', 'server.js'), 'utf8');
    assert.match(fe, /followUpdates\(\{ root: path\.join\(__dirname, '\.\.'\), name: 'frontend' \}\)/);
    const be = fs.readFileSync(path.join(REPO, 'backend', 'server.js'), 'utf8');
    assert.match(be, /require\('\.\/scripts\/update-rollback\.js'\)[\s\S]{0,200}rollback\.rollBack\(/);
    const updater = fs.readFileSync(path.join(REPO, 'backend', 'src', 'core', 'updater.ts'), 'utf8');
    assert.match(updater, /if \(!probe\.embedded\(\) && !probe\.splitSupervised\(\)\)/);
});
