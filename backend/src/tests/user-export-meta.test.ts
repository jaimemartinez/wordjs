import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// QA X2R-06: «Download my data» carried server bookkeeping (mfa_used_challenges and friends).
test('the account export keeps the person\'s settings and drops two-factor and internal meta', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'users.ts'), 'utf8');
    const route = src.slice(src.indexOf("router.get('/me/export'"), src.indexOf("router.get('/me/export'") + 3000);
    assert.match(route, /filter\(\(\[k\]\) => !\/\^mfa_\/\.test\(k\) && !k\.startsWith\('_'\)\)/);
    assert.match(route, /avatarUrl: profile\.avatarUrl, meta \}/);
    assert.doesNotMatch(route, /meta: profile\.meta/);
});
