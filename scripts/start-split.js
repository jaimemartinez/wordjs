#!/usr/bin/env node
'use strict';
/**
 * WordJS — split mode on one machine (root `npm start`): the gateway, the backend and the frontend as three
 * processes, supervised together.
 *
 * It used to be `concurrently -k`, which ends all three when one stops and starts none of them again.
 * This keeps that contract for a real stop (a termination signal, or a process that ends for good), and
 * adds what the admin panel needs:
 *   · each process is started again when it asks for a restart (exit code 75), the gateway included (the
 *     backend and the frontend also have their own supervisors: backend/server.js,
 *     frontend/scripts/start-frontend.js);
 *   · WORDJS_SPLIT_SUPERVISOR=1 in their environment tells the backend that Admin → Updates may update
 *     this install (backend core/updater: all three run from this folder), and tells the gateway and the
 *     frontend to restart onto the new code once it is in place (scripts/update-follow.js);
 *   · a gateway that crashes is started again with a backoff instead of taking the site down.
 * Output keeps the [GATEWAY] / [BACKEND] / [FRONTEND] prefixes.
 */
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RESTART_EXIT_CODE = 75;
const MAX_BACKOFF_MS = 30000;
const STABLE_AFTER_MS = 60000;

const SERVICES = [
    // The gateway has no supervisor of its own: this one restarts it (on request, and after a crash).
    { name: 'GATEWAY', cwd: path.join(ROOT, 'gateway'), args: ['src/index.js'], restartOnCrash: true },
    // These two supervise themselves; if one of them ends, the install is stopping.
    { name: 'BACKEND', cwd: path.join(ROOT, 'backend'), args: ['server.js'], restartOnCrash: false },
    { name: 'FRONTEND', cwd: path.join(ROOT, 'frontend'), args: ['scripts/start-frontend.js', 'prod'], restartOnCrash: false },
];

/** Delay before the next start after `crashes` crashes in a row. */
function backoffMs(crashes) {
    return Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, crashes - 1));
}

/** What to do when a service's process ends: start it again, or stop everything with this code. */
function nextAction(service, code, signal, { stopping, crashes }) {
    if (stopping) return { action: 'stop', code: code === null ? (signal ? 1 : 0) : code };
    if (code === RESTART_EXIT_CODE) return { action: 'restart', delay: 250 };
    if (service.restartOnCrash && code !== 0) return { action: 'restart', delay: backoffMs(crashes + 1), crash: true };
    return { action: 'stop', code: code === null ? (signal ? 1 : 0) : code };
}

function prefixed(stream, name, out) {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const l of lines) out.write(`[${name}] ${l}\n`);
    });
    stream.on('end', () => { if (rest) out.write(`[${name}] ${rest}\n`); });
}

function main() {
    let stopping = false;
    const running = new Map();
    const crashes = new Map();
    const startedAt = new Map();

    const stopAll = (code) => {
        if (!stopping) stopping = true;
        for (const child of running.values()) { try { child.kill('SIGTERM'); } catch { /* gone */ } }
        const done = () => { if (running.size === 0) process.exit(code); };
        done();
        setTimeout(() => process.exit(code), 15000).unref();
        return done;
    };
    let onAllGone = null;

    const start = (service) => {
        startedAt.set(service.name, Date.now());
        const child = spawn(process.execPath, service.args, {
            cwd: service.cwd,
            env: { ...process.env, WORDJS_SPLIT_SUPERVISOR: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        running.set(service.name, child);
        prefixed(child.stdout, service.name, process.stdout);
        prefixed(child.stderr, service.name, process.stderr);
        child.on('error', (e) => console.error(`[${service.name}] could not start: ${e.message}`));
        child.on('exit', (code, signal) => {
            running.delete(service.name);
            if (Date.now() - (startedAt.get(service.name) || 0) > STABLE_AFTER_MS) crashes.set(service.name, 0);
            const next = nextAction(service, code, signal, { stopping, crashes: crashes.get(service.name) || 0 });
            if (next.action === 'restart') {
                if (next.crash) crashes.set(service.name, (crashes.get(service.name) || 0) + 1);
                console.log(`[${service.name}] ${next.crash ? `stopped (code ${code}); starting it again in ${Math.round(next.delay / 1000)} s` : 'restarting'}...`);
                setTimeout(() => { if (!stopping) start(service); }, next.delay);
                return;
            }
            if (!stopping) {
                console.log(`[${service.name}] ended (code ${code === null ? signal : code}); stopping the other services.`);
                onAllGone = stopAll(next.code);
            } else if (onAllGone) {
                onAllGone();
            }
        });
    };

    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
        process.on(sig, () => {
            if (stopping) return;
            stopping = true;
            onAllGone = () => { if (running.size === 0) process.exit(0); };
            for (const child of running.values()) { try { child.kill(sig === 'SIGHUP' ? 'SIGTERM' : sig); } catch { /* gone */ } }
            setTimeout(() => process.exit(0), 15000).unref();
        });
    }
    for (const s of SERVICES) start(s);
}

module.exports = { SERVICES, backoffMs, nextAction, RESTART_EXIT_CODE };

if (require.main === module) main();
