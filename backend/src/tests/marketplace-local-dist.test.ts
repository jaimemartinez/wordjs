/**
 * A marketplace/dist left on an installed site's disk must not hide the official catalog.
 *
 * With no source saved, the catalog fell back to a repo-local marketplace/dist whenever one existed, so a
 * dist built once by hand (or left by an older version) kept the Marketplace offering plugin versions from
 * months before — while the sources screen showed the official URL as the one in use. The local build is
 * honored only in a git checkout (development), and GET /sources says which source is really in use.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { _useLocalDist } = require('../routes/marketplace');

function tree(withGit: boolean): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wjs-mkt-'));
    const dist = path.join(root, 'marketplace', 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'marketplace-index.json'), JSON.stringify({ count: 0, plugins: [] }));
    if (withGit) fs.mkdirSync(path.join(root, '.git'));
    return root;
}

test('an installed site (no .git) ignores a marketplace/dist on disk', () => {
    const root = tree(false);
    try {
        assert.equal(_useLocalDist('marketplace-index.json', path.join(root, 'marketplace', 'dist')), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a git checkout still browses its own build', () => {
    const root = tree(true);
    try {
        const dist = path.join(root, 'marketplace', 'dist');
        assert.equal(_useLocalDist('marketplace-index.json', dist), true);
        // …but only for an index that exists.
        assert.equal(_useLocalDist('marketplace-themes-index.json', dist), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('GET /sources reports the sources really in use', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'marketplace.ts'), 'utf8');
    const route = src.slice(src.indexOf("router.get('/sources'"), src.indexOf("router.put('/sources'"));
    assert.match(route, /const effective = \(await resolveSources\(\)\)\.map/);
    assert.match(route, /effective,/);
    // Both chains (plugins and themes) go through the same rule.
    assert.equal((src.match(/useLocalDist\((INDEX_FILE|THEMES_INDEX_FILE)\)/g) || []).length, 2);
});
