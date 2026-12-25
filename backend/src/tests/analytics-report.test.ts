/**
 * The traffic report (core/analytics-report, GET /analytics/report).
 *
 * The first half drives the real router over SQLite: who may read it, which periods it accepts, what the
 * beacon does and does not store. The second half runs the same report over known events on every engine:
 * SQLite always, PostgreSQL and MySQL against real servers with WORDJS_CI_DB=1 (CI's service containers;
 * PGHOST / MYSQL_HOST point elsewhere), skipped without one.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const config = require('../config/app');
const SUFFIX = `${process.pid}_${Date.now() % 1e6}`;
const TMP_DB = path.join(os.tmpdir(), `wjs-traffic-${SUFFIX}.db`);
config.dbPath = TMP_DB;
config.dbDriver = 'sqlite-native';

const database = require('../config/database');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const analytics = require('../models/Analytics');
const report = require('../core/analytics-report');
const { updateOption } = require('../core/options');

const app = express();
app.use(express.json());
app.use('/api/v1/analytics', require('../routes/analytics'));
app.use(require('../middleware/errorHandler').errorHandler);

let db: any;
const users: Record<string, number> = {};
const token = (login: string) => jwt.sign({ userId: users[login], username: login }, config.jwt.secret, { algorithm: 'HS256', expiresIn: '1h' });
const read = (query = '', login = 'admin') => request(app).get(`/api/v1/analytics/report${query}`).set('Authorization', `Bearer ${token(login)}`);
const track = (body: any, userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/140.0') =>
    request(app).post('/api/v1/analytics/track').set('User-Agent', userAgent).send(body);
const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

/** Insert an event at an exact moment, in the format the database's own clock writes. */
let serial = 0;
const put = (conn: any, at: string, resource: string, visitor: string, type = 'page_view') =>
    conn.run('INSERT INTO wordjs_analytics (id, type, resource, visitor_ip, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [`${SUFFIX}-${serial++}`, type, resource, visitor, '{}', at]);

before(async () => {
    await database.init({ driver: 'sqlite-native' });
    await database.initializeDatabase();
    db = database.getDbAsync();
    await require('../core/roles').loadRoles();
    for (const [login, role] of [['admin', 'administrator'], ['editor', 'editor']]) {
        const r = await db.run(`INSERT INTO users (user_login, user_pass, user_email, display_name) VALUES (?, 'x', ?, ?)`, [login, `${login}@example.com`, login]);
        await db.run(`INSERT INTO user_meta (user_id, meta_key, meta_value) VALUES (?, 'role', ?)`, [r.lastID, role]);
        users[login] = r.lastID;
    }
});
after(async () => {
    try { await database.closeDatabase(); } catch { /* */ }
    for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(f, { force: true });
});

const fresh = async () => { await db.run('DELETE FROM wordjs_analytics'); report.clearReportCache(); };

describe('GET /analytics/report', () => {
    test('administrators only', async () => {
        assert.strictEqual((await request(app).get('/api/v1/analytics/report')).status, 401);
        assert.strictEqual((await read('', 'editor')).status, 403);
        assert.strictEqual((await read()).status, 200);
    });

    test('an empty site answers zeros for every day of the last 30, and no comparison percentages to invent', async () => {
        await fresh();
        const { body } = await read();
        assert.deepStrictEqual([body.from, body.to, body.days, body.series.length], [day(-29), day(0), 30, 30]);
        assert.deepStrictEqual(body.totals, { views: 0, visitors: 0 });
        assert.deepStrictEqual(body.previous, { from: day(-59), to: day(-30), views: 0, visitors: 0 });
        assert.deepStrictEqual([body.pages, body.campaigns], [[], []]);
        assert.strictEqual(body.retentionDays, 90);
    });

    test('refuses what is not a period with a 400 that says why', async () => {
        for (const q of ['?from=yesterday', '?to=2026-02-30', '?from=2026-12-1', `?from=${day(0)}&to=${day(-3)}`, `?from=${day(5)}`,
            `?from=${day(-400)}&to=${day(0)}`, `?from=${day(-200)}&to=${day(-190)}`, '?from[]=2026-12-01']) {
            const res = await read(q);
            assert.strictEqual(res.status, 400, `${q} → ${res.status}`);
            assert.strictEqual(res.body.code, 'rest_invalid_param');
        }
    });

    test('keeps the period inside today and inside what is kept, and compares only with days that still exist', async () => {
        await updateOption('analytics_retention_days', 10);
        try {
            await fresh();
            const long = (await read(`?from=${day(-29)}&to=${day(3)}`)).body;
            assert.deepStrictEqual([long.from, long.to, long.days], [day(-9), day(0), 10]);
            assert.strictEqual(long.previous, null, 'the ten days before are already deleted');
            assert.notStrictEqual((await read(`?from=${day(-4)}`)).body.previous, null);
        } finally {
            await updateOption('analytics_retention_days', 90);
        }
    });

    test('a second reader within the minute gets the same answer without new queries', async () => {
        await fresh();
        assert.strictEqual((await read()).body.totals.views, 0);
        await track({ type: 'page_view', resource: '/a' });
        assert.strictEqual((await read()).body.totals.views, 0, 'the kept answer');
        report.clearReportCache();
        assert.strictEqual((await read()).body.totals.views, 1);
    });
});

describe('what the beacon stores', () => {
    test('a program that names itself as a robot is answered and not stored; a phone called CUBOT is', async () => {
        await fresh();
        for (const ua of ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'facebookexternalhit/1.1',
            'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/140.0.0.0 Safari/537.36']) {
            assert.strictEqual((await track({ type: 'page_view', resource: '/robot' }, ua)).status, 200);
        }
        await track({ type: 'page_view', resource: '/person' }, 'Mozilla/5.0 (Linux; Android 14; CUBOT KINGKONG) Chrome/140.0 Mobile');
        const rows = await db.all('SELECT resource FROM wordjs_analytics');
        assert.deepStrictEqual(rows.map((r: any) => r.resource), ['/person']);
    });

    test('no address, user agent, referrer or account reaches the row, even from a signed-in reader', async () => {
        await fresh();
        const ua = 'Mozilla/5.0 (Macintosh) Safari/605.1.15 UNIQUE-UA';
        await request(app).post('/api/v1/analytics/track').set('User-Agent', ua).set('Referer', 'https://elsewhere.example/private?id=7')
            .set('Authorization', `Bearer ${token('admin')}`).send({ type: 'page_view', resource: '/a' });
        const row = await db.get('SELECT * FROM wordjs_analytics');
        assert.strictEqual(row.user_id, null);
        assert.strictEqual(row.metadata, '{}');
        assert.match(row.visitor_ip, /^[0-9a-f]{16}$/);
        assert.doesNotMatch(JSON.stringify(row), /127\.0\.0\.1|UNIQUE-UA|elsewhere/);
    });

    test("the admin's own screens, recorded by older versions, are not traffic in the report or the dashboard chart", async () => {
        await fresh();
        for (const resource of ['/admin', '/admin/posts', '/admin?x=1', '/administration', '/']) await track({ type: 'page_view', resource });
        assert.deepStrictEqual((await read()).body.pages.map((p: any) => p.path), ['/', '/administration']);
        const stats = await analytics.getStats('weekly');
        assert.deepStrictEqual([stats[6].traffic, stats[6].engagement], [2, 0]);
    });
});

