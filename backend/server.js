/**
 * WordJS - Process Supervisor
 * "The Immortalizer"
 * 
 * This script wraps the main application to provide automatic restart capabilities.
 * It ensures that if the server crashes (e.g. by a bad plugin), it instantly restarts.
 * Combined with CrashGuard, this creates a fully self-healing system.
 */

// Preflight: WordJS needs Node >= 22 (graphql 17 and the native modules declare it; Node 20 is EOL).
// Failing here with a clear message beats a cryptic EBADENGINE/native-binding crash mid-boot.
(() => {
    const maj = Number(process.versions.node.split('.')[0]);
    if (maj < 22) {
        console.error(`\n✖ WordJS requires Node.js >= 22 — you are running ${process.versions.node}.`);
        console.error('  Install Node 22 LTS or 24 LTS (https://nodejs.org) and try again.\n');
        process.exit(1);
    }
})();

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

// Run the COMPILED build. `npm run build` emits dist/index.js. This supervisor is the production entry
// point (`npm start`, the service units, the release bundle), so a missing dist/ is a failed or skipped
// build, never a reason to run the TypeScript sources: the source-mode worker is launched without the
// production sandbox flags, so a silent fallback here would start every plugin with weaker confinement.
// Source mode is for development and needs an explicit opt-in (WORDJS_ALLOW_SOURCE=1, never with
// NODE_ENV=production); `npm run dev` is the usual way to run the sources.
const DIST_ENTRY = path.join(__dirname, 'dist', 'index.js');
const TS_ENTRY = path.join(__dirname, 'src', 'index.ts');

/** 'compiled', 'source' or 'refuse', from whether dist/ exists and the environment. Pure, for the tests. */
function chooseEntry(distExists, env) {
    if (distExists) return 'compiled';
    const e = env || {};
    if (e.WORDJS_ALLOW_SOURCE === '1' && e.NODE_ENV !== 'production') return 'source';
    return 'refuse';
}

const ENTRY_MODE = chooseEntry(fs.existsSync(DIST_ENTRY), process.env);
const RUN_COMPILED = ENTRY_MODE === 'compiled';
const APP_ARGS = RUN_COMPILED ? [DIST_ENTRY] : ['-r', 'ts-node/register', TS_ENTRY];
// A crash is restarted after a delay that doubles with each crash in a row (1 s, 2 s, 4 s … capped at
// MAX_BACKOFF_MS) and goes back to 1 s once the app has stayed up for STABLE_AFTER_MS. The supervisor
// used to give up for good after 5 crashes within 10 s and exit — and under a service unit without
// Restart= (or past systemd's own start limit) the node then stayed down until someone logged in.
// A database that drops connections for a minute must cost a minute, never the site.
const MAX_BACKOFF_MS = 30000;
const STABLE_AFTER_MS = 60000;
// The app asks for a restart (a setting it reads at boot changed from the admin panel) by exiting with
// this code: started again at once, and never counted as a crash. Same value as core/restart.ts.
const RESTART_EXIT_CODE = 75;

let consecutiveCrashes = 0;
let startedAt = Date.now();
// The running app, and whether a termination signal asked this supervisor to stop: the signal is passed
// on to the app, which drains its requests (core/graceful-shutdown), and its exit ends the supervisor
// instead of starting it again.
let child = null;
let stopping = false;

/** Delay before the next start after `crashes` crashes in a row. */
function backoffMs(crashes) {
    return Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, crashes - 1));
}

function startApp() {
    startedAt = Date.now();
    console.log(`🚀 Supervisor: Launching WordJS Core (${RUN_COMPILED ? 'compiled dist/' : 'ts-node'})...`);

    // Spawn the actual server
    child = spawn('node', APP_ARGS, {
        stdio: 'inherit', // Pipe logs directly to console
        // Pass environment variables, and tell the app a supervisor restarts it (core/restart.ts).
        env: { ...process.env, WORDJS_SUPERVISED: '1' },
        cwd: __dirname
    });

    child.on('exit', (code, signal) => {
        if (stopping) {
            console.log('🛑 Supervisor: App stopped. Exiting.');
            process.exit(code === null ? (signal ? 1 : 0) : code);
        }
        if (code === RESTART_EXIT_CODE) {
            console.log('🔄 Supervisor: App asked for a restart. Starting it again...');
            setTimeout(startApp, 250);
            return;
        }
        if (code === 0) {
            console.log('🛑 Supervisor: App stopped gracefully. Exiting.');
            process.exit(0);
        } else {
            // An update made from Admin → Updates whose new version did not come up (split mode under the
            // root `npm start`): put the previous version back and start it (scripts/update-rollback.js,
            // once per update), as monolith.js does.
            try {
                const rollback = require('./scripts/update-rollback.js');
                if (rollback.rollBack({ file: rollback.defaultStateFile(__dirname), root: path.resolve(__dirname, '..') })) {
                    console.log('↩️  Supervisor: the update did not come up; the previous version is back. Starting it...');
                    setTimeout(startApp, 250);
                    return;
                }
            } catch (e) { console.error('Supervisor: update rollback check failed:', e && e.message); }
            if (Date.now() - startedAt > STABLE_AFTER_MS) consecutiveCrashes = 0;
            consecutiveCrashes++;
            const delay = backoffMs(consecutiveCrashes);

            console.error(`💥 Supervisor: App crashed with exit code ${code}.`);
            console.log(`🔄 Supervisor: Restarting in ${Math.round(delay / 1000)} second(s)` +
                (consecutiveCrashes > 1 ? ` (crash ${consecutiveCrashes} in a row)...` : '...'));
            setTimeout(startApp, delay);
        }
    });

    child.on('error', (err) => {
        console.error('❌ Supervisor: Failed to spawn child process:', err);
    });
}

module.exports = { backoffMs, chooseEntry, MAX_BACKOFF_MS, STABLE_AFTER_MS };

/** Pass a termination signal on to the app and stop with it. */
function installSignalForwarding() {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
        process.on(sig, () => {
            stopping = true;
            // Ctrl+C in a Windows console already reaches the child (same console); a kill there is not graceful.
            if (process.platform === 'win32' && sig === 'SIGINT') return;
            try { if (child) child.kill(sig); } catch { /* already gone */ }
        });
    }
}

// Start the loop (not when a test requires the file for backoffMs).
if (require.main === module) {
    if (ENTRY_MODE === 'refuse') {
        console.error('\n✖ WordJS: backend/dist/index.js is missing, so there is no compiled build to run.');
        console.error('  Run `npm run build` in backend/ (an update whose build failed leaves it missing) and start again.');
        console.error('  To run the TypeScript sources for development, use `npm run dev`.\n');
        process.exit(1);
    }
    if (ENTRY_MODE === 'source') console.warn('⚠️  Supervisor: running the TypeScript sources (WORDJS_ALLOW_SOURCE=1). Development only.');
    installSignalForwarding();
    startApp();
}
