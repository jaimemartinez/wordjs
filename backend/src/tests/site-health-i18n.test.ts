/**
 * QA M1-39: some Site Health checks were built as object literals without catalogue keys, so the panel
 * showed them in English whatever its language. Every check goes through check(), and every title and
 * message variant it can name has a translation in each admin language.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';

const root = path.join(__dirname, '..', '..', '..');
const core = fs.readFileSync(path.join(root, 'backend', 'src', 'core', 'site-health.ts'), 'utf8');
const page = fs.readFileSync(path.join(root, 'frontend', 'src', 'app', 'admin', 'site-health', 'page.tsx'), 'utf8');

function langBlock(lang: string): string {
    const start = page.indexOf(`\n    ${lang}: {`);
    assert.ok(start > 0, `positive control: the ${lang} block`);
    return page.slice(start, page.indexOf('\n    },', start));
}

test('no check is built without its catalogue keys', () => {
    assert.doesNotMatch(core, /out\.push\(\s*\{\s*id:/, 'a check pushed as an object literal has no titleKey/messageKey');
    assert.doesNotMatch(core, /\?\s*\{\s*id: '/, 'a check built as an object literal in a ternary');
});

test('every check title and message variant is translated in es, en and pt', () => {
    const keys = new Set<string>();
    for (const m of core.matchAll(/check\('([\w.]+)',\s*'\w+',\s*[^,]+,\s*([^,]+?),\s*'/g)) {
        const id = m[1];
        keys.add(`siteHealth.check.${id}.title`);
        for (const v of m[2].matchAll(/'(\w+)'/g)) keys.add(`siteHealth.check.${id}.${v[1]}`);
    }
    for (const m of core.matchAll(/labelKey: '(siteHealth\.fixLabel\.\w+)'/g)) keys.add(m[1]);
    assert.ok(keys.size > 40, `positive control: ${keys.size} keys`);
    for (const lang of ['es', 'en', 'pt']) {
        const block = langBlock(lang);
        const missing = [...keys].filter((k) => !block.includes(`"${k}":`));
        assert.deepStrictEqual(missing, [], `${lang} lacks`);
    }
});