// ── The same events, the same figures, on every engine ───────────────────────────────────────────
type Engine = { conn: any; postgres: boolean; close: () => Promise<void> };
const REAL = process.env.WORDJS_CI_DB === '1';

async function pgEngine(t: any, timezone?: string): Promise<Engine | null> {
    if (!REAL) { t.skip('WORDJS_CI_DB!=1: no real PostgreSQL'); return null; }
    const { Client } = require('pg');
    const s = { host: process.env.PGHOST || '127.0.0.1', port: Number(process.env.PGPORT) || 5432, user: process.env.PGUSER || 'postgres', password: process.env.PGPASSWORD ?? 'password', name: process.env.PGDATABASE || 'wordjs' };
    const admin = new Client({ host: s.host, port: s.port, user: s.user, password: s.password, database: s.name, connectionTimeoutMillis: 5000 });
    admin.on('error', () => { /* reported by the query that needs it */ });
    try { await admin.connect(); } catch (e: any) { t.skip(`no reachable PostgreSQL: ${e.message}`); return null; }
    const schema = `wjs_tr_${SUFFIX}${timezone ? '_tz' : ''}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const driver = new (require('../drivers/postgres').PostgresDriver)();
    driver.config = { ...s, schema, poolMax: 1 };   // one connection, so SET TIME ZONE below holds for every query
    await driver.connect();
    if (timezone) await driver.exec(`SET TIME ZONE '${timezone}'`);
    return { conn: driver, postgres: true, close: async () => {
        try { await driver.close(); } catch { /* */ }
        try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } catch { /* */ }
        try { await admin.end(); } catch { /* */ }
    } };
}

async function mysqlEngine(t: any): Promise<Engine | null> {
    if (!REAL) { t.skip('WORDJS_CI_DB!=1: no real MySQL'); return null; }
    const s = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT) || 3306, user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD ?? 'password' };
    let admin: any;
    try { admin = await require('mysql2/promise').createConnection({ ...s, connectTimeout: 5000 }); }
    catch (e: any) { t.skip(`no reachable MySQL: ${e.message}`); return null; }
    const name = `wjs_tr_${SUFFIX}`;
    await admin.query(`CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    const driver = new (require('../drivers/mysql').MysqlDriver)();
    driver.config = { ...s, name, connectionLimit: 2 };
    await driver.connect();
    return { conn: driver, postgres: false, close: async () => {
        try { await driver.close(); } catch { /* */ }
        try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); } catch { /* */ }
        try { await admin.end(); } catch { /* */ }
    } };
}

