import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(__dirname, '..', '..', '..', 'marketplace', 'plugins', 'mail-server');
const src = fs.readFileSync(path.join(root, 'index.js'), 'utf8');

// QA X4R2-08: a domain that does not exist was retried for hours as a temporary failure.
test('direct delivery treats NXDOMAIN as permanent, no-MX and other errors as before', () => {
    const fn = src.slice(src.indexOf('async function resolveMXForDelivery'), src.indexOf('async function resolveMXForDelivery') + 900);
    assert.match(fn, /\/ENOTFOUND\|NXDOMAIN\/i\.test/);
    assert.match(fn, /err\.permanent = true;\s*\n\s*throw err;/);
    assert.match(fn, /return \[\];/);
    assert.match(src, /const mxRecords = await resolveMXForDelivery\(domain\);/);
});

// QA X4R2-09: with an IP as the mail domain the DNS tab listed impossible records.
test('the DNS records answer says whether the mail domain is public, and the tab asks for a domain', () => {
    assert.match(src, /publicDomain: isPublicSendingDomain\(domain\),/);
    const ui = fs.readFileSync(path.join(root, 'client', 'admin', 'ServerAdmin.tsx'), 'utf8');
    assert.match(ui, /dnsInfo && dnsInfo\.publicDomain === false \?/);
    const i18n = fs.readFileSync(path.join(root, 'client', 'admin', 'i18n.ts'), 'utf8');
    assert.equal((i18n.match(/'srv\.dnsx\.needsDomain'/g) || []).length, 2);
});
