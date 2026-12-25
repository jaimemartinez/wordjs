'use strict';
// A small cluster that uses the gateway's own worker replacement (src/worker-reload.js). Driven over IPC by
// test/worker-reload.test.js: 'reload' replaces the workers; the primary answers with the live pids.
const cluster = require('node:cluster');
const http = require('node:http');
const { createWorkerReload } = require('../../src/worker-reload');

const PORT = Number(process.env.RELOAD_TEST_PORT);

if (cluster.isPrimary) {
    const graceMs = Number(process.env.RELOAD_TEST_GRACE_MS);
    let respawned = 0;
    const reload = createWorkerReload({ cluster, graceMs });
    cluster.on('exit', (worker) => {
        if (reload.exited(worker)) return;
        respawned += 1;
        cluster.fork();
    });
    const pids = () => Object.values(cluster.workers).map((w) => w.process.pid);
    process.on('message', (m) => {
        if (m === 'reload') reload.reload();
        process.send({ pids: pids(), respawned });
    });
    process.on('disconnect', () => { for (const w of Object.values(cluster.workers)) w.process.kill(); process.exit(0); });
    for (let i = 0; i < 2; i += 1) cluster.fork();
} else {
    http.createServer((req, res) => {
        if (req.url === '/slow') { setTimeout(() => res.end('slow done'), 700); return; }
        if (req.url === '/stream') { res.write('open'); return; } // never ends by itself
        res.end(String(process.pid));
    }).listen(PORT);
    setInterval(() => {}, 1000); // like the gateway's own timers: a retired worker does not exit by itself
}
