#!/usr/bin/env node
/**
 * Keep every package the live marketplace already serves at a newer version than the catalog being published.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every site reads its catalog from releases/latest/download. A core release (release.yml, on a tag) builds
 * the catalog from the TAG and attaches it to the new latest release. A plugin published from main after the
 * tag's commit (marketplace-publish.yml) is newer than the tag's copy, so the release used to put the older
 * version back in front of every site, until someone ran marketplace-publish from main again by hand. The
 * same happens when marketplace-publish itself builds from an older tag.
 *
 * WHAT IT DOES
 * ------------
 *   plan:  node marketplace-keep-published.js plan  <dist> <published-dir>
 *          Prints, one per line, the package files of the PUBLISHED catalog whose version is newer than the
 *          local entry of the same id. The caller downloads them into <published-dir>.
 *   apply: node marketplace-keep-published.js apply <dist> <published-dir>
 *          For each of those packages: checks the downloaded zip against the published entry (size + sha256),
 *          drops the local, older zip from <dist>, copies the published zip in and puts the published entry
 *          in the local catalog in place of the older one. Nothing else in the catalog changes.
 *
 * <published-dir> holds marketplace-index.json and marketplace-themes-index.json as the latest release
 * serves them (a missing file means nothing is published yet). Run it after verify-marketplace.js (which
 * checks the catalog against the SOURCES, where a kept package does not come from) and before the catalog
 * is signed, so the signature covers the catalog as published.
 *
 * Only a NEWER published version is kept. A package the local catalog no longer lists is not brought back,
 * and a version equal to or older than the local one is replaced by the local build as before.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INDEXES = [
    { file: 'marketplace-index.json', key: 'plugins' },
    { file: 'marketplace-themes-index.json', key: 'themes' },
];

// Same shape the installer accepts (routes/marketplace.ts SAFE_FILE_RE): a bare file name, no path.
const SAFE_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.zip$/;

/** Numeric dotted compare of x.y.z versions; a pre-release (`1.2.0-rc.1`) sorts before its release. */
function compareVersions(a, b) {
    const parse = (v) => {
        const [core, pre] = String(v || '').split('-', 2);
        return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre || null };
    };
    const A = parse(a);
    const B = parse(b);
    for (let i = 0; i < Math.max(A.nums.length, B.nums.length); i++) {
        const d = (A.nums[i] || 0) - (B.nums[i] || 0);
        if (d !== 0) return d < 0 ? -1 : 1;
    }
    if (A.pre === B.pre) return 0;
    if (A.pre === null) return 1;
    if (B.pre === null) return -1;
    return A.pre < B.pre ? -1 : 1;
}

function readIndex(file) {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The published entries that are newer than the local entry of the same id, per index. */
function plan(distDir, publishedDir) {
    const out = [];
    for (const { file, key } of INDEXES) {
        const local = readIndex(path.join(distDir, file));
        const published = readIndex(path.join(publishedDir, file));
        if (!local || !published) continue;
        const localById = new Map((local[key] || []).map((e) => [e.id, e]));
        for (const pub of published[key] || []) {
            const mine = localById.get(pub.id);
            if (!mine) continue;
            if (compareVersions(pub.version, mine.version) <= 0) continue;
            if (!SAFE_FILE_RE.test(String(pub.file || ''))) {
                throw new Error(`published ${key} entry ${pub.id} names an unsafe file: ${JSON.stringify(pub.file)}`);
            }
            out.push({ index: file, key, id: pub.id, from: mine.version, to: pub.version, file: pub.file, entry: pub, localFile: mine.file });
        }
    }
    return out;
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function apply(distDir, publishedDir) {
    const items = plan(distDir, publishedDir);
    const byIndex = new Map();
    for (const it of items) {
        const src = path.join(publishedDir, it.file);
        if (!fs.existsSync(src)) throw new Error(`${it.file} (${it.id} ${it.to}) was not downloaded into ${publishedDir}`);
        const st = fs.statSync(src);
        if (st.size !== it.entry.size) throw new Error(`${it.file}: ${st.size} bytes, the published catalog says ${it.entry.size}`);
        const digest = sha256(src);
        if (digest !== it.entry.sha256) throw new Error(`${it.file}: sha256 ${digest}, the published catalog says ${it.entry.sha256}`);
        if (!byIndex.has(it.index)) byIndex.set(it.index, []);
        byIndex.get(it.index).push(it);
    }
    for (const [file, list] of byIndex) {
        const idxPath = path.join(distDir, file);
        const idx = readIndex(idxPath);
        const key = list[0].key;
        for (const it of list) {
            const at = idx[key].findIndex((e) => e.id === it.id);
            if (it.localFile && it.localFile !== it.file && SAFE_FILE_RE.test(it.localFile)) {
                fs.rmSync(path.join(distDir, it.localFile), { force: true });
            }
            fs.copyFileSync(path.join(publishedDir, it.file), path.join(distDir, it.file));
            idx[key][at] = it.entry;
        }
        fs.writeFileSync(idxPath, JSON.stringify(idx, null, 2) + '\n');
    }
    return items;
}

function main(argv) {
    const [mode, distDir, publishedDir] = argv;
    if (!['plan', 'apply'].includes(mode) || !distDir || !publishedDir) {
        console.error('usage: marketplace-keep-published.js <plan|apply> <dist> <published-dir>');
        process.exit(2);
    }
    if (mode === 'plan') {
        for (const it of plan(distDir, publishedDir)) console.log(it.file);
        return;
    }
    const kept = apply(distDir, publishedDir);
    if (kept.length === 0) console.log('No published package is newer than this catalog.');
    for (const it of kept) console.log(`kept the published ${it.id} ${it.to} (this build has ${it.from})`);
}

if (require.main === module) {
    try { main(process.argv.slice(2)); } catch (e) { console.error(`marketplace-keep-published: ${e.message}`); process.exit(1); }
}

module.exports = { compareVersions, plan, apply, INDEXES };