const PERIOD = { from: '2026-12-17', to: '2026-12-23', days: 7, today: '2026-12-23', oldestKept: null, keptDays: 0 };
const NOW = Date.parse('2026-12-23T12:00:00Z');

async function sameFigures({ conn, postgres }: Engine) {
    await analytics.init(conn);
    // This week: four views of /blog by two people, one of them on two days (two codes, as the beacon writes them).
    await put(conn, '2026-12-17 00:00:00', '/blog', 'ana-17');
    await put(conn, '2026-12-22 10:00:00', '/blog?utm_source=news&utm_campaign=winter', 'ana-22');
    await put(conn, '2026-12-22 11:00:00', '/blog?utm_campaign=winter&utm_source=news', 'ana-22');
    await put(conn, '2026-12-22 23:59:59', '/blog', 'luis-22');
    await put(conn, '2026-12-23 09:00:00', '/about?utm_source=<b>&x=1', 'luis-23');
    // Not page views of the public site.
    await put(conn, '2026-12-23 09:00:00', '/blog', 'ana-23', 'click');
    await put(conn, '2026-12-23 09:00:00', '/admin/posts', 'boss-23');
    // Last week, before and after the same time of its last day; and a day outside both.
    await put(conn, '2026-12-16 11:00:00', '/blog', 'ana-16');
    await put(conn, '2026-12-16 13:00:00', '/blog', 'luis-16');
    await put(conn, '2026-12-09 23:59:59', '/blog', 'ana-09');

    const r = await report.buildReport(PERIOD, NOW, { db: conn, postgres });
    assert.deepStrictEqual(r.totals, { views: 5, visitors: 4 });
    assert.deepStrictEqual(r.previous, { from: '2026-12-10', to: '2026-12-16', views: 1, visitors: 1 }, 'up to the same time of day');
    assert.deepStrictEqual(r.series.filter((d: any) => d.views), [
        { date: '2026-12-17', views: 1, visitors: 1 }, { date: '2026-12-22', views: 3, visitors: 2 }, { date: '2026-12-23', views: 1, visitors: 1 }]);
    assert.deepStrictEqual(r.pages, [{ path: '/blog', views: 4, visitors: 3 }, { path: '/about', views: 1, visitors: 1 }]);
    assert.deepStrictEqual(r.campaigns, [{ source: 'news', campaign: 'winter', views: 2 }, { source: '<b>', campaign: '', views: 1 }]);
    assert.strictEqual(r.listsFrom, '2026-12-17');

    // Past the limit the lists keep the newest whole days and say from which one; the totals stay complete.
    const short = await report.buildReport(PERIOD, NOW, { db: conn, postgres, maxListEvents: 4 });
    assert.strictEqual(short.totals.views, 5);
    assert.strictEqual(short.listsFrom, '2026-12-18');
    assert.deepStrictEqual(short.pages.map((p: any) => [p.path, p.views]), [['/blog', 3], ['/about', 1]]);

    // An event stamped by the database's own clock is today's, whatever that clock's zone is.
    await conn.run('DELETE FROM wordjs_analytics');
    await conn.run("INSERT INTO wordjs_analytics (id, type, resource, visitor_ip, metadata, created_at) VALUES ('now', 'page_view', '/now', 'x', '{}', CURRENT_TIMESTAMP)");
    const real = Date.now();
    const today = day(0);
    const live = await report.buildReport({ ...PERIOD, from: today, to: today, days: 1, today }, real, { db: conn, postgres });
    assert.strictEqual(live.totals.views, 1);
}

