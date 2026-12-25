/**
 * Broken links (core/link-check, core/link-probe, core/link-extract, /seo/links), on the REAL app (SQLite)
 * and against local servers. PostgreSQL, MySQL and a second site: tests/fixtures/multisite-engine-suite.ts.
 *
 *   - Requests to other sites pass the real egress guard on every hop, and the socket uses the judged address.
 *   - They are generic, bodiless, bounded in time and redirects, and polite to each host.
 *   - Only 404, 410 and an unknown host are "broken"; an answer that proves nothing never is.
 *   - Drafts, private, password-protected and members-only entries are not read.
 *   - Addresses of the site are judged without a request.
 *   - A scan continues where it stopped, belongs to one run at a time, and never runs inside a request.
 *   - The routes are the administrators', never cached, and no public settings route returns the report.
 */

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const dns = require('dns');
const bcrypt = require('bcryptjs');

const ORIGINAL_CWD = process.cwd();
const TMP_INSTALL = fs.mkdtempSync(path.join(os.tmpdir(), `wjs-links-${process.pid}-`));
const DATA_DIR = path.join(TMP_INSTALL, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
for (const d of ['uploads', 'plugins', 'themes']) fs.mkdirSync(path.join(TMP_INSTALL, d), { recursive: true });
const MAIN = 'localhost:3000';
fs.writeFileSync(path.join(TMP_INSTALL, 'wordjs-config.json'), JSON.stringify({ installedAt: '2026-01-01T00:00:00.000Z', dbDriver: 'sqlite-native', siteUrl: `http://${MAIN}` }, null, 2));
process.chdir(TMP_INSTALL);

const config = require('../config/app');
config.dbPath = path.join(DATA_DIR, 'wordjs-native.db');
config.dbDriver = 'sqlite-native';
config.siteUrl = `http://${MAIN}`;
config.site.url = `http://${MAIN}`;
config.uploads.dir = path.join(TMP_INSTALL, 'uploads');

const request = require('supertest');
const database = require('../config/database');
const siteContext = require('../core/site-context');
const egress = require('../core/egress-guard');
const { extractAddresses } = require('../core/link-extract');
const linkProbe = require('../core/link-probe');
const linkCheck = require('../core/link-check');
const cron = require('../core/cron');
const options = require('../core/options');
const app = require('../index');

const API = config.api.prefix;
const PASSWORD = 'Correct-Horse-9!';
const db = () => database.getDbAsync();
const onSite = <T>(fn: () => Promise<T>): Promise<T> => siteContext.runWithSite(1, fn);
let server: any;
let adminToken = '';
let editorToken = '';

const call = (method: 'get' | 'post' | 'put', url: string, who = adminToken, body?: any) => {
    let r = (request(server) as any)[method](`${API}${url}`).set('Host', MAIN).set('Origin', `http://${MAIN}`);
    if (who) r = r.set('Authorization', `Bearer ${who}`);
    return body === undefined ? r : r.send(body);
};
async function tokenFor(login: string): Promise<string> {
    const res = await (request(server) as any).post(`${API}/auth/login`).set('Host', MAIN).set('Origin', `http://${MAIN}`).send({ username: login, password: PASSWORD });
    const cookie = ([] as string[]).concat(res.headers['set-cookie'] || []).find((c) => c.startsWith('wordjs_token='));
    assert.ok(cookie, `${login} signs in`);
    return decodeURIComponent(String(cookie).split(';')[0].slice('wordjs_token='.length));
}

async function entry(slug: string, content: string, over: Record<string, any> = {}): Promise<number> {
    const row = { status: 'publish', type: 'post', password: '', parent: 0, title: slug, ...over };
    const at = '2026-10-21 10:00:00';
    const r = await db().run(
        'INSERT INTO posts (author_id, post_title, post_content, post_excerpt, post_status, post_name, post_type, post_parent, post_password, post_date, post_date_gmt, post_modified, post_modified_gmt, guid) ' +
        "VALUES (1, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, '')", [row.title, content, row.status, slug, row.type, row.parent, row.password, at, at, at, at]);
    for (const [k, v] of Object.entries(over.meta || {})) await db().run('INSERT INTO post_meta (post_id, meta_key, meta_value) VALUES (?, ?, ?)', [r.lastID, k, v]);
    return Number(r.lastID);
}
const link = (...hrefs: string[]) => hrefs.map((h) => `<a href="${h}">x</a>`).join('');
const report = async () => (await options.readStoredOption(linkCheck.REPORT_OPTION)).value;
const scanRow = async () => (await options.readStoredOption(linkCheck.SCAN_OPTION)).value;
const broken = (r: any) => r.problems.filter((p: any) => p.state === 'broken').map((p: any) => p.address).sort();

before(async () => {
    await onSite(async () => {
        await database.init({ driver: 'sqlite-native' });
        await database.initializeDatabase();
        await options.initDefaultOptions(config);
        await require('../core/roles').loadRoles();
        await require('../core/post-types').initPostTypes();
        for (const [login, role] of [['owner', 'administrator'], ['editora', 'editor']]) {
            const r = await db().run('INSERT INTO users (user_login, user_pass, user_email, display_name, user_nicename) VALUES (?, ?, ?, ?, ?)', [login, bcrypt.hashSync(PASSWORD, 4), `${login}@example.com`, login, `${login}-name`]);
            await db().run("INSERT INTO user_meta (user_id, meta_key, meta_value) VALUES (?, 'role', ?)", [r.lastID, role]);
        }
    });
    require('../core/plugins-ready').markPluginsReady();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    adminToken = await tokenFor('owner');
    editorToken = await tokenFor('editora');
});

beforeEach(() => onSite(async () => {
    await linkCheck.whenIdle();
    await db().run('DELETE FROM posts');
    await db().run('DELETE FROM post_meta');
    await db().run("DELETE FROM options WHERE option_name LIKE 'link_check_%'");
    await cron.clearScheduledHook(linkCheck.LINK_CHECK_HOOK);
    await cron.clearScheduledHook(linkCheck.LINK_CHECK_RUN_HOOK);
    await require('../core/admin-notices').clearAdminNotice('links.broken');
}));

after(async () => {
    try { await new Promise<void>((resolve) => server.close(() => resolve())); } catch { /* */ }
    try { await database.closeDatabase(); } catch { /* */ }
    try { await require('../core/cache').closeAll(); } catch { /* */ }
    process.chdir(ORIGINAL_CWD);
    try { fs.rmSync(TMP_INSTALL, { recursive: true, force: true }); } catch { /* */ }
});

describe('the addresses of an entry', () => {
    test('HTML: links, images and media, with entities decoded; fragments left out', () => {
        const { found, partial } = extractAddresses('<p><a href="/a?x=1&amp;y=2">a</a><a href="#top">t</a><img src="/uploads/i.png"><video src="/v.mp4" poster="/p.jpg"></video><!-- <a href="/no"> --></p>', null);
        assert.deepStrictEqual(found, [
            { address: '/a?x=1&y=2', kind: 'link' }, { address: '/uploads/i.png', kind: 'image' },
            { address: '/v.mp4', kind: 'media' }, { address: '/p.jpg', kind: 'image' },
        ]);
        assert.strictEqual(partial, false);
    });

    test('a Verso tree is read instead of the stored HTML, as the page renders it', () => {
        const tree = { root: { props: { title: 'x' } }, content: [
            { type: 'Button', props: { id: 'b', href: '/button', linkColor: '/not-an-address-prop' } },
            { type: 'Text', props: { content: '<p><a href="https://o.example/in-text">x</a></p>', title: '/just text' } },
            { type: 'Columns', props: { items: [{ buttonLink: '/nested', image: '/uploads/n.png' }] } },
        ] };
        const { found } = extractAddresses(link('/stale'), JSON.stringify(tree));
        assert.deepStrictEqual(found.map((f: any) => f.address).sort(), ['/button', '/nested', '/uploads/n.png', 'https://o.example/in-text']);
        assert.strictEqual(found.find((f: any) => f.address === '/uploads/n.png').kind, 'image');
    });

    test('a tree nested or crowded past the limits is cut and says so', () => {
        let deep: any = { href: '/deep' };
        for (let i = 0; i < 400; i++) deep = { child: deep };
        assert.deepStrictEqual(extractAddresses('', JSON.stringify(deep)), { found: [], partial: true });
        const many = extractAddresses(link(...Array.from({ length: 700 }, (_, i) => `/n${i}`)), null);
        assert.strictEqual(many.found.length, 500);
        assert.strictEqual(many.partial, true);
    });
});

describe('requests to other sites', () => {
    const real = { assertUrlAllowed: egress.assertUrlAllowed, validatingLookup: egress.validatingLookup, lookup: dns.lookup };
    const FAST = { timeoutMs: 400, hostIntervalMs: 0 };
    let remote: any;
    let port = 0;
    let seen: Array<{ method: string; url: string; headers: any; at: number }> = [];
    const at = (p: string, host = 'site.fake') => `http://${host}:${port}${p}`;

    before(async () => {
        remote = http.createServer((req: any, res: any) => {
            seen.push({ method: req.method, url: req.url, headers: req.headers, at: Date.now() });
            const [, first, arg] = req.url.split('/');
            if (first === 'silent') return;
            if (first === 'loop') { res.writeHead(302, { location: '/loop' }); return res.end(); }
            if (first === 'to') { res.writeHead(302, { location: decodeURIComponent(arg) }); return res.end(); }
            if (first === 'nohead' && req.method === 'HEAD') { res.writeHead(405); return res.end(); }
            if (first === 'endless' && req.method === 'HEAD') { res.writeHead(405); return res.end(); }
            if (first === 'endless') { res.writeHead(200); const t = setInterval(() => res.write('x'.repeat(65536)), 1); req.on('close', () => clearInterval(t)); return; }
            res.writeHead(/^\d+$/.test(first) ? Number(first) : 200, { 'set-cookie': 'a=b' });
            res.end('body');
        });
        await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
        port = remote.address().port;
        // Only names under .fake stand for public sites served here; every other address meets the real guard.
        const fake = (h: string) => h.endsWith('.fake');
        egress.assertUrlAllowed = async (u: string) => { if (!fake(new URL(u).hostname)) await real.assertUrlAllowed(u); };
        egress.validatingLookup = (h: string, o: any, cb: any) => {
            if (!fake(h)) return real.validatingLookup(h, o, cb);
            return o && o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4);
        };
    });
    beforeEach(() => { seen = []; dns.lookup = real.lookup; });
    after(async () => {
        egress.assertUrlAllowed = real.assertUrlAllowed;
        egress.validatingLookup = real.validatingLookup;
        dns.lookup = real.lookup;
        remote.closeAllConnections?.();
        await new Promise<void>((resolve) => remote.close(() => resolve()));
    });

    test('each answer means what it can prove', async () => {
        const cases: Array<[string, any]> = [
            ['/200', { state: 'ok' }],
            ['/nohead', { state: 'ok' }],
            ['/404', { state: 'broken', reason: 'http', status: 404 }],
            ['/410', { state: 'broken', reason: 'http', status: 410 }],
            ['/401', { state: 'unverified', reason: 'http', status: 401 }],
            ['/403', { state: 'unverified', reason: 'http', status: 403 }],
            ['/429', { state: 'unverified', reason: 'rate_limited', status: 429 }],
            ['/500', { state: 'unverified', reason: 'http', status: 500 }],
            ['/503', { state: 'unverified', reason: 'http', status: 503 }],
            ['/silent', { state: 'unverified', reason: 'timeout' }],
            ['/loop', { state: 'unverified', reason: 'redirect' }],
        ];
        for (const [p, expected] of cases) assert.deepStrictEqual(await linkProbe.probe(at(p), FAST), expected, p);
        assert.strictEqual(seen.filter((r) => r.url === '/429').length, 1, 'a 429 is not asked again');
        assert.strictEqual(seen.filter((r) => r.url === '/loop').length, linkProbe.MAX_REDIRECTS + 1);
    });

    test('a request says nothing about the site, and its body is not read', async () => {
        const started = Date.now();
        assert.deepStrictEqual(await linkProbe.probe(at('/endless').replace('http://', 'http://user:pass@'), FAST), { state: 'ok' });
        assert.ok(Date.now() - started < 2000);
        const { headers } = seen[0];
        assert.strictEqual(headers['user-agent'], 'Mozilla/5.0 (compatible; LinkChecker/1.0)');
        assert.deepStrictEqual(Object.keys(headers).sort(), ['accept', 'connection', 'host', 'user-agent']);
        await linkProbe.probe(at(`/to/${encodeURIComponent('/200')}`), FAST);
        assert.ok(seen.every((r) => !r.headers.cookie && !r.headers.referer && !r.headers.authorization));
    });

    test('a private address is refused, directly and after a redirect, and no socket reaches it', async () => {
        const refused = { state: 'unverified', reason: 'private_address' };
        for (const target of [`http://127.0.0.1:${port}/200`, `http://[::1]:${port}/200`, `http://[::ffff:127.0.0.1]:${port}/200`, 'http://169.254.169.254/latest/', 'http://10.0.0.1/', 'http://192.168.1.1/', `http://2130706433:${port}/200`]) {
            assert.deepStrictEqual(await linkProbe.probe(target, FAST), refused, target);
        }
        assert.strictEqual(seen.length, 0);
        assert.deepStrictEqual(await linkProbe.probe(at(`/to/${encodeURIComponent(`http://127.0.0.1:${port}/200`)}`), FAST), refused);
        assert.deepStrictEqual(seen.map((r) => r.url.slice(0, 4)), ['/to/'], 'only the redirect itself was asked');
    });

    test('a name that turns private between the check and the connection is refused', async () => {
        let lookups = 0;
        dns.lookup = (_h: string, _o: any, cb: any) => cb(null, [{ address: ++lookups === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }]);
        assert.deepStrictEqual(await linkProbe.probe(`http://rebind.example:${port}/200`, FAST), { state: 'unverified', reason: 'private_address' });
        assert.strictEqual(lookups, 2, 'the connection resolves again, through the guard');
        assert.strictEqual(seen.length, 0);
    });

    test('an unknown host is broken, a resolver that fails is not', async () => {
        const failing = (code: string) => (_h: string, _o: any, cb: any) => cb(Object.assign(new Error(code), { code }));
        dns.lookup = failing('ENOTFOUND');
        assert.deepStrictEqual(await linkProbe.probe('http://gone.example/', FAST), { state: 'broken', reason: 'unknown_host' });
        dns.lookup = failing('EAI_AGAIN');
        assert.deepStrictEqual(await linkProbe.probe('http://gone.example/', FAST), { state: 'unverified', reason: 'no_answer' });
    });

    test('a slow name lookup sends nothing once the time is up', async () => {
        dns.lookup = (_h: string, _o: any, cb: any) => setTimeout(() => cb(null, [{ address: '93.184.216.34', family: 4 }]), 150);
        const original = http.request;
        let requests = 0;
        http.request = (...args: any[]) => { requests++; return original(...args); };
        try {
            assert.deepStrictEqual(await linkProbe.probe('http://slow.example/', { timeoutMs: 50, hostIntervalMs: 0 }), { state: 'unverified', reason: 'timeout' });
            await new Promise((resolve) => setTimeout(resolve, 200));
            assert.strictEqual(requests, 0);
        } finally { http.request = original; }
    });

    test('mail, SSH and other service ports are not contacted', async () => {
        for (const p of [22, 25, 587]) assert.deepStrictEqual(await linkProbe.probe(`http://site.fake:${p}/`, FAST), { state: 'unverified', reason: 'port' });
    });

    test('one host gets one request at a time, spaced; four hosts at once at most', async () => {
        await Promise.all(['/200/a', '/200/b', '/200/c'].map((p) => linkProbe.probe(at(p, 'paced.fake'), { timeoutMs: 1000, hostIntervalMs: 120 })));
        const times = seen.map((r) => r.at);
        assert.strictEqual(times.length, 3);
        for (let i = 1; i < 3; i++) assert.ok(times[i] - times[i - 1] >= 100, `gap ${times[i] - times[i - 1]} ms`);
        seen = [];
        const slow = Array.from({ length: 6 }, (_, i) => linkProbe.probe(at('/silent', `h${i}.fake`), { timeoutMs: 300, hostIntervalMs: 0 }));
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.strictEqual(seen.length, linkProbe.MAX_CONCURRENT);
        await Promise.all(slow);
    });
});

describe('a scan', () => {
    const ok = async () => ({ state: 'ok' });

    test('lists exactly the faults of the site, without a request for its own addresses', () => onSite(async () => {
        fs.writeFileSync(path.join(config.uploads.dir, 'here.png'), 'x');
        const parent = await entry('parent', '', { type: 'page' });
        await entry('child', '', { type: 'page', parent });
        await entry('hidden-draft', '', { status: 'draft' });
        const term = await db().run("INSERT INTO terms (name, slug) VALUES ('News', 'news')");
        await db().run("INSERT INTO term_taxonomy (term_id, taxonomy, description) VALUES (?, 'category', '')", [term.lastID]);
        const good = ['/', '/parent', '/pages/parent', '/parent/child', '/any/holder', `/${parent}`, `http://${MAIN}/parent?x=1#y`, '/category/news',
            '/category/news/page/2', '/author/owner-name', '/uploads/here.png', 'parent', 'mailto:a@example.com', 'tel:123', '#top'];
        const undecided = ['/search?q=x', '/portal/thing', '/other/child', '/files/manual.pdf', '/api/v1/posts'];
        const bad = ['/nothing', '/hidden-draft', '/a/nothing-here', '/category/none', '/tag/news', '/author/editora-name', '/author/nobody', '/uploads/gone.png', '/Parent'];
        const holder = await entry('holder', link(...good, ...undecided, ...bad));
        const second = await entry('second', link('/nothing', '/nothing'));

        const asked: string[] = [];
        await linkCheck.requestScan();
        assert.strictEqual(await linkCheck.runScan({ probe: async (a: string) => { asked.push(a); return { state: 'ok' }; } }), 'finished');
        assert.deepStrictEqual(asked, []);
        const r = await report();
        assert.deepStrictEqual(broken(r), [...bad].sort());
        const problem = r.problems.find((p: any) => p.address === '/nothing');
        assert.deepStrictEqual([problem.entries, problem.entryCount], [[holder, second], 2]);
        assert.strictEqual(r.problems.find((p: any) => p.address === '/hidden-draft').reason, 'not_published');
        assert.strictEqual(r.counts.unchecked, undecided.length);
        assert.strictEqual(r.counts.entries, 4);
        assert.strictEqual(await scanRow(), null, 'the finished scan leaves no pending one');
        await db().run('DELETE FROM term_taxonomy WHERE term_id = ?', [term.lastID]);
        await db().run('DELETE FROM terms WHERE term_id = ?', [term.lastID]);
    }));

    test('an address that a redirect sends to a working page is not a fault; one sent to nothing is', () => onSite(async () => {
        const redirects = require('../core/redirects');
        await entry('landing', '');
        await redirects.createRule({ source: '/moved', target: '/landing?from=old#top' });
        await redirects.createRule({ source: '/lost', target: '/nowhere' });
        await redirects.createRule({ source: '/away', target: 'https://example.com/' });
        try {
            await entry('page-with-links', link('/moved', '/lost', '/away', '/gone'));
            await linkCheck.requestScan();
            await linkCheck.runScan({ probe: ok });
            assert.deepStrictEqual(broken(await report()), ['/gone', '/lost']);
        } finally {
            await db().run('DELETE FROM redirects');
            redirects.rulesChanged?.();
        }
    }));

    test('reads only what any visitor can read', () => onSite(async () => {
        await entry('open', link('https://open.example/'));
        await entry('draft', link('https://draft.example/'), { status: 'draft' });
        await entry('private', link('https://private.example/'), { status: 'private' });
        await entry('locked', link('https://password.example/'), { password: 'x' });
        await entry('members', link('https://members.example/'), { meta: { _wjs_access: 'members' } });
        await entry('odd', link('https://internal-type.example/'), { type: 'nav_menu_item' });
        const asked: string[] = [];
        await linkCheck.requestScan();
        await linkCheck.runScan({ probe: async (a: string) => { asked.push(a); return { state: 'broken', reason: 'http', status: 404 }; } });
        assert.deepStrictEqual(asked, ['https://open.example/']);
        const text = JSON.stringify(await report());
        for (const word of ['draft.example', 'private.example', 'password.example', 'members.example']) assert.ok(!text.includes(word), word);
    }));

    test('an address found twice is asked once; past the limit nothing is asked and the report says so', () => onSite(async () => {
        await entry('one', link('https://a.example/x', 'https://a.example/x#part', 'https://b.example/'));
        await entry('two', link('https://a.example/x', 'https://c.example/'));
        const asked: string[] = [];
        await linkCheck.requestScan();
        await linkCheck.runScan({ maxExternal: 2, probe: async (a: string) => { asked.push(a); return { state: 'ok' }; } });
        assert.deepStrictEqual(asked.sort(), ['https://a.example/x', 'https://b.example/']);
        const r = await report();
        assert.strictEqual(r.limited, true);
        assert.deepStrictEqual([r.counts.addresses, r.counts.unchecked, r.problems.length], [3, 1, 0]);
    }));

    test('with requests to other sites off, none is made and the site itself is still checked', () => onSite(async () => {
        await linkCheck.saveSettings({ external: false });
        await entry('one', link('https://a.example/', '/nothing'));
        let asked = 0;
        await linkCheck.requestScan();
        await linkCheck.runScan({ probe: async () => { asked++; return { state: 'ok' }; } });
        assert.strictEqual(asked, 0);
        const r = await report();
        assert.deepStrictEqual([r.external, broken(r), r.counts.unchecked], [false, ['/nothing'], 1]);
    }));

    test('a host that says "too many requests" is left alone for the rest of the run', () => onSite(async () => {
        await entry('one', link('https://busy.example/1'));
        await entry('two', link('https://busy.example/2', 'https://busy.example/3'));
        let asked = 0;
        await linkCheck.requestScan();
        await linkCheck.runScan({ probe: async () => { asked++; return { state: 'unverified', reason: 'rate_limited', status: 429 }; } });
        assert.ok(asked <= 3);
        const r = await report();
        assert.deepStrictEqual([r.counts.unverified, r.counts.broken], [3, 0]);
    }));

    test('a server that cannot resolve names calls no host unknown', () => onSite(async () => {
        await entry('one', link('https://gone.example/'));
        const unknown = async () => ({ state: 'broken', reason: 'unknown_host' });
        await linkCheck.requestScan();
        await linkCheck.runScan({ probe: unknown, canResolveNames: async () => false });
        let r = await report();
        assert.deepStrictEqual([r.counts.broken, r.counts.unverified, r.problems[0].state], [0, 1, 'unverified']);
        await linkCheck.requestScan();
        await linkCheck.runScan({ probe: unknown, canResolveNames: async () => true });
        r = await report();
        assert.deepStrictEqual([r.counts.broken, r.problems[0].reason], [1, 'unknown_host']);
    }));

    test('continues where it stopped: nothing asked twice, nothing counted twice', () => onSite(async () => {
        for (let i = 0; i < 25; i++) await entry(`e${i}`, link(`https://h${i}.example/`, '/nothing'));
        const asked: string[] = [];
        await linkCheck.requestScan();
        const probe = async (a: string) => { asked.push(a); await new Promise((resolve) => setTimeout(resolve, 5)); return { state: 'broken', reason: 'http', status: 404 }; };
        let runs = 0;
        let outcome = 'partial';
        while (outcome === 'partial' && runs++ < 200) outcome = await linkCheck.runScan({ probe, maxRunMs: 12 });
        assert.strictEqual(outcome, 'finished');
        assert.ok(runs > 1, 'the scan was interrupted');
        assert.strictEqual(asked.length, 25);
        assert.strictEqual(new Set(asked).size, 25);
        const r = await report();
        assert.deepStrictEqual([r.counts.entries, r.counts.addresses, r.counts.broken], [25, 26, 26]);
        const nothing = r.problems.find((p: any) => p.address === '/nothing');
        assert.deepStrictEqual([nothing.entries.length, nothing.entryCount], [10, 25]);
    }));

    test('a run whose scan was taken over writes nothing more', () => onSite(async () => {
        await entry('one', link('https://a.example/'));
        await linkCheck.requestScan();
        const outcome = await linkCheck.runScan({ probe: async () => {
            const other = { ...(await scanRow()), id: 'someone-else' };
            await options.persistOption(linkCheck.SCAN_OPTION, other, 'no');
            return { state: 'broken', reason: 'http', status: 404 };
        } });
        assert.strictEqual(outcome, 'partial');
        assert.strictEqual((await scanRow()).id, 'someone-else');
        assert.strictEqual(await report(), null);
    }));

    test('a scan that keeps failing is dropped, not repeated for ever', () => onSite(async () => {
        await entry('one', link('https://a.example/'));
        await linkCheck.requestScan();
        for (let i = 0; i < 5; i++) {
            assert.ok(await scanRow(), `still pending before failure ${i + 1}`);
            await assert.rejects(linkCheck.runScan({ probe: async () => { throw new Error('boom'); } }), /boom/);
        }
        assert.strictEqual(await scanRow(), null);
    }));

    test('administrators are told about new faults once, and the notice goes when nothing is broken', () => onSite(async () => {
        const notices = async () => ((await options.getOption('admin_notices', [])) || []).filter((n: any) => n.id === 'links.broken');
        const scan = async () => { await linkCheck.requestScan(); await linkCheck.runScan({ probe: ok }); };
        const id = await entry('one', link('/nothing'));
        await scan();
        assert.strictEqual((await notices()).length, 1);
        await require('../core/admin-notices').clearAdminNotice('links.broken'); // dismissed
        await scan();
        assert.strictEqual((await notices()).length, 0, 'the same fault is not announced again');
        await db().run('UPDATE posts SET post_content = ? WHERE id = ?', [link('/nothing', '/other-nothing'), id]);
        await scan();
        assert.match((await notices())[0].message, /1 new broken address/);
        await db().run("UPDATE posts SET post_content = '' WHERE id = ?", [id]);
        await scan();
        assert.strictEqual((await notices()).length, 0);
    }));
});

describe('the scheduler', () => {
    test('a request only stores and arms; the cron pass starts the scan beside itself, one at a time', () => onSite(async () => {
        await entry('one', link('/nothing'));
        assert.strictEqual((await call('post', '/seo/links/scan')).body.started, true);
        assert.strictEqual((await scanRow()).status, 'queued');
        assert.strictEqual((await call('post', '/seo/links/scan')).body.started, false, 'a second request joins the first');
        assert.ok(await cron.nextScheduled(linkCheck.LINK_CHECK_RUN_HOOK));

        linkCheck.initLinkCheck();
        await cron.runCron();
        await linkCheck.whenIdle();
        assert.deepStrictEqual(broken(await report()), ['/nothing']);
    }));

    test('two ticks run one scan, and a slow one does not hold the pass', () => onSite(async () => {
        await entry('one', link('https://a.example/'));
        await linkCheck.requestScan();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let asked = 0;
        const probe = async () => { asked++; await gate; return { state: 'ok' }; };
        await linkCheck.tick({ probe });
        await linkCheck.tick({ probe });
        assert.strictEqual(await report(), null, 'both ticks returned while the scan is still waiting');
        release();
        await linkCheck.whenIdle();
        assert.strictEqual(asked, 1);
        assert.ok(await report());
    }));

    test('the weekly check is off until it is asked for, and turning it off removes its event', () => onSite(async () => {
        assert.strictEqual((await linkCheck.getSettings()).weekly, false);
        assert.strictEqual(await cron.nextScheduled(linkCheck.LINK_CHECK_HOOK), false);
        await linkCheck.saveSettings({ weekly: true });
        await linkCheck.saveSettings({ weekly: true });
        const events = Object.values((await options.getOption('cron', {})) as Record<string, any>).flatMap((e) => Object.values(e) as any[]).filter((e) => e.hook === linkCheck.LINK_CHECK_HOOK);
        assert.deepStrictEqual(events.map((e) => e.schedule), ['weekly']);
        await linkCheck.saveSettings({ weekly: false });
        assert.strictEqual(await cron.nextScheduled(linkCheck.LINK_CHECK_HOOK), false);
    }));
});

describe('the routes', () => {
    const ROUTES: Array<['get' | 'post' | 'put', string, any]> = [
        ['get', '/seo/links', undefined], ['post', '/seo/links/scan', {}],
        ['post', '/seo/links/ignore', { address: '/nothing', ignored: true }], ['put', '/seo/links/schedule', { weekly: true }],
    ];

    test('administrators only, and no answer may be cached', async () => {
        for (const [method, url, body] of ROUTES) {
            const anonymous = await call(method, url, '', body);
            const editor = await call(method, url, editorToken, body);
            assert.strictEqual(anonymous.status, 401, url);
            assert.strictEqual(editor.status, 403, url);
            for (const res of [anonymous, editor]) assert.strictEqual(res.headers['cache-control'], 'no-store', url);
        }
        assert.strictEqual(await onSite(scanRow), null, 'a refused request stores nothing');
        assert.strictEqual((await call('get', '/seo/links')).headers['cache-control'], 'no-store');
    });

    test('the list is paged and filtered; an ignored address leaves it and comes back', async () => {
        const id = await onSite(async () => {
            const n = await entry('one', link('/a-nothing', '/b-nothing', '/c-nothing', 'https://t.example/'), { title: 'First entry' });
            await linkCheck.requestScan();
            await linkCheck.runScan({ probe: async () => ({ state: 'unverified', reason: 'timeout' }) });
            return n;
        });
        let res = await call('get', '/seo/links?per_page=2&page=2');
        assert.deepStrictEqual([res.body.total, res.body.items.length], [3, 1]);
        assert.deepStrictEqual(res.body.items[0].entries, [{ id, title: 'First entry', type: 'post' }]);
        assert.deepStrictEqual(res.body.totals, { broken: 3, unverified: 1, ignored: 0 });
        res = await call('get', '/seo/links?per_page=2&page=9');
        assert.deepStrictEqual([res.body.page, res.body.items.length], [2, 1], 'past the end: the last page');

        assert.strictEqual((await call('post', '/seo/links/ignore', adminToken, { address: '/a-nothing', ignored: true })).status, 200);
        res = await call('get', '/seo/links');
        assert.deepStrictEqual(res.body.totals, { broken: 2, unverified: 1, ignored: 1 });
        res = await call('get', '/seo/links?filter=ignored');
        assert.deepStrictEqual(res.body.items.map((i: any) => [i.address, i.ignored, i.state]), [['/a-nothing', true, 'broken']]);
        await call('post', '/seo/links/ignore', adminToken, { address: '/a-nothing', ignored: false });
        assert.strictEqual((await call('get', '/seo/links')).body.totals.broken, 3);

        // An entry that stops being public is no longer named.
        await onSite(() => db().run("UPDATE posts SET post_status = 'private' WHERE id = ?", [id]));
        assert.deepStrictEqual((await call('get', '/seo/links')).body.items[0].entries, []);
    });

    test('malformed input is refused', async () => {
        for (const [method, url, body, status] of [
            ['get', '/seo/links?filter=all', undefined, 400], ['get', '/seo/links?filter=broken&filter=ignored', undefined, 400],
            ['post', '/seo/links/ignore', { address: ['/x'], ignored: true }, 400], ['post', '/seo/links/ignore', { address: '/x', ignored: 'true' }, 400],
            ['post', '/seo/links/ignore', { address: '/not-in-report', ignored: true }, 404],
            ['put', '/seo/links/schedule', {}, 400], ['put', '/seo/links/schedule', { external: 'false' }, 400],
        ] as Array<['get' | 'post' | 'put', string, any, number]>) {
            assert.strictEqual((await call(method, url, adminToken, body)).status, status, `${method} ${url} ${JSON.stringify(body)}`);
        }
    });

    test('a check and a settings change are audited', async () => {
        await call('post', '/seo/links/scan');
        await call('put', '/seo/links/schedule', adminToken, { external: false });
        const rows: any[] = await onSite(() => db().all("SELECT action, detail FROM audit_log WHERE action LIKE 'links.%' ORDER BY id DESC LIMIT 2"));
        assert.deepStrictEqual(rows.map((r: any) => r.action), ['links.schedule', 'links.scan']);
        assert.deepStrictEqual(JSON.parse(rows[0].detail), { external: false, weekly: false });
    });

    test('no public settings route, export or plugin sees what the check stored', async () => {
        await onSite(async () => { await entry('one', link('/nothing')); await linkCheck.requestScan(); await linkCheck.runScan({ probe: async () => ({ state: 'ok' }) }); });
        for (const who of ['', adminToken]) assert.ok(!JSON.stringify((await call('get', '/settings', who)).body).includes('link_check'));
        const { isProtectedOption } = require('../core/plugin-api');
        for (const name of [linkCheck.SETTINGS_OPTION, linkCheck.SCAN_OPTION, linkCheck.REPORT_OPTION, linkCheck.IGNORED_OPTION]) assert.strictEqual(isProtectedOption(name), true, name);
    });
});
