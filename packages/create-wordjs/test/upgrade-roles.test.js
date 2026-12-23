'use strict';

// `create-wordjs upgrade` on every kind of machine: a monolith, and each node of a separate-mode cluster.
//
// A separate-mode node has only its own role's config: the gateway machine gateway/gateway-config.json, a
// frontend machine frontend/wordjs-config.json, a backend machine backend/wordjs-config.json pointing at the
// gateway. upgrade once demanded backend/wordjs-config.json on all of them, so the documented "upgrade the
// gateway first" refused on the gateway, and it seeded a gateway config on a frontend node, which runs none.

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { installRoles, runsGateway, copyMerge, PRESERVE_ON_UPGRADE, ROLE_CONFIGS } = require('../index.js');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'create-wordjs-roles-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let seq = 0;
function tree(files) {
    const root = path.join(scratch, `t-${++seq}`);
    fs.mkdirSync(root, { recursive: true });
    for (const [rel, body] of Object.entries(files)) {
        const abs = path.join(root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body));
    }
    return root;
}

test('a monolith: backend and gateway, and it runs the gateway', () => {
    const dir = tree({ 'backend/wordjs-config.json': { port: 4000 }, 'gateway/gateway-config.json': { ssl: true } });
    assert.deepStrictEqual(installRoles(dir), ['backend', 'gateway']);
    assert.strictEqual(runsGateway(dir), true);
});

test('a monolith installed with --http (no gateway config yet) still gets one', () => {
    const dir = tree({ 'backend/wordjs-config.json': { port: 4000 } });
    assert.deepStrictEqual(installRoles(dir), ['backend']);
    assert.strictEqual(runsGateway(dir), true);
});

test('the gateway machine of a cluster is an install', () => {
    const dir = tree({ 'gateway/gateway-config.json': { cluster: true } });
    assert.deepStrictEqual(installRoles(dir), ['gateway']);
    assert.strictEqual(runsGateway(dir), true);
});

test('a frontend node is an install and never gets a gateway config', () => {
    const dir = tree({ 'frontend/wordjs-config.json': { gatewayHost: '10.0.0.1' } });
    assert.deepStrictEqual(installRoles(dir), ['frontend']);
    assert.strictEqual(runsGateway(dir), false);
});

test('a backend node points at a gateway elsewhere and never gets a gateway config', () => {
    const dir = tree({ 'backend/wordjs-config.json': { gatewayHost: '10.0.0.1', mtls: {} } });
    assert.deepStrictEqual(installRoles(dir), ['backend']);
    assert.strictEqual(runsGateway(dir), false);
});

test('an empty folder is not an install', () => {
    const dir = tree({ 'package.json': '{}' });
    assert.deepStrictEqual(installRoles(dir), []);
});

test('every role config, and every certificate folder, survives the overlay', () => {
    for (const rel of Object.values(ROLE_CONFIGS)) assert.ok(PRESERVE_ON_UPGRADE.has(rel), rel);
    const bundle = tree({
        'frontend/server.js': 'new',
        'frontend/wordjs-config.json': 'from the bundle',
        'frontend/certs/frontend.crt': 'from the bundle',
        'backend/certs/backend.crt': 'from the bundle',
        'gateway/certs/gateway-internal.crt': 'from the bundle',
        'gateway/ssl/cluster-public.crt': 'from the bundle',
    });
    const site = tree({
        'frontend/server.js': 'old',
        'frontend/wordjs-config.json': 'the node',
        'frontend/certs/frontend.crt': 'the node',
    });
    copyMerge(bundle, site);
    const read = (rel) => fs.readFileSync(path.join(site, ...rel.split('/')), 'utf8');
    const exists = (rel) => fs.existsSync(path.join(site, ...rel.split('/')));
    assert.strictEqual(read('frontend/server.js'), 'new'); // the control: the overlay ran
    assert.strictEqual(read('frontend/wordjs-config.json'), 'the node');
    assert.strictEqual(read('frontend/certs/frontend.crt'), 'the node');
    for (const rel of ['backend/certs', 'gateway/certs', 'gateway/ssl']) assert.strictEqual(exists(rel), false, rel);
});
