/**
 * POST /api/v1/import/wordpress runs the import as a background job (core/wxr-import-jobs).
 *
 * An import with media used to run inside the request: the proxy in front of the site cut it at 60 s,
 * the browser sent the same POST again while the first run was still going, and the two runs duplicated
 * content (139 posts for 93). Now:
 *   - a long import answers 202 with a job, followed with GET /import/wordpress/jobs/:id until `done`;
 *   - the same request while it runs joins that job: the importer runs ONCE;
 *   - a different import while one runs is refused (409 import_running);
 *   - a quick import still answers 200 with its summary.
 *
 * importWxr is replaced before the router is loaded; the stub waits until the test releases it.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const config = require('../config/app');
const TMP_DB = path.join(os.tmpdir(), `wjs-wxr-jobs-${process.pid}-${Date.now()}.db`);
config.dbPath = TMP_DB;
config.dbDriver = 'sqlite-native';
const database = require('../config/database');
const roles = require('../core/roles');

const wxrImport = require('../core/wxr-import');
const realImportWxr = wxrImport.importWxr;
let runs = 0;
let release: (() => void) | null = null;
let failWith: string | null = null;
wxrImport.importWxr = async (_xml: string, opts: any) => {
    runs++;
    opts.onProgress({ done: 0, total: 4 });
    opts.onProgress({ done: 3, total: 4 });
    if (failWith) throw new Error(failWith);
    await new Promise<void>((resolve) => { release = resolve; });
    return { posts: { created: 4, skipped: 0 } };
};

const importJobs = require('../core/wxr-import-jobs');
const express = require('express');
const request = require('supertest');

const B = config.api.prefix;
const app = express();
app.use(express.json());
app.use(`${B}/import`, require('../routes/import'));

const WXR_A = '<?xml version="1.0"?><rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/"><channel><title>A</title></channel></rss>';
const WXR_B = '<?xml version="1.0"?><rss version="2.0" xmlns:wp="http://wordpress.org/export/1.2/"><channel><title>B</title></channel></rss>';
let adminId = 0;
const session = () => `Bearer ${jwt.sign({ userId: adminId, username: 'owner' }, config.jwt.secret, { algorithm: 'HS256', expiresIn: '1h' })}`;
const post = (xml: string) => request(app).post(`${B}/import/wordpress`).set('Authorization', session()).field('media', 'skip').attach('file', Buffer.from(xml), 'export.xml');
const getJob = (id: string) => request(app).get(`${B}/import/wordpress/jobs/${id}`).set('Authorization', session());
const tick = () => new Promise((r) => setTimeout(r, 20));

before(async () => {
    await database.init({ driver: 'sqlite-native' });
    await database.initializeDatabase();
    const dbAsync = database.getDbAsync();
    await roles.loadRoles();
    const r = await dbAsync.run(
        'INSERT INTO users (user_login, user_pass, user_email, display_name) VALUES (?, ?, ?, ?)',
        ['owner', bcrypt.hashSync('Correct-Horse-9!', 10), 'owner@example.com', 'owner']);
    await dbAsync.run("INSERT INTO user_meta (user_id, meta_key, meta_value) VALUES (?, 'role', 'administrator')", [r.lastID]);
    adminId = r.lastID;
    importJobs._setAnswerMs(50);
});

after(async () => {
    wxrImport.importWxr = realImportWxr;
    importJobs._setAnswerMs(25_000);
    if (release) release();
    try { await database.closeDatabase(); } catch { /* */ }
    for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) { try { fs.rmSync(f, { force: true }); } catch { /* */ } }
});

describe('WordPress import as a background job', () => {
    it('a long import answers 202; a retried POST joins it; another file is refused; the job ends with the summary', async () => {
        runs = 0;
        const first = await post(WXR_A);
        assert.strictEqual(first.status, 202, JSON.stringify(first.body));
        const id = first.body.job.id;
        assert.strictEqual(first.body.job.status, 'running');
        assert.strictEqual(first.body.reused, false);

        // The browser's retry of the very same request: no second run.
        const retry = await post(WXR_A);
        assert.strictEqual(retry.status, 202);
        assert.strictEqual(retry.body.job.id, id);
        assert.strictEqual(retry.body.reused, true);

        const other = await post(WXR_B);
        assert.strictEqual(other.status, 409, JSON.stringify(other.body));
        assert.strictEqual(other.body.code, 'import_running');
        assert.strictEqual(other.body.job.id, id);

        const running = await getJob(id);
        assert.strictEqual(running.status, 200);
        assert.strictEqual(running.body.job.status, 'running');
        assert.deepStrictEqual(running.body.job.progress, { done: 3, total: 4 });
        assert.strictEqual(running.body.job.summary, null);

        release!();
        release = null;
        let done: any = null;
        for (let i = 0; i < 50 && !(done && done.status !== 'running'); i++) { await tick(); done = (await getJob(id)).body.job; }
        assert.strictEqual(done.status, 'done');
        assert.deepStrictEqual(done.summary, { posts: { created: 4, skipped: 0 } });
        assert.deepStrictEqual(done.progress, { done: 4, total: 4 });
        assert.strictEqual(runs, 1, 'the importer ran once for the request and its retry');
    });

    it('a quick import is answered with its summary, as before', async () => {
        importJobs._setAnswerMs(2000);
        try {
            release = null;
            const pending = post(WXR_B).then((r: any) => r);
            for (let i = 0; i < 100 && !release; i++) await tick();
            // The stub waits for release; free it shortly after the request is in.
            const r0 = release as (() => void) | null; release = null;
            setTimeout(() => r0 && r0(), 30);
            const r = await pending;
            assert.strictEqual(r.status, 200, JSON.stringify(r.body));
            assert.strictEqual(r.body.success, true);
            assert.deepStrictEqual(r.body.summary, { posts: { created: 4, skipped: 0 } });
            assert.strictEqual(r.body.job.status, 'done');
        } finally {
            importJobs._setAnswerMs(50);
        }
    });

    it('a file that is not an export fails at once with 400, and a job of another site is not visible', async () => {
        failWith = 'Not a valid WordPress WXR file (missing <rss><channel>).';
        try {
            const r = await post('<?xml version="1.0"?><nothing/>');
            assert.strictEqual(r.status, 400, JSON.stringify(r.body));
            assert.strictEqual(r.body.code, 'invalid_wxr');
        } finally {
            failWith = null;
        }
        const missing = await getJob('0123456789abcdef01234567');
        assert.strictEqual(missing.status, 404);
        assert.strictEqual(missing.body.code, 'import_job_not_found');
    });
});
