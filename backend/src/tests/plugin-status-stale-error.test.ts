/**
 * QA S3R-10: GET /plugins/<slug>/status kept `lastError` from an earlier attempt (a launch refused before
 * the permissions were granted) beside `state: running`, even after an uninstall and reinstall. A clean
 * manual start drops it; a supervised restart keeps it, because it is why the child restarted.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';

const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'plugin-isolate.ts'), 'utf8');

test('a clean manual start clears the last error; a supervised restart keeps it', () => {
    const running = src.indexOf("h.state = 'running'; h.pid = containedPid");
    assert.ok(running > 0, 'positive control: the running transition');
    const after = src.slice(running, running + 1500);
    const branch = after.match(/if \(!opts\.supervised\) \{([^}]*)\}/);
    assert.ok(branch, 'the manual-start branch');
    assert.match(branch[1], /h\.lastError = null/);
    assert.match(branch[1], /h\.lastExitCode = null/);
    assert.ok(!/h\.lastError = null/.test(after.slice(0, after.indexOf('if (!opts.supervised)'))), 'never cleared for a supervised restart');
});
