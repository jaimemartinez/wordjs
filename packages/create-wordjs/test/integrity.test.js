'use strict';

// The installer's integrity rules, exercised directly and through the real CLI.
//
// What the bundle is checked against before it is extracted (SHA-256 from the release's .sha256
// asset or a --sha256 pin), which --zip sources are accepted at all (https:// or a local file — never
// plain http://), and the join subcommand's refusal to enroll without a CA pin. The CLI cases run
// offline: every one of them must stop (or finish) before anything touches the network.

const { test, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const AdmZip = require('adm-zip');

const { normalizeSha256, parseChecksumFile, classifyZipSource, sha256File, pickBundleAsset, pickChecksumAsset } = require('../index.js');

const CLI = path.join(__dirname, '..', 'index.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'create-wordjs-integrity-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const HEX = 'ab'.repeat(32);

function run(args, cwd = scratch) {
    // No proxy, no network: these cases must all be decided locally.
    return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, HTTPS_PROXY: '', https_proxy: '' } });
}

function bundle() {
    const zip = new AdmZip();
    zip.addFile('package.json', Buffer.from(JSON.stringify({
        name: 'wordjs', version: '0.0.0-test',
        scripts: { 'release:install': 'node -e 0', 'start:mono': 'node -e 0' },
    })));
    zip.addFile('backend/dist/index.js', Buffer.from('module.exports = 1;\n'));
    const zipPath = path.join(fs.mkdtempSync(path.join(scratch, 'zip-')), 'wordjs-v0.0.0.zip');
    zip.writeZip(zipPath);
    return zipPath;
}

test('normalizeSha256 accepts 64 hex chars (any case, colon form) and nothing else', () => {
    assert.strictEqual(normalizeSha256(HEX.toUpperCase()), HEX);
    assert.strictEqual(normalizeSha256(HEX.match(/../g).join(':')), HEX);
    assert.strictEqual(normalizeSha256(HEX.slice(1)), null);
    assert.strictEqual(normalizeSha256(HEX + '0'), null);
    assert.strictEqual(normalizeSha256('z'.repeat(64)), null);
    assert.strictEqual(normalizeSha256(''), null);
    assert.strictEqual(normalizeSha256(true), null);
});

test('the checksum asset is the one named after the picked bundle, and the bundle pick ignores it', () => {
    const assets = [
        { name: 'wordjs-seo-tools-1.0.0.zip' },
        { name: 'wordjs-seo-tools-1.0.0.zip.sha256' },
        { name: 'wordjs-v2.4.0.zip.sha256' },
        { name: 'wordjs-v2.4.0.zip' },
    ];
    const bundle = pickBundleAsset(assets, 'v2.4.0');
    assert.strictEqual(bundle.name, 'wordjs-v2.4.0.zip');
    assert.strictEqual(pickChecksumAsset(assets, bundle.name).name, 'wordjs-v2.4.0.zip.sha256');
    // A release from before the checksum asset existed: no match, and the caller warns instead.
    assert.strictEqual(pickChecksumAsset([{ name: 'wordjs-v2.3.0.zip' }], 'wordjs-v2.3.0.zip'), null);
    assert.strictEqual(pickChecksumAsset(undefined, 'wordjs-v2.3.0.zip'), null);
    // The loose fallback (a single wordjs-*.zip) is not confused by a .sha256 next to it.
    assert.strictEqual(pickBundleAsset([{ name: 'wordjs-x.zip' }, { name: 'wordjs-x.zip.sha256' }], 'v9').name, 'wordjs-x.zip');
});

