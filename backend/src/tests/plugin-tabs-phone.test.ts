/**
 * QA S4-R2-07: at 375 px three plugin admin screens had a tab bar wider than the screen, with the last tab
 * cut off. Their pill bars wrap onto a second row on a phone.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';

const root = path.join(__dirname, '..', '..', '..', 'marketplace', 'plugins');

for (const [slug, scope] of [['memberships', 'plugin-admin-memberships'], ['vendor-marketplace', 'plugin-admin-vendor-marketplace'], ['event-tickets', 'plugin-admin-tickets']]) {
    test(`${slug}: the tab bar wraps on a phone`, () => {
        const css = fs.readFileSync(path.join(root, slug, 'client', 'admin', 'admin.css'), 'utf8');
        const media = css.match(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/);
        assert.ok(media, 'a phone rule');
        assert.match(media![1], new RegExp(`\\.${scope} \\.cf-tabs \\{[^}]*flex-wrap: wrap`));
        assert.match(media![1], new RegExp(`\\.${scope} \\.cf-tabs \\{[^}]*max-width: 100%`));
    });
}
