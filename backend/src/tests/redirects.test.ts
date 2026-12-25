/**
 * Redirects and missing pages (core/redirects, routes/redirects) through the REAL routers on every engine:
 * SQLite always; PostgreSQL and MySQL where they are reachable (WORDJS_CI_DB=1 in CI, where they may not skip).
 *
 * The contract:
 *   - a page that exists always wins over a redirect;
 *   - renaming or moving PUBLIC content leaves its old addresses working, its children's included, in the
 *     same transaction; renaming back leaves no stale redirect; a draft leaves nothing;
 *   - no loops, one hop however long the chain; targets are this site's paths or http(s) addresses;
 *   - the panel, the API, sign-in, plugins, media and files can never be redirected;
 *   - the missing-page list holds paths only, no personal data, a bounded number, and never fails a visitor.
 */
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wordjs-redirects-'));
process.chdir(TMP_ROOT);

const config = require('../config/app');
config.dbPath = path.join(TMP_ROOT, 'test.db');
config.dbDriver = 'sqlite-native';
config.uploads.dir = path.join(TMP_ROOT, 'uploads');
const database = require('../config/database');
const redirects = require('../core/redirects');
const Post = require('../models/Post');

const express = require('express');
const request = require('supertest');

const B = `${config.api.prefix}/redirects`;
const CERT_DB = 'wordjs_redirects';

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(config.api.prefix, require('../routes'));
app.use(require('../middleware/errorHandler').errorHandler);

