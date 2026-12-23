/**
 * backend/scripts/marketplace-keep-published.js — a published catalog never goes back a version.
 *
 * Every site reads its catalog from releases/latest/download. A core release builds the catalog from its
 * tag, so a plugin published from main after the tag's commit used to be replaced, on every site, by the
 * tag's older copy (it happened with mail-server 3.3.2 and v2.11.11). release.yml and marketplace-publish.yml
 * run this script between the verify gate and the signature. These tests run the real script on a small
 * dist folder and a small "live" catalog.
 */
import { test, after } from 'node:test';
import assert from 'node:assert';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '../../scripts/marketplace-keep-published.js');
const { compareVersions } = require(SCRIPT);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-published-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let seq = 0;
const sha = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');

function entry(id: string, version: string, bytes: Buffer, extra: Record<string, unknown> = {}) {
    return { id, name: id, version, file: `${id}-${version}.zip`, size: bytes.length, sha256: sha(bytes), ...extra };
}

/** A dist folder (this build) and a published folder (what the live release serves). */
function fixture(local: any[], published: any[] | null, files: Record<string, Buffer>, publishedFiles: Record<string, Buffer>) {
    const root = path.join(scratch, `f-${++seq}`);
    const dist = path.join(root, 'dist');
    const pub = path.join(root, 'published');
    fs.mkdirSync(dist, { recursive: true });
    fs.mkdirSync(pub, { recursive: true });
    fs.writeFileSync(path.join(dist, 'marketplace-index.json'), JSON.stringify({ count: local.length, plugins: local }, null, 2));
    fs.writeFileSync(path.join(dist, 'marketplace-themes-index.json'), JSON.stringify({ count: 0, themes: [] }, null, 2));
    for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(dist, n), b);
    if (published) {
        fs.writeFileSync(path.join(pub, 'marketplace-index.json'), JSON.stringify({ count: published.length, plugins: published }, null, 2));
        fs.writeFileSync(path.join(pub, 'marketplace-themes-index.json'), JSON.stringify({ count: 0, themes: [] }, null, 2));
    }
    for (const [n, b] of Object.entries(publishedFiles)) fs.writeFileSync(path.join(pub, n), b);
    return { dist, pub };
}

function run(mode: string, dist: string, pub: string) {
    const r = spawnSync(process.execPath, [SCRIPT, mode, dist, pub], { encoding: 'utf8' });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const index = (dist: string) => JSON.parse(fs.readFileSync(path.join(dist, 'marketplace-index.json'), 'utf8'));

test('versions compare by number, and a pre-release sorts before its release', () => {
    assert.ok(compareVersions('3.3.13', '3.3.2') > 0);
    assert.ok(compareVersions('2.36.9', '2.36.10') < 0);
    assert.strictEqual(compareVersions('1.0.0', '1.0.0'), 0);
    assert.ok(compareVersions('1.2.0-rc.1', '1.2.0') < 0);
});

test('a plugin the live catalog serves at a newer version is kept, zip and entry', () => {
    const oldZip = Buffer.from('mail 3.3.2 from the tag');
    const newZip = Buffer.from('mail 3.3.3 published from main');
    const otherZip = Buffer.from('forms 1.1.0');
    const newer = entry('mail-server', '3.3.3', newZip, { requires: { wordjs: '>=2.10.0' } });
    const { dist, pub } = fixture(
        [entry('mail-server', '3.3.2', oldZip), entry('forms', '1.1.0', otherZip)],
        [newer, entry('forms', '1.0.0', Buffer.from('forms 1.0.0'))],
        { 'mail-server-3.3.2.zip': oldZip, 'forms-1.1.0.zip': otherZip },
        { 'mail-server-3.3.3.zip': newZip },
    );

    const planned = run('plan', dist, pub);
    assert.strictEqual(planned.status, 0, planned.out);
    assert.deepStrictEqual(planned.out.trim().split('\n'), ['mail-server-3.3.3.zip'], 'only the newer published package is needed');

    const applied = run('apply', dist, pub);
    assert.strictEqual(applied.status, 0, applied.out);
    const idx = index(dist);
    assert.deepStrictEqual(idx.plugins.map((p: any) => `${p.id}@${p.version}`), ['mail-server@3.3.3', 'forms@1.1.0'],
        'the newer published version is kept, and the local build wins where it is newer');
    assert.deepStrictEqual(idx.plugins[0], newer, 'the live entry is kept as it is');
    assert.strictEqual(idx.count, 2);
    assert.strictEqual(fs.existsSync(path.join(dist, 'mail-server-3.3.2.zip')), false, 'the older zip leaves dist (no orphan asset)');
    assert.deepStrictEqual(fs.readFileSync(path.join(dist, 'mail-server-3.3.3.zip')), newZip);
});

test('nothing changes when the build is as new as the live catalog', () => {
    const zip = Buffer.from('cm 2.36.55');
    const e = entry('conference-manager', '2.36.55', zip);
    const { dist, pub } = fixture([e], [e], { 'conference-manager-2.36.55.zip': zip }, {});
    const before = fs.readFileSync(path.join(dist, 'marketplace-index.json'), 'utf8');
    const r = run('apply', dist, pub);
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /No published package is newer/);
    assert.strictEqual(fs.readFileSync(path.join(dist, 'marketplace-index.json'), 'utf8'), before, 'the catalog is not rewritten');
});

