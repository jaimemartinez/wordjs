// The interactive niceties of `npx create-wordjs`: asking for a directory, and opening the browser.
const test = require('node:test');
const assert = require('node:assert');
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
