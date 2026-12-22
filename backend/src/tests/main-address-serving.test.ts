/**
 * A main address the gateway does not serve is reported (QA X1R-01).
 *
 * The lab ran with `https://192.168.182.205:3000` as the main address while the gateway served plain HTTP on
 * 3000: every link and email pointed at an address that did not answer, account actions (they need a session
 * started there) could not be done, and neither Settings → Site address nor Site Health said anything. Now
 * both say so, with the address that does answer one click away. A proxy in front (no explicit port, or
 * another port) is normal and is not reported.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

const { mainAddressServingProblem } = require('../core/site-address');

test('https:// on the gateway\'s own port while it serves HTTP is reported, with the address that answers', () => {
    const p = mainAddressServingProblem('https://192.168.182.205:3000', { serving: 'http', gatewayPort: 3000 });
    assert.ok(p);
    assert.equal(p.mainAddress, 'https://192.168.182.205:3000');
    assert.equal(p.serving, 'http');
    assert.equal(p.suggested, 'http://192.168.182.205:3000');
    assert.match(p.message, /does not answer/);
    const q = mainAddressServingProblem('http://site.example:8443', { serving: 'https', gatewayPort: 8443 });
    assert.equal(q && q.suggested, 'https://site.example:8443');
});

test('a proxy in front, a matching protocol or an unknown answer is not reported', () => {
    assert.equal(mainAddressServingProblem('https://example.com', { serving: 'http', gatewayPort: 3000 }), null);      // TLS at a CDN/tunnel
    assert.equal(mainAddressServingProblem('https://example.com:8443', { serving: 'http', gatewayPort: 3000 }), null); // another listener
    assert.equal(mainAddressServingProblem('https://h:3000', { serving: 'https', gatewayPort: 3000 }), null);
    assert.equal(mainAddressServingProblem('https://h:3000', { serving: 'mixed', gatewayPort: 3000 }), null);
    assert.equal(mainAddressServingProblem('https://h:3000', { error: 'Gateway Unreachable', serving: 'http', gatewayPort: 3000 }), null);
    assert.equal(mainAddressServingProblem(null, { serving: 'http', gatewayPort: 3000 }), null);
});

test('Site Health fails on it and the Site address screen gets it', () => {
    const health = fs.readFileSync(path.join(__dirname, '..', 'core', 'site-health.ts'), 'utf8');
    assert.match(health, /id: 'security\.mainAddress', group: 'security', status: 'fail'/);
    const sa = fs.readFileSync(path.join(__dirname, '..', 'core', 'site-address.ts'), 'utf8');
    assert.match(sa, /servingProblem: mainAddressServingProblem\(/);
    const page = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'frontend', 'src', 'app', 'admin', 'settings', 'site-address', 'page.tsx'), 'utf8');
    assert.match(page, /openChange\(state\.servingProblem!\.suggested\)/);
});