test('known events give known figures: SQLite', async () => {
    await fresh();
    await sameFigures({ conn: db, postgres: false, close: async () => { /* shared */ } });
});
test('known events give known figures: PostgreSQL', async (t: any) => {
    const engine = await pgEngine(t);
    if (engine) try { await sameFigures(engine); } finally { await engine.close(); }
});
test('known events give known figures: MySQL', async (t: any) => {
    const engine = await mysqlEngine(t);
    if (engine) try { await sameFigures(engine); } finally { await engine.close(); }
});
test("a PostgreSQL clock that is not on UTC is read as the clock the rows were written with", async (t: any) => {
    const engine = await pgEngine(t, 'America/Bogota');
    if (!engine) return;
    try {
        const { databaseClockOffsetMs } = require('../core/analytics-days');
        assert.strictEqual(await databaseClockOffsetMs(engine.conn), -5 * 3600000);
    } finally { await engine.close(); }
});

test("days, and the comparison's end, follow the site time zone through a clock change", async () => {
    await fresh();
    await updateOption('timezone_string', 'America/New_York');   // the clocks go forward on 2026-03-08
    try {
        await put(db, '2026-03-08 04:59:59', '/sat', 'a');   // 23:59:59 on the 7th
        await put(db, '2026-03-08 05:00:00', '/sun', 'a');   // 00:00 on the 8th
        await put(db, '2026-03-09 03:59:59', '/sun', 'b');   // 23:59:59 on the 8th, a 23-hour day
        await put(db, '2026-03-09 04:00:00', '/mon', 'b');   // 00:00 on the 9th
        const r = await report.buildReport({ from: '2026-03-07', to: '2026-03-09', days: 3, today: '2026-06-01', oldestKept: null, keptDays: 0 }, Date.parse('2026-06-01T12:00:00Z'));
        assert.deepStrictEqual(r.series.map((d: any) => [d.date, d.views]), [['2026-03-07', 1], ['2026-03-08', 2], ['2026-03-09', 1]]);
        assert.strictEqual(r.timeZone, 'America/New_York');
    } finally {
        await updateOption('timezone_string', 'UTC');
    }
});
