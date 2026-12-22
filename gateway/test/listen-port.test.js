'use strict';
// QA S3R-05: before the install (no gateway-config.json, or one without a port) the gateway always listened
// on 3000, although the site config names the port the install keeps and the monolith uses.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resolveListenPort, DEFAULT_PORT } = require('../src/listen-port');

test('the gateway config names the port once installed', () => {
    assert.deepStrictEqual(resolveListenPort({ gatewayPort: 8443 }, { gatewayPort: 8080 }), { port: 8443, source: 'gateway-config' });
    assert.deepStrictEqual(resolveListenPort({ gatewayPort: '8443' }, null), { port: 8443, source: 'gateway-config' });
});

test('before the install, the site config port is used', () => {
    assert.deepStrictEqual(resolveListenPort({}, { gatewayPort: 8080 }), { port: 8080, source: 'wordjs-config' });
    assert.deepStrictEqual(resolveListenPort(null, { gatewayPort: '8080' }), { port: 8080, source: 'wordjs-config' });
    assert.deepStrictEqual(resolveListenPort({ gatewayPort: 'nope' }, { gatewayPort: 8080 }), { port: 8080, source: 'wordjs-config' });
});

test('with neither, or an invalid port, 3000', () => {
    assert.strictEqual(DEFAULT_PORT, 3000);
    for (const site of [null, {}, { gatewayPort: 0 }, { gatewayPort: 70000 }, { gatewayPort: '80a' }, { gatewayPort: 3.5 }]) {
        assert.deepStrictEqual(resolveListenPort(null, site), { port: 3000, source: 'default' });
    }
});

test('index.js reads the site config only when its own file names no port', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
    assert.match(src, /require\('\.\/listen-port'\)\.resolveListenPort\(config, siteConfig\)/);
    assert.match(src, /if \(listen\.source === 'wordjs-config'\) \{\s*configPort = listen\.port;/);
    assert.ok(src.indexOf("resolveListenPort(config, siteConfig)") < src.indexOf('const FINAL_PORT = configPort;'));
});