test('a plugin this build no longer lists is not brought back', () => {
    const { dist, pub } = fixture([], [entry('retired', '9.0.0', Buffer.from('r'))], {}, {});
    assert.strictEqual(run('plan', dist, pub).out.trim(), '');
    assert.strictEqual(run('apply', dist, pub).status, 0);
    assert.deepStrictEqual(index(dist).plugins, []);
});

test('a downloaded zip that does not match the live entry stops the publish', () => {
    const live = entry('mail-server', '3.3.3', Buffer.from('the real package'));
    const { dist, pub } = fixture(
        [entry('mail-server', '3.3.2', Buffer.from('old'))],
        [live],
        { 'mail-server-3.3.2.zip': Buffer.from('old') },
        { 'mail-server-3.3.3.zip': Buffer.from('something else') },
    );
    const r = run('apply', dist, pub);
    assert.strictEqual(r.status, 1);
    assert.match(r.out, /mail-server-3\.3\.3\.zip/);
    assert.strictEqual(index(dist).plugins[0].version, '3.3.2', 'the catalog is left as built');
});

test('a missing download stops the publish instead of shipping an entry without its zip', () => {
    const { dist, pub } = fixture(
        [entry('mail-server', '3.3.2', Buffer.from('old'))],
        [entry('mail-server', '3.3.3', Buffer.from('new'))],
        { 'mail-server-3.3.2.zip': Buffer.from('old') },
        {},
    );
    const r = run('apply', dist, pub);
    assert.strictEqual(r.status, 1);
    assert.match(r.out, /was not downloaded/);
});

test('a live entry naming a path instead of a file is refused', () => {
    const bad = { ...entry('mail-server', '3.3.3', Buffer.from('x')), file: '../../etc/passwd.zip' };
    const { dist, pub } = fixture([entry('mail-server', '3.3.2', Buffer.from('old'))], [bad], { 'mail-server-3.3.2.zip': Buffer.from('old') }, {});
    const r = run('plan', dist, pub);
    assert.strictEqual(r.status, 1);
    assert.match(r.out, /unsafe file/);
});

test('with nothing published yet there is nothing to keep', () => {
    const zip = Buffer.from('x');
    const { dist, pub } = fixture([entry('forms', '1.0.0', zip)], null, { 'forms-1.0.0.zip': zip }, {});
    assert.strictEqual(run('apply', dist, pub).status, 0);
    assert.strictEqual(index(dist).plugins[0].version, '1.0.0');
});