after(() => {
    try { process.chdir(os.tmpdir()); fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

function engineCoordinates(engine: string): Record<string, any> {
    if (engine === 'postgres') {
        return {
            host: process.env.PGHOST || '127.0.0.1', port: Number(process.env.PGPORT) || 5432,
            user: process.env.PGUSER || 'postgres', password: process.env.PGPASSWORD ?? 'password', name: process.env.PGDATABASE || 'wordjs',
        };
    }
    return {
        host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT) || 3306,
        user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD ?? 'password', name: process.env.MYSQL_DB || 'wordjs',
    };
}

/** A fresh database on `engine`, or the reason there is none. */
async function bringUp(engine: string): Promise<string | null> {
    if (engine !== 'sqlite-native') {
        let driver: any;
        try { driver = require(`../drivers/${engine}`); } catch (e: any) { return `${engine} driver not loadable: ${e && e.message}`; }
        const base = engineCoordinates(engine);
        driver.config = { ...base };
        try {
            await Promise.race([driver.connect(), new Promise((_r, rej) => setTimeout(() => rej(new Error('timeout')), 8000))]);
            await driver.exec(`DROP DATABASE IF EXISTS ${CERT_DB}`);
            await driver.exec(`CREATE DATABASE ${CERT_DB}`);
        } catch (e: any) {
            try { await driver.close(); } catch { /* best effort */ }
            return `no reachable ${engine}: ${e && e.message}`;
        }
        try { await driver.close(); } catch { /* best effort */ }
        driver.config = { ...base, name: CERT_DB };
    }
    await require('../core/cache').flush?.();
    await database.init({ driver: engine });
    await database.initializeDatabase();
    return null;
}

async function scenario() {
    // The wrapper, not the driver: it is what joins a nested transaction to the running one.
    const dbAsync = database.dbAsync;
    await require('../core/post-types').initPostTypes();
    await require('../core/roles').loadRoles();
    const tokens: Record<string, string> = {};
    let adminId = 0;
    for (const [login, role] of [['admin', 'administrator'], ['editor', 'editor']]) {
        const r = await dbAsync.run(
            'INSERT INTO users (user_login, user_pass, user_email, display_name) VALUES (?, ?, ?, ?) RETURNING id',
            [login, 'x', `${login}@example.com`, login]);
        await dbAsync.run("INSERT INTO user_meta (user_id, meta_key, meta_value) VALUES (?, 'role', ?)", [r.lastID, role]);
        if (!adminId) adminId = Number(r.lastID);
        tokens[login] = jwt.sign({ userId: Number(r.lastID), username: login }, config.jwt.secret, { algorithm: 'HS256', expiresIn: '1h' });
    }
    const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
    const page = (slug: string, extra: any = {}) => Post.create({ authorId: adminId, title: slug, slug, type: 'page', status: 'publish', ...extra });
    const resolve = async (p: string) => (await request(app).get(`${B}/resolve`).query({ path: p })).body.target;
    const add = (b: any) => request(app).post(B).set(as('admin')).send(b);
    const count = async (where = '1 = 1') => Number((await dbAsync.get(`SELECT COUNT(*) AS n FROM redirects WHERE ${where}`)).n);

    // ── Renaming a public page ───────────────────────────────────────────────────────────────────────
    const about = await page('about');
    await Post.update(about.id, { title: 'About us' });
    assert.strictEqual(await count(), 0, 'an edit that keeps the address leaves nothing');
    await Post.update(about.id, { slug: 'about-us' });
    assert.strictEqual(await resolve('/about'), '/about-us');
    assert.strictEqual(await resolve('/About/'), '/about-us', 'case and trailing slash do not matter');
    assert.strictEqual(await resolve('/pages/about'), '/about-us', 'the other address of the same page');
    await Post.update(about.id, { slug: 'who-we-are' });
    assert.strictEqual(await resolve('/about'), '/who-we-are', 'a second rename adds no chain');
    assert.strictEqual(await resolve('/about-us'), '/who-we-are');
    await Post.update(about.id, { slug: 'about' });
    assert.strictEqual(await count("source_path = '/about'"), 0, 'renaming back removes the stale redirect');
    assert.strictEqual(await resolve('/about'), null);
    assert.strictEqual(await resolve('/about-us'), '/about');

    // The page is unpublished: its old address does not lead to a page nobody may see.
    await Post.update(about.id, { status: 'draft' });
    assert.strictEqual(await resolve('/about-us'), null);
    await Post.update(about.id, { status: 'publish' });
    assert.strictEqual(await resolve('/about-us'), '/about');

    // A new page takes the old address: it wins, and the redirect waits.
    const taken = await page('about-us');
    assert.strictEqual(await resolve('/about-us'), null, 'an existing page always wins');
    const shown = (await request(app).get(B).set(as('admin'))).body.items.find((r: any) => r.source === '/about-us');
    assert.strictEqual(shown.inactive, 'live');
    await Post.delete(taken.id, true);
    assert.strictEqual(await resolve('/about-us'), '/about');

    // ── Drafts and internal types were never at an address ───────────────────────────────────────────
    const before = await count();
    const draft = await page('draft-one', { status: 'draft' });
    await Post.update(draft.id, { slug: 'draft-two' });
    await Post.update(draft.id, { slug: 'draft-three', status: 'publish' });
    const symbol = await Post.create({ authorId: adminId, title: 'S', slug: 'sym', type: 'wjs_symbol', status: 'publish' });
    await Post.update(symbol.id, { slug: 'sym-two' });
    assert.strictEqual(await count(), before);

    // ── A post keeps its address under any category ──────────────────────────────────────────────────
    const post = await Post.create({ authorId: adminId, title: 'News', slug: 'news-one', type: 'post', status: 'publish' });
    await Post.update(post.id, { slug: 'news-two' });
    assert.strictEqual(await resolve('/news-one'), '/news-two');
    assert.strictEqual(await resolve('/events/news-one'), '/news-two');
    assert.strictEqual(await resolve('/events/about-us'), null, 'a page has no address under a category');
    // A translation is an entry of its own, with its own slug and its own redirect.

    // ── A parent's address changes: its children's nested addresses with it ───────────────────────────
    const parent = await page('services');
    const child = await page('design', { parent: parent.id });
    const grandchild = await page('logos', { parent: child.id });
    await page('hidden-child', { parent: parent.id, status: 'draft' });
    await Post.update(parent.id, { slug: 'our-services' });
    assert.strictEqual(await resolve('/services'), '/our-services');
    assert.strictEqual(await resolve('/services/design'), '/design');
    assert.strictEqual(await resolve('/services/design/logos'), '/logos');
    assert.strictEqual(await resolve('/services/hidden-child'), null);
    assert.strictEqual(await resolve('/our-services/design'), null, 'the current nested address answers by itself');
    await Post.update(child.id, { parent: 0 });
    assert.strictEqual(await resolve('/our-services/design'), '/design');
    assert.strictEqual(await resolve('/our-services/design/logos'), '/logos');
    await Post.update(child.id, { parent: parent.id });
    assert.strictEqual(await count("source_path LIKE '/our-services/%'"), 0, 'moving back removes them');
    await Post.update(parent.id, { slug: 'services' });
    assert.strictEqual(await count("source_path LIKE '/services%'"), 0);
    void grandchild;

    // ── Same transaction: a change that is rolled back leaves no redirect ────────────────────────────
    await assert.rejects(dbAsync.transaction(async () => {
        await Post.update(about.id, { slug: 'never-committed' });
        throw new Error('undo');
    }), /undo/);
    assert.strictEqual(await count("source_path = '/about'"), 0);

    // ── Deleting for good, and the bin ───────────────────────────────────────────────────────────────
    const gone = await page('gone');
    await Post.update(gone.id, { slug: 'gone-two' });
    await Post.delete(gone.id, false);
    assert.strictEqual(await resolve('/gone'), null, 'in the bin');
    await Post.delete(gone.id, true);
    assert.strictEqual(await count(`post_id = ${gone.id}`), 0);

    // ── The API: permissions, refused sources and targets ────────────────────────────────────────────
    assert.strictEqual((await request(app).get(B)).status, 401);
    for (const r of [
        request(app).get(B), request(app).post(B).send({ source: '/x', target: '/y' }), request(app).put(`${B}/1`).send({}),
        request(app).delete(`${B}/1`), request(app).post(`${B}/import`).send({ csv: 'x' }), request(app).get(`${B}/export`),
        request(app).get(`${B}/missing`), request(app).delete(`${B}/missing`), request(app).delete(`${B}/missing/abc`),
    ]) assert.strictEqual((await r.set(as('editor'))).status, 403, 'only manage_options');

    for (const source of ['/', '/admin', '/ADMIN/posts', '/%61dmin', '/api/v1/posts', '/login', '/install', '/portal/shop', '/plugins/x', '/uploads/a',
        '/_next/x', '/themes/x', '/.well-known/x', '/public/x', '/photo.jpg', '/robots.txt', '/a/../admin', '/a\\b', '/x?id=1', '//evil.example', 'https://other.example/x']) {
        const r = await add({ source, target: '/about' });
        assert.strictEqual(r.status, 400, `${source} must be refused`);
        assert.match(r.body.code, /^redirect_source_/);
    }
    for (const target of ['', '//evil.example', '/\\evil.example', '/.//evil.example', '/a/..//evil.example', 'javascript:alert(1)', 'data:text/html,x', 'ftp://x.example/',
        'https:evil.example', 'https://user:pw@x.example/', 'about', '/a\nb', { a: 1 }]) {
        const r = await add({ source: '/from', target });
        assert.strictEqual(r.status, 400, `${JSON.stringify(target)} must be refused`);
        assert.strictEqual(r.body.code, 'redirect_target_invalid');
    }
    assert.strictEqual((await add({ source: '/from', target: '/about', status: 200 })).body.code, 'redirect_status_invalid');

    const made = await add({ source: '/old.html', target: 'https://shop.example/a?b=1#c', status: 302 });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const answer = await request(app).get(`${B}/resolve`).query({ path: '/old.html' });
    assert.deepStrictEqual(answer.body, { target: 'https://shop.example/a?b=1#c', status: 302 });
    assert.strictEqual(answer.headers['cache-control'], 'no-store');
    assert.strictEqual((await add({ source: '/OLD.html/', target: '/about' })).status, 409);
    assert.strictEqual((await request(app).put(`${B}/${made.body.id}`).set(as('admin')).send({ enabled: false })).body.enabled, false);
    assert.strictEqual(await resolve('/old.html'), null, 'turned off');
    assert.strictEqual((await request(app).put(`${B}/999999`).set(as('admin')).send({})).status, 404);

    // ── Chains and loops ─────────────────────────────────────────────────────────────────────────────
    assert.strictEqual((await add({ source: '/c1', target: '/c2' })).status, 201);
    assert.strictEqual((await add({ source: '/c2', target: '/c3', status: 302 })).status, 201);
    assert.strictEqual((await add({ source: '/c3', target: '/about?x=1' })).status, 201);
    assert.deepStrictEqual((await request(app).get(`${B}/resolve`).query({ path: '/c1' })).body, { target: '/about?x=1', status: 302 }, 'one hop, temporary if any part is');
    assert.strictEqual((await add({ source: '/self', target: '/Self/' })).body.code, 'redirect_loop');
    assert.strictEqual((await add({ source: '/tree', target: '/tree/x', match: 'prefix' })).body.code, 'redirect_loop');
    const c3 = (await request(app).get(B).query({ search: '/c3' }).set(as('admin'))).body.items.find((r: any) => r.source === '/c3');
    assert.strictEqual((await request(app).put(`${B}/${c3.id}`).set(as('admin')).send({ target: '/c1' })).body.code, 'redirect_loop');
    // Rows that loop anyway (written by hand) answer a plain 404, never an endless redirect.
    await dbAsync.run("UPDATE redirects SET target = '/c1' WHERE source_path = '/c3'");
    assert.strictEqual(await resolve('/c1'), null);

    // ── Prefix rules: everything below goes to the one target, and the exact rule goes first ──────────
    assert.strictEqual((await add({ source: '/blog', target: '/news', match: 'prefix' })).status, 201);
    assert.strictEqual((await add({ source: '/blog/special', target: '/about' })).status, 201);
    assert.strictEqual(await resolve('/blog/2019/any'), '/news');
    assert.strictEqual(await resolve('/blog//evil/%2F%2Fevil'), '/news', 'nothing the visitor sends reaches the target');
    assert.strictEqual(await resolve('/blog/special'), '/about');
    assert.strictEqual(await resolve('/blogger'), null);

    // A rule an administrator wrote is not replaced by an automatic one.
    const own = await page('own');
    await add({ source: '/own', target: '/about' });
    await Post.update(own.id, { slug: 'own-two' });
    assert.strictEqual(await resolve('/own'), '/about');
    assert.strictEqual(await count("source_path = '/own' AND origin = 'manual'"), 1);

    // ── CSV: the preview writes nothing; refused rows say why; what is exported comes back ────────────
    const csv = '\uFEFFsource URL,destination,HTTP code\r\n"/imp,one",/about,301\r\n/imp-two,https://x.example/,302\r\n/admin,/about,301\r\n/imp-two,/about,301\r\n/imp-3,/imp-3,301\r\n';
    const total = await count();
    const preview = await request(app).post(`${B}/import`).set(as('admin')).send({ csv, dryRun: true });
    assert.strictEqual(preview.status, 200, JSON.stringify(preview.body));
    assert.strictEqual(await count(), total);
    assert.deepStrictEqual([preview.body.total, preview.body.accepted, preview.body.refusedCount], [5, 2, 3]);
    assert.deepStrictEqual(preview.body.refused.map((r: any) => [r.line, r.code]), [[4, 'redirect_source_protected'], [5, 'redirect_duplicate'], [6, 'redirect_loop']]);
    const imported = await request(app).post(`${B}/import`).set(as('admin')).send({ csv });
    assert.strictEqual(imported.body.accepted, 2);
    assert.strictEqual(await resolve('/imp,one'), '/about');
    assert.strictEqual((await request(app).post(`${B}/import`).set(as('admin')).send({ csv: 'a,b\r\n1,2' })).body.code, 'redirect_import_columns');
    const file = await request(app).get(`${B}/export`).set(as('admin'));
    assert.match(file.headers['content-type'], /text\/csv/);
    await dbAsync.run('DELETE FROM redirects WHERE origin = ?', ['import']);
    assert.strictEqual((await request(app).post(`${B}/import`).set(as('admin')).send({ csv: file.text })).body.accepted, 2);

    // A site export carries the rules, and an automatic one finds its entry under its new id.
    const { exportSite, importSite } = require('../core/import-export');
    const backup = await exportSite();
    const auto = backup.content.redirects.find((r: any) => r.source === '/news-one');
    assert.ok(auto && auto.entryId === post.id, 'the automatic rule names its entry');
    await dbAsync.run('DELETE FROM redirects');
    const back = await redirects.importRules(backup.content.redirects, [{ [post.id]: about.id }]);
    assert.ok(back.created > 3, JSON.stringify(back));
    assert.strictEqual(await resolve('/news-one'), '/about');
    assert.ok(importSite);

    // ── Missing pages ────────────────────────────────────────────────────────────────────────────────
    const report = (p: any) => request(app).post(`${B}/missing`).send({ path: p });
    const missing = async () => (await request(app).get(`${B}/missing?per_page=100`).set(as('admin'))).body;
    assert.strictEqual((await report('/nope?email=a@b.example&token=1')).status, 204);
    assert.strictEqual((await report('/NOPE/')).status, 204);
    let list = await missing();
    assert.deepStrictEqual(list.items.map((m: any) => [m.path, m.hits]), [['/nope', 2]], 'no query string, one row per address');
    assert.deepStrictEqual(Object.keys(list.items[0]).sort(), ['firstSeen', 'hits', 'id', 'lastSeen', 'path'], 'nothing about the visitor');
    for (const p of ['/admin/x', '/api/v1/x', '/a.png', '/about', '/old-user/ana@example.com', '/u/3001234567', '/r/9f8e7d6c5b4a39281706abcd', '/v/123e4567-e89b-12d3-a456-426614174000',
        '/blog/x', 'nope', null, { a: 1 }, ['/x']]) {
        assert.strictEqual((await report(p)).status, 204, 'the visitor never gets an error');
    }
    assert.strictEqual((await missing()).total, 1, 'none of those is kept');
    await add({ source: '/nope', target: '/about' });
    assert.strictEqual((await missing()).total, 0, 'a redirect for it takes it off the list');

    // A flood of invented addresses: new rows are bounded per minute, and the table by its size.
    for (let i = 0; i < redirects.MAX_NEW_MISSING_PER_MINUTE + 20; i++) await redirects.recordMissing(`/flood/${i}`);
    list = await missing();
    assert.ok(list.total > 0 && list.total <= redirects.MAX_NEW_MISSING_PER_MINUTE, `kept ${list.total}`);
    await request(app).delete(`${B}/missing/${list.items[0].id}`).set(as('admin')).expect(200);
    await request(app).delete(`${B}/missing/${list.items[0].id}`).set(as('admin')).expect(404);
    assert.strictEqual((await request(app).delete(`${B}/missing`).set(as('admin'))).body.removed, list.total - 1);
    await dbAsync.transaction(async () => {
        for (let i = 0; i < redirects.MAX_MISSING; i++) {
            await dbAsync.run('INSERT INTO missing_pages (path_hash, path, hits, first_seen, last_seen) VALUES (?, ?, ?, 1, ?)', [`h${i}`, `/m/${i}`, i === 0 ? 1 : 5, i]);
        }
    });
    const realNow = Date.now;
    try {
        Date.now = () => realNow() + 120_000;
        assert.strictEqual(await redirects.recordMissing('/one-more'), true);
    } finally { Date.now = realNow; }
    assert.strictEqual((await missing()).total, redirects.MAX_MISSING, 'full: the least asked for made room');
    assert.strictEqual(await dbAsync.get("SELECT path FROM missing_pages WHERE path_hash = 'h0'") || null, null);

    // Every change is in the audit trail.
    const actions = (await dbAsync.all('SELECT DISTINCT action FROM audit_log')).map((r: any) => r.action);
    for (const a of ['redirect.create', 'redirect.update', 'redirect.import', 'missing_pages.delete']) assert.ok(actions.includes(a), a);
}

for (const engine of ['sqlite-native', 'postgres', 'mysql']) {
    test(`redirects on ${engine}`, async (t: any) => {
        const reason = await bringUp(engine);
        if (reason) {
            if (process.env.WORDJS_CI_DB === '1') assert.fail(`redirects cannot skip ${engine} in CI: ${reason}`);
            return t.skip(reason);
        }
        try { await scenario(); }
        finally { try { await database.closeDatabase(); } catch { /* best effort */ } }
    });
}
