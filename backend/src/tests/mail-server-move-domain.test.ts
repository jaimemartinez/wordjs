/**
 * After the mail domain changes, the mail server's Mailboxes screen offers to move every mailbox to it
 * (QA X4R2-03): before, each account showed "No address on <domain>" and had to be edited one by one.
 * The move goes through the core's own account update (PUT /users/:id), so the core's rules still apply
 * to each account — the plugin gets no way of its own to write an account's email.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..', '..', 'marketplace', 'plugins', 'mail-server');

test('the Mailboxes screen moves off-domain mailboxes through the core account update', () => {
    const ui = fs.readFileSync(path.join(ROOT, 'client', 'admin', 'ServerAdmin.tsx'), 'utf8');
    assert.match(ui, /const offDomain = list\.filter\(\(m: any\) => m\.hasMailbox && m\.missingAddress\);/);
    assert.match(ui, /await api\(`\/users\/\$\{m\.id\}`, \{ method: 'PUT', body: \{ email \} \}\)/);
    // The same name before the @, only when it is a usable local part; a two-step confirmation, no native dialog.
    assert.match(ui, /const LOCAL_PART = \/\^\[a-z0-9\]\[a-z0-9\._\+-\]\{0,63\}\$\/i;/);
    assert.match(ui, /setConfirmMove\(true\)/);
    const mailboxes = ui.slice(ui.indexOf('function Mailboxes('), ui.indexOf('\nfunction ', ui.indexOf('function Mailboxes(') + 1));
    assert.doesNotMatch(mailboxes, /window\.confirm\(|\bconfirm\(/);
});

test('its strings exist in both languages', () => {
    const i18n = fs.readFileSync(path.join(ROOT, 'client', 'admin', 'i18n.ts'), 'utf8');
    for (const key of ['srv.mbx.offDomainCount', 'srv.mbx.moveAll', 'srv.mbx.moveConfirm', 'srv.mbx.moveYes', 'srv.mbx.moved', 'srv.mbx.moveFailed', 'srv.mbx.moveNoLocal']) {
        assert.equal((i18n.match(new RegExp(`'${key.replace(/\./g, '\\.')}':`, 'g')) || []).length, 2, key);
    }
});
