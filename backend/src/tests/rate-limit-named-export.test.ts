/**
 * express-rate-limit 8.7.6 deprecates its default export: calling it logs WRN_ERL_DEPRECATED_DEFAULT_EXPORT
 * at boot, which reaches the server log as an error line on every start. Every limiter is built from the
 * named export instead, so the warning never fires, and the next major (which drops the default) needs
 * no change here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const SOURCES = ['backend/src', 'gateway/src'];

function walk(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'tests' && e.name !== 'node_modules') walk(p, out); }
        else if (/\.(ts|js)$/.test(e.name)) out.push(p);
    }
    return out;
}

test('no source calls the deprecated default export of express-rate-limit', () => {
    const offenders: string[] = [];
    for (const s of SOURCES) {
        for (const f of walk(path.join(ROOT, s))) {
            const src = fs.readFileSync(f, 'utf8');
            const re = /require\((['"])express-rate-limit\1\)/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(src))) {
                const before = src.slice(Math.max(0, m.index - 80), m.index);
                const after = src.slice(m.index + m[0].length, m.index + m[0].length + 12);
                const destructured = /const\s*\{[^}]*\}\s*=\s*$/.test(before);
                const named = /^\s*\.(rateLimit|MemoryStore|ipKeyGenerator)\b/.test(after);
                if (!destructured && !named) offenders.push(path.relative(ROOT, f));
            }
        }
    }
    assert.deepEqual(offenders, []);
});

test('the named export builds a limiter without the deprecation warning', () => {
    const warnings: string[] = [];
    const onWarning = (w: Error & { code?: string }) => { warnings.push(String(w.code || w.name)); };
    process.on('warning', onWarning);
    try {
        const { rateLimit, MemoryStore } = require('express-rate-limit');
        assert.equal(typeof rateLimit, 'function');
        rateLimit({ windowMs: 1000, limit: 1, store: new MemoryStore(), validate: false });
    } finally {
        process.off('warning', onWarning);
    }
    return new Promise<void>((resolve) => setImmediate(() => {
        assert.ok(!warnings.includes('WRN_ERL_DEPRECATED_DEFAULT_EXPORT'), warnings.join(','));
        resolve();
    }));
});
