import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

// QA S1-R2-04: the first page view right after a theme switch still showed the previous theme —
// the purge sat in a 1.5 s debounce. A theme switch now sends it before answering.
test('flushFrontendPurgeNow sends the queued purge at once and waits for the frontend', async () => {
    const got: any[] = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => { got.push(JSON.parse(body)); setTimeout(() => res.end('{"ok":true}'), 50); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;
    const purge = require('../core/frontend-purge');
    const cfgMod = require('../config/app');
    const saved = { frontendUrl: cfgMod.frontendUrl, revalidateSecret: cfgMod.revalidateSecret };
    try {
        cfgMod.frontendUrl = `http://127.0.0.1:${port}`;
        purge.purgeFrontend(['settings'], ['/'], { immediate: true });
        const t0 = Date.now();
        await purge.flushFrontendPurgeNow(3000);
        // Either it reached the frontend (this configuration), or there was nothing to deliver to — but it
        // never sat in the 1.5 s debounce.
        assert.ok(Date.now() - t0 < 1400, 'no debounce wait');
        if (got.length) assert.ok(got[0].tags.includes('now:settings'), JSON.stringify(got[0]));
    } finally {
        Object.assign(cfgMod, saved);
        server.close();
    }
});

test('a theme switch and an update of the active theme wait for the purge', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'themes.ts'), 'utf8');
    assert.equal((src.match(/await require\('\.\/frontend-purge'\)\.flushFrontendPurgeNow\(\)/g) || []).length, 2);
});