test('parseChecksumFile reads sha256sum output for the named asset only', () => {
    assert.strictEqual(parseChecksumFile(`${HEX}  wordjs-v2.4.0.zip\n`, 'wordjs-v2.4.0.zip'), HEX);
    assert.strictEqual(parseChecksumFile(`${HEX} *wordjs-v2.4.0.zip\r\n`, 'wordjs-v2.4.0.zip'), HEX, 'binary-mode marker');
    assert.strictEqual(parseChecksumFile(`${HEX.toUpperCase()}\n`, 'wordjs-v2.4.0.zip'), HEX, 'a bare digest');
    // A checksum for ANOTHER file must not vouch for this one: fail closed (null), never fall through.
    assert.strictEqual(parseChecksumFile(`${HEX}  wordjs-seo-tools-1.0.0.zip\n`, 'wordjs-v2.4.0.zip'), null);
    assert.strictEqual(parseChecksumFile('not a checksum\n', 'wordjs-v2.4.0.zip'), null);
    assert.strictEqual(parseChecksumFile('', 'wordjs-v2.4.0.zip'), null);
});

test('classifyZipSource: https URLs and files are accepted; http and other schemes are refused', () => {
    assert.deepStrictEqual(classifyZipSource('https://example.com/wordjs.zip'), { kind: 'url', url: 'https://example.com/wordjs.zip' });
    assert.strictEqual(classifyZipSource('HTTPS://example.com/w.zip').kind, 'url');
    assert.deepStrictEqual(classifyZipSource('http://example.com/wordjs.zip'), { kind: 'refused', scheme: 'http' });
    assert.strictEqual(classifyZipSource('ftp://example.com/w.zip').kind, 'refused');
    assert.strictEqual(classifyZipSource('file:///tmp/w.zip').kind, 'refused');
    assert.strictEqual(classifyZipSource('./wordjs.zip').kind, 'file');
    assert.strictEqual(classifyZipSource('/srv/wordjs.zip').kind, 'file');
    assert.strictEqual(classifyZipSource('C:\\Downloads\\wordjs.zip').kind, 'file');
});

test('sha256File hashes the file content', async () => {
    const p = path.join(scratch, 'h.bin');
    fs.writeFileSync(p, 'hello');
    assert.strictEqual(await sha256File(p), crypto.createHash('sha256').update('hello').digest('hex'));
});

test('the CLI refuses a plain http:// --zip URL before downloading anything', () => {
    const r = run(['site-http', '--zip', 'http://127.0.0.1:9/wordjs.zip', '--no-start']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /Refusing --zip http:\/\/.*only https:\/\/ URLs and local file paths/);
});

test('the CLI rejects a malformed --sha256', () => {
    const r = run(['site-bad', '--zip', 'x.zip', '--sha256', 'deadbeef']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /--sha256 must be a 64-character hex SHA-256/);
});

test('a --zip whose SHA-256 differs from --sha256 is refused and NOT extracted', () => {
    const zipPath = bundle();
    const r = run(['site-mismatch', '--zip', zipPath, '--sha256', HEX, '--no-start']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /SHA-256 mismatch for the release ZIP \(checked against --sha256\)/);
    assert.deepStrictEqual(fs.readdirSync(path.join(scratch, 'site-mismatch')), [], 'nothing may be extracted from a mismatching ZIP');
});

test('a --zip whose SHA-256 matches --sha256 is installed', async () => {
    const zipPath = bundle();
    const digest = await sha256File(zipPath);
    const r = run(['site-match', '--zip', zipPath, '--sha256', digest.toUpperCase(), '--no-start']);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /SHA-256 verified \(--sha256\)/);
    assert.ok(fs.existsSync(path.join(scratch, 'site-match', 'backend', 'dist', 'index.js')));
});

test('join refuses to run without --ca-hash (before downloading anything)', () => {
    const r = run(['join', 'backend', 'node-a', '--gateway', '127.0.0.1', '--token', 'wjc.backend.x']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /--ca-hash <sha256> is required for join/);
    assert.ok(!fs.existsSync(path.join(scratch, 'node-a')), 'join must stop before scaffolding');
});

test('join rejects a malformed --ca-hash', () => {
    const r = run(['join', 'backend', 'node-b', '--gateway', '127.0.0.1', '--token', 't', '--ca-hash', 'nope']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /--ca-hash must be the 64-character hex CA fingerprint/);
});

