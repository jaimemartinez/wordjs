'use strict';
/**
 * The gateway's and the frontend's half of an update made from Admin → Updates on a one-machine split
 * install (root `npm start`, scripts/start-split.js).
 *
 * The backend runs the official upgrade, which overlays the code of all three processes in this install,
 * and records `{ state: 'applied', appliedAt }` in backend/data/update-state.json before restarting
 * itself (backend core/updater). The gateway and the frontend are other processes still running the old
 * code: each one polls that file and, when it records an update (or a rollback) that happened after this
 * process started, exits with the restart code so its supervisor starts the new code. Only under the
 * one-machine supervisor (WORDJS_SPLIT_SUPERVISOR=1): on separate machines each one is updated by hand.
 * Plain Node, no dependencies.
 */
const fs = require('fs');
const path = require('path');

const RESTART_EXIT_CODE = 75;

/** The stamp of the last update the file records: a change of it means new code on disk. */
function updateStamp(file) {
    try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!s || typeof s !== 'object') return null;
        if (s.state === 'applied' || s.state === 'done') return `applied:${s.appliedAt || s.at || ''}:${s.toTag || ''}`;
        if (s.state === 'rolled_back') return `rolled_back:${s.finishedAt || s.at || ''}`;
        return null;
    } catch {
        return null;
    }
}

/**
 * Start following. `name` is for the log line; `onRestart` defaults to exiting with the restart code.
 * Returns a stop function. Does nothing (returns a no-op) outside the one-machine supervisor.
 */
function followUpdates({ root = path.resolve(__dirname, '..'), name = 'process', env = process.env, intervalMs = 3000, onRestart } = {}) {
    if (env.WORDJS_SPLIT_SUPERVISOR !== '1') return () => {};
    const file = path.join(root, 'backend', 'data', 'update-state.json');
    const atStart = updateStamp(file);
    let pending = null;
    const timer = setInterval(() => {
        const now = updateStamp(file);
        if (now === null || now === atStart) { pending = null; return; }
        // Two readings in a row: the file is written once per step, and a half-finished overlay never
        // records `applied` (the backend writes it after the upgrade CLI succeeded).
        if (pending !== now) { pending = now; return; }
        clearInterval(timer);
        console.log(`🔄 [${name}] WordJS was updated from the admin panel - restarting to run the new version.`);
        if (onRestart) onRestart(); else process.exit(RESTART_EXIT_CODE);
    }, intervalMs);
    if (timer.unref) timer.unref();
    return () => clearInterval(timer);
}

module.exports = { followUpdates, updateStamp, RESTART_EXIT_CODE };
