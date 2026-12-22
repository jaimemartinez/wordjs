/**
 * A post's date in the SITE's time zone, through the real posts router.
 *
 * The API answers `date` as the site's wall clock without a zone, and used to read the same string back
 * in the SERVER's zone: on a site whose zone differs from the host's, every GET → PUT moved the date by
 * the difference. `date_gmt` (the exact instant) was ignored. Now a zoneless `date` is the site's wall
 * clock and `date_gmt` wins when sent.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wordjs-post-date-zone-'));
process.chdir(TMP_ROOT);

const config = require('../config/app');
config.dbPath = path.join(TMP_ROOT, 'test.db');
config.dbDriver = 'sqlite-native';
const database = require('../config/database');
const jwt = require('jsonwebtoken');

describe('post dates in the site time zone', () => {
    let request: any;
    let app: any;
    let token: string;
    const siteTime = require('../core/site-time');

    before(async () => {
        request = require('supertest');
        await database.init({ driver: 'sqlite-native' });
        await database.initializeDatabase();
        const dbAsync = database.getDbAsync();
        await require('../core/post-types').initPostTypes();
        await dbAsync.run(`INSERT INTO users (user_login, user_pass, user_email, display_name) VALUES ('admin', 'x', 'admin@example.com', 'admin')`);
        const row = await dbAsync.get(`SELECT id FROM users WHERE user_login = 'admin'`);
        await dbAsync.run(`INSERT INTO user_meta (user_id, meta_key, meta_value) VALUES (?, 'role', 'administrator')`, [row.id]);
        token = jwt.sign({ userId: row.id, username: 'admin' }, config.jwt.secret, { algorithm: 'HS256', expiresIn: '1h' });
        // A zone far from any CI host's (UTC or a US zone), with no daylight saving.
        await require('../core/options').updateOption('timezone_string', 'Asia/Tokyo');

        const express = require('express');
        const { errorHandler } = require('../middleware/errorHandler');
        app = express();
        app.use(express.json());
        app.use('/api/v1/posts', require('../routes/posts'));
        app.use(errorHandler);
    });

    after(async () => {
        try { await database.close?.(); } catch { /* */ }
        try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* */ }
    });

    const auth = (r: any) => r.set('Authorization', `Bearer ${token}`);

    it('a zoneless date is the site wall clock, and a GET → PUT round trip keeps it', async () => {
        const made = await auth(request(app).post('/api/v1/posts')).send({ title: 'Zoned', status: 'publish', type: 'post', date: '2020-03-10 09:00:00' });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        assert.strictEqual(made.body.date, '2020-03-10 09:00:00');
        assert.strictEqual(made.body.dateGmt, '2020-03-10 00:00:00');
        for (let i = 0; i < 3; i++) {
            const got = await auth(request(app).get(`/api/v1/posts/${made.body.id}`));
            const put = await auth(request(app).put(`/api/v1/posts/${made.body.id}`)).send({ date: got.body.date });
            assert.strictEqual(put.status, 200, JSON.stringify(put.body));
            assert.strictEqual(put.body.date, '2020-03-10 09:00:00', `round trip ${i + 1} kept the date`);
            assert.strictEqual(put.body.dateGmt, '2020-03-10 00:00:00');
        }
    });

    it('date_gmt is the exact instant and wins over date', async () => {
        const made = await auth(request(app).post('/api/v1/posts')).send({ title: 'Gmt', status: 'publish', type: 'post', date: '2001-01-01 00:00:00', date_gmt: '2020-05-01 12:30:00' });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        assert.strictEqual(made.body.dateGmt, '2020-05-01 12:30:00');
        assert.strictEqual(made.body.date, '2020-05-01 21:30:00');
        const bad = await auth(request(app).put(`/api/v1/posts/${made.body.id}`)).send({ date_gmt: 'not a date' });
        assert.strictEqual(bad.status, 400);
    });

    it('a date with a zone is that moment', async () => {
        const made = await auth(request(app).post('/api/v1/posts')).send({ title: 'Iso', status: 'publish', type: 'post', date: '2020-07-01T00:00:00Z' });
        assert.strictEqual(made.body.dateGmt, '2020-07-01 00:00:00');
        assert.strictEqual(made.body.date, '2020-07-01 09:00:00');
    });

    it('parseSiteDate handles daylight saving in the site zone', async () => {
        await require('../core/options').updateOption('timezone_string', 'Europe/Madrid');
        try {
            // Winter (UTC+1) and summer (UTC+2) wall clocks.
            assert.strictEqual((await siteTime.parseSiteDate('2020-01-15 10:00:00')).toISOString(), '2020-01-15T09:00:00.000Z');
            assert.strictEqual((await siteTime.parseSiteDate('2020-07-15 10:00')).toISOString(), '2020-07-15T08:00:00.000Z');
            assert.strictEqual((await siteTime.parseSiteDate('2020-07-15')).toISOString(), '2020-07-14T22:00:00.000Z');
            assert.strictEqual(await siteTime.parseSiteDate('nope'), null);
        } finally {
            await require('../core/options').updateOption('timezone_string', 'Asia/Tokyo');
        }
    });
});
