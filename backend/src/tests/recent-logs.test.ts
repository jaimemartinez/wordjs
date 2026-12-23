/**
 * Security → Server → Recent log (QA X1R-02): the backend's last lines, readable from the panel.
 *
 * An administrator without a shell could not read why something failed. core/recent-logs keeps the last
 * lines the logger emitted (after its redaction) in a fixed ring, and GET /system/server/logs serves them,
 * to an interactive administrator session only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

const recent = require('../core/recent-logs');

test('keeps parsed lines, filters by level and text, newest last, after a seq', () => {
    recent._reset();
    recent.record(JSON.stringify({ level: 'info', time: '2026-12-22T10:00:00.000Z', msg: 'started', mod: 'boot' }));
    recent.record(JSON.stringify({ level: 'warn', time: '2026-12-22T10:00:01.000Z', msg: 'slow query', mod: 'db', ms: 900 }));
    recent.record(JSON.stringify({ level: 'error', time: '2026-12-22T10:00:02.000Z', msg: 'mail failed', mod: 'mail', requestId: 'r-1' }));
    recent.record('not json at all');
    const all = recent.query({ minLevel: 'debug' });
    assert.equal(all.entries.length, 4);
    assert.equal(all.entries[1].module, 'db');
    assert.match(all.entries[1].extra, /"ms":900/);
    const warn = recent.query({ minLevel: 'warn' });
    assert.deepEqual(warn.entries.map((e: any) => e.msg), ['slow query', 'mail failed']);
    assert.deepEqual(recent.query({ q: 'MAIL' }).entries.map((e: any) => e.requestId), ['r-1']);
    assert.deepEqual(recent.query({ after: all.entries[2].seq }).entries.map((e: any) => e.msg), ['not json at all']);
    assert.equal(recent.query({ limit: 1 }).entries[0].msg, 'not json at all');
});

test('the ring is bounded and a huge line is capped', () => {
    recent._reset();
    for (let i = 0; i < recent.RING_SIZE + 50; i++) recent.record(JSON.stringify({ level: 'info', msg: `line ${i}` }));
    const r = recent.query({ limit: 1000 });
    assert.equal(r.kept, recent.RING_SIZE);
    assert.equal(r.entries[r.entries.length - 1].msg, `line ${recent.RING_SIZE + 49}`);
    recent._reset();
    recent.record(JSON.stringify({ level: 'info', msg: 'x'.repeat(50_000) }));
    assert.ok(recent.query().entries[0].msg.length <= 2001);
    recent.record(undefined as any); // never throws
});

test('installed at boot as a logger sink, served at GET /system/server/logs to interactive sessions', () => {
    const index = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
    assert.match(index, /require\('\.\/core\/recent-logs'\)\.install\(\)/);
    const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'server-settings.ts'), 'utf8');
    assert.match(route, /router\.get\('\/logs', sessionOnly,/);
    assert.match(route, /router\.use\(authenticate, isAdmin\)/);
    // The sink sees the line after the logger's redaction: what stdout gets, never more.
    const logger = require('../core/logger');
    const before = recent.query({ limit: 1000 }).lastSeq;
    recent.install();
    logger.logger.warn({ password: 'hunter2', authorization: 'Bearer abc' }, 'recent-logs probe');
    const got = recent.query({ after: before, q: 'recent-logs probe' }).entries;
    assert.equal(got.length, 1);
    assert.doesNotMatch(got[0].extra || '', /hunter2|Bearer abc/);
});