test('the removed --insecure-skip-ca-verify flag is an unknown option', () => {
    const r = run(['join', 'backend', 'node-c', '--gateway', '127.0.0.1', '--token', 't', '--insecure-skip-ca-verify']);
    assert.strictEqual(r.status, 1);
    assert.ok(!fs.existsSync(path.join(scratch, 'node-c')), 'join must stop before scaffolding');
});

test('the release signature: a published signature must verify under an embedded key', () => {
    const { verifyChecksumSignature, signatureVerdict, pickSignatureAsset } = require('../index.js');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const other = crypto.generateKeyPairSync('ed25519');
    const pem = publicKey.export({ type: 'spki', format: 'pem' });
    const checksumText = `${HEX}  wordjs-v2.12.0.zip\n`;
    const sig = crypto.sign(null, Buffer.from(checksumText), privateKey).toString('base64');
    const forged = crypto.sign(null, Buffer.from(checksumText), other.privateKey).toString('base64');

    assert.strictEqual(verifyChecksumSignature(checksumText, sig, [pem]), true);
    assert.strictEqual(verifyChecksumSignature(checksumText, `${sig}\n`, [pem]), true, 'a trailing newline is fine');
    assert.strictEqual(verifyChecksumSignature(checksumText, forged, [pem]), false, 'another key');
    assert.strictEqual(verifyChecksumSignature(checksumText.replace('ab', 'cd'), sig, [pem]), false, 'another checksum');
    assert.strictEqual(verifyChecksumSignature(checksumText, 'not base64 !', [pem]), false);
    assert.strictEqual(verifyChecksumSignature(checksumText, sig, ['not a key']), false, 'an unusable key never throws');

    assert.deepStrictEqual(signatureVerdict({ tag: 'v2.12.0', checksumText, signatureText: sig, keys: [pem] }), { ok: true, state: 'verified' });
    assert.strictEqual(signatureVerdict({ tag: 'v2.12.0', checksumText, signatureText: forged, keys: [pem] }).ok, false);
    // Required from a version on: an unsigned release at or above it is refused, an older one is not.
    assert.strictEqual(signatureVerdict({ tag: 'v2.12.0', checksumText, signatureText: null, keys: [pem], requiredSince: 'v2.12.0' }).ok, false);
    assert.strictEqual(signatureVerdict({ tag: 'v2.11.7', checksumText, signatureText: null, keys: [pem], requiredSince: 'v2.12.0' }).ok, true);
    // Without an embedded key nothing can be checked, and nothing is refused on that ground.
    assert.strictEqual(signatureVerdict({ tag: 'v2.12.0', checksumText, signatureText: sig, keys: [] }).state, 'unchecked');

    assert.strictEqual(pickSignatureAsset([{ name: 'wordjs-v2.12.0.zip.sha256' }, { name: 'wordjs-v2.12.0.zip.sha256.sig' }], 'wordjs-v2.12.0.zip').name, 'wordjs-v2.12.0.zip.sha256.sig');
    assert.strictEqual(pickSignatureAsset([{ name: 'wordjs-x.zip.sha256.sig' }], 'wordjs-v2.12.0.zip'), null);
});

test('installing a release without a checksum needs the explicit --allow-unverified flag', () => {
    const { parseArgs } = require('../index.js');
    assert.strictEqual(parseArgs(['upgrade', '.', '--yes']).allowUnverified, false);
    assert.strictEqual(parseArgs(['upgrade', '.', '--yes', '--allow-unverified']).allowUnverified, true);
});

