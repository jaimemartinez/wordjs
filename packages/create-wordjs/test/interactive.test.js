// The interactive niceties of `npx create-wordjs`: asking for a directory, and opening the browser.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { PassThrough } = require('stream');

const CLI = path.join(__dirname, '..', 'index.js');
const cli = require(CLI);

test('no directory: asked for at a terminal, still an error in a script, in CI and with --no-start', () => {
    assert.strictEqual(cli.parseArgs([], true).askDir, true);
    assert.strictEqual(cli.parseArgs(['--http'], true).askDir, true);
    assert.strictEqual(cli.parseArgs(['my-site'], true).askDir, undefined);
    assert.strictEqual(cli.parseArgs(['upgrade'], true).dir, '.', 'the other modes keep their defaults');

    const tty = { isTTY: true };
    assert.strictEqual(cli.isInteractive({}, tty, tty), true);
    assert.strictEqual(cli.isInteractive({ CI: 'true' }, tty, tty), false);
    assert.strictEqual(cli.isInteractive({}, {}, tty), false);
    assert.strictEqual(cli.isInteractive({}, tty, {}), false);

    const piped = spawnSync(process.execPath, [CLI], { encoding: 'utf8', input: 'x\n' });
    assert.strictEqual(piped.status, 1);
    assert.match(piped.stderr, /Please specify a directory/);
    const noStart = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(CLI)}).parseArgs(['--no-start'], true)`], { encoding: 'utf8' });
    assert.strictEqual(noStart.status, 1);
    assert.match(noStart.stderr, /Please specify a directory/);
});

test('the prompt: a name, Enter for the suggestion, or nothing chosen', async () => {
    const ask = (typed) => {
        const input = new PassThrough();
        const answer = cli.askDirectory(input, new PassThrough());
        input.end(typed);
        return answer;
    };
    assert.strictEqual(await ask('  blog \n'), 'blog');
    assert.strictEqual(await ask('\n'), 'my-wordjs-site');
    assert.strictEqual(await ask(''), null);
});

test('a browser is opened only for a person at a desktop', () => {
    assert.strictEqual(cli.canOpenBrowser('win32', {}, true), true);
    assert.strictEqual(cli.canOpenBrowser('darwin', {}, true), true);
    assert.strictEqual(cli.canOpenBrowser('linux', { DISPLAY: ':0' }, true), true);
    assert.strictEqual(cli.canOpenBrowser('linux', {}, true), false, 'a server without a desktop');
    assert.strictEqual(cli.canOpenBrowser('darwin', { SSH_CONNECTION: 'x' }, true), false, 'a remote terminal');
    assert.strictEqual(cli.canOpenBrowser('win32', {}, false), false, 'CI, a pipe');
});

test('waits until the server answers with a page, and gives up after the time limit', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => { res.statusCode = ++hits < 3 ? 503 : 200; res.end('x'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/install`;
    try {
        assert.strictEqual(await cli.waitForPage(url, { everyMs: 5 }), true);
        assert.strictEqual(hits, 3, 'a server that is still starting (503) is not ready');
    } finally { server.closeAllConnections(); server.close(); }
    assert.strictEqual(await cli.waitForPage(url, { everyMs: 5, timeoutMs: 100 }), false);
});

test('the browser gets a private local page; the token is never on a command line', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-open-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const url = 'https://localhost:3000/install#token=0123456789abcdef';
    for (const platform of ['win32', 'darwin', 'linux']) {
        const calls = [];
        let waited = null;
        const opened = await cli.openWhenReady(url, dir, {
            platform,
            wait: async (u) => { waited = u; return true; },
            run: (cmd, args) => { calls.push([cmd, ...args]); return { on() { }, unref() { } }; },
        });
        assert.strictEqual(opened, true);
        assert.strictEqual(waited, 'https://localhost:3000/install', 'the token is not sent to the server either');
        assert.strictEqual(calls.length, 1);
        assert.ok(!calls[0].join(' ').includes('token'), calls[0].join(' '));
        const file = calls[0][1];
        assert.ok(fs.readFileSync(file, 'utf8').includes(`location.replace("${url}")`));
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    }
    assert.strictEqual(await cli.openWhenReady(url, dir, { wait: async () => false, run: () => assert.fail('not ready: nothing opens') }), false);
});
