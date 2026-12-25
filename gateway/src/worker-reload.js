'use strict';
/**
 * Replacing the gateway's workers (a TLS switch, a new certificate, "restart the gateway").
 *
 * The primary accepts the public connections and hands each one to a worker. Killing the workers outright
 * left a moment in which a worker was already dying but still on the primary's list: a connection handed
 * to it was never answered, so a browser (or a health probe) waited until its own timeout, and every
 * request in progress was cut. Here a worker leaves the list FIRST (`disconnect()` removes it
 * synchronously), its replacement starts at once, and it gets a few seconds to finish what it was serving.
 * A stream or a WebSocket never finishes by itself, so what is left after that is ended.
 */
const RETIRE_GRACE_MS = 5000;

/**
 * @param {object} o
 * @param {import('cluster')} o.cluster
 * @param {(worker: any) => void} [o.onRetire]  the worker no longer speaks for the public listener
 * @param {number} [o.graceMs]
 */
function createWorkerReload({ cluster, onRetire = () => {}, graceMs = RETIRE_GRACE_MS }) {
    const retired = new Set(); // worker ids whose replacement already runs

    function retire(worker) {
        if (retired.has(worker.id)) return;
        retired.add(worker.id);
        onRetire(worker);
        worker.disconnect();
        const timer = setTimeout(() => { if (!worker.isDead()) worker.process.kill(); }, graceMs);
        worker.process.once('exit', () => clearTimeout(timer));
    }

    return {
        /** Replace every current worker. */
        reload() {
            const current = Object.values(cluster.workers || {}).filter(Boolean);
            for (const worker of current) retire(worker);
            for (let i = 0; i < current.length; i += 1) cluster.fork();
        },
        isRetired: (worker) => retired.has(worker.id),
        /** For the cluster's 'exit': true when this worker was replaced already (nothing to respawn). */
        exited: (worker) => retired.delete(worker.id),
    };
}

module.exports = { createWorkerReload, RETIRE_GRACE_MS };