/** Run the CLI against a pretend GitHub: `release` is the API's answer, `bodies` the content of each asset URL. */
function runAgainst(release, bodies, args) {
    const assets = Object.fromEntries(Object.entries(bodies).map(([url, body]) => [url, Buffer.from(body).toString('base64')]));
    const preload = path.join(fs.mkdtempSync(path.join(scratch, 'net-')), 'preload.js');
    fs.writeFileSync(preload, `
        const https = require('node:https'); const { Readable } = require('node:stream'); const { EventEmitter } = require('node:events');
        const release = ${JSON.stringify(release)}; const assets = ${JSON.stringify(assets)};
        https.get = (url, options, cb) => {
            const body = String(url).startsWith('https://api.github.com/') ? Buffer.from(JSON.stringify(release)) : assets[url] && Buffer.from(assets[url], 'base64');
            const res = Readable.from(body === undefined ? [] : [body], { objectMode: false });
            res.statusCode = body === undefined ? 404 : 200; res.headers = {};
            process.nextTick(cb, res);
            return new EventEmitter();
        };`);
    const target = path.join(path.dirname(preload), 'site');
    const r = spawnSync(process.execPath, ['-r', preload, CLI, target, '--no-start', '--yes', ...args], { cwd: path.dirname(preload), encoding: 'utf8' });
    return { ...r, text: r.stdout + r.stderr, installed: fs.existsSync(path.join(target, 'package.json')) };
}

test('a release that must be signed is never installed without a valid signature, whatever the flags', () => {
    const { SIGNATURE_REQUIRED_SINCE, signatureRequired } = require('../index.js');
    const asset = (name) => ({ name, browser_download_url: `https://downloads.test/${name}` });
    const other = crypto.generateKeyPairSync('ed25519');
    for (const tag of [SIGNATURE_REQUIRED_SINCE, 'v99.0.0', 'v99.0.0-rc.1', 'nightly']) {
        const name = `wordjs-${tag}.zip`;
        const sums = `${HEX}  ${name}\n`;
        const bodies = {
            [`https://downloads.test/${name}`]: 'not a real bundle',
            [`https://downloads.test/${name}.sha256`]: sums,
            [`https://downloads.test/${name}.sha256.sig`]: crypto.sign(null, Buffer.from(sums), other.privateKey).toString('base64'),
        };
        const published = [[name], [name, `${name}.sha256`], [name, `${name}.sha256.sig`], [name, `${name}.sha256`, `${name}.sha256.sig`]];
        for (const names of published) {
            for (const flags of [[], ['--allow-unverified'], ['--allow-unverified', '--sha256', crypto.createHash('sha256').update('not a real bundle').digest('hex')]]) {
                const r = runAgainst({ tag_name: tag, assets: names.map(asset) }, bodies, flags);
                const what = `${names.join(', ')} ${flags.join(' ')}\n${r.text}`;
                assert.strictEqual(r.status, 1, what);
                assert.match(r.text, /Refusing to install/, what);
                assert.match(r.text, /signature|signed/, what);
                assert.strictEqual(r.installed, false, what);
            }
        }
    }
    assert.strictEqual(signatureRequired('v2.11.29'), false);
    assert.strictEqual(signatureRequired('v2.12.0', []), false, 'nothing to verify with');
});

test('an older release without a checksum still installs with --allow-unverified, and only with it', () => {
    const url = 'https://downloads.test/wordjs-v2.0.0.zip';
    const bodies = { [url]: fs.readFileSync(bundle()) };
    const release = { tag_name: 'v2.0.0', assets: [{ name: 'wordjs-v2.0.0.zip', browser_download_url: url }] };
    const refused = runAgainst(release, bodies, []);
    assert.strictEqual(refused.status, 1, refused.text);
    assert.match(refused.text, /--allow-unverified/);
    assert.strictEqual(refused.installed, false);
    const accepted = runAgainst(release, bodies, ['--allow-unverified']);
    assert.match(accepted.text, /could NOT be verified \(--allow-unverified\)/, accepted.text);
    assert.strictEqual(accepted.installed, true, accepted.text);
});

