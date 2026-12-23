import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(__dirname, '..', '..', '..', 'marketplace', 'plugins');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

// QA X4R2-10: public form fields without accessible names, name or autocomplete; the inbox unreadable at 375 px.
test('bookings: every visitor field is tied to its label and autofills', () => {
    const src = read('bookings/client/verso/BookingsVerso.tsx');
    for (const [k, auto] of [['name', 'name'], ['email', 'email'], ['phone', 'tel']]) {
        assert.ok(src.includes(`htmlFor={\`\${fid}-${k}\`}`), k);
        assert.ok(src.includes(`id={\`\${fid}-${k}\`} name="${k}" autoComplete="${auto}"`), k);
    }
    assert.ok(src.includes('htmlFor={`${fid}-notes`}') && src.includes('htmlFor={`${fid}-date`}') && src.includes('htmlFor={`${fid}-code`}'));
    assert.doesNotMatch(src, /<label className="wjbk-label">/);
});

test('contact forms: fields carry a name and an autofill hint; the inbox is a card list on a phone', () => {
    const src = read('contact-forms/client/verso/ContactFormsVerso.tsx');
    assert.match(src, /name: f\.name,\s*\n\s*\.\.\.\(auto \? \{ autoComplete: auto \} : \{\}\)/);
    assert.match(src, /type === "email" \|\| .*return "email"/);
    const css = read('contact-forms/client/admin/admin.css');
    assert.match(css, /@media \(max-width: 640px\) \{\s*\n\s*\.plugin-admin-contact-forms \.cf-inbox-table thead \{ display: none; \}/);
    assert.match(css, /\.cf-inbox-table \.cf-cell-url \{ display: none; \}/);
});