test('signing the release checksum: the project\'s run stops without its key; a fork only gets a warning', () => {
    const script = path.join(__dirname, '..', '..', '..', 'backend', 'scripts', 'sign-release-checksum.js');
    const { verifyChecksumSignature } = require('../index.js');
    const dir = fs.mkdtempSync(path.join(scratch, 'sign-'));
    const file = path.join(dir, 'wordjs-v9.0.0.zip.sha256');
    fs.writeFileSync(file, `${HEX}  wordjs-v9.0.0.zip\n`);
    const sign = (key, ...flags) => {
        fs.rmSync(`${file}.sig`, { force: true });
        const r = spawnSync(process.execPath, [script, ...flags, file], { encoding: 'utf8', env: { ...process.env, RELEASE_SIGNING_KEY: key } });
        return { status: r.status, text: r.stdout + r.stderr, signed: fs.existsSync(`${file}.sig`) };
    };
    // A throwaway key: it is not one the CLI embeds.
    const throwaway = crypto.generateKeyPairSync('ed25519');
    const pem = throwaway.privateKey.export({ type: 'pkcs8', format: 'pem' });

    const missing = sign('', '--required');
    assert.deepStrictEqual([missing.status, missing.signed], [1, false], missing.text);
    assert.match(missing.text, /::error::RELEASE_SIGNING_KEY is not set/);
    const foreign = sign(pem, '--required');
    assert.deepStrictEqual([foreign.status, foreign.signed], [1, false], 'a key no site trusts');
    assert.deepStrictEqual([sign('garbage', '--required').status, sign('garbage').status], [1, 1]);

    const fork = sign('');
    assert.deepStrictEqual([fork.status, fork.signed], [0, false], fork.text);
    assert.match(fork.text, /::warning::/);
    const forkSigned = sign(pem);
    assert.deepStrictEqual([forkSigned.status, forkSigned.signed], [0, true], forkSigned.text);
    assert.ok(verifyChecksumSignature(fs.readFileSync(file, 'utf8'), fs.readFileSync(`${file}.sig`, 'utf8'), [throwaway.publicKey.export({ type: 'spki', format: 'pem' })]));
    for (const r of [foreign, forkSigned]) assert.doesNotMatch(r.text, /PRIVATE KEY/);

    // The workflow asks for it in the project's repository, before the step that publishes.
    const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
    assert.match(workflow, /SIGN_REQUIRED: \$\{\{ github\.repository == 'jaimemartinez\/wordjs' && '--required' \|\| '' \}\}/);
    const at = workflow.indexOf('sign-release-checksum.js $SIGN_REQUIRED');
    assert.ok(at > 0 && at < workflow.indexOf('- name: Publish GitHub Release'));
});

test('the embedded release keys are Ed25519 public keys, and signatures are required from a set release', () => {
    const crypto = require('crypto');
    const { RELEASE_SIGNING_KEYS, SIGNATURE_REQUIRED_SINCE, signatureVerdict: verdict } = require('../index.js');
    assert.ok(RELEASE_SIGNING_KEYS.length >= 1);
    for (const pem of RELEASE_SIGNING_KEYS) {
        const key = crypto.createPublicKey(pem);
        assert.strictEqual(key.type, 'public');
        assert.strictEqual(key.asymmetricKeyType, 'ed25519');
    }
    assert.match(String(SIGNATURE_REQUIRED_SINCE), /^v\d+\.\d+\.\d+$/);
    // With the real keys: an unsigned release from that tag on is refused, an older one is not.
    assert.strictEqual(verdict({ tag: SIGNATURE_REQUIRED_SINCE, checksumText: 'x', signatureText: null }).ok, false);
    assert.strictEqual(verdict({ tag: 'v2.11.29', checksumText: 'x', signatureText: null }).ok, true);
    // A signature made with some other key never passes.
    const other = crypto.generateKeyPairSync('ed25519');
    const sig = crypto.sign(null, Buffer.from('x'), other.privateKey).toString('base64');
    assert.strictEqual(verdict({ tag: SIGNATURE_REQUIRED_SINCE, checksumText: 'x', signatureText: sig }).ok, false);
});
