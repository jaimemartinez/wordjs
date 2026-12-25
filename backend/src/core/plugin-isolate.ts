/**
 * WordJS - Isolated Plugin Host (child_process, OS-level isolation, no native deps)
 *
 * Loads a plugin marked `"isolated": true` in a SEPARATE OS PROCESS (child_process.fork) — its own
 * heap, event loop, and OS memory cap, so a crash, OOM, or heap escape is contained to the child and
 * never reaches the host (a worker_thread, by contrast, shared the host heap/rss). The plugin reaches
 * core ONLY via the `wordjs` bridge, whose calls are RPC'd here (over the IPC channel) and run through
 * createPluginApi() (permission-checked, in the plugin's context). Hooks/filters the plugin registers
 * become shims in the real hook system that call back into the isolate. The host's heap (secrets, DB
 * handle, other plugins) is unreachable from the child. See documentation/archive/plugin-isolation-proposal.md.
 */

const { fork, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { sandboxPaths } = require('./sandbox-paths');
const { createPluginApi } = require('./plugin-api');
const { runWithContext } = require('./plugin-context');

const hooks = require('./hooks');
const { addShortcode, removeShortcode } = require('./shortcodes');
const log = require('./module-logger').moduleLogger('core/plugin-isolate');

const WORKER_FILE = path.join(__dirname, 'plugin-worker.js');

/**
 * MULTISITE: ONE WORKER PER (SITE, PLUGIN). Every registry below is keyed by the isolate KEY, not the
 * plugin slug: `<slug>` for site 1 (so a single-site install, and the main site of a network, keep the
 * exact keys, process names and behaviour they always had) and `s<id>:<slug>` for any other site
 * (core/site-context siteKeyPrefix). A plugin's memory, module globals, caches and init() state never see
 * two tenants, and a compromised worker holds one site's capabilities only: its bridge calls, hook and
 * shortcode registrations, routes, mail provider and notification transports all run in, and answer
 * only for, the site it was started for.
 *
 * The public functions of this module take a plugin SLUG and act on the CURRENT site's worker of it
 * (they compute the key from the site context, which fails closed on a network when there is none).
 * listIsolates() answers the current site's slugs; getAllIsolateStatuses() is network-wide (by key).
 */
const siteContext = require('./site-context');
function isolateKey(slug: string, siteId: number = siteContext.currentSiteId()): string {
    return siteContext.siteKeyPrefix(siteId) + slug;
}
/**
 * isolate key -> an express Router holding that worker's GET routes (the same middleware and handler the
 * app mounts). The GraphQL plugin bridge (core/graphql/plugin-bridge) dispatches a plugin's declared field
 * through it, as the GraphQL caller, so the route's own auth decides — never a second copy of the rules.
 */
const pluginGraphRouters = new Map<string, any>();
/** The current site's GET routes of `slug` for the GraphQL bridge, or null while it is not running. */
function getPluginGraphRouter(slug: string): any {
    return pluginGraphRouters.get(isolateKey(slug)) || null;
}

/** The site and plugin slug of an isolate key (the inverse of isolateKey). */
function splitIsolateKey(key: string): { siteId: number; slug: string } {
    const m = /^s([1-9][0-9]{0,8}):(.+)$/.exec(String(key));
    return m ? { siteId: Number(m[1]), slug: m[2] } : { siteId: siteContext.PRIMARY_SITE_ID, slug: String(key) };
}

/**
 * The ts-node preload, as an ABSOLUTE path.
 *
 * `-r ts-node/register` is a BARE specifier, and Node resolves those for `-r` relative to the CURRENT
 * WORKING DIRECTORY. That was invisible while the child inherited the host's cwd inside the project;
 * the moment the child is given a deterministic cwd at the filesystem root — which is what lets
 * getcwd() succeed under Seatbelt on macOS — there is no node_modules above it and the child dies
 * before main with:
 *
 *     Error: Cannot find module 'ts-node/register'
 *     Require stack: - internal/preload
 *
 * Resolved here, from this module's own scope, so it does not depend on where anything was started.
 * The path lands inside backend/node_modules, which the sandbox profiles already grant.
 */
const TS_NODE_REGISTER = (() => {
    try { return require.resolve('ts-node/register'); } catch { return 'ts-node/register'; }
})();
const isolates = new Map<string, any>();
// slug -> plugin-permissions.policyFingerprint() as it was when the CURRENT child was spawned (the grants
// and egress policy baked into its cfg). core/coherence.ts compares it with the live value and respawns a
// child whose policy changed underneath it — a grant/allowlist edit made on another node, or one whose
// cross-node broadcast was lost. Written at every spawn, dropped when the child is unloaded.
const spawnPolicies = new Map<string, string>();
function policyFingerprintFor(slug: string): string | undefined {
    try { return require('./plugin-permissions').policyFingerprint(slug); } catch { return undefined; }
}

// Reaper for plugin multipart temp uploads. The per-request cleanup in finalHandler unlinks the file on
// the happy path; this sweeps files ORPHANED by a host crash/restart (or a handler that never responded)
// so os-tmp/wordjs-uploads can't accumulate unbounded. Started lazily when the first multipart route is
// registered; the interval is unref'd so it never keeps the process alive.
// Uploads are staged per plugin (sandbox-paths uploadStagingDir), so the reaper sweeps every staging dir
// a multipart route was mounted with, plus the former shared os-tmp/wordjs-uploads for files an older
// version left behind.
let _uploadReaperStarted = false;
const _uploadReaperDirs = new Set<string>([path.join(require('os').tmpdir(), 'wordjs-uploads')]);
function startUploadReaper(dir?: string): void {
    if (dir) _uploadReaperDirs.add(dir);
    if (_uploadReaperStarted) return;
    _uploadReaperStarted = true;
    const fsm = require('fs');
    const MAX_AGE_MS = 60 * 60 * 1000; // reap temp uploads older than 1h (well past any 10MB in-flight upload)
    const sweep = () => {
        for (const d of _uploadReaperDirs) {
            fsm.readdir(d, (err: any, files: string[]) => {
                if (err) return; // dir may not exist yet
                const cutoff = Date.now() - MAX_AGE_MS;
                for (const f of files) {
                    const fp = path.join(d, f);
                    fsm.stat(fp, (e: any, st: any) => { if (!e && st.isFile() && st.mtimeMs < cutoff) fsm.unlink(fp, () => { /* best effort */ }); });
                }
            });
        }
    };
    sweep(); // catch orphans left by a previous run immediately
    const t = setInterval(sweep, 30 * 60 * 1000);
    if (t.unref) t.unref();
}

// Forward a child's piped stdout/stderr to the host, slug-TAGGED and RATE-LIMITED, so a plugin
// console.log flood can't fill the operator's log sink (the IPC guards sit on a separate fd and don't
// cover the inherited stdio). Line-buffered; beyond the per-window byte budget, output is dropped with a
// single notice until the window rolls. Best-effort — never throws into the spawn path.
function attachLogLimiter(slug: string, child: any): void {
    const TAG = `[plugin ${slug}] `;
    const MAX_BYTES_PER_WINDOW = 512 * 1024; // 512KB per 10s per stream
    const WINDOW_MS = 10000;
    const makeSink = (out: NodeJS.WritableStream) => {
        let buf = '';
        let windowStart = Date.now();
        let windowBytes = 0, dropped = 0, notified = false;
        const sink: ((chunk: Buffer) => void) & { flush: () => void } = ((chunk: Buffer) => {
            try {
                const now = Date.now();
                if (now - windowStart > WINDOW_MS) {
                    windowStart = now; windowBytes = 0; notified = false;
                    if (dropped) { out.write(`${TAG}(rate limit: dropped ${dropped} bytes)\n`); dropped = 0; }
                }
                buf += chunk.toString('utf8');
                let nl: number;
                while ((nl = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, nl + 1);
                    buf = buf.slice(nl + 1);
                    const bytes = Buffer.byteLength(line); // real bytes, not UTF-16 code units
                    if (windowBytes >= MAX_BYTES_PER_WINDOW) {
                        dropped += bytes;
                        if (!notified) { out.write(`${TAG}output rate-limited\n`); notified = true; }
                        continue;
                    }
                    windowBytes += bytes;
                    out.write(TAG + line);
                }
                if (buf.length > 65536) { // flush an over-long partial line so we don't buffer unbounded
                    const bytes = Buffer.byteLength(buf);
                    if (windowBytes < MAX_BYTES_PER_WINDOW) { out.write(TAG + buf + '\n'); windowBytes += bytes; }
                    else dropped += bytes;
                    buf = '';
                }
            } catch { /* logging must never destabilize the host */ }
        }) as ((chunk: Buffer) => void) & { flush: () => void };
        /**
         * THE LAST WORDS OF A CHILD THAT DIED MID-LINE.
         *
         * The sink above emits only on a newline, and force-flushes only past 64KB. So a SHORT,
         * UNTERMINATED write — which is exactly what a launcher prints when it refuses, and what a
         * runtime prints when it aborts before its own newline — sat in `buf` and was never seen. The
         * operator got an exit code and silence.
         *
         * That is not hypothetical: an isolated plugin failed to start on macOS with
         * `exited during startup (code 1)` and no output at all, and this buffer is where the
         * explanation went. Flushed when the stream ends, which is the last moment it can be.
         */
        sink.flush = () => {
            try {
                if (!buf) return;
                out.write(TAG + buf + '\n');
                buf = '';
            } catch { /* the child is already gone; losing this is not worth a throw */ }
        };
        return sink;
    };
    const attach = (stream: any, out: NodeJS.WritableStream) => {
        try {
            if (!stream) return;
            const sink = makeSink(out);
            stream.on('data', sink);
            // 'close' as well as 'end': a killed child can close its pipe without a clean end.
            stream.on('end', () => sink.flush());
            stream.on('close', () => sink.flush());
        } catch { /* */ }
    };
    attach(child.stdout, process.stdout);
    attach(child.stderr, process.stderr);
}

// ── Runtime supervisor + per-isolate health ──────────────────────────────────────────────────
// The sandbox already CONTAINS a crash (the child dies alone). But a mid-run crash used to silently
// delete the isolate, 404 its routes, and vanish its admin menu while the plugin still read as green
// 'active' — invisible and unrecoverable without a manual reload. This makes isolation VISIBLE and
// SELF-HEALING: we track per-plugin state/pid/rss/restarts + the death reason, auto-restart a crashed
// child with bounded exponential backoff, and give up (crash-looping) after too many failures.
//
// Health is keyed by SLUG (survives reload, which recreates the ephemeral handle), telemetry that is
// per-child (pid/startedAt/rss) is refreshed on each (re)load.
type IsolateHealth = {
    // 'refused': the PLUGIN SANDBOX would not start it (core/sandbox-refusal.ts) - the fail-closed gate,
    // or the Linux shim refusing this launch before exec. Not a crash: nothing of the plugin ran, and
    // restarting cannot help until the server's sandbox is fixed, so the supervisor does not retry it.
    state: 'running' | 'restarting' | 'crashed' | 'crash-looping' | 'stopped' | 'refused';
    pid: number | null; startedAt: number; restarts: number;
    lastExitCode: number | null; lastError: string | null; rssBytes: number | null;
    crashWindow: number[]; // timestamps of recent auto-restarts (crash-loop detection)
    // The refusal's path-free details (mechanism, state, failure line, operator action) while 'refused'.
    sandbox?: any;
};
const isolateHealth = new Map<string, IsolateHealth>();
const restartTimers = new Map<string, NodeJS.Timeout>();
const stopping = new Set<string>(); // slugs whose exit is an INTENTIONAL unload (skip supervision)

/**
 * Loads currently IN FLIGHT, per slug — registered synchronously by loadIsolatedPlugin BEFORE it awaits
 * anything, and removed when the load settles.
 *
 * It buys two things the other registries cannot:
 *
 *  1. SAME-SLUG SAFETY. `isolates` holds ONE handle per slug, so a second concurrent load of the same slug
 *     used to overwrite the first — and the overwritten child was then absent from `isolates`, from
 *     `restartTimers` and from every enumeration built on them, while still running, still holding the
 *     hooks/filters/shortcodes it had registered, and unreachable by unloadIsolatedPlugin or any sweep.
 *     An admin double-clicking "activate", or two admins acting at once, was enough. A second load for a
 *     slug whose load is already running now JOINS it instead of forking a rival child.
 *
 *  2. IN-FLIGHT VISIBILITY. `isolates.set` runs at the END of the load executor, so between the call and
 *     that line a slug is in NEITHER registry. superviseRestart walks straight through that window (it
 *     deletes its restartTimers entry and calls right in here), so an enumeration taken there missed the
 *     slug entirely and a sweep based on it skipped a child that was about to exist. listIsolates() unions
 *     this map for exactly that reason, and awaitIsolateSettled lets a sweeper wait the load out instead
 *     of racing it.
 *
 * Keyed by slug, valued with the entry file so a load for a DIFFERENT entry file never silently joins the
 * wrong child (it waits for the in-flight one to settle and then starts its own).
 */
const loading = new Map<string, { promise: Promise<any>; entryFile: string }>();

/**
 * Strip line breaks from a value before it goes into a log line. Nearly every message in this module
 * carries the plugin SLUG, plus a plugin-supplied hook name, route method or error text — all
 * request-derived, so an unescaped one can forge or split entries in the operator's log. Passing such a
 * template literal FOLLOWED by more arguments additionally makes it a console format string, so `%s`
 * in a crafted value consumes what comes after it: every console call here builds ONE sanitized string.
 *
 * TWO single-constant replacements with an empty replacement is deliberate — the log-injection analysis
 * recognises a sanitizer SYNTACTICALLY, and an alternation (`/\n|\r/g`) has no constant value, so it is
 * not matched. Match the documented remediation shape, not an equivalent of it.
 */
function logSafe(v: any): string {
    return String(v == null ? '' : v).replace(/\n/g, '').replace(/\r/g, '');
}

/**
 * Child pids this process spawned for a slug and has NOT yet seen exit, per slug.
 *
 * The isolate REGISTRY is not proof of liveness in either direction, and both directions matter:
 * unloadIsolatedPlugin drops the registry entry synchronously but `kill(SIGKILL)` is asynchronous, so
 * a slug can be absent from `isolates` while its process is still running — which is all the DELETE
 * route could check before it rmSync'd the plugin directory. A pid is added at spawn and removed in
 * the child's own 'exit' handler, so membership means "we spawned it and have not observed its death";
 * that is exact and immune to pid reuse (a recycled pid belongs to a process we never added).
 * A reload can transiently have two (the outgoing child and the new one), hence a Set per slug.
 */
const livePids = new Map<string, Set<number>>();
function addLivePid(slug: string, pid: number) {
    let s = livePids.get(slug);
    if (!s) { s = new Set<number>(); livePids.set(slug, s); }
    if (!s.has(pid)) { s.add(pid); retainIpcFrameGuard(); }
}
function dropLivePid(slug: string, pid: number | undefined) {
    const s = livePids.get(slug);
    if (!s || !pid) return;
    if (s.delete(pid)) releaseIpcFrameGuard();
    if (s.size === 0) livePids.delete(slug);
}
/** Pids we spawned for this isolate key and have not observed exiting. Empty ⇒ nothing of ours is running. */
function livePidsOf(key: string): number[] { return Array.from(livePids.get(key) || []); }
/** Pids we spawned for the current site's worker of `slug`. */
function getLivePids(slug: string): number[] { return livePidsOf(isolateKey(slug)); }
/**
 * cgroup path only: child.pid is the systemd-run WRAPPER, but the transient .scope (the actual plugin
 * node + any grandchildren) is tracked by the manager, not tied to the wrapper's lifetime — a SIGKILL of
 * the scope is asynchronous, so the wrapper can exit while a plugin process is still resident. Dropping
 * the live-pid on the wrapper's exit alone let awaitIsolateStopped — the DELETE/reload precondition —
 * report "stopped" while the plugin was still alive in the scope. Hold the pid until `systemctl is-active`
 * shows the unit gone (non-zero). Bounded + best-effort: if systemctl is missing/slow, drop after the
 * ceiling so teardown can never hang, and never leave a pid stuck forever.
 */
function dropLivePidWhenScopeGone(slug: string, pid: number | undefined, unit: string): void {
    const deadline = Date.now() + 4000;
    const check = () => {
        let done = false;
        let proc: any;
        try { proc = spawn('systemctl', ['--user', 'is-active', unit], { stdio: 'ignore' }); }
        catch { dropLivePid(slug, pid); return; }
        proc.on('error', () => { if (!done) { done = true; dropLivePid(slug, pid); } });
        proc.on('exit', (code: number | null) => {
            if (done) return; done = true;
            // is-active exits 0 while the scope still has processes; non-zero once it is gone.
            if (code !== 0 || Date.now() >= deadline) dropLivePid(slug, pid);
            else setTimeout(check, 100);
        });
    };
    check();
}

// --- IPC-frame containment guard (backend/src/tests flake + a plugin→host DoS) -------------------
// The bridge reads each isolated child over a child_process IPC channel in `serialization:'advanced'`
// mode (V8 structured clone, length-prefixed frames). If a frame arrives MISALIGNED — a truncated write
// from a force-killed child, two interleaved writers under saturation, or a plugin that writes RAW BYTES
// straight to its own IPC fd (fd 3) instead of via process.send — Node's INTERNAL channel reader throws
//     Error: Unable to deserialize cloned data due to invalid or unsupported version.
// from `parseChannelMessages` inside `channel.onread` (node:internal/child_process/serialization). That
// throw happens BEFORE the 'message' event, so the `try/catch` around worker.on('message') below cannot
// see it: it escapes as an uncaughtException and KILLS the reading process. On CI that reading process is
// a `node --test` file-subprocess, so a random UNRELATED test file dies with this exact error and its
// results never arrive (the flake). The fix is not to catch it at the message layer (impossible) nor to
// wrap the channel handle (Node hides `onread` behind an internal closure — `child.channel` only exposes
// `.fd`), but to CONTAIN this one specific framing error: log-and-drop it, never let it crash the host.
//
// SCOPE — this is deliberately NOT a global uncaughtException swallow:
//   • It only recognizes the child_process advanced-deserializer error (message + a stack frame in
//     `child_process/serialization`); EVERY other uncaughtException is passed through with Node's default
//     fatal semantics preserved (print the stack, exit 1) so real bugs still crash exactly as before.
//   • The listener is installed only WHILE an isolated child is alive (ref-counted to livePids) and
//     removed the instant the last one exits — outside sandbox activity, uncaughtException is untouched.
// CONTAINMENT — this strengthens isolation, it does not weaken it: a malformed frame carries no valid
// bridge command (it never deserializes into a 'message', so callApi/the allowlist are never reached), and
// a plugin can no longer crash the host by emitting garbage on its channel. Nothing about the native OS
// policy/the re-exec/the default-deny bridge allowlist changes; the child runs byte-identically.
let ipcGuardRefs = 0;
let ipcGuardInstalled = false;
let ipcGuardLastWarn = 0;
function isIpcFrameDeserializeError(err: any): boolean {
    return err instanceof Error
        && typeof err.message === 'string'
        && err.message.includes('Unable to deserialize cloned data')
        && typeof err.stack === 'string'
        && /child_process[\\/]serialization/.test(err.stack);
}
function onHostUncaughtException(err: any): void {
    if (isIpcFrameDeserializeError(err)) {
        const now = Date.now();
        if (now - ipcGuardLastWarn > 1000) { // rate-limit: a wedged channel can re-throw every read
            ipcGuardLastWarn = now;
            try { log.error({ err }, '[Isolate] dropped a malformed IPC frame on a plugin channel (contained — the affected isolate is recycled by the RPC timeout / liveness checks).'); } catch { /* */ }
        }
        return; // swallow ONLY the IPC framing error; the host stays up
    }
    // Not ours: reproduce Node's default fatal behavior so real bugs are never masked. If the app has its
    // OWN uncaughtException listener too, defer to it (it also runs) rather than exiting out from under it.
    if (process.listenerCount('uncaughtException') > 1) return;
    try { log.error(err); } catch { /* */ }
    require('./plugin-context').runAsHost(() => process.exit(1));
}
// SEND-SIDE twin of the guard above. `child.send()` can throw SYNCHRONOUSLY for two unrelated reasons:
// the channel is gone (the child died between our `connected` check and the write — ERR_IPC_CHANNEL_CLOSED
// / EPIPE / ERR_STREAM_DESTROYED), or the MESSAGE itself cannot be serialized — under 'advanced'
// serialization a body nested a few thousand levels deep overflows the structured-clone recursion
// (`RangeError: Maximum call stack size exceeded`) while `child.connected` stays true and the child is
// perfectly healthy. Mapping both to "plugin is not running" produced a 502 with a false detail for a
// 12 KB request that the CLIENT crafted; the right answer for that is a 400 and NOTHING happening to the
// isolate (no strike, no restart, no terminate). Pure and exported as a test seam like the classifier above.
type SendFailure = 'not-running' | 'unserializable';
function classifySendFailure(err: any, connected: boolean): SendFailure {
    if (!connected) return 'not-running';
    const code = err && err.code;
    if (code === 'ERR_IPC_CHANNEL_CLOSED' || code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return 'not-running';
    return 'unserializable'; // RangeError (depth), DataCloneError, ERR_INVALID_ARG_TYPE, ...
}
/** Thrown (rejected) by an RPC whose MESSAGE could not be handed to a live child. finalHandler maps it to 400. */
class PluginRequestUnserializableError extends Error {
    statusCode = 400;
    code = 'ERR_PLUGIN_REQUEST_UNSERIALIZABLE';
    constructor() { super('request body not serializable/too deep'); this.name = 'PluginRequestUnserializableError'; }
}
function retainIpcFrameGuard(): void {
    ipcGuardRefs++;
    if (!ipcGuardInstalled) { process.on('uncaughtException', onHostUncaughtException); ipcGuardInstalled = true; }
}
function releaseIpcFrameGuard(): void {
    if (ipcGuardRefs > 0) ipcGuardRefs--;
    if (ipcGuardRefs === 0 && ipcGuardInstalled) { process.removeListener('uncaughtException', onHostUncaughtException); ipcGuardInstalled = false; }
}

/**
 * Wait (bounded) until this slug has NO registered isolate AND no child we spawned is still alive.
 *
 * The only honest precondition for deleting a plugin's files: `isIsolated(slug) === false` alone says
 * the registry is clean, not that the process is gone. Returns false on timeout so the caller can
 * refuse rather than pull the directory out from under a process that is still dying.
 */
async function awaitIsolateStopped(slug: string, timeoutMs = 3000): Promise<boolean> {
    const key = isolateKey(slug);
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
        if (!isolates.has(key) && livePidsOf(key).length === 0) return true;
        if (Date.now() >= deadline) return false;
        await new Promise((r) => setTimeout(r, 25));
    }
}

/**
 * Multisite: wait (bounded) until no worker of `slug` runs on any site other than the main one — the
 * DELETE precondition for the code's directory, network-wide. True on a single site.
 */
async function awaitOtherSitesStopped(slug: string, timeoutMs = 3000): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const others = () => {
        const keys = new Set<string>([...listIsolateKeys(), ...livePids.keys()]);
        return Array.from(keys).filter((k) => { const p = splitIsolateKey(k); return p.slug === slug && p.siteId !== siteContext.PRIMARY_SITE_ID; });
    };
    for (;;) {
        const left = others().filter((k) => isolates.has(k) || livePidsOf(k).length > 0);
        if (!left.length) return true;
        if (Date.now() >= deadline) return false;
        await new Promise((r) => setTimeout(r, 25));
    }
}

/**
 * How long a child gets to report 'ready' before the LOAD is failed. 0 restores the old unbounded wait.
 *
 * Without it loadIsolatedPlugin has no upper bound at all: the Promise settles only on 'ready',
 * 'init-error', 'fatal', a spawn 'error' or an early 'exit', and plugin-worker.js sends none of those
 * for an init() that simply never returns — `while (true) {}`, an await on a promise nobody resolves, a
 * blocking connect to an unreachable host. Such a plugin left the load UNSETTLED FOREVER: the activate
 * request never answered, and at boot loadActivePlugins (which awaits each plugin in turn) never got
 * past it, so no later plugin loaded and "🔌 Loading plugins..." was the last line the operator saw.
 *
 * Routed through failLoad, so a hung init is an ORDINARY failed load — the child is killed, everything
 * it registered before hanging comes back out, and the slug is immediately reusable. Deliberately
 * generous: a legitimate init() may run schema migrations against a cold database. This is a DEADLINE
 * on startup, not a budget for the plugin's life — it is armed at spawn and cleared the moment the
 * child says anything that settles the load, so a slow-but-honest plugin pays nothing afterwards.
 *
 * `opts.readyTimeoutMs` overrides it for ONE load — how the test asserts the deadline without either
 * waiting a minute or shortening the deadline every healthy fixture in the file also depends on.
 */
const READY_TIMEOUT_MS = (() => {
    const raw = Number(process.env.WORDJS_PLUGIN_READY_TIMEOUT_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 60000;
})();

const SUPERVISOR = { backoff: [1000, 5000, 15000, 60000], maxRestarts: 5, windowMs: 5 * 60 * 1000 };

function getHealth(slug: string): IsolateHealth {
    let h = isolateHealth.get(slug);
    if (!h) { h = { state: 'stopped', pid: null, startedAt: 0, restarts: 0, lastExitCode: null, lastError: null, rssBytes: null, crashWindow: [] }; isolateHealth.set(slug, h); }
    return h;
}

// Bounded exponential-backoff restart of a crashed child; gives up as 'crash-looping' after maxRestarts
// within the window so a wedged plugin can't thrash the host forever.
function superviseRestart(key: string, entryFile: string) {
    const { siteId, slug } = splitIsolateKey(key);
    const h = getHealth(key);
    const now = Date.now();
    h.crashWindow = h.crashWindow.filter((t) => now - t < SUPERVISOR.windowMs);
    if (h.crashWindow.length >= SUPERVISOR.maxRestarts) {
        h.state = 'crash-looping';
        log.error({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] crash-looping: ${logSafe(h.crashWindow.length)} restarts within ${logSafe(SUPERVISOR.windowMs / 1000)}s — giving up. Fix the plugin and reload it manually.`);
        try {
            const { addAdminNotice } = require('./plugins');
            // The notice belongs to the site the worker ran for (its own administrators).
            if (typeof addAdminNotice === 'function') siteContext.runWithSite(siteId, () => addAdminNotice(`Plugin "${slug}" keeps crashing and was stopped. Last error: ${h.lastError || 'unknown'}.`, 'error'));
        } catch { /* notice is best-effort */ }
        return;
    }
    const delay = SUPERVISOR.backoff[Math.min(h.crashWindow.length, SUPERVISOR.backoff.length - 1)];
    h.state = 'restarting';
    log.warn({ slug: logSafe(slug), delay: logSafe(delay), maxRestarts: logSafe(SUPERVISOR.maxRestarts) }, `[Isolate ${logSafe(slug)}] scheduling auto-restart in ${logSafe(delay)}ms (attempt ${logSafe(h.crashWindow.length + 1)}/${logSafe(SUPERVISOR.maxRestarts)}).`);
    const t = setTimeout(() => siteContext.runWithSite(siteId, async () => {
        restartTimers.delete(key);
        if (isolates.has(key)) return; // already back up (e.g. a manual reload beat us to it)
        h.crashWindow.push(Date.now());
        h.restarts++;
        try {
            // Restarted as the site it ran for: the restart re-registers that site's hooks and routes.
            await loadIsolatedPlugin(slug, entryFile, { supervised: true });
            // The restarted child re-registers its routes at the END of the app stack — after the
            // notFound/errorHandler layers boot appended — so without this they'd all 404 (same reason
            // reloadIsolatedPlugin calls it). Restore the ordering so recovered routes actually serve.
            try { require('./plugins').fixMiddlewareOrder(); } catch { /* best-effort */ }
        }
        catch (e: any) {
            // A SANDBOX REFUSAL is not another crash: loadIsolatedPlugin has recorded it as 'refused', and
            // retrying cannot succeed while the server's sandbox refuses - it would only overwrite that
            // diagnosis with 'crashed', then 'crash-looping'. Stop here and tell the administrator why.
            if (require('./sandbox-refusal').findSandboxUnavailable(e)) {
                try {
                    const { addAdminNotice } = require('./plugins');
                    if (typeof addAdminNotice === 'function') addAdminNotice(`Plugin "${slug}" stopped and the plugin sandbox refused to restart it: ${e.message}`, 'error');
                } catch { /* notice is best-effort */ }
                return;
            }
            h.state = 'crashed'; h.lastError = e && e.message; superviseRestart(key, entryFile);
        }
    }), delay);
    if (t.unref) t.unref();
    restartTimers.set(key, t);
}

/** The live health of the current site's worker of `slug` (null when it never ran here). */
function getIsolateStatus(slug: string) {
    return statusOf(isolateKey(slug));
}
function statusOf(key: string) {
    const h = isolateHealth.get(key);
    if (!h) return isolates.has(key) ? { state: 'running' } : null;
    return {
        state: h.state, pid: h.pid, startedAt: h.startedAt, uptimeMs: h.startedAt ? Date.now() - h.startedAt : 0, restarts: h.restarts, lastExitCode: h.lastExitCode, lastError: h.lastError, rssBytes: h.rssBytes,
        ...(h.state === 'refused' && h.sandbox ? { sandbox: h.sandbox } : {}),
    };
}

/**
 * Record a sandbox refusal of a launch in the plugin's health, whoever asked for the launch.
 *
 * WHY HERE. An activation answers the refusal itself (409 sandbox_unavailable). Every OTHER caller of
 * loadIsolatedPlugin - the boot-time reload of active_plugins, the supervisor's restart, a cross-node
 * activation - only logs it, and the plugin stays listed as active with no runtime. On a host whose
 * sandbox is down that is every active plugin after a restart, shown as "Active" with no reason
 * anywhere but the server log. Recording it on the health record is what puts it in GET /plugins
 * (`runtime.state: 'refused'`, `runtime.lastError`, `runtime.sandbox`) where the admin screen can say why.
 * The details are the refusal's own, already path-free (core/sandbox-refusal.ts).
 */
function recordLaunchRefusal(key: string, err: unknown): void {
    const refusal = require('./sandbox-refusal').findSandboxUnavailable(err);
    if (!refusal) return;
    const h = getHealth(key);
    h.state = 'refused';
    h.pid = null;
    h.lastError = refusal.message;
    h.sandbox = refusal.sandbox;
}
/** Every isolate this process ever ran, network-wide, by isolate key (`<slug>` / `s<id>:<slug>`). */
function getAllIsolateStatuses() {
    const out: Record<string, any> = {};
    for (const key of isolateHealth.keys()) out[key] = statusOf(key);
    return out;
}

/**
 * Snapshot of every slug this module is currently MANAGING — the supported way to ask "what is loaded?".
 *
 * THREE sources, because each alone under-reports:
 *  - `isolates` — slugs with a live, registered child.
 *  - `restartTimers` — slugs whose child CRASHED and already has a supervised restart armed. Those are
 *    absent from `isolates` (the exit handler deleted the entry), yet the timer will re-fork the SAME
 *    entry file, so a caller that swept only the registry would watch an isolate it just retired come
 *    back to life a second later. unloadIsolatedPlugin cancels the timer, so including them is the fix.
 *  - `loading` — slugs whose load is IN FLIGHT. `isolates.set` is the last line of the load executor, and
 *    superviseRestart deletes its restartTimers entry BEFORE calling loadIsolatedPlugin, so a crashed
 *    slug being restarted is in neither of the two maps above for the whole span of its restart. An
 *    enumeration taken in that window under-reported, and a theme sweep driven by it skipped the very
 *    child it exists to retire — reintroducing the leak listIsolates() was added to close.
 *
 * A slug reported from `loading` alone is NOT yet unloadable: unloadIsolatedPlugin only knows how to stop
 * a REGISTERED child. Callers that intend to retire what they enumerate must awaitIsolateSettled(slug)
 * first (see the theme sweep in core/theme-engine.ts) — waiting the load out and then unloading is both
 * leak-free and free of the mid-registration kill that yanking a half-loaded child would cause.
 *
 * `getAllIsolateStatuses()` is NOT a substitute: it is keyed on `isolateHealth`, which keeps an entry for
 * every slug ever loaded (including long-'stopped' ones) — that is a status history, not the live set.
 *
 * This exists because these registries are module-private on purpose: theme-engine must retire every stale
 * `theme:` isolate before loading the incoming theme's child, and it must not reach into our internals.
 */
function listIsolates(): string[] {
    // The CURRENT site's isolates, by plugin slug (multisite: another site's workers are not listed).
    const prefix = siteContext.siteKeyPrefix(siteContext.currentSiteId());
    const out: string[] = [];
    for (const key of listIsolateKeys()) {
        if (prefix) { if (key.startsWith(prefix)) out.push(key.slice(prefix.length)); }
        else if (!/^s[1-9][0-9]{0,8}:/.test(key)) out.push(key);
    }
    return out;
}

/** Every managed isolate of the network, by isolate key (see listIsolates for the three sources). */
function listIsolateKeys(): string[] {
    const keys = new Set<string>(isolates.keys());
    for (const key of restartTimers.keys()) keys.add(key);
    for (const key of loading.keys()) keys.add(key);
    return Array.from(keys);
}

/**
 * The caller as a plugin route handler sees it (`req.user` inside the isolate), rebuilt per request so a
 * revoked grant or a changed role denies the very next request.
 *
 * `pluginCapabilities` is the caller's capabilities that belong to THIS plugin — those in its own
 * namespace (`conference_manager_*` for conference-manager), from a core or custom role or from a role
 * this plugin itself declared (core/roles.ts pluginCapabilitiesFor). Never a core capability, never
 * another plugin's, so a plugin can gate its routes on its own roles without learning anything else
 * about the account. An administrator receives every capability the plugin's own roles confer.
 *
 * `accountCapabilities` is the per-account grants an administrator gave this account that THIS plugin
 * declared (core/account-capabilities.ts) — explicit grants only, never implied by a role (administrators
 * included), never another plugin's, never derived from the account's email.
 */
function projectRouteUser(user: any, slug: string): any {
    if (!user) return null;
    const projected: any = {
        id: user.id, role: user.role,
        pluginCapabilities: pluginCapabilitiesOf(user, slug),
        accountCapabilities: require('./account-capabilities').accountCapabilitiesFor(user, slug),
    };
    // DEPRECATED — the field an outdated mail plugin still reads (core/legacy-account-flags.ts).
    Object.assign(projected, require('./legacy-account-flags').legacyProjectionFields(slug, projected.accountCapabilities));
    // The account's IDENTIFYING fields (email, login) are personal data: the same grant that lets a
    // plugin look accounts up through the users bridge (users:read) is required to see them here. Without
    // it a route still gets everything a gate needs (id, role, its own capabilities and account grants).
    if (routeUserPiiGranted(slug)) {
        projected.userEmail = user.userEmail;
        projected.userLogin = user.userLogin;
    }
    return projected;
}

/** Whether plugin `slug` holds users:read on the current site (fails closed). */
function routeUserPiiGranted(slug: string): boolean {
    try { return require('./plugin-permissions').isGranted(slug, 'users', 'read') === true; }
    catch { return false; }
}

/**
 * `user`'s capabilities that belong to plugin `slug` (core/roles.ts pluginCapabilitiesFor) — what the
 * plugin is told on BOTH wires that describe an account to it: a route's req.user (projectRouteUser) and
 * the users bridge (core/plugin-api.ts), so a plugin can tell which accounts its screens are open to.
 * Nested namespaces are decided against the INSTALLED plugins (as registration and the roles API decide
 * them), not only the running ones: plugin `conference` must not be told about `conference_manager_access`
 * while conference-manager is installed but deactivated. Fails closed ([]).
 */
function pluginCapabilitiesOf(user: any, slug: string): string[] {
    if (!user) return [];
    try {
        const installed: string[] = require('./plugins').listInstalledPluginIdsCached();
        const others = Array.from(new Set([...installed, ...listIsolates().filter((s) => !s.startsWith('theme:'))]));
        return require('./roles').pluginCapabilitiesFor(user, slug, others);
    } catch (e: any) {
        log.warn({ slug: logSafe(slug), err: e }, `[Isolate ${logSafe(slug)}] could not resolve an account's plugin capabilities`);
        return [];
    }
}

/**
 * Wait (bounded) until NO load for this slug is in flight — the companion to listIsolates() for anyone
 * who intends to RETIRE what it enumerates.
 *
 * A slug can be reported purely because a load is running (see `loading`), and such a slug cannot be
 * unloaded: unloadIsolatedPlugin stops a registered child, and this one is not registered yet. Two wrong
 * answers were available and both reintroduce the bug — skip it (the child registers a moment later and
 * survives the sweep, which is the leak) or kill it mid-load (the child is SIGKILLed while its
 * registrations are still arriving over IPC, and anything that lands after the teardown stays wired to a
 * dead process forever, because the exit handler skips teardown once the registry entry is gone).
 *
 * So: wait for the load to settle, THEN unload it normally. The loop re-checks rather than awaiting once,
 * because a load that settles may be immediately followed by another for the same slug. Returns false on
 * timeout so the caller can act (and say so) instead of blocking a theme switch forever.
 *
 * Both racers are always cleaned up: the timer is cleared on every iteration whether it won or lost — an
 * uncleared Promise.race timer is precisely what once kept a test subprocess alive past its IPC teardown.
 */
async function awaitIsolateSettled(slug: string, timeoutMs = 30000): Promise<boolean> {
    return awaitKeySettled(isolateKey(slug), timeoutMs);
}
async function awaitKeySettled(key: string, timeoutMs = 30000): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
        const rec = loading.get(key);
        if (!rec) return true;
        const left = deadline - Date.now();
        if (left <= 0) return false;
        let timer: any = null;
        const expiry = new Promise<'timeout'>((r) => {
            timer = setTimeout(() => r('timeout'), Math.min(left, 250));
            if (timer.unref) timer.unref();
        });
        // A rejected load is still a SETTLED load — its failure belongs to whoever asked for it.
        await Promise.race([rec.promise.then(() => 'settled', () => 'settled'), expiry]);
        if (timer) clearTimeout(timer);
    }
}

// (The former host-side memory watchdog is gone: with child_process each untrusted plugin runs in its
// OWN OS process, so off-heap growth is the CHILD's rss — bounded per-child in loadIsolatedPlugin —
// not the host's. A worker_thread shared the host rss and could OOM-crash it; a child cannot.)

// --- KERNEL-ENFORCED memory cap (RLIMIT_AS via prlimit) -------------------------------------------
// We prefer a KERNEL cap on the child's address space over a pure userspace poll: it holds even if the
// host event loop is wedged, and it bounds
// off-heap (Buffer/ArrayBuffer) growth the V8 heap flag can't. util-linux `prlimit --as=N -- node …` sets
// the limits on itself and execs the command, with no shell: argv only, and the binary is taken from a
// fixed list of system paths, never from PATH. That exec preserves the fork-style IPC channel — the
// inherited NODE_CHANNEL_FD + its fd survive it, so the exec'd node attaches IPC exactly as a forked
// child would. Without prlimit (macOS, a minimal image) there is no kernel rlimit cap. V8's pointer-
// compression cage reserves a large VIRTUAL range (~4 GB) that RLIMIT_AS counts, so the cap must be
// GENEROUS — it is a coarse virtual *backstop* (bounds pathological allocation; kernel-enforced even if
// the host loop is wedged), NOT a tight RSS cap. The precise
// resident cap stays the /proc poll below. We use a GENEROUS fixed ceiling (virtual space is cheap to
// reserve) validated by a probe that boots node with the REAL execArgv (so the cap reflects the actual
// child's footprint — cage + ts-node — not a bare `node` that under-counts it and false-kills loads).
// Result (cached Promise): null = unavailable (→ plain fork + /proc poll), number = RLIMIT_AS in KiB.
let osCapProbe: Promise<number | null> | undefined;
// util-linux prlimit, from the system directories only: never resolved through PATH or the environment.
const PRLIMIT_CANDIDATES = ['/usr/bin/prlimit', '/bin/prlimit', '/usr/sbin/prlimit', '/sbin/prlimit'];
let prlimitBin: string | null | undefined;
function prlimitPath(): string | null {
    if (prlimitBin !== undefined) return prlimitBin;
    prlimitBin = null;
    for (const p of PRLIMIT_CANDIDATES) {
        try { if (fs.statSync(p).isFile()) { fs.accessSync(p, fs.constants.X_OK); prlimitBin = p; break; } } catch { /* next */ }
    }
    return prlimitBin;
}
// Whether RLIMIT_NOFILE is applied with the address-space cap (a host whose hard limit is below FD_CAP
// refuses to raise it, and then only the address-space cap is set).
let osCapNofile = false;
/** prlimit's arguments for an address-space cap of `kb` KiB (and the fd cap when `nofile`), then `--`. */
function rlimitArgs(kb: number, nofile: boolean): string[] {
    return [`--as=${kb * 1024}`, ...(nofile ? [`--nofile=${FD_CAP}`] : []), '--'];
}
function probeOsMemoryCap(): Promise<number | null> {
    if (osCapProbe) return osCapProbe;
    osCapProbe = (async () => {
        if (process.platform === 'win32') return null; // no POSIX RLIMIT_AS
        if (process.platform === 'darwin') {
            // Darwin accepts an address-space limit but aliases RLIMIT_AS to an unenforced RLIMIT_RSS. A successful
            // shell command is therefore not evidence of a cap. Measure the bite first and never print
            // "kernel memory cap active" unless the impossible-limit control proves enforcement.
            let enforcement = 'unknown';
            try { enforcement = await require('./sandbox-macos').probeMacosMemoryCapEnforcement(); } catch { /* no claim */ }
            if (enforcement !== 'enforced') {
                log.warn({ enforcement: logSafe(enforcement) }, `[Sandbox] preventive RLIMIT memory cap is ${logSafe(enforcement)} on macOS; using the 256 MB V8 heap ceiling plus the host RSS watchdog without claiming a kernel resident cap.`);
                return null;
            }
        }
        // RLIMIT_AS can only be a LOOSE virtual backstop, not a box-tight cap: V8 reserves a ~4 GB
        // pointer-compression cage, and the legit child footprint (in dev, ts-node's compiler + the full
        // core .ts compile) needs many GB of virtual space — a tighter ceiling crashes real plugin loads
        // (verified: a 6 GB cap killed ts-node children mid-load). So this bounds only PATHOLOGICAL
        // allocation; the PRECISE resident cap is the /proc RSS poll below (768 MB, 250 ms), and the
// decisive PREVENTIVE resident cap for small-RAM boxes + Windows is a kernel cgroup MemoryMax /
// Job Object. Operators on a compiled (non-ts-node) prod build with
        // ample RAM headroom may tighten it via sandbox.addressSpaceCapMb.
        let capMb = 16384;
        try { const s = require('../config/app').sandbox; if (s && s.addressSpaceCapMb) capMb = Math.max(6144, s.addressSpaceCapMb); } catch { /* default */ }
        const candidatesMb = [capMb, Math.round(capMb * 1.5), capMb * 2]; // escalate if the floor won't boot here
        // Probe with the SAME execArgv the real child uses (ts-node in dev) so the validated cap reflects
        // the real startup footprint (cage + ts-node compiler), not a bare `node` that under-counts it.
        const execArgv = __filename.endsWith('.ts') ? ['-r', TS_NODE_REGISTER] : [];
        // The probe child boots node UNDER the candidate RLIMIT_AS through the SAME prlimit launcher the real
        // load uses, and sends ONE IPC message. We accept a cap only if node both starts AND its IPC
        // channel survives prlimit's exec (process.send works) — this self-validates the kernel cap +
        // IPC-preservation on the ACTUAL host, so the path needs no per-platform assumptions and falls
        // back cleanly to plain fork wherever it doesn't hold.
        // Exit only AFTER the IPC write flushes (send callback) — exiting synchronously after send would
        // drop the message and falsely fail the probe even where the cap works. Backstop self-exit so a
        // stuck candidate fails fast rather than waiting out the outer spawn timeout.
        const probeSrc = 'if(!process.send){process.exit(3)}process.send("ok",function(){process.exit(0)});setTimeout(function(){process.exit(4)},8000)';
        const prlimit = prlimitPath();
        if (!prlimit) {
            log.info('[Sandbox] kernel rlimit cap unavailable here (no util-linux prlimit); relying on /proc RSS poll + process separation.');
            return null;
        }
        const bootsUnder = (kb: number, nofile: boolean) => new Promise<boolean>((res) => {
            let c: any, got = false, done = false;
            const finish = (v: boolean) => { if (!done) { done = true; try { if (c) c.kill(); } catch { /* */ } res(v); } };
            try {
                // The same launcher the real load uses: prlimit <limits> -- node …execArgv -e src.
                c = spawn(prlimit, [...rlimitArgs(kb, nofile), process.execPath, ...execArgv, '-e', probeSrc],
                    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', timeout: 20000 });
            } catch { return res(false); }
            c.on('message', (m: any) => { if (m === 'ok') got = true; });
            c.on('error', () => finish(false));
            c.on('exit', (code: number) => finish(got && code === 0));
        });
        for (const mb of candidatesMb) {
            const kb = mb * 1024; // the cap is kept in KiB; prlimit takes bytes
            for (const nofile of [true, false]) {
                if (await bootsUnder(kb, nofile)) {
                    osCapNofile = nofile;
                    log.info({ mb: logSafe(mb) }, `[Sandbox] kernel memory cap active: RLIMIT_AS ${logSafe(mb)} MB per isolated child${nofile ? `, RLIMIT_NOFILE ${FD_CAP}` : ''}.`);
                    return kb;
                }
            }
        }
        log.info('[Sandbox] kernel rlimit cap unavailable here; relying on /proc RSS poll + process separation.');
        return null;
    })();
    return osCapProbe;
}

// --- PREVENTIVE kernel RSS cap via cgroup v2 (systemd-run --user --scope -p MemoryMax) -----------
// rlimit can only bound VIRTUAL space (and V8's ~4 GB pointer-compression cage forces it loose — it
// can't be set near a real working set), and the /proc RSS poll is REACTIVE (a fast off-heap loop can
// spike the box within a poll window). A cgroup v2 `memory.max` is the only PREVENTIVE resident cap:
// the kernel OOM-kills ONLY the offending child the instant its RESIDENT set exceeds budget, blast
// radius contained to the child. `systemd-run --user --scope` applies it with NO root (man page: with
// --scope the command runs as a DIRECT CHILD of systemd-run, inheriting the caller's fds + env, so the
// IPC fd survives — confirmed by the probe's round-trip). Where systemd-run/user-cgroups aren't
// available (Windows, macOS, non-systemd / no user manager, e.g. CI) this stays OFF and we fall back to
// the fork + RLIMIT_AS + cross-platform RSS poll path — zero regression.
let cgroupSeq = 0;
let cgroupProbe: Promise<boolean> | undefined;
// Resident-memory budget for an isolated plugin child — the cgroup memory.max AND the /proc-poll ceiling
// AND the Windows Job-Object cap, kept as ONE source of truth (they must agree). 768 MB fits a compiled
// prod worker with headroom; a ts-node dev/test worker overshoots it (why the cgroup mem cap is opt-in).
const RSS_BUDGET_BYTES = 768 * 1024 * 1024;
// Anti-exhaustion caps so a plugin can't drain host kernel tables: FD_CAP bounds per-plugin file
// descriptors via RLIMIT_NOFILE on the rlimit launch path (per-PROCESS, safe to default — RLIMIT_NPROC is
// deliberately NOT used because it is per-UID and would count the host's own processes); PIDS_MAX bounds
// tasks/threads via cgroup TasksMax on the systemd-scope path (per-CGROUP, so it caps a fork/thread-bomb
// to the plugin without touching the host). Both are generous — no legitimate plugin approaches them.
const FD_CAP = 4096;
const PIDS_MAX = 512;

// --- REACTIVE per-plugin CPU watchdog (default-ON wherever no PREVENTIVE CPU cap is actually installed) -
// BOTH PREVENTIVE CPU CAPS ARE OPT-IN, AND OFF BY DEFAULT ON EVERY PLATFORM. There are exactly two of
// them and ONE config knob (sandbox.cpuQuotaPercent, default 0) drives both:
//   · Linux, cgroup mode — `CPUQuota=` inside the systemd scope. cgroupResourceProps() pushes it ONLY
//     when the percent is > 0, so cgroup mode with the knob at 0 is a scope with a memory cap and no CPU
//     cap at all.
//   · Windows, AppContainer relay — JOBOBJECT_CPU_RATE_CONTROL_INFORMATION on the contained child's Job
//     Object, installed by the relay only `if (cpu > 0 && cpu < 100)` (core/sandbox-windows.ts,
//     buildRelayScript) from that SAME knob. The non-AppContainer Windows launch has NO CPU cap on any
//     setting: assignProcessToJobObject below sets ProcessMemoryLimit and nothing else (buildJobCapScript),
//     and sandbox-windows' richer applyWindowsJobCaps — which does carry a CPU rate cap — is not wired
//     into this launch path.
// So a stock install has no preventive CPU bound ANYWHERE, Windows included. That is the resource residual
// written down in documentation/security.md §4 ("by default a plugin can still burn CPU"), and this closes
// it: the SAME host-side poll that already reads the child's rss also reads its CUMULATIVE CPU time, and a
// child that holds >= CPU_BURN_RATIO of ONE core for sandbox.cpuBurstSeconds without a single quiet tick
// is SIGKILLed down the same path as an rss overage. It runs on plain Linux (/proc/<pid>/stat), macOS
// (`ps -o cputime=`) and Windows (`tasklist /V`), and stands down only where preventiveCpuCapActive()
// says the kernel is already holding a ceiling for that particular child.
//
// WHY A SUSTAINED WINDOW AND NOT AN INSTANT THRESHOLD. Legitimate plugin work IS bursty — an import, a
// thumbnail batch, a sitemap rebuild each peg a core for seconds. A one-tick trigger would kill honest
// plugins, so the default is a FULL MINUTE of unbroken saturation and one tick below the ratio resets it.
// That makes this a DoS backstop, not a scheduler.
//
// WHAT IT IS NOT. It is REACTIVE: a burn is bounded, never prevented, and a plugin that alternates 59 s of
// burn with one idle tick is out of scope BY DESIGN (the alternative is killing honest bursty work). An
// operator who wants a real ceiling sets cpuQuotaPercent — which now buys a kernel cap on Linux cgroup
// mode AND on the Windows AppContainer path, and buys nothing anywhere else.
const CPU_BURN_RATIO = 0.95;            // >= 95% of ONE core makes a tick count as "burning"
const CPU_BURST_SECONDS_DEFAULT = 60;   // sandbox.cpuBurstSeconds default; 0 disables the watchdog
// WINDOWS ONLY: the shortest interval that may separate two readings fed to the watchdog.
//
// `tasklist`'s CPU Time column is H:MM:SS — ONE SECOND of resolution — so Δcpu across a short tick is
// quantised and the ratio is not. Measured on the development host (a node child spinning on
// Math.sqrt in a `while (true)`, sampled once a second for 35 s): at 1 s spacing the ratios read
// 1.06/0.99/1.01/… with a bare 0.000 in the middle of an unbroken burn, and at 10 s spacing one of the
// three ratios read 0.900. Either would drop below CPU_BURN_RATIO inside a real burn and RESET the
// window, giving a watchdog that can never fire. At 30 s the same burn read 0.968, and the arithmetic
// agrees: the worst case is (Δwall − 1 s)/Δwall = 0.967 > 0.95. So Windows samples are spaced at least
// this far apart, which costs detection latency (a 60 s window needs three 30 s samples ⇒ a kill at
// ~90 s) and raises the EFFECTIVE Windows threshold from 95% to ~96.7% of a core. Both are the correct
// side to err on for a watchdog whose false positive kills a working plugin.
const WIN_CPU_SAMPLE_MIN_MS = 30_000;
// Latch for the one residual combination (cgroup mode with no CPUQuota) — warned ONCE per host process,
// never per tick. See where it is set, at the launch that discovers it.
let cgroupNoCpuQuotaWarned = false;
// Its counterpart on the other side of that fork: the first launch that CONFIRMS a CPU bound retires
// the persistent admin notice a previous boot may have raised. Latched for the same reason the warning
// is — platform, cgroup delegation and sandbox.cpuQuotaPercent are host-level facts, identical for
// every child in this process, so one launch answers for all of them.
let cgroupCpuBoundConfirmed = false;
// The bound the LAST isolated launch actually got, latched for GET /health/details (`sandbox.cpu`).
// null until a plugin has launched — getSandboxCpuBound() answers from the knobs until then.
let sandboxCpuBound: 'unbounded' | 'preventive' | 'reactive' | null = null;
// One id per CONDITION (see core/admin-notices): re-raised on every boot, one row on /admin/notices.
const CGROUP_CPU_NOTICE_ID = 'sandbox.cgroup-no-cpu-quota';

// One observation. `at` is the wall clock (ms) at which the tick that produced it ENDED; `ratio` is
// Δcpu/Δwall across that tick (1 = one core saturated, >1 is possible for a multi-threaded child).
type CpuSample = { at: number; ratio: number };

/**
 * THE DECISION — kept PURE so the property that matters can be pinned without burning a core for a
 * minute in CI (see backend/src/tests/plugin-isolate-cpu-watchdog.test.ts).
 *
 * True only when the NEWEST sample and every consecutive sample before it sit at or above
 * `thresholdRatio`, AND that unbroken run already spans at least `windowMs`. A single sample under the
 * ratio anywhere inside the run resets it — that is exactly what lets bursty-but-honest work survive.
 *
 * The span is measured from the OLDEST over-threshold sample's timestamp, which UNDER-counts the burn by
 * the one tick that sample itself covers. Deliberate: a false positive kills a working plugin, so the
 * watchdog must err towards firing LATE, and one poll tick against a 60 s window is noise.
 */
function isSustainedCpuBurn(samples: CpuSample[], thresholdRatio: number, windowMs: number): boolean {
    if (!Array.isArray(samples) || samples.length === 0) return false;
    // windowMs <= 0 is the DISABLED spelling (sandbox.cpuBurstSeconds = 0). Return false rather than
    // letting "no window" degrade into "any burn qualifies", which would kill on the first busy tick.
    if (!(windowMs > 0) || !(thresholdRatio > 0)) return false;
    const newest = samples[samples.length - 1];
    if (!newest || !(newest.ratio >= thresholdRatio)) return false;
    let i = samples.length - 1;
    while (i > 0 && samples[i - 1] && samples[i - 1].ratio >= thresholdRatio) i--;
    return (newest.at - samples[i].at) >= windowMs;
}

/**
 * `ps -o cputime=` output -> seconds. The format is [[dd-]hh:]mm:ss[.frac] (macOS prints mm:ss.ss).
 * Returns -1 for anything it does not fully understand, so an unparsed tick is SKIPPED: a fake 0 would
 * read as "the counter went backwards" and silently reset the window a real burn had already filled.
 */
function parsePsCpuTime(raw: string): number {
    const s = String(raw || '').trim();
    if (!s) return -1;
    let days = 0;
    let rest = s;
    const dash = s.indexOf('-');
    if (dash > 0) {
        if (!/^\d+$/.test(s.slice(0, dash))) return -1;
        days = Number(s.slice(0, dash));
        rest = s.slice(dash + 1);
    }
    const parts = rest.split(':');
    if (parts.length < 2 || parts.length > 3) return -1;
    let secs = 0;
    for (const p of parts) {
        if (!/^\d+(\.\d+)?$/.test(p)) return -1;
        secs = secs * 60 + Number(p);
    }
    return days * 86400 + secs;
}

/**
 * The CPU Time COLUMN of `tasklist /V /FO CSV` -> seconds, with the SAME -1 contract as parsePsCpuTime
 * (an unparsed tick is SKIPPED, never faked to 0 — a fake 0 reads as "the counter went backwards" and
 * silently resets a window a real burn had already filled).
 *
 * The column is H:MM:SS with UNBOUNDED hours: a child that has burned 26 hours prints "26:00:01", not
 * "2:00:01" and not a day field. That is a strict subset of what parsePsCpuTime already accepts, so the
 * arithmetic is reused rather than written a second time. The SHAPE is checked first because this column
 * is not always a time: tasklist prints localized text for a process it cannot query ("N/D" on the
 * Spanish host this was measured on, "N/A" on an English one), and those must land on -1, never on a
 * number. Everything else about the row is read by COLUMN POSITION for the same reason — see the poll.
 */
function parseTasklistCpuTime(raw: string): number {
    const s = String(raw || '').trim().replace(/^"|"$/g, '').trim();
    if (!/^\d{1,6}:\d{2}:\d{2}$/.test(s)) return -1;
    return parsePsCpuTime(s);
}

// USER_HZ for /proc/<pid>/stat's utime+stime, read ONCE from the host. It is a build-time constant of the
// C library, not a guaranteed 100: the 100 fallback is right on every mainstream Linux, but hard-coding it
// on a host built with a different USER_HZ would mis-scale every CPU reading — and a watchdog that
// mis-scales its input either never fires or kills honest plugins.
let clkTck = 0;
function clockTicksPerSecond(): number {
    if (clkTck > 0) return clkTck;
    clkTck = 100;
    try {
        const r = require('child_process').spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 5000 });
        const n = (r && r.status === 0) ? parseInt(String(r.stdout).trim(), 10) : NaN;
        if (Number.isFinite(n) && n > 0) clkTck = n;
    } catch { /* the 100 fallback stands */ }
    return clkTck;
}

/**
 * A /proc/<pid>/stat LINE -> cumulative CPU in clock ticks (utime + stime), or -1 when unreadable.
 *
 * PURE and exported for its test because this is the single likeliest place for the watchdog to be
 * quietly wrong, and it is unreachable on the Windows and macOS boxes this repo is developed on: field 2
 * (`comm`) is the process NAME IN PARENTHESES and may itself contain spaces and parens (Node children are
 * commonly '(node)', but a plugin can rename itself), so the fields must be counted from the LAST ')'.
 * Splitting the whole line on spaces is the classic way to read the wrong two numbers here — and an
 * off-by-one would read a flags/fault counter as CPU time, giving a watchdog that never fires or one that
 * kills honest plugins, with nothing on the health surface to say which.
 */
function parseProcStatCpuTicks(raw: string): number {
    const line = String(raw || '');
    const close = line.lastIndexOf(')');
    if (close < 0) return -1;
    const f = line.slice(close + 2).split(' '); // f[0] is field 3 (state) => field N is f[N - 3]
    const utime = parseInt(f[11], 10); // field 14
    const stime = parseInt(f[12], 10); // field 15
    if (!Number.isFinite(utime) || !Number.isFinite(stime) || utime < 0 || stime < 0) return -1;
    return utime + stime;
}

/** Cumulative CPU seconds of `pid` from /proc/<pid>/stat, or -1 when the file or the line is unreadable. */
function procCpuSeconds(pid: number): number {
    let ticks: number;
    try { ticks = parseProcStatCpuTicks(String(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))); } catch { return -1; }
    return ticks < 0 ? -1 : ticks / clockTicksPerSecond();
}

/**
 * The configured burn window in ms; 0 = watchdog disabled. FAIL-CLOSED: if config cannot be read at all
 * the DEFAULT window applies (watchdog stays ON), because "config unavailable" must never quietly become
 * "this child has no CPU bound" — the same reasoning that makes requireHardening default to true.
 */
function cpuBurstWindowMs(): number {
    let secs: number = CPU_BURST_SECONDS_DEFAULT;
    try {
        const s = require('../config/app').sandbox;
        const v = Number(s && s.cpuBurstSeconds);
        if (Number.isFinite(v) && v >= 0) secs = v;
    } catch { /* config unavailable => default window, watchdog ON */ }
    return secs > 0 ? Math.floor(secs * 1000) : 0;
}

/**
 * sandbox.cpuQuotaPercent as a number, 0 when it is unset or config cannot be read. FAIL-CLOSED in the
 * same direction as cpuBurstWindowMs: "config unavailable" must resolve to NO preventive cap assumed,
 * because assuming one is what turns the reactive watchdog off.
 */
function configuredCpuQuotaPercent(): number {
    try {
        const s = require('../config/app').sandbox;
        const v = Number(s && s.cpuQuotaPercent);
        return Number.isFinite(v) && v > 0 ? v : 0;
    } catch { return 0; }
}

/**
 * IS A PREVENTIVE CPU CAP ACTUALLY INSTALLED FOR A CHILD LAUNCHED LIKE THIS? — the ONE predicate that
 * stands the reactive watchdog down, kept PURE so its truth table can be pinned on every host (the
 * combinations that matter cannot all exist on any single machine).
 *
 * It answers "was a cap APPLIED", not "was one requested", and every input is a fact the launch already
 * knows:
 *   · platform      — process.platform at the launch site.
 *   · appContainer  — `!!acLaunch`: this child came from the Windows AppContainer relay, the only Windows
 *                     path that installs JOBOBJECT_CPU_RATE_CONTROL_INFORMATION (sandbox-windows.ts,
 *                     buildRelayScript). The plain-fork Windows path gets assignProcessToJobObject, which
 *                     sets ProcessMemoryLimit and NO CPU rate — so a Windows child that never went
 *                     through the relay has no CPU cap on any setting.
 *   · cgroupOk      — probeCgroupCap() succeeded, i.e. this child really runs inside a systemd --user
 *                     scope built from cgroupResourceProps(), which carries CPUQuota exactly when the
 *                     quota is > 0.
 *   · quotaPercent  — sandbox.cpuQuotaPercent, the single knob behind BOTH caps. 0 (the default) means
 *                     neither cap exists, whatever the platform.
 *
 * The `< 100` on Windows is not a style choice: the relay's Job Object code is literally
 * `if (cpu > 0 && cpu < 100)`, so a host configured at 100 (or above) gets NO rate control installed at
 * all and must keep the reactive watchdog. Linux has no such bound — CPUQuota=200% is a legal two-core
 * ceiling — so the same number means different things on the two platforms and this is where that lives.
 */
function preventiveCpuCapActive(launch: { platform: string; appContainer: boolean; cgroupOk: boolean; quotaPercent: number }): boolean {
    const quota = Number(launch && launch.quotaPercent);
    if (!Number.isFinite(quota) || quota <= 0) return false;      // the knob is the ONLY source of either cap
    if (launch.platform === 'win32') return !!launch.appContainer && quota < 100;
    if (launch.platform === 'linux') return !!launch.cgroupOk;    // CPUQuota rides in the scope, or nowhere
    return false;                                                 // macOS has no preventive CPU cap at all
}

/**
 * THE CPU BOUND ON THIS HOST, IN ONE WORD — what GET /health/details reports as `sandbox.cpu`.
 *
 *   · 'preventive' — a kernel ceiling is installed for the child (cgroup CPUQuota, or the Windows
 *                    Job Object rate cap). A burn cannot happen.
 *   · 'reactive'   — no ceiling, but the host-side poll samples the child's CPU time and SIGKILLs a
 *                    sustained burn. A burn is bounded, not prevented.
 *   · 'unbounded'  — neither. An isolated plugin can peg a core for as long as it likes.
 *
 * After the first launch this is the OUTCOME that launch got, not a rule re-derived from config —
 * the same discipline SystemHealth.sandboxStatusFor() exists to enforce for the confinement layer.
 *
 * BEFORE any launch there is no outcome to report (cgroupOk needs the probe), so it answers from the
 * knobs — and answers CONSERVATIVELY. The reactive watchdog is default-on and covers every path that
 * has no preventive cap, so 'reactive' is what a launch would produce, EXCEPT in the one combination
 * this file already warns about: Linux cgroup mode with no quota, where the watchdog cannot run at all
 * because child.pid is systemd-run. Claiming a bound we might not have is the failure mode; that
 * combination therefore reads 'unbounded' until a launch says otherwise.
 */
function getSandboxCpuBound(): 'unbounded' | 'preventive' | 'reactive' {
    if (sandboxCpuBound) return sandboxCpuBound;
    if (cpuBurstWindowMs() <= 0) return 'unbounded'; // the watchdog is switched off (cpuBurstSeconds: 0)
    let cgroupRequested = false;
    try { cgroupRequested = !!require('../config/app').sandbox?.useCgroupMemoryCap; } catch { /* config unavailable */ }
    if (process.platform === 'linux' && cgroupRequested && configuredCpuQuotaPercent() <= 0) return 'unbounded';
    return 'reactive';
}

/**
 * The cgroup-without-a-quota residual, put where an administrator will actually meet it.
 *
 * A once-per-process console.warn is exactly how the dead purge channel stayed invisible for months
 * (audit 2026-08-18 #27): the operator's only trace was a log line on a boot nobody was watching.
 * These two helpers never throw and never reject — a plugin launch must not be able to fail because a
 * notice could not be stored.
 */
function raiseCgroupCpuNotice(): void {
    try {
        require('./admin-notices').pushAdminNotice({
            id: CGROUP_CPU_NOTICE_ID,
            level: 'error',
            title: 'Isolated plugins have no CPU limit:',
            message:
                'the preventive cgroup cap is enabled (sandbox.useCgroupMemoryCap) but sandbox.cpuQuotaPercent ' +
                'is 0, so no CPUQuota rides in the systemd scope — and the reactive CPU watchdog cannot cover ' +
                'this host either, because under a --scope the process WordJS can see is systemd-run rather ' +
                'than the plugin. A single plugin can peg a core indefinitely. Set sandbox.cpuQuotaPercent in ' +
                'backend/wordjs-config.json (100 = one full core) and restart, or turn sandbox.useCgroupMemoryCap ' +
                'off to fall back to the reactive watchdog.',
            since: Date.now(),
        });
    } catch (e: any) {
        log.warn({ err: e }, '[Sandbox] the CPU-bound admin notice could not be raised');
    }
}

function retireCgroupCpuNotice(): void {
    try {
        require('./admin-notices').clearAdminNotice(CGROUP_CPU_NOTICE_ID);
    } catch (e: any) {
        log.warn({ err: e }, '[Sandbox] the CPU-bound admin notice could not be retired');
    }
}
// The cgroup-scope resource caps, built ONCE so probeCgroupCap and the real launch apply the IDENTICAL
// set. A mismatch is exactly what broke the first CPU-quota attempt (#192): the probe validated a
// memory-only scope while the launch ALSO passed CPUQuota, so it green-lit a config that then failed to
// start where the cpu controller wasn't delegated to the user cgroup. Returns [] unless the memory cap is
// enabled — cgroup mode REQUIRES MemoryMax: under a --scope, child.pid is systemd-run (not the node
// child), so the /proc RSS poll can't read the child and memory.max is the only working resident cap
// there. CPUQuota (cpuQuotaPercent, anti-DoS) layers into the SAME scope on top.
function cgroupResourceProps(): string[] {
    let mem = false, cpu = 0;
    try { const s = require('../config/app').sandbox; mem = !!(s && s.useCgroupMemoryCap); cpu = (s && Number(s.cpuQuotaPercent)) || 0; } catch { /* config unavailable ⇒ no caps */ }
    if (!mem) return [];
    // TasksMax is a cgroup resource-control property (valid on a --scope, unlike exec-context rlimits) → it
    // caps the pids controller for THIS plugin's cgroup, so a fork/thread-bomb hits its own PIDS_MAX, not
    // the host task table. Bundled with the memory cap in the same scope (probe validates the exact set).
    const props = ['-p', `MemoryMax=${RSS_BUDGET_BYTES}`, '-p', 'MemorySwapMax=0', '-p', `TasksMax=${PIDS_MAX}`];
    if (cpu > 0) props.push('-p', `CPUQuota=${cpu}%`);
    return props;
}
// The `systemd-run --user` CLIENT needs the session-bus vars (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS) to
// reach the per-user systemd manager — but workerEnv (the secret-free allowlist the plugin runs under)
// deliberately omits them. Before this fix the PROBE (which inherits the FULL env) passed while the REAL
// launch, spawned with env:workerEnv, died with "Failed to connect to bus: No medium found" (audit F-04).
// Fix: give the CLIENT the bus vars, then strip them back off INSIDE the scope with `env -u …` so the
// plugin process's env stays EXACTLY workerEnv. Shared by the probe and the real launch so both exercise
// the identical command shape (the #192 probe/launch-parity lesson: a probe that doesn't mirror the launch
// green-lights a config that then fails to start).
const CGROUP_CLIENT_BUS_VARS = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
const SCOPE_ENV_STRIP = ['env', ...CGROUP_CLIENT_BUS_VARS.flatMap((v) => ['-u', v])];
function cgroupClientEnv(base: Record<string, string>): Record<string, string> {
    const e: Record<string, string> = { ...base };
    for (const k of CGROUP_CLIENT_BUS_VARS) { const v = process.env[k]; if (v !== undefined) e[k] = v; }
    return e;
}
function probeCgroupCap(): Promise<boolean> {
    if (cgroupProbe) return cgroupProbe;
    cgroupProbe = (async () => {
        if (process.platform !== 'linux') return false;
        // OPT-IN + PROBE-GATED: cgroup/systemd support varies across environments — a host or CI runner can
        // have `systemd-run` yet no usable `--user` bus ("Failed to connect to bus"), or have memory
        // delegated to the user cgroup but not cpu, so auto-enabling breaks those hosts. The operator turns
        // it on explicitly (useCgroupMemoryCap [+ cpuQuotaPercent]) and the probe below STILL validates the
        // EXACT scope works before activating; any failure falls back to the fork + RLIMIT_AS + RSS-poll
        // path. props is empty when nothing is enabled ⇒ cgroup mode stays off.
        const props = cgroupResourceProps();
        if (props.length === 0) return false;
        const unit = `wjp-probe-${process.pid}.scope`;
        // The probe child boots, confirms IPC works through --scope's fd inheritance (sends "ok" and
        // stays alive), then we tear it down via the SAME path real teardown uses and require an exit —
        // so cgroup mode activates ONLY if spawn + IPC + clean kill all work on THIS host.
        const src = 'if(!process.send){process.exit(3)}process.send("ok");setInterval(function(){},1e9)';
        const ok = await new Promise<boolean>((res) => {
            let proc: any, gotOk = false, done = false;
            const finish = (v: boolean) => { if (!done) { done = true; res(v); } };
            const overall = setTimeout(() => finish(false), 20000);
            if ((overall as any).unref) (overall as any).unref();
            try {
                // Mirror the real launch's command shape: the SCOPE_ENV_STRIP prefix strips the bus vars for
                // the grandchild (so the probe also validates that `env` exec layer works on this host), while
                // the probe's inherited full env still lets the systemd-run CLIENT reach the user bus.
                proc = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--unit', unit,
                    ...props, '--', ...SCOPE_ENV_STRIP, process.execPath, '-e', src],
                    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', timeout: 18000 });
            } catch { clearTimeout(overall); return res(false); }
            proc.on('message', (m: any) => {
                if (m === 'ok' && !gotOk) {
                    gotOk = true;
                    try { proc.kill('SIGKILL'); } catch { /* */ }
                    try { spawn('systemctl', ['--user', 'kill', '--signal=SIGKILL', unit], { stdio: 'ignore' }); } catch { /* */ }
                }
            });
            proc.on('error', () => { clearTimeout(overall); finish(false); });
            proc.on('exit', () => { clearTimeout(overall); finish(gotOk); }); // exit AFTER ok ⇒ kill worked
        });
        if (ok) log.info(`[Sandbox] preventive cgroup caps ACTIVE (systemd-run --user --scope ${logSafe(props.join(' '))} per isolated child).`);
        else log.warn('[Sandbox] cgroup caps requested (useCgroupMemoryCap/cpuQuotaPercent) but the probe failed (no usable --user scope, or cpu/memory not delegated to the user cgroup) — falling back to RLIMIT_AS + the RSS poll.');
        return ok;
    })();
    return cgroupProbe;
}

// --- PREVENTIVE memory cap on WINDOWS via a Job Object (the Win32 analog of cgroup memory.max) ------
// On Linux a cgroup `memory.max` (or, looser, RLIMIT_AS) lets the KERNEL fail/kill the child the moment
// it crosses the resident budget. Windows has neither, so the child previously had only the REACTIVE
// RSS poll (kills AFTER a tick observes the overage — a fast off-heap balloon can spike the host within
// the poll window). A Windows Job Object with JOB_OBJECT_LIMIT_PROCESS_MEMORY is the preventive
// equivalent: the kernel FAILS any commit past ProcessMemoryLimit, so the host is never at risk.
//
// We assign the ALREADY-FORKED child to the job by PID (so the fork-style IPC channel is untouched),
// using a one-shot PowerShell helper that P/Invokes the Win32 APIs — NO native npm dependency, in
// keeping with this sandbox's design. The helper creates the job, sets the limit, assigns the child,
// then EXITS: the job and its limit persist for the child's lifetime because a job is destroyed only
// once its last handle is closed AND all assigned processes have exited (a running assigned process
// keeps it alive after handle-close — verified empirically), so no babysitter process is needed.
// DIE_ON_UNHANDLED_EXCEPTION is also set so an over-budget child dies cleanly instead of popping a WER
// dialog. Default-ON on Windows, PROBE-VALIDATED on the host, opt-out via config.sandbox
// .useJobObjectMemoryCap=false; any failure (no PowerShell, locked-down host, 32-bit PS layout) just
// leaves the RSS poll as the cap, exactly as before ⇒ zero regression. The brief post-fork assign
// latency (~1–2 s, powershell JIT) is covered by that same poll, so the only window matches today's
// behavior; the kernel cap binds preventively thereafter.
function buildJobCapScript(pid: number, limitBytes: number): string {
    // pid + limitBytes are integers WE control (never plugin/user input) → safe to inline. The C# is a
    // PowerShell here-string (@'…'@ — delimiters MUST sit at column 0); JS double-quoted lines keep the
    // literal `$`/single-quotes intact (no template interpolation).
    return [
        "$ErrorActionPreference='Stop'",
        "try {",
        "$sig=@'",
        "using System; using System.Runtime.InteropServices;",
        "public static class WJSJob {",
        "[StructLayout(LayoutKind.Sequential)] public struct BLI { public Int64 a; public Int64 b; public UInt32 LimitFlags; public UIntPtr c; public UIntPtr d; public UInt32 e; public UIntPtr f; public UInt32 g; public UInt32 h; }",
        "[StructLayout(LayoutKind.Sequential)] public struct IOC { public UInt64 a; public UInt64 b; public UInt64 c; public UInt64 d; public UInt64 e; public UInt64 f; }",
        "[StructLayout(LayoutKind.Sequential)] public struct ELI { public BLI Basic; public IOC Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProc; public UIntPtr PeakJob; }",
        "[DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CreateJobObject(IntPtr a, string n);",
        "[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr p, uint l);",
        "[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern IntPtr OpenProcess(uint a, bool i, uint p);",
        "[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);",
        "[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);",
        "}",
        "'@",
        "Add-Type -TypeDefinition $sig",
        "$j=[WJSJob]::CreateJobObject([IntPtr]::Zero,$null)",
        "if($j -eq [IntPtr]::Zero){ Write-Output 'JOBCAP_FAIL create'; exit 1 }",
        "$i=New-Object WJSJob+ELI",
        "$bl=$i.Basic; $bl.LimitFlags=0x00000100 -bor 0x00000400; $i.Basic=$bl", // PROCESS_MEMORY | DIE_ON_UNHANDLED_EXCEPTION
        "$i.ProcessMemoryLimit=[uintptr]::new([uint64]" + Math.floor(limitBytes) + ")",
        "$cb=[Runtime.InteropServices.Marshal]::SizeOf($i)",
        "$p=[Runtime.InteropServices.Marshal]::AllocHGlobal($cb)",
        "[Runtime.InteropServices.Marshal]::StructureToPtr($i,$p,$false)",
        "$ok=[WJSJob]::SetInformationJobObject($j,9,$p,[uint32]$cb)", // 9 = JobObjectExtendedLimitInformation
        "[Runtime.InteropServices.Marshal]::FreeHGlobal($p)",
        "if(-not $ok){ Write-Output 'JOBCAP_FAIL setinfo'; exit 1 }",
        "$h=[WJSJob]::OpenProcess(0x0100 -bor 0x0001 -bor 0x0400,$false,[uint32]" + Math.floor(pid) + ")", // SET_QUOTA|TERMINATE|QUERY_INFORMATION
        "if($h -eq [IntPtr]::Zero){ Write-Output 'JOBCAP_FAIL open'; exit 1 }",
        "$asn=[WJSJob]::AssignProcessToJobObject($j,$h)",
        "[WJSJob]::CloseHandle($h) | Out-Null",
        "[WJSJob]::CloseHandle($j) | Out-Null", // close BOTH: the running child keeps the job (and its cap) alive
        "if(-not $asn){ Write-Output 'JOBCAP_FAIL assign'; exit 1 }",
        "Write-Output 'JOBCAP_OK'; exit 0",
        "} catch { Write-Output ('JOBCAP_FAIL ex:'+$_.Exception.Message); exit 1 }",
    ].join("\n");
}

// Run the one-shot helper for one child PID. Resolves true only if it reported JOBCAP_OK (job created,
// limit set, process assigned). Never throws — a missing powershell / failed P/Invoke resolves false.
function assignProcessToJobObject(pid: number, limitBytes: number): Promise<boolean> {
    return new Promise((resolve) => {
        let ps: any;
        try {
            const b64 = Buffer.from(buildJobCapScript(pid, limitBytes), 'utf16le').toString('base64'); // -EncodedCommand = UTF-16LE b64 (no quoting pitfalls)
            ps = spawn(require('./sandbox-windows').POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        } catch { return resolve(false); }
        let out = '';
        try { ps.stdout.on('data', (d: any) => { out += String(d); }); } catch { /* */ }
        ps.on('error', () => resolve(false));
        ps.on('exit', (code: number) => resolve(code === 0 && /JOBCAP_OK/.test(out)));
    });
}

let jobCapProbe: Promise<boolean> | undefined;
function probeJobObjectCap(): Promise<boolean> {
    if (jobCapProbe) return jobCapProbe;
    jobCapProbe = (async () => {
        if (process.platform !== 'win32') return false; // Win32-only feature
        // Default ON; opt OUT via config.sandbox.useJobObjectMemoryCap === false (config is loaded by the
        // time the first plugin loads, so the opt-out is honored).
        try { const s = require('../config/app').sandbox; if (s && s.useJobObjectMemoryCap === false) return false; } catch { /* config unavailable → default on */ }
        // Validate the WHOLE chain on THIS host (powershell present, P/Invoke + AssignProcessToJobObject
        // succeed): assign a throwaway child to a small-capped job and require JOBCAP_OK. The cap's BITE is
        // deterministic kernel behavior (verified separately), so the probe only confirms the API path works.
        return await new Promise<boolean>((resolve) => {
            let probe: any;
            // Keep the probe child alive long enough to OUTLAST a COLD powershell Add-Type JIT (2–5 s, more
            // on a loaded/CI box) — else OpenProcess(pid) could hit a dead PID and the probe would falsely
            // report the cap unavailable for the whole process. finish() kills it the moment assign resolves,
            // so this ceiling (under the 20 s backstop) is only a safety net, not the real lifetime.
            try { probe = spawn(process.execPath, ['-e', 'setTimeout(function(){}, 18000)'], { windowsHide: true, stdio: 'ignore' }); }
            catch { return resolve(false); }
            if (!probe || !probe.pid) return resolve(false);
            let done = false;
            const finish = (ok: boolean) => { if (done) return; done = true; try { probe.kill(); } catch { /* */ } resolve(ok); };
            const to = setTimeout(() => finish(false), 20000); // first powershell Add-Type JIT can be slow
            if (to.unref) to.unref();
            assignProcessToJobObject(probe.pid, 256 * 1024 * 1024)
                .then((ok) => {
                    if (ok) log.info('[Sandbox] preventive Job Object memory cap ACTIVE (Windows; per-plugin-child ProcessMemoryLimit).');
                    else log.warn('[Sandbox] Job Object memory cap unavailable here (PowerShell/Win32 probe failed) — relying on the RSS poll.');
                    finish(ok);
                })
                .catch(() => finish(false));
        });
    })();
    return jobCapProbe;
}

// Common state vocabulary for the native sandbox selected by each operating system.
type ConfinementState = 'unknown' | 'unsupported' | 'disabled' | 'active' | 'degraded';
let sandboxHardeningState: ConfinementState = 'unknown';
function getSandboxHardeningState() { return sandboxHardeningState; }
// --- CROSS-PLATFORM capability confinement (Node's own permission model) -------------------------
// Node's permission model is the common capability layer beneath the platform-native sandbox.
//
// Node's permission model is enforced in C++, BELOW JavaScript, with the same flags on every platform.
// It is not a monkey-patch: there is no API to re-grant from inside the process, so a plugin that
// defeats a JS guard still meets it. Measured against the escapes this codebase has actually shipped,
// it independently denies `node:wasi` preopens, `process.loadEnvFile`, `process.binding`, addon
// loading and child_process — none of which it knows by name, which is the property the by-name
// denylists cannot have.
//
// It is a SECOND FLOOR, not a replacement, and the gaps are specific and measured on this Node:
//   · node:sqlite still opens files through it (its C++ fs access is not gated — verified: fs.write
//     is DENIED while DatabaseSync creates the file). Stays blocked by BLOCKED_PLUGIN_MODULES.
//   · diagnostics_channel is not an fs/net/process capability at all. Same — blocked by name.
//   · the network is Node-version dependent (see probeNetPermission): before Node 25 the model does
//     not cover it at all; from Node 25 it denies every socket unless `--allow-net` is passed, and that
//     flag is all-or-nothing. Neither says WHICH hosts, so the JS egress guard remains the authority on
//     outbound traffic.
// Which is exactly why the JS layer stays: each floor covers what the other misses.
let permissionModelState: 'unknown' | 'unsupported' | 'disabled' | 'active' | 'degraded' = 'unknown';
function getPermissionModelState() { return permissionModelState; }
let permissionProbe: Promise<string | null> | undefined;
/**
 * Resolve the flag this Node accepts for its permission model, or null when unavailable.
 *
 * PROBED, never assumed: the flag was `--experimental-permission` (Node 20/22) before it became
 * `--permission` (23.5+), and a build can accept a flag without enforcing it. So the probe spawns a
 * real child and only reports success when a read OUTSIDE the granted path is actually refused —
 * anything less would report confinement that is not there, the "looks secure but isn't" state.
 */
function probePermissionModel(): Promise<string | null> {
    if (permissionProbe) return permissionProbe;
    permissionProbe = (async () => {
        let enabled = true;
        try { const s = require('../config/app').sandbox; if (s && s.usePermissionModel === false) enabled = false; } catch { /* config unavailable → keep default-on */ }
        if (!enabled) { permissionModelState = 'disabled'; return null; }
        // Deny a read of a path we do NOT grant, and require the child to report it as refused.
        const probeSrc = 'try{require("fs").readFileSync(process.execPath);console.log("OPEN")}' +
            'catch(e){console.log(e&&e.code==="ERR_ACCESS_DENIED"?"DENIED":"OTHER")}';
        for (const flag of ['--permission', '--experimental-permission']) {
            const verdict = await runProbeChild([flag, `--allow-fs-read=${__dirname}`, '-e', probeSrc]);
            if (verdict === 'DENIED') {
                permissionModelState = 'active';
                log.info({ platform: process.platform, flag }, `[Sandbox] capability confinement ACTIVE on ${process.platform} (Node permission model via ${flag}: filesystem scoped to the plugin's own zones, child_process/worker_threads/native addons/WASI denied below JS).`);
                return flag;
            }
        }
        permissionModelState = 'unsupported';
        return null;
    })();
    return permissionProbe;
}

/** Spawn `node <args>` and resolve its trimmed stdout ('ERROR' / 'TIMEOUT' when it never reported). */
function runProbeChild(args: string[]): Promise<string> {
    return new Promise<string>((resolve) => {
        try {
            const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
            let out = '';
            p.stdout.on('data', (d: any) => { out += String(d); });
            p.on('error', () => resolve('ERROR'));
            p.on('close', () => resolve(out.trim()));
            setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } resolve('TIMEOUT'); }, 8000).unref?.();
        } catch { resolve('ERROR'); }
    });
}

// --- The network under Node's permission model ----------------------------------------------------
// Node-version dependent, and measured rather than assumed:
//   · Node 20–24: the model does not cover the network at all, and `--allow-net` is not an option —
//     passing it aborts the child on startup with `bad option: --allow-net` (exit 9).
//   · Node 25+: the model DENIES the network unless the process is started with `--allow-net`. Every
//     DNS lookup, connect, listen and UDP send fails with ERR_ACCESS_DENIED — so a network-GRANTED
//     plugin could not reach even the hosts its allowlist names (`getaddrinfo ERR_ACCESS_DENIED`).
// The flag is all-or-nothing: it takes no host list. It therefore only restores the ability to open
// sockets, and it is passed ONLY to a plugin that holds the network grant. WHICH hosts that plugin may
// reach is still decided by the JS egress guard (per-plugin allowlist, private/loopback/metadata block)
// and by the native sandbox; a plugin without the grant keeps zero network under every Node.
//
// 'not-gated'    — this Node's model does not deny the network; no flag is needed.
// 'gated'        — it denies the network and `--allow-net` (verified) restores it for granted plugins.
// 'unrestorable' — it denies the network and no form of the flag was accepted; granted plugins stay
//                  without network on this host, and the operator is told why.
type NetPermissionState = 'unknown' | 'not-gated' | 'gated' | 'unrestorable';
let netPermissionState: NetPermissionState = 'unknown';
function getNetPermissionState() { return netPermissionState; }
let netPermissionProbe: Promise<string[] | null> | undefined;
/**
 * The flags a NETWORK-GRANTED plugin needs on top of the permission flag, or null when it needs none.
 *
 * PROBED, in the same spirit as probePermissionModel: one child checks whether the model denies a
 * lookup of `localhost` (answered by the OS resolver, no nameserver involved), and each candidate flag
 * set is verified by a child that must START with it and get the same lookup through. A candidate this
 * Node rejects as a bad option exits before printing anything, so it can never be selected.
 *
 * `--disable-warning=ExperimentalWarning` rides along with `--allow-net`, which Node 25 still marks
 * experimental and announces on every plugin start. It is never sent on its own and only in the exact
 * combination a child has just started with, so a Node that lacks it (before 20.11 / 21.3) can never
 * receive it — and every Node that has `--allow-net` is far past both. The bare flag is the fallback.
 */
function probeNetPermission(): Promise<string[] | null> {
    if (netPermissionProbe) return netPermissionProbe;
    netPermissionProbe = (async () => {
        const permFlag = await probePermissionModel();
        if (!permFlag) { netPermissionState = 'not-gated'; return null; }   // no model in force → nothing to gate
        const lookupSrc = 'const v=e=>console.log(e&&e.code==="ERR_ACCESS_DENIED"?"DENIED":"OPEN");' +
            'try{require("dns").lookup("localhost",e=>v(e))}catch(e){v(e)}';
        const base = [permFlag, `--allow-fs-read=${__dirname}`];
        if (await runProbeChild([...base, '-e', lookupSrc]) !== 'DENIED') { netPermissionState = 'not-gated'; return null; }
        for (const flags of [['--allow-net', '--disable-warning=ExperimentalWarning'], ['--allow-net']]) {
            if (await runProbeChild([...base, ...flags, '-e', lookupSrc]) === 'OPEN') {
                netPermissionState = 'gated';
                log.info(`[Sandbox] Node's permission model denies network on this Node; network-granted isolated plugins start with ${flags.join(' ')} (the egress guard still decides which hosts they reach).`);
                return flags;
            }
        }
        netPermissionState = 'unrestorable';
        log.warn({ version: process.version }, `[Sandbox] Node's permission model denies network on this Node (${process.version}) and no form of --allow-net was accepted: network-granted isolated plugins will fail every outbound call with ERR_ACCESS_DENIED. Run a Node release whose --allow-net works (the production image uses Node 22).`);
        return null;
    })();
    return netPermissionProbe;
}

/**
 * The permission-model argv for one plugin: the permission flag, its read and write roots, and the
 * network flags ONLY when the plugin holds the network grant. Pure, so the test pins exactly what ships.
 */
function permissionModelArgv(o: { permFlag: string; readable: string[]; writable: string[]; netGranted: boolean; netFlags: string[] | null }): string[] {
    const argv = [o.permFlag];
    for (const dir of o.readable) argv.push(`--allow-fs-read=${dir}`);
    for (const dir of o.writable) argv.push(`--allow-fs-write=${dir}`);
    if (o.netGranted && o.netFlags) argv.push(...o.netFlags);
    return argv;
}

/** Backward-compatible entry point: probe the native mechanism for this platform. */
async function probeKernelHardening(): Promise<boolean> {
    return (await probePlatformConfinement()) === 'active';
}

// ── CROSS-PLATFORM KERNEL CONFINEMENT ────────────────────────────────────────────────────────────
// One native mechanism per OS, one contract: it wraps EVERY isolated production plugin. A network grant
// changes only the egress rule; it never removes that platform's filesystem/process boundary.
type ConfinementMechanism = 'landlock' | 'appcontainer' | 'seatbelt' | 'none';
const KERNEL_MECHANISM_BY_PLATFORM: Record<string, ConfinementMechanism> = {
    linux: 'landlock', win32: 'appcontainer', darwin: 'seatbelt',
};
const NETWORK_MECHANISM_BY_PLATFORM: Record<string, string> = {
    linux: 'seccomp-bpf all-socket denial without a grant; with a grant AF_INET/AF_INET6 clients only, and Landlock TCP rules (ABI >= 4) limit connects to the ports of the plugin',
    win32: 'AppContainer without internetClient unless the plugin holds the network grant; the private ranges also need privateNetworkClientServer, given only for an approved private destination',
    darwin: 'Seatbelt deny network* unless the plugin holds the network grant; with it, only the TCP ports of the plugin and never loopback',
};
function platformKernelMechanism(platform: string = process.platform): ConfinementMechanism {
    return KERNEL_MECHANISM_BY_PLATFORM[platform] || 'none';
}

type LinuxFloorLayer = 'landlock' | 'none';
const LINUX_FLOOR_LAYERS: readonly LinuxFloorLayer[] = ['landlock', 'none'] as const;
function linuxFloorDecision(o: { platform: string; hardened?: boolean; zeroConf: ConfinementState; netGranted: boolean }): { layer: LinuxFloorLayer; denyNetwork: boolean; reason: string } {
    if (o.platform !== 'linux') return { layer: 'none', denyNetwork: false, reason: 'Landlock and seccomp-bpf are Linux kernel features' };
    if (o.zeroConf !== 'active') return { layer: 'none', denyNetwork: false, reason: `the Landlock/seccomp probe did not certify this host (state '${o.zeroConf}')` };
    // No plugin opens a socket of its own: a network-granted one reaches the network through the host's
    // egress tunnel (core/egress-tunnel), so the IP-socket denial applies to every plugin.
    return {
        layer: 'landlock',
        denyNetwork: true,
        reason: o.netGranted
            ? 'Landlock, the dangerous-syscall filter and the IP-socket denial were certified on this host; the network grant is served by the host egress tunnel'
            : 'Landlock, the dangerous-syscall filter and the IP-socket denial were certified on this host',
    };
}

let linuxZeroConfState: ConfinementState = 'unknown';
let linuxZeroConfNote = 'the Linux confinement probe has not run yet';
// The shim's own refusal line from the probe (path-free), when it refused before exec - see
// sandbox-linux.ts getLinuxZeroConfShimFailure(). Null when it did not, or off Linux.
let linuxZeroConfShimFailure: string | null = null;
function getLinuxZeroConfState(): ConfinementState { return linuxZeroConfState; }
function getLinuxZeroConfShimFailure(): string | null { return linuxZeroConfShimFailure; }
let sandboxPlatformState: ConfinementState = 'unknown';
let sandboxPlatformNetworkState: ConfinementState = 'unknown';
let sandboxPlatformNote = 'the platform confinement probe has not run yet';
function getSandboxPlatformState() { return sandboxPlatformState; }
function getSandboxPlatformNetworkState() { return sandboxPlatformNetworkState; }
function linuxFloorInForce(): 'landlock+seccomp' | 'none' {
    return process.platform === 'linux' && linuxZeroConfState === 'active' ? 'landlock+seccomp' : 'none';
}

function getSandboxPlatformConfinement() {
    const mechanism = platformKernelMechanism();
    const out: any = {
        platform: process.platform,
        mechanism,
        state: sandboxPlatformState,
        network: { mechanism: NETWORK_MECHANISM_BY_PLATFORM[process.platform] || 'none', state: sandboxPlatformNetworkState },
        appliesTo: mechanism === 'none' ? 'nothing' : 'every isolated plugin; the network grant changes only egress policy',
        note: sandboxPlatformNote,
    };
    if (process.platform === 'linux') {
        out.floor = { inForce: linuxFloorInForce(), layers: { landlock: { state: linuxZeroConfState, note: linuxZeroConfNote } } };
    }
    return out;
}

/**
 * THE DECISION THE LAUNCHER ACTUALLY TAKES — ask this, do not re-derive it.
 *
 * `sandbox.requireHardening` is the POLICY. Whether a launch is refused is the DECISION, and the two
 * are not the same: `nativeSandboxRequired()` exempts the source-only Windows development worker, so a
 * host can have requireHardening ON, kernel confinement NOT active, and still start plugins.
 *
 * That gap was not theoretical. `SystemHealth.checkSandbox()` computed its status from the policy —
 * `requireHardening ? 'REFUSING' : …` — and on Windows-under-ts-node reported **REFUSING** while
 * isolated plugins were starting with no AppContainer at all. The operator's monitoring said the host
 * was turning away unconfined launches at the very moment it was performing them. A security surface
 * that reports the rule instead of the outcome is worse than one that reports nothing, because it is
 * believed.
 *
 * So the outcome is computed in ONE place, here, and every surface reads it.
 */
function isolatedLaunchPosture(): {
    state: ConfinementState;
    mechanism: ConfinementMechanism;
    requireHardening: boolean;
    nativeRequired: boolean;
    confined: boolean;
    wouldRefuse: boolean;
    exempt: boolean;
    reason: string;
} {
    let requireHardening = true;
    try { requireHardening = require('../config/app').sandbox?.requireHardening !== false; } catch { /* fail closed */ }
    const tsNode = __filename.endsWith('.ts');
    const nativeRequired = nativeSandboxRequired({ configured: requireHardening, platform: process.platform, tsNode });
    const mechanism = platformKernelMechanism();
    const confined = sandboxPlatformState === 'active';
    const wouldRefuse = nativeRequired && !confined;
    const exempt = requireHardening && !nativeRequired;
    return {
        state: sandboxPlatformState,
        mechanism,
        requireHardening,
        nativeRequired,
        confined,
        wouldRefuse,
        exempt,
        reason: confined
            ? `${mechanism} confinement is active`
            : wouldRefuse
                ? `${mechanism} is '${sandboxPlatformState}' and is required — isolated plugins are refused`
                : exempt
                    ? `${mechanism} is '${sandboxPlatformState}'; this host is EXEMPT from the requirement (source-only ts-node worker on ${process.platform}), so isolated plugins START WITHOUT the kernel floor`
                    : `${mechanism} is '${sandboxPlatformState}' and is not required (sandbox.requireHardening is off) — isolated plugins start without the kernel floor`,
    };
}

/**
 * The boot banner for the sandbox state, decided from the LAUNCH POSTURE and not from the state alone.
 *
 * The DEGRADED banner used to say, unconditionally, that isolated plugins "run WITHOUT the native OS
 * backstop" and to suggest "set sandbox.requireHardening=true to fail closed". Under the default policy
 * (requireHardening on) both halves were false - plugins are REFUSED, and the setting is already on - and
 * the host-privilege warning printed right after said the opposite. On the incident host the operator
 * read two contradictory claims back to back. What happens to a plugin is exactly what
 * isolatedLaunchPosture() decides, so the text comes from it. Pure, for its unit test.
 */
function sandboxBootBanner(state: string, posture: { wouldRefuse: boolean; exempt: boolean; requireHardening: boolean }): { level: 'warn' | 'log'; lines: string[] } {
    const bar = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';
    const where = '   Inspect GET /health/details for the failed property. Visible to admins on GET /api/v1/settings/all';
    if (state === 'degraded') {
        const consequence = posture.wouldRefuse
            ? ['   on this host, and sandbox.requireHardening is ON — isolated plugins are REFUSED', '   until the sandbox is active again (activation answers 409 sandbox_unavailable).']
            : posture.exempt
                ? ['   on this host — isolated plugins run WITHOUT the native OS backstop (this', '   development host is exempt from sandbox.requireHardening).']
                : ['   on this host — isolated plugins run WITHOUT the native OS backstop, because', '   sandbox.requireHardening is off. Set it to true to fail closed.'];
        return {
            level: 'warn',
            lines: [bar, '⚠️  Plugin sandbox DEGRADED: the native OS confinement probe FAILED', ...consequence,
                where, '   (sandbox_hardening_degraded) and GET /health/details.', bar],
        };
    }
    if (state === 'active') return { level: 'log', lines: ['🛡️  Plugin sandbox: native kernel confinement ACTIVE.'] };
    if (state === 'unsupported') {
        return {
            level: posture.wouldRefuse ? 'warn' : 'log',
            lines: [posture.wouldRefuse
                ? '🛡️  Plugin sandbox: native kernel confinement UNAVAILABLE on this host, and sandbox.requireHardening is ON — isolated plugins are REFUSED.'
                : '🛡️  Plugin sandbox: native kernel confinement UNAVAILABLE — isolated plugins use process separation + JS guards + Node permission model.'],
        };
    }
    if (state === 'disabled') {
        return {
            level: posture.wouldRefuse ? 'warn' : 'log',
            lines: [posture.wouldRefuse
                ? '🛡️  Plugin sandbox: kernel hardening DISABLED via config (sandbox.useKernelHardening=false) while sandbox.requireHardening is ON — isolated plugins are REFUSED.'
                : '🛡️  Plugin sandbox: kernel hardening DISABLED via config (sandbox.useKernelHardening=false).'],
        };
    }
    return { level: 'log', lines: [] };
}

/**
 * The refusal the fail-closed gate THROWS, built from exactly the state the gate acted on.
 *
 * It is a SandboxUnavailableError (core/sandbox-refusal.ts), which POST /plugins/:slug/activate answers
 * as 409 `sandbox_unavailable`. On Linux it carries the probe's own shim line when the shim refused
 * before exec - the line that names the cause, e.g. `SHIM-FAIL: setgroups(clear): Operation not
 * permitted` on the host where a non-root service held CAP_NET_BIND_SERVICE. A parameter rather than a
 * read of module state so the exact refusal an administrator sees is pinned by a test on every host,
 * including the ones where the gate itself is exempt.
 */
function nativeGateRefusal(slug: string, mech: ConfinementMechanism, state: ConfinementState,
    linux: { note: string; shimFailure: string | null } = { note: linuxZeroConfNote, shimFailure: linuxZeroConfShimFailure },
    platformNote: string = sandboxPlatformNote) {
    const { sandboxUnavailable } = require('./sandbox-refusal');
    let reason: string;
    let failure: string | null = null;
    if (mech === 'landlock') {
        failure = linux.shimFailure;
        reason = failure
            ? `The Linux kernel sandbox (Landlock + seccomp) is '${state}' on this server: its launcher refused to start the probe child, so confinement could not be certified.`
            : `The Linux kernel sandbox (Landlock + seccomp) is '${state}' on this server: ${linux.note}.`;
    } else if (mech === 'appcontainer') {
        reason = `The Windows AppContainer sandbox is '${state}' on this server: ${platformNote}.`;
    } else if (mech === 'seatbelt') {
        reason = `The macOS Seatbelt sandbox is '${state}' on this server: ${platformNote}.`;
    } else {
        reason = `This platform has no native plugin sandbox (state '${state}').`;
    }
    return sandboxUnavailable(slug, { mechanism: mech, state, reason, failure });
}

function platformLaunchDecision(o: { platform: string; state: ConfinementState; netGranted: boolean; tsNode: boolean; env?: Record<string, string | undefined> }): { mechanism: ConfinementMechanism; use: boolean; reason: string } {
    const mechanism = platformKernelMechanism(o.platform);
    if (mechanism === 'none') return { mechanism, use: false, reason: 'no kernel confinement mechanism exists for this platform' };
    if (o.state !== 'active') return { mechanism, use: false, reason: `the ${mechanism} probe did not certify this host (state '${o.state}')` };
    if (mechanism === 'appcontainer' && sourceWorkerExempt({ platform: o.platform, tsNode: o.tsNode, env: o.env })) return { mechanism, use: false, reason: 'the source-only development worker is exempt from AppContainer by an explicit development opt-in' };
    return { mechanism, use: true, reason: `${mechanism} confinement certified; network=${o.netGranted ? 'granted' : 'denied'} changes only the network rule` };
}

/**
 * The ONE exemption from the native sandbox: the source-only (ts-node) worker on Windows, whose TypeScript
 * dependency tree makes first-run ACL provisioning exceed development test deadlines. It applies only when
 * the process says it is a development or test run: `npm run dev` / the dev monolith set
 * WORDJS_DEV_SANDBOX_EXEMPT=1 (never honoured with NODE_ENV=production), and node:test marks the processes
 * it runs with NODE_TEST_CONTEXT (a test may set NODE_ENV=production to exercise production code paths; it
 * is still a test). Running the sources is not by itself a reason: a production install whose build
 * failed must refuse plugins rather than start them without AppContainer.
 */
function isTestRun(env: Record<string, string | undefined>): boolean {
    return typeof env.NODE_TEST_CONTEXT === 'string' && env.NODE_TEST_CONTEXT.length > 0;
}
function sourceWorkerExempt(o: { platform: string; tsNode: boolean; env?: Record<string, string | undefined> }): boolean {
    const env = o.env || process.env;
    if (o.platform !== 'win32' || !o.tsNode) return false;
    if (isTestRun(env)) return true;
    return env.NODE_ENV !== 'production' && env.WORDJS_DEV_SANDBOX_EXEMPT === '1';
}

/** Production is fail-closed; the only exception is sourceWorkerExempt(). Compiled code has none. */
function nativeSandboxRequired(o: { configured: boolean; platform: string; tsNode: boolean; env?: Record<string, string | undefined> }): boolean {
    return o.configured && !sourceWorkerExempt(o);
}

let platformConfinementProbe: Promise<ConfinementState> | undefined;
function probePlatformConfinement(): Promise<ConfinementState> {
    if (platformConfinementProbe) return platformConfinementProbe;
    platformConfinementProbe = (async () => {
        const mech = platformKernelMechanism();
        if (mech === 'none') {
            sandboxPlatformState = sandboxHardeningState = 'unsupported';
            sandboxPlatformNetworkState = 'unsupported';
            sandboxPlatformNote = `no native confinement mechanism exists for platform '${logSafe(process.platform)}'`;
            return sandboxPlatformState;
        }
        if (mech === 'landlock') {
            try {
                const linux = require('./sandbox-linux');
                linuxZeroConfState = await linux.probeLinuxZeroConf();
                linuxZeroConfNote = String(linux.getLinuxZeroConfNote());
                linuxZeroConfShimFailure = typeof linux.getLinuxZeroConfShimFailure === 'function' ? linux.getLinuxZeroConfShimFailure() : null;
                sandboxPlatformState = linuxZeroConfState;
            } catch (e: any) {
                sandboxPlatformState = linuxZeroConfState = 'degraded';
                linuxZeroConfNote = `the Linux confinement module could not be loaded (${logSafe(e && e.message)})`;
            }
            sandboxHardeningState = sandboxPlatformState;
            sandboxPlatformNetworkState = sandboxPlatformState;
            sandboxPlatformNote = linuxZeroConfNote;
            return sandboxPlatformState;
        }
        if (mech === 'appcontainer' && __filename.endsWith('.ts')) {
            sandboxPlatformState = sandboxHardeningState = 'disabled';
            sandboxPlatformNetworkState = 'disabled';
            sandboxPlatformNote = sourceWorkerExempt({ platform: process.platform, tsNode: true })
                ? 'AppContainer applies to compiled production; this source-only development worker is exempt by an explicit development opt-in'
                : 'AppContainer applies to the compiled build only, and this server is running the TypeScript sources without a development opt-in: run `npm run build` and start the compiled build';
            return sandboxPlatformState;
        }
        try {
            sandboxPlatformState = mech === 'appcontainer'
                ? await require('./sandbox-windows').probeAppContainer()
                : await require('./sandbox-macos').probeSeatbelt();
        } catch (e: any) {
            sandboxPlatformState = 'degraded';
            log.warn({ mech, err: e }, `[Sandbox] ${mech} probe errored`);
        }
        sandboxHardeningState = sandboxPlatformState;
        sandboxPlatformNetworkState = sandboxPlatformState;
        sandboxPlatformNote = sandboxPlatformState === 'active'
            ? `${mech} certified for filesystem/process confinement and both network-policy shapes`
            : `${mech} is '${sandboxPlatformState}'; see the sandbox probe warning for the failed property`;
        return sandboxPlatformState;
    })();
    return platformConfinementProbe;
}

/**
 * Start one isolated plugin child inside the Windows AppContainer, having first granted the io-guard
 * write zones to its SID. THROWS on any failure and never returns a half-confined child. The platform
 * module persistently caches only successful recursive grants and serializes concurrent setup processes,
 * so this remains zero-config without paying for a full tree walk on every restart.
 *
 * The resource caps (memory / active-process / CPU) are deliberately NOT passed: sandbox-windows resolves
 * them from the same `sandbox.*` knobs the Linux cgroup path uses, so an operator sets one number and both
 * operating systems obey it, and there is no second place for the defaults to drift.
 */
async function launchAppContainerChild(slug: string, siteId: number, appRoot: string, io: {
    args: string[]; env: Record<string, string>; stdio: any; allowNetwork: boolean; allowPrivateNetwork: boolean;
    zones: { traverse: string[]; readExec: string[]; write: string[]; storage?: string[] };
}): Promise<{ child: any; containedPid: number | null }> {
    const win = require('./sandbox-windows');
    // A SID is derived from the install, the worker (site + slug) and a per-install generation. Sharing
    // one package SID across plugins makes every ACL ever granted to it cumulative, which destroys native
    // cross-plugin separation; reusing one across reinstalls would hand a new install the old one's ACEs.
    const profile = await win.launchProfileNameFor(appRoot, slug, siteId);
    const sid = await win.ensureAppContainerProfile(profile);
    if (!sid) throw new Error('the AppContainer probe reported ACTIVE but no package SID is available');
    const zones = appContainerLaunchZones(io.zones);
    // What the policy no longer includes is taken back FIRST (a withdrawn filesystem grant, a folder that
    // became read-only); the grants below then add exactly the current shapes.
    await win.revokeZonesOutsidePolicy(sid, appRoot, slug, siteId, zones);
    const grant = async (dirs: string[], mode: 'traverse' | 'rx' | 'ro' | 'full') => {
        const ok = await win.grantAppContainerAccess(sid, dirs, mode);
        if (!ok) throw new Error(`could not grant AppContainer ${mode} access to ${dirs.join(', ')}`);
    };
    await grant(zones.traverse, 'traverse');
    await grant(zones.readExec, 'rx');
    if (zones.readOnly.length) await grant(zones.readOnly, 'ro');
    await grant(zones.write, 'full');
    const runtimeExe = await win.ensureAppContainerRuntime(sid);
    const r = await win.launchInAppContainer({ sid, exe: runtimeExe, args: io.args, cwd: appRoot, env: io.env, stdio: io.stdio, allowNetwork: io.allowNetwork, allowPrivateNetwork: io.allowPrivateNetwork });
    if (!r || !r.child) throw new Error('the AppContainer relay produced no child process');
    return { child: r.child, containedPid: r.containedPid ?? null };
}

/**
 * One ACL shape per directory. A writable zone is also READABLE (the kernel layers list it in both sets),
 * but on Windows granting it `rx` and then `full` replaced one ACE with the other on every launch - each
 * shape's cache marker invalidated the other's, so both were redone, launch after launch. The writable
 * shape already includes read, so a write zone is granted `full` only.
 */
function appContainerLaunchZones(z: { traverse: string[]; readExec: string[]; write: string[]; storage?: string[] }): { traverse: string[]; readExec: string[]; write: string[]; readOnly: string[] } {
    const key = (d: string) => path.resolve(d).toLowerCase();
    const writes = new Set(z.write.map(key));
    // The plugin's private storage, when it may only READ it, is granted read without execute: what it wrote
    // there while it held the write grant must not become runnable code (see the 'ro' ACL mode).
    const storage = new Set((z.storage || []).map(key));
    const readable = z.readExec.filter((d) => !writes.has(key(d)));
    return {
        traverse: z.traverse,
        readExec: readable.filter((d) => !storage.has(key(d))),
        write: z.write,
        readOnly: readable.filter((d) => storage.has(key(d))),
    };
}

// Per-plugin permission grant check (Android-style, default-deny). No plugin bypasses the sandbox:
// host-level capabilities (mail provider, notify transport, raw-HTML hooks are denied to all) are
// gated on an explicit admin grant for the requested scope:access. See core/plugin-permissions.
/** multer limits for a plugin multipart route (host-parsed): one file, and few, small text fields. */
const MULTIPART_LIMITS = (fileSize: number) => ({
    fileSize, files: 1, fields: 20, fieldSize: 64 * 1024, parts: 25, fieldNameSize: 100, headerPairs: 200,
});

function isGrantedFor(slug: string, scope: string, access: string): boolean {
    try { return require('./plugin-permissions').isGranted(slug, scope, access); } catch { return false; }
}

// Network is OFF for untrusted plugins unless an admin granted it (plugin-permissions). The child can't
// read the DB, so this host-resolved value is pushed into cfg → global.__WORDJS_PLUGIN_NETWORK__, which
// opens ONLY the network gates (net/tls/dns/http/... + fetch/WebSocket), never child_process/fs/vm.
function isNetworkGrantedFor(slug: string): boolean {
    try { return require('./plugin-permissions').isNetworkGranted(slug); } catch { return false; }
}

// FILESYSTEM CAPABILITY, resolved host-side at spawn for the SAME reason as the network grant, and it is
// the same failure if it is not pushed: the child has no database, never calls loadGrants(), and so its
// plugin-permissions map is permanently EMPTY. io-guard's runtime capability gate asks isGranted() —
// which in the child therefore always answered "no" — and denied the plugin's OWN data directory even
// when the operator had granted filesystem, breaking every isolate plugin that declares the capability
// (mail-server's Bayes classifier, encryption key and attachments among them).
//
// Resolving it HERE, with the same isGranted() the host gate uses, keeps ONE interpreter of what a grant
// token means (including `filesystem:admin` implying read+write): the child receives two booleans, never
// tokens it would have to re-interpret. Reader side: core/io-guard.ts ISOLATE_FS_GRANT.
// Re-resolved on every spawn, and POST /plugins/:slug/permissions respawns after changing grants, so a
// revoke takes effect immediately rather than at the next boot.
function fsGrantsFor(slug: string): { read: boolean; write: boolean } {
    return { read: isGrantedFor(slug, 'filesystem', 'read'), write: isGrantedFor(slug, 'filesystem', 'write') };
}

// The admin-set per-plugin egress allowlist (bare hosts / IP literals), resolved host-side at spawn and
// pushed into the child's cfg (→ egress-guard.setAllowedHosts). Empty ⇒ allow-all-public (unchanged
// behavior). Only meaningful for a network-granted plugin; fail-OPEN (no allowlist) on any error.
// The admin-approved private destinations (exact `host:port`, plugin-permissions getPrivateDestinations) ride
// in the same list: egress-guard.setAllowedHosts splits them out, so they never narrow the allowlist. They are
// fail-CLOSED on their own (none on any error), whatever happens to the allowlist half.
function getEgressAllowlistFor(slug: string): string[] {
    let hosts: string[];
    try { const l = require('./plugin-permissions').getEgressAllowlist(slug); hosts = Array.isArray(l) ? l : []; } catch { hosts = []; }
    let priv: string[];
    try { const l = require('./plugin-permissions').getPrivateDestinations(slug); priv = Array.isArray(l) ? l : []; } catch { priv = []; }
    return [...hosts, ...priv];
}
/**
 * The TCP ports a network-granted plugin may connect to at the KERNEL level (Landlock TCP rules on Linux,
 * Seatbelt `remote tcp` filters on macOS): DNS over TCP and the web, the ports its manifest declares on its
 * `network` permission (`"ports": [25, 587]`), and the port of each private destination an administrator
 * approved. The egress guard still decides which HOSTS; this bounds the ports even if that guard is defeated.
 */
function egressTcpPortsFor(slug: string): number[] {
    const ports = new Set<number>(require('./sandbox-linux').DEFAULT_EGRESS_TCP_PORTS);
    const add = (n: unknown) => { if (Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535 && ports.size < 48) ports.add(n as number); };
    try {
        for (const perm of require('./io-guard').declaredPermissionsOf(slug)) {
            if (perm && perm.scope === 'network' && Array.isArray(perm.ports)) perm.ports.forEach(add);
        }
    } catch { /* no manifest: the defaults */ }
    try {
        for (const dest of require('./plugin-permissions').getPrivateDestinations(slug) || []) {
            const m = /:(\d{1,5})$/.exec(String(dest));
            if (m) add(Number(m[1]));
        }
    } catch { /* no approved destinations */ }
    return Array.from(ports).sort((a, b) => a - b);
}
// Whether the per-plugin egress policy loaded cleanly at boot. When FALSE (DB/options load failed, or the
// permissions module can't be required at all), the spawn path below fails egress CLOSED for a
// network-granted plugin instead of the historic allow-all-public (audit F-06).
function egressPolicyLoaded(): boolean {
    try { return require('./plugin-permissions').isEgressPolicyLoaded() === true; } catch { return false; }
}
// Which core hooks a plugin may subscribe to, and what their arguments may carry into the child, is ONE
// table: core/hook-access (CORE_HOOK_POLICY). Raw-HTML output hooks (wordjs_head/wordjs_footer/wp_head/
// wp_footer/dynamic_sidebar) are denied to every plugin there; hooks that carry other parties' data
// (comments, posts, notifications, options) require the matching read grant and are minimized.
const hookAccess = require('./hook-access');

// Host auth/session cookies that must never be forwarded to (or overwritten by) an isolated
// plugin's route handler: `wordjs_token` is the HttpOnly auth JWT, plus defensive csrf/session names.
const HOST_AUTH_COOKIE_RE = /^wordjs_token$|csrf|xsrf|session/i;

// EXACT allowlist of bridge methods reachable via a kind:'call' IPC message. A malicious child sends
// ANY method string and callApi walks it as a dotted path on the api object — so without this gate it
// could reach registration methods (hooks.addAction/addFilter) DIRECTLY, bypassing the dedicated
// register kinds' caps + hook-access policy + teardown tracking, or `provideMail` past its trust
// gate, or a prototype-chain segment. Registration / mail-provider / notify-transport / route flow
// ONLY through their own IPC kinds, so they are deliberately ABSENT here (default-deny). Keep in sync
// with the callHost('…') calls in plugin-worker.js.
const ALLOWED_BRIDGE_METHODS = new Set([
    'options.get', 'options.set',
    // db.batch is the SAME capability as a loop of db.all/db.run — it re-validates every statement
    // with the identical permission + SQL guard host-side and refuses DDL (see plugin-api.ts).
    'db.all', 'db.get', 'db.run', 'db.batch', 'db.createTable', 'db.getType',
    'hooks.doAction',
    'fs.read', 'fs.write',
    'mail', 'notify',
    'adminMenu.add', 'cron.schedule',
    'crypto.randomToken', 'crypto.randomInt', 'crypto.hmac', 'crypto.hash', 'crypto.timingSafeEqual',
    'assets.enqueueScript', 'assets.enqueueStyle',
    'users.findByEmail', 'users.findByLogin', 'users.findById', 'users.search',
    'site.url', 'site.domain', 'site.adminEmail', 'site.registrationOpen',
    'posts.get',
    // Private media description (gated host-side on media:private_read). Streaming the BYTES is not a
    // bridge call: it is a route reply (`res.sendPrivateMedia`), so file contents never cross the IPC.
    'media.getPrivate',
    // Text completion through the AI provider of the site (gated host-side on ai:use; the key stays host-side).
    'ai.complete',
    // Host-mediated DNS (network-gated + private-IP-filtered host-side; see api.dns in plugin-api.ts).
    // The raw dns.resolve* surface is denied inside the isolate, so an MTA reaches MX/TXT records here.
    'dns.resolveMx', 'dns.resolveTxt', 'dns.resolve4', 'dns.resolve6', 'dns.resolve',
]);
// Navigate "options.get" / "mail" on the api object and call it with args.
/** The response headers a plugin route may set: caching and content metadata, and its own `x-` headers. */
const PLUGIN_RESPONSE_HEADERS = new Set(['cache-control', 'etag', 'last-modified', 'expires', 'content-language', 'content-disposition', 'vary', 'retry-after']);
const HOST_X_HEADER_RE = /^x-(?:frame-options|content-type-options|xss-protection|powered-by|forwarded|real-ip|wordjs|request-id|csrf|dns-prefetch-control|permitted-cross-domain-policies|download-options)/;
function pluginHeaderAllowed(name: string): boolean {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) return false;
    const lower = name.toLowerCase();
    return PLUGIN_RESPONSE_HEADERS.has(lower) || (lower.startsWith('x-') && !HOST_X_HEADER_RE.test(lower));
}

// A route reply whose body is bytes (res.send(buffer) in the isolate: a webmail attachment, an export)
// is sent as those bytes, never through res.json (which turned a Buffer into {"type":"Buffer","data":[…]}).
// It is always a DOWNLOAD: Content-Disposition is forced to `attachment` (the plugin's own value is kept
// only when it already says attachment), nosniff and a sandbox CSP stop a browser from rendering it, and
// the Content-Type is the plugin's only when it is a plain `type/subtype` token that a browser does not
// execute, otherwise application/octet-stream. A plugin therefore cannot use this to serve HTML or script on the API origin.
const SAFE_MIME_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
// Types a browser would run as a document or script even from a download: always octet-stream.
const ACTIVE_MIME_RE = /^(?:text\/(?:html|xml|javascript|ecmascript|xsl)|application\/(?:xhtml\+xml|xml|javascript|ecmascript|x-javascript)|image\/svg\+xml|multipart\/x-mixed-replace)$|\+xml$/i;
function pluginBytesReply(res: any, status: number, bytes: Uint8Array, headers: any): void {
    let type = 'application/octet-stream';
    let disposition = 'attachment';
    if (headers && typeof headers === 'object') {
        for (const [k, v] of Object.entries(headers)) {
            if (typeof v !== 'string') continue;
            const lower = k.toLowerCase();
            if (lower === 'content-type') {
                const bare = v.split(';')[0].trim();
                if (SAFE_MIME_RE.test(bare) && !ACTIVE_MIME_RE.test(bare)) type = bare;
            } else if (lower === 'content-disposition') {
                if (/^attachment(?:\s*;|$)/i.test(v) && !/[\r\n]/.test(v) && v.length <= 1024) disposition = v;
            }
        }
    }
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Disposition', disposition);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'private, no-store');
    res.status(status || 200);
    res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
}

function callApi(api: any, method: string, args: any[]) {
    if (!ALLOWED_BRIDGE_METHODS.has(String(method))) throw new Error(`Bridge method not permitted via call: ${method}`);
    const parts = String(method).split('.');
    let ctx: any = null;
    let fn: any = api;
    for (const p of parts) { ctx = fn; fn = fn ? fn[p] : undefined; }
    if (typeof fn !== 'function') throw new Error(`Unknown bridge method: ${method}`);
    return fn.apply(ctx, args);
}

/**
 * Load a plugin/theme into its own isolate — the ONLY entry point; startIsolate below does the work.
 *
 * SAME-SLUG SAFETY LIVES HERE. `isolates` maps a slug to exactly ONE handle, so two overlapping loads of
 * the same slug used to fork two children and the first was simply overwritten: gone from `isolates`,
 * never in `restartTimers`, invisible to listIsolates(), unreachable by unloadIsolatedPlugin and by the
 * theme sweep — yet alive, and still applying every filter and shortcode it had registered. That is
 * ordinary admin behaviour away, not a theoretical race: POST /themes/:slug/activate and
 * POST /plugins/:slug/activate both reach here, and a double-click or two admins overlap two loads.
 *
 * JOIN, don't fork: a second load for a slug already loading returns the FIRST load's promise, so both
 * callers get the same child and there is no second process to strand. (The alternative — fork and tear
 * the previous child down — spawns a process only to kill it, and leaves the loser's caller holding a
 * rejected activation. It survives here only as the backstop at `isolates.set`, for the paths that do not
 * come through an overlapping call at all.) `loading` is written SYNCHRONOUSLY, before the first await, so
 * there is no window in which a concurrent caller can miss the entry.
 *
 * A load naming a DIFFERENT entry file must not join: it waits for the in-flight one to settle and then
 * runs its own, so "load X from this file" never silently returns a child running a different file.
 */
function loadIsolatedPlugin(slug: string, entryFile: string, opts: { supervised?: boolean; readyTimeoutMs?: number } = {}): Promise<any> {
    // The current site's worker of `slug` (multisite: one per site; see isolateKey).
    const siteId = siteContext.currentSiteId();
    const key = isolateKey(slug, siteId);
    const pending = loading.get(key);
    if (pending && pending.entryFile === entryFile) return pending.promise;
    const rec: { promise: Promise<any>; entryFile: string } = {
        entryFile,
        promise: (async () => {
            // Different entry file for a slug already loading: let that load finish (its failure is its
            // own caller's business) so the two children can never overlap, then start ours.
            if (pending) { try { await pending.promise; } catch { /* not our load, not our error */ } }
            try {
                return await startIsolate(slug, siteId, entryFile, opts);
            } catch (e: any) {
                recordLaunchRefusal(key, e);
                throw e;
            }
        })(),
    };
    loading.set(key, rec);
    // Clear only OUR OWN entry: a later load may already have replaced it (the different-entry-file path
    // above overwrites while the earlier one is still settling).
    const clear = () => { if (loading.get(key) === rec) loading.delete(key); };
    rec.promise.then(clear, clear);
    return rec.promise;
}

async function startIsolate(slug: string, siteId: number, entryFile: string, opts: { supervised?: boolean; readyTimeoutMs?: number } = {}): Promise<any> {
    // `slug` is the plugin (its code, manifest, grants, table prefix, route namespace); `key` names THIS
    // worker in every registry of this module (multisite: one per site — see isolateKey).
    const key = isolateKey(slug, siteId);
    // Resolve the memory-cap capabilities ONCE (cached) before building the child, so the spawn path is
    // chosen synchronously inside the executor below. cgroup (preventive) is preferred over rlimit (loose).
    const cgroupOk = await probeCgroupCap();
    const capKb = cgroupOk ? null : await probeOsMemoryCap();
    // Settle this platform's native confinement before argv is built.
    await probePlatformConfinement();
    let requireHardening = true;
    try { requireHardening = require('../config/app').sandbox?.requireHardening !== false; } catch { /* fail closed */ }
    const requireNativeSandbox = nativeSandboxRequired({
        configured: requireHardening,
        platform: process.platform,
        tsNode: __filename.endsWith('.ts'),
    });
    // The source-mode worker is launched without the production flags (permission model, code-generation
    // block), so it never starts a plugin on a server that says it is production, whatever the platform.
    if (__filename.endsWith('.ts') && process.env.NODE_ENV === 'production' && !isTestRun(process.env)) {
        log.warn({ slug: logSafe(slug) }, `[Sandbox] refusing to launch isolated plugin '${logSafe(slug)}': NODE_ENV=production but the server runs the TypeScript sources. Run \`npm run build\` and start the compiled build.`);
        throw require('./sandbox-refusal').sandboxUnavailable(slug, {
            mechanism: platformKernelMechanism(), state: sandboxPlatformState,
            reason: 'This production server is running the TypeScript sources instead of the compiled build, so isolated plugins cannot be started with their production confinement. Run `npm run build` and restart WordJS.',
            failure: null,
        });
    }
    // FAIL-CLOSED: if the operator requires the OS backstop, REFUSE to launch when it isn't actually ACTIVE
    // (no such mechanism here, disabled, or the probe failed) instead of silently degrading to
    // JS-guards-only isolation.
    //
    // The gate asks about the mechanism native to this platform, using the same state vocabulary on all OSes.
    if (sandboxPlatformState !== 'active') {
        if (requireNativeSandbox) {
            const mech = platformKernelMechanism();
            const fix = mech === 'landlock' ? `Use a supported Linux kernel with Landlock and /usr/bin/perl (currently '${logSafe(linuxZeroConfState)}': ${logSafe(linuxZeroConfNote)})`
                : mech === 'appcontainer' ? 'Enable sandbox.useAppContainer on this Windows host (and check the [Sandbox] AppContainer warning in the log for the check that failed)'
                : mech === 'seatbelt' ? 'Enable sandbox.useSeatbelt on this macOS host (and check the [Sandbox] Seatbelt warning in the log for the check that failed)'
                : `No kernel confinement mechanism exists for platform '${logSafe(process.platform)}'`;
            // The operator's log keeps the full sentence, escape hatch included. What is THROWN is the
            // structured refusal (core/sandbox-refusal.ts): POST /plugins/:slug/activate answers it as
            // 409 `sandbox_unavailable` with the reason and the action, instead of a bare 500 that
            // left the administrator with "failed" and nothing to act on.
            log.warn({ slug: logSafe(slug), mech, sandboxPlatformState, fix }, `[Sandbox] refusing to launch isolated plugin '${logSafe(slug)}': sandbox.requireHardening is ON but this host's kernel confinement (${mech}) is '${sandboxPlatformState}' (not ACTIVE). ${fix}, or explicitly set sandbox.requireHardening=false to permit an unsafe compatibility fallback.`);
            throw nativeGateRefusal(slug, mech, sandboxPlatformState);
        }
    }
    const jobCapOk = await probeJobObjectCap();     // preventive memory cap on Windows (Job Object); false elsewhere
    // Cross-platform capability confinement, layered inside Landlock/AppContainer/Seatbelt. null means
    // unavailable on this Node (or explicitly opted out); the native OS boundary remains independently
    // mandatory under the default fail-closed policy.
    const permFlag = await probePermissionModel();
    // What a network-GRANTED plugin needs under that model on this Node (null: nothing). Probed once and
    // awaited here, before the grant is read below, so the grant read and the argv stay synchronous.
    const netPermFlags = (permFlag && !__filename.endsWith('.ts')) ? await probeNetPermission() : null;
    // -- LAUNCH INPUTS ----------------------------------------------------------------------------
    // Everything from here down to `childStdio` used to be the first half of the Promise executor
    // below, and it is moved out UNCHANGED: it is pure, synchronous argv / env / stdio construction
    // that never referenced `resolve` or `reject`. It was moved for exactly one reason -- one launch
    // path (the Windows AppContainer relay) cannot be started synchronously, and it needs precisely
    // these values. Building them here lets that one path be AWAITED before the executor begins,
    // instead of duplicating the construction or deferring the spawn. No behaviour on any platform
    // changes: the same values are computed in the same order and consumed by the same branches.
    // In dev we run via ts-node and the worker must too (core is .ts); compiled, no flag needed.
    // Pass ONLY the ts-node register flag — forwarding all of process.execArgv trips Worker's
    // execArgv allowlist.
    const execArgv = __filename.endsWith('.ts') ? ['-r', TS_NODE_REGISTER] : [];
    // DEFAULT-ON V8 hard block on runtime code generation (eval / new Function(string)) in the plugin
    // worker. The AST scanner catches eval/Function statically at install, but it does NOT scan the
    // plugin's dist/ (browser-bundle dir) — a plugin that require()s ./dist/x.js (now blocked at the
    // worker require boundary, but belt-and-suspenders) could ship an eval-constructed, un-vetted
    // payload there. Blocking codegen at the ENGINE level closes that class regardless of where the
    // code lives. On by default; an operator can opt OUT with config.sandbox.blockCodeGen === false
    // (e.g. for a trusted plugin whose deps genuinely need Function()). NEVER under ts-node (dev needs
    // codegen to compile TS).
    let blockCodeGen = true;
    try { const s = require('../config/app').sandbox; if (s && s.blockCodeGen === false) blockCodeGen = false; } catch { /* config unavailable → keep default-on */ }
    if (!__filename.endsWith('.ts') && blockCodeGen) execArgv.push('--disallow-code-generation-from-strings');
    // Pass an explicit, secret-free env ALLOWLIST instead of inheriting the full host environment:
    // the worker reaches config/secrets only via the RPC bridge, so app secrets in env
    // (JWT_SECRET, DB creds, STRIPE_KEY, …) must never enter the worker's process.env. This is
    // default-deny, unlike the in-worker name-pattern denylist (getProtectedEnv).
    // HOMEDRIVE/HOMEPATH are DELIBERATELY excluded: together they are the host account's home path
    // (C:\Users\<username>), i.e. the exact host-identity recon that installOsSandboxScrub neutralises on
    // os.homedir()/os.userInfo() — leaving them in process.env made the two surfaces disagree and handed
    // an ungranted plugin the operator's username for free. Nothing in the child needs them. TEMP/TMP/
    // TMPDIR stay (Node's os.tmpdir() default reads them, and the plugin's own tmp is a separate grant).
    const SAFE_ENV_KEYS = ['NODE_ENV', 'TZ', 'LANG', 'LC_ALL', 'PATH', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'OS', 'COMSPEC', 'TS_NODE_PROJECT'];
    const workerEnv: Record<string, string> = {};
    for (const k of SAFE_ENV_KEYS) { if (process.env[k] !== undefined) workerEnv[k] = process.env[k] as string; }
    // OS-ISOLATION: run the untrusted plugin in a SEPARATE OS PROCESS, not a worker_thread. A worker
    // shares the host process's heap+rss, so an off-heap (Buffer) OOM or a hard V8 crash in the worker
    // takes down the HOST; a child has its OWN process + heap, so a crash, OOM, or heap escape is
    // contained to the child and the host always survives. The network grant is resolved HERE at
    // spawn (re-resolved on reload) so the child's network policy matches the current admin grant;
    // config travels in argv[2] (no secrets); env is the same secret-free allowlist.
    // Recorded from the SAME synchronous read of the grant/egress maps as the cfg below, so the
    // fingerprint is exactly the policy this child is being born with (see spawnPolicies).
    const spawnFp = policyFingerprintFor(slug);
    if (spawnFp !== undefined) spawnPolicies.set(key, spawnFp); else spawnPolicies.delete(key);
    const netGranted = isNetworkGrantedFor(slug);
    // allowedHosts only matters for a network-granted plugin (a non-network plugin has no egress at all);
    // pushed into cfg so the child installs it as its egress-guard allowlist. Empty ⇒ allow-all-public.
    // Egress fail-CLOSED (audit F-06): if the egress policy could not be loaded (DB/options failure), a
    // network-granted plugin must NOT fall back to allow-all-public — signal deny-all so the child reaches
    // ZERO public hosts (private/loopback stay blocked) until the policy reloads. A successfully-loaded but
    // empty policy keeps the intended allow-all-public behavior (no regression).
    const egressDenyAll = netGranted && !egressPolicyLoaded();
    // The filesystem grant travels the same way and for the same reason (see fsGrantsFor): the child
    // cannot look it up, so the host answers for it. io-guard reads fsRead/fsWrite out of this blob.
    const fsGrant = fsGrantsFor(slug);
    // The same path declaration feeds every OS sandbox, Node's permission model and io-guard.
    const APP_ROOT = path.resolve(__dirname, '..', '..');
    const nativePaths = sandboxPaths(APP_ROOT, slug, __dirname, siteId);
    // Source-only workers preload ts-node, which reads both the project config and the package scope
    // before it can compile the worker. Keep them separate from the directory roots: granting APP_ROOT
    // just to reach these two files would expose wordjs-config.json, databases and every sibling plugin
    // to untrusted development code.
    const tsNodeProjectFiles = __filename.endsWith('.ts')
        ? [path.join(APP_ROOT, 'tsconfig.json'), path.join(APP_ROOT, 'package.json')]
        : [];
    // ── macOS: the child gets a DETERMINISTIC working directory, and ts-node is told where its
    // ── config is. This is what makes an isolated plugin start on macOS at all. ───────────────────
    //
    // Measured on a real macOS runner (backend/scripts/diagnose-macos-isolate.mjs):
    //
    //     L0 bare fork ......... BOOTED     L2 + Seatbelt ......... DIED
    //     L1 + prlimit cap ... BOOTED     L6 compiled + Seatbelt  BOOTED
    //
    //     Error: EPERM: operation not permitted, uv_cwd
    //         at findAndReadConfig (ts-node/dist/configuration.js)
    //
    // ts-node calls process.cwd() to locate tsconfig.json, and macOS resolves a working directory by
    // READING each of its ancestors — which the profile withholds on purpose, because that is where
    // wordjs-config.json, the databases and every sibling plugin live.
    //
    // The remedy is the one other macOS sandboxes use: enter the sandbox with the working directory at
    // the filesystem root, which has no ancestors left to resolve, so getcwd() cannot fail. Chromium's
    // Seatbelt design document describes exactly this. It pairs with TS_NODE_PROJECT below, because a
    // cwd of "/" leaves ts-node searching for tsconfig.json from "/" and never finding it; the ts-node
    // docs give that variable as the way to name the file and skip the search.
    //
    // BOTH HALVES ARE REQUIRED, and that was measured too: cwd="/" alone is candidate C1, and it DIES.
    //
    // WHY NOT WIDEN THE PROFILE. Granting the ancestors also works — it was committed first, as
    // candidate C3, and it boots. It is simply the more expensive answer: it hands a confined plugin a
    // listing of every directory above the app root. This costs nothing at all, so the grant came out.
    //
    // Scoped to darwin because it is a macOS kernel behaviour: Landlock does not gate getcwd, and the
    // AppContainer path already sets its own working directory. Worth recording and NOT fixed here: on
    // Linux the child still inherits whatever directory the server was started from, so this class of
    // failure has always been sensitive to how WordJS was launched.
    // Start the child in the filesystem ROOT on the POSIX paths, not in the host's working directory.
    // On macOS this is required (Seatbelt withholds the cwd ancestors, so getcwd() would EPERM — see the
    // ts-node preload note); on Linux it is defence-in-depth: process.cwd() no longer discloses the
    // deployment path and cwd-relative resolution has nothing to resolve against. The plugin already
    // learns its own directory from __filename, so nothing is hidden that mattered — but the child's
    // starting point should be the least informative directory there is. Windows keeps the default: the
    // AppContainer path is launched by the relay and the source-mode worker is exempt from confinement.
    const childCwd = (process.platform === 'darwin' || process.platform === 'linux') ? path.parse(APP_ROOT).root : undefined;
    // The other half, and it is not optional: with the working directory at the filesystem root,
    // ts-node has nowhere to search for tsconfig.json, so it is named outright. Source mode only — a
    // compiled worker never loads ts-node. Listed in SAFE_ENV_KEYS so the child's own environment prune
    // keeps it, rather than relying on the preload happening to run before that prune.
    if (__filename.endsWith('.ts')) workerEnv.TS_NODE_PROJECT = path.join(APP_ROOT, 'tsconfig.json');

    const storageEnabled = fsGrant.read || fsGrant.write;
    // Private capability storage is created only for a plugin that currently holds that capability.
    // Own-dir private storage remains the compatibility floor for zero-permission plugins.
    if (storageEnabled) for (const dir of nativePaths.storage) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Another site's worker never writes its (shared) code directory — its storage is its own (sandbox-paths).
    // In its place it keeps ONE always-present write zone: its site's private data directory, created here.
    // The native layers need at least one existing zone (the Linux shim refuses an argv with none, and
    // site 1's floor — the code directory — always exists); what plugin code may actually write there is
    // still decided by io-guard and the filesystem grant, exactly as for site 1's private storage.
    if (!nativePaths.ownWritable) fs.mkdirSync(nativePaths.storage[0], { recursive: true, mode: 0o700 });
    // The code and manifest about to run must be the ones the host installed (core/plugin-integrity).
    const integrity = require('./plugin-context').runAsHost(() => require('./plugin-integrity').verifyPluginIntegrity(APP_ROOT, slug));
    if (!integrity.ok) {
        log.warn({ slug: logSafe(slug) }, `[Sandbox] refusing to launch '${logSafe(slug)}': ${logSafe(integrity.reason)}. Update or reinstall it from Plugins, or accept its current files in Site Health.`);
        throw require('./sandbox-refusal').sandboxUnavailable(slug, {
            mechanism: platformKernelMechanism(), state: sandboxPlatformState,
            reason: 'The files of this plugin changed since WordJS installed it, so it was not started. Update or reinstall it from Plugins, or, if you changed them yourself, accept its current files in Site Health.',
            failure: null,
        });
    }
    if (integrity.recorded) log.info({ slug: logSafe(slug) }, `[Sandbox] '${logSafe(slug)}': recorded the fingerprint of its code and manifest.`);
    // Site 1: the code directory is read-only, and its `data` folder is a link to the plugin's own data
    // directory (core/plugin-own-data), migrated there on first launch. Failing that, the plugin is not
    // started at all: without its data it would start empty (mail-server would mint a new key).
    if (nativePaths.ownWritable) {
        try {
            const outcome = require('./plugin-context').runAsHost(() => require('./plugin-own-data').prepareOwnDataLink(APP_ROOT, slug));
            if (outcome === 'migrated' || outcome === 'merged') log.info({ slug: logSafe(slug), outcome }, `[Sandbox] '${logSafe(slug)}': its data/ folder now lives in its private data directory (the code folder is read-only).`);
        } catch (e: any) {
            log.warn({ slug: logSafe(slug), err: e }, `[Sandbox] refusing to launch '${logSafe(slug)}': its data folder could not be linked (${logSafe(e && e.message)}).`);
            throw require('./sandbox-refusal').sandboxUnavailable(slug, {
                mechanism: platformKernelMechanism(), state: sandboxPlatformState,
                reason: 'The data folder of this plugin could not be moved out of its code folder, so it was not started (its data is untouched). Check that WordJS can write the plugin folder and data/plugin-own/.',
                failure: e && e.message, cause: e,
            });
        }
    }
    const sandboxWritable = nativePaths.ownWritable
        ? [nativePaths.ownData, ...(fsGrant.write ? nativePaths.storage : [])]
        : Array.from(new Set([nativePaths.storage[0], ...(fsGrant.write ? nativePaths.storage : [])]));
    const sandboxReadable = Array.from(new Set([
        ...nativePaths.readOnly,
        ...(storageEnabled ? nativePaths.storage : []),
        ...sandboxWritable,
    ]));
    const storage = Object.freeze({ data: nativePaths.storage[0], logs: nativePaths.storage[1], tmp: nativePaths.storage[2] });
    // envAllow travels so the CHILD can finish enforcing this list. Passing an explicit env to spawn is
    // not sufficient on Windows: libuv merges a set of "required" variables into every environment block
    // it builds, so an isolated plugin was measurably receiving LOGONSERVER / SYSTEMDRIVE / USERDOMAIN /
    // USERNAME / USERPROFILE — the host's account, home path, AD domain and domain controller — none of
    // which this list grants. No secret leaked (a host-only marker does not survive), but the guarantee
    // written above did not hold, and reconnaissance is what a plugin does before anything else.
    // The list is SENT rather than restated in the worker: two copies of an allow-list is two policies.
    // Per-spawn frame nonce: the host TRUSTS an inbound control frame by its `kind` alone, so the whole
    // sandbox depends on only the worker being able to write to the IPC channel. It is not — a plugin
    // inherits fd 3 and can reach it several ways (a socket built over the fd, a path-less fs write stream,
    // a raw fs.writeSync(3,…)); blocking each is whack-a-mole. Instead, AUTHENTICATE the origin: the worker
    // stamps every frame it emits with this secret, the host drops any inbound frame that lacks it, and the
    // worker scrubs the secret out of process.argv before plugin code runs, so a forged frame written
    // straight to fd 3 by plugin code can never carry it. Closes the frame-forge class regardless of vector.
    // The secret is NOT part of the command line: argv is what the kernel shows in `ps` and in
    // /proc/<pid>/cmdline, and rewriting process.argv inside the child does not change that copy. It is the
    // FIRST message the host sends on the channel (see 'wjs-frame-nonce' below), which the worker reads
    // before it loads a single line of plugin code.
    const frameNonce = require('crypto').randomBytes(24).toString('base64url');
    const childCfg = JSON.stringify({ slug, entryFile, coreDir: __dirname, network: netGranted, allowedHosts: (netGranted && !egressDenyAll) ? getEgressAllowlistFor(slug) : [], egressDenyAll, fsRead: fsGrant.read, fsWrite: fsGrant.write, storage, site: siteId, envAllow: SAFE_ENV_KEYS });
    const HEAP_FLAG = '--max-old-space-size=256'; // caps the JS HEAP; cgroup/rlimit/poll cap TOTAL memory
    // RSS_BUDGET_BYTES (resident budget — cgroup memory.max AND the /proc poll AND the Job-Object cap) is
    // module-scoped now, shared with cgroupResourceProps() so the probe and this launch never disagree.
    // structured-clone IPC (serialization 'advanced') preserves Buffer/Date/Map; the JSON default
    // (and a raw JSON channel) would lose them — match the worker_threads postMessage fidelity.
    // PIPE the child's stdout/stderr (was 'inherit') so a plugin console.log flood can't stream
    // straight to the operator's (possibly unbounded) log sink → disk-fill. attachLogLimiter forwards
    // them slug-tagged through a per-plugin rate/volume cap. stdin is IGNORED (=/dev/null): plugins
    // never read the operator's stdin/tty, so don't hand it to them. fd3 = ipc.
    const IPC_STDIO: any = ['ignore', 'pipe', 'pipe', 'ipc'];
    // Hand the SAME policy to Node's permission model, so reads are scoped to narrow core, dependency,
    // plugin and private-storage roots, and writes are scoped to exactly the zones
    // io-guard already permits — so this is behaviour-neutral for a well-behaved plugin and a hard
    // wall for one that is not. child_process / worker_threads / native addons / WASI are simply not
    // granted, which denies them in C++ rather than through a JS proxy that has to be kept in sync.
    //
    // NOT under ts-node: dev compiles TypeScript in-process and needs broader access than a
    // production child does. Same carve-out as blockCodeGen above, and for the same reason — the
    // production path is the one that has to be tight.
    //
    // NETWORK depends on the Node release (see probeNetPermission). Before Node 25 the model has no
    // network permission: `--allow-net` is a bad option there (exit 9 — it once stopped every
    // network-granted plugin from activating), so it must never be sent blind. From Node 25 the model
    // denies all network unless `--allow-net` is passed, so a network-granted plugin needs it to open any
    // socket at all. netPermFlags is what the probe verified this Node needs, and it is added ONLY for a
    // plugin holding the network grant. The flag is all-or-nothing; the JS egress guard remains the
    // authority on where a granted plugin may connect, and the native sandbox on whether IP sockets exist.
    if (permFlag && !__filename.endsWith('.ts')) {
        // Node's permission model checks the path AS WRITTEN (it does not resolve links), so the `data` link
        // is named as well; every kernel layer checks its target, which is the own data directory above.
        const nodeWritable = nativePaths.ownWritable ? [...sandboxWritable, nativePaths.ownDataLink] : sandboxWritable;
        // No --allow-net: the child opens no socket (the host egress tunnel carries a granted plugin's traffic).
        execArgv.push(...permissionModelArgv({ permFlag, readable: sandboxReadable, writable: nodeWritable, netGranted: false, netFlags: netPermFlags }));
    }
    const childStdio: any = IPC_STDIO;
    // -- LINUX ZERO-CONFIGURATION CONFINEMENT (Landlock + seccomp-bpf) -----------------------------
    // This is a PREFIX, like Seatbelt, so it sits in the same argv slot and
    // composes with everything already there:
    //   · the memory-cap launcher — `prlimit --as=N --nofile=M -- <prefix> node …`. prlimit sets both
    //     rlimits and execs perl; perl applies Landlock+seccomp to ITSELF and execs node. Rlimits survive
    //     execve, so the caps still bite the process that matters.
    //   · the cgroup scope — the prefix sits inside `systemd-run
    //     --scope … -- env -u … <prefix> node …`, under the same MemoryMax/CPUQuota.
    //   · the permission-model flags and --disallow-code-generation-from-strings are part of `execArgv`,
    //     which travels in `nodeArgs` after the shim's `--`, so they reach node unchanged.
    //   · the fork-style IPC fd survives, because perl exec()s and never forks or touches the descriptor
    //     table — and that is the ONE property this module refuses to assume: probeLinuxZeroConf()
    //     requires a full process.send() round-trip through this exact prefix shape before it may report
    //     'active', so an fd-3 that did not survive means this branch is never reached at all.
    // A consequence of the exec: child.pid IS node's pid, so the
    // resident-RSS poll below reads /proc/<child.pid>/statm directly, with no subtree walk and no
    // orphan-reparenting window.
    const linuxFloor = linuxFloorDecision({ platform: process.platform, zeroConf: linuxZeroConfState, netGranted });
    let zeroConfPre: string[] = [];
    if (linuxFloor.layer === 'landlock') {
        try {
            const lz = require('./sandbox-linux');
            const fsx = require('fs');
            // MISSING ZONES ARE SKIPPED, and this is not a nicety — it is a divergence between the two
            // launches that would otherwise turn a working plugin into a failing load. `sandboxWritable`
            // names the io-guard zones an install MAY have; a fresh one has no logs/ or os-tmp/ until
            // something writes there, and a plugin isolate is often the first thing that does. The shim has no
            // affordance: Landlock has to OPEN each path to grant it, so a missing zone makes it fail
            // CLOSED with exit 79 and the child never runs at all.
            //   The probe cannot catch this: it grants a mkdtemp zone, which always exists. So it is
            // handled here, at the only place that knows the real zones — and it is a FILTER rather than
            // a create, because this module must not be the thing that decides an io-guard zone exists.
            const zones = sandboxWritable.filter((d: string) => { try { return fsx.statSync(d).isDirectory(); } catch { return false; } });
            // Read roots get the same treatment for the same reason (the shim fails closed on a read root
            // it cannot grant). Both entries below normally exist, so this only bites a broken install —
            // where a missing required runtime root means the child could not have loaded anyway.
            const homeDir: string = (() => { try { return require('os').homedir() || ''; } catch { return ''; } })();
            const runtimeRoots = lz.linuxRuntimeRoots(process.execPath, APP_ROOT, homeDir);
            const roots = [...sandboxReadable, ...tsNodeProjectFiles, ...runtimeRoots]
                .filter((d) => { try { const st = fsx.statSync(d); return st.isDirectory() || st.isFile(); } catch { return false; } });
            if (!zones.length) {
                // Every zone gone is not a tighter sandbox, it is an unlaunchable one: the plugin could
                // not write its own directory. Take the standard launch and say so, rather than emitting
                // an argv whose only possible outcome is a failed load.
                throw new Error('none of the io-guard write zones exist on this install');
            }
            zeroConfPre = [lz.PERL_BIN, ...lz.shimArgs({
                // The io-guard write zones, THE SAME ARRAY --allow-fs-write
                // scopes, minus the ones that are not on disk. Not re-derived: four independent lists of
                // "what a plugin may write" drift, and it is always the loosest one that decides.
                zone: zones,
                denyNetwork: linuxFloor.denyNetwork,
                // The Node runtime prefix is REQUIRED, not a nicety: the shim deliberately does not grant
                // /home, so an nvm/asdf/fnm install (…/versions/node/vX/bin/node) would be unreadable and
                // the child would never boot. For a /usr/bin/node it lands on /usr, which the shim grants
                // anyway — harmless where redundant, load-bearing where it is not.
                readRoot: roots,
                execRoot: [process.execPath],
                nodeArgs: [],
            })];
        } catch (e: any) {
            if (requireNativeSandbox) {
                log.warn({ slug: logSafe(slug), err: e }, `[Sandbox] refusing to launch isolated plugin '${logSafe(slug)}': the certified Linux sandbox argv could not be built`);
                throw require('./sandbox-refusal').sandboxUnavailable(slug, {
                    mechanism: 'landlock', state: linuxZeroConfState,
                    reason: 'The Linux kernel sandbox is certified on this server, but the confinement for this plugin could not be built.',
                    failure: e && e.message, cause: e,
                });
            }
            zeroConfPre = [];
            log.warn({ slug: logSafe(slug), err: e }, `[Sandbox] Linux sandbox construction failed for '${logSafe(slug)}' (${logSafe(e && e.message)}); sandbox.requireHardening=false permits the unsafe compatibility fallback.`);
        }
    }
    // -- PLATFORM KERNEL CONFINEMENT (Windows / macOS) --------------------------------------------
    // This is where a Windows or macOS child either goes through its platform's kernel layer, or takes
    // EXACTLY the launch it took before those layers existed.
    //
    // `use === false` is the load-bearing case and it is deliberately the cheap one: nothing is added to
    // argv, nothing extra is spawned, and every branch in the executor below runs byte-identically to
    // today. A layer whose probe did not certify this host must cost the plugin nothing at all.
    const platformLaunch = platformLaunchDecision({
        platform: process.platform,
        state: sandboxPlatformState,
        netGranted,
        tsNode: __filename.endsWith('.ts'),
    });
    // macOS: the profile is built HERE — synchronously, mutating nothing — so that both Seatbelt-aware
    // spawn branches below share ONE profile string. Two builders would be two chances for the kernel's
    // write set and the JS guard's write set to drift, and it is always the looser one that matters.
    let seatbeltPre: string[] = [];
    const nativeNodePath = process.execPath;
    if (platformLaunch.use && platformLaunch.mechanism === 'seatbelt') {
        try {
            const mac = require('./sandbox-macos');
            // One profile for every plugin: no network of its own (a network-granted plugin's connections
            // go through the host egress tunnel).
            const profile = mac.buildSeatbeltProfile({
                writableDirs: sandboxWritable,
                readOnlyDirs: sandboxReadable,
                readOnlyFiles: tsNodeProjectFiles,
                denyNetwork: true,
                appRoot: APP_ROOT,
                nodePath: process.execPath,
            });
            const profileProblems = mac.auditProfile(profile);
            if (profileProblems.length > 0) {
                throw new Error(`Seatbelt profile audit failed (${profileProblems.length} invariant violation(s))`);
            }
            // seatbeltArgs() returns ARGUMENTS, not a command line, so the
            // caller decides where they sit. `[sandbox-exec, '-p', <profile>]` composes in front of the
            // node argv, INCLUDING after the `prlimit … --`
            // memory-cap launcher: two execs in a row, and fd 3 (NODE_CHANNEL_FD) survives both, because
            // neither is a fork and neither touches the descriptor table. Each leg is separately
            // probe-verified with its own IPC round-trip — the prlimit leg by probeOsMemoryCap, the
            // sandbox-exec leg by probeSeatbelt — which is the only reason this composition is asserted
            // rather than assumed.
            seatbeltPre = [mac.SEATBELT_BIN, ...mac.seatbeltArgs(profile, [])];
        } catch (e: any) {
            if (requireNativeSandbox) {
                log.warn({ slug: logSafe(slug), err: e }, `[Sandbox] refusing to launch isolated plugin '${logSafe(slug)}': the certified Seatbelt profile could not be built`);
                throw require('./sandbox-refusal').sandboxUnavailable(slug, {
                    mechanism: 'seatbelt', state: sandboxPlatformState,
                    reason: 'The macOS Seatbelt sandbox is certified on this server, but the profile for this plugin could not be built.',
                    failure: e && e.message, cause: e,
                });
            }
            seatbeltPre = [];
            log.warn({ slug: logSafe(slug), err: e }, `[Sandbox] Seatbelt profile construction failed for '${logSafe(slug)}' (${logSafe(e && e.message)}); sandbox.requireHardening=false permits the unsafe compatibility fallback.`);
        }
    }
    // Windows: the ONE launch in this module that cannot start synchronously. The contained child is
    // created by a PowerShell relay (CreateProcessW + SECURITY_CAPABILITIES), and its pid only exists once
    // that relay has returned — which is why the argv/env construction above was moved out of the executor.
    // Awaited HERE so the executor below still receives a ready ChildProcess and stays synchronous.
    let acLaunch: { child: any; containedPid: number | null } | null = null;
    if (platformLaunch.use && platformLaunch.mechanism === 'appcontainer') {
        try {
            acLaunch = await launchAppContainerChild(slug, siteId, APP_ROOT, {
                args: [...execArgv, HEAP_FLAG, WORKER_FILE, childCfg],
                // No cwd here: launchAppContainerChild takes a typed options object and sets the
                // container's working directory itself. The blanket insertion that gave the four real
                // spawn branches their cwd reached this one too, and tsc refused it.
                env: workerEnv,
                stdio: childStdio,
                // No network capability for any plugin: a network-granted one reaches the network through the
                // host egress tunnel, so no Windows setting is involved.
                allowNetwork: false,
                allowPrivateNetwork: false,
                zones: { traverse: nativePaths.traverse, readExec: sandboxReadable, write: sandboxWritable, storage: nativePaths.storage },
            });
        } catch (e: any) {
            if (requireNativeSandbox) {
                log.warn({ slug: logSafe(slug), err: e }, `[Sandbox] refusing to launch isolated plugin '${logSafe(slug)}': the certified AppContainer launch failed`);
                throw require('./sandbox-refusal').sandboxUnavailable(slug, {
                    mechanism: 'appcontainer', state: sandboxPlatformState,
                    reason: 'The Windows AppContainer sandbox is certified on this server, but the container for this plugin could not be created.',
                    failure: e && e.message, cause: e,
                });
            }
            acLaunch = null;
            log.warn({ slug: logSafe(slug), err: e }, `[Sandbox] AppContainer launch failed for '${logSafe(slug)}' (${logSafe(e && e.message)}); sandbox.requireHardening=false permits the unsafe compatibility fallback.`);
        }
        // NOTE ON WHAT IS *NOT* RETRIED. This catch covers a failure to CREATE the contained child at all
        // (no SID, the relay produced nothing). If the relay starts and the contained node then dies —
        // exit 121, a missing grant, a plugin whose dependencies do not survive --preserve-symlinks — that
        // is an ordinary failed load and it fails LOUDLY, through failLoad, with the relay's WJSAC line
        // forwarded to the operator's log by attachLogLimiter. It is deliberately NOT retried unconfined:
        // "widen the sandbox until the plugin starts" is how a confinement layer stops meaning anything,
        // and the probe already proved this exact launch shape works on this host. The cost of that
        // strictness is intentional: the default-on production contract refuses a plugin whose native
        // container cannot be created instead of widening its authority until it starts.
    }
    return new Promise((resolve, reject) => {
        let child: any;
        let cgroupUnit: string | null = null;
        // The pid of the process that is ACTUALLY the plugin, when it is not `child.pid`. On the
        // AppContainer path `child` is the PowerShell RELAY and node runs inside the container — the same
        // shape the cgroup path already has, where `child.pid` is systemd-run. Null everywhere else.
        const containedPid: number | null = acLaunch ? acLaunch.containedPid : null;
        if (acLaunch) {
            // WINDOWS AppContainer: the child was created above (the relay is asynchronous) and it is
            // already wired to a fork-style IPC channel at 'advanced' fidelity — the plugin-worker
            // protocol crosses it UNCHANGED, which is the single measured fact this whole layer rests on.
            // Nothing else in this executor needs to know: `child` behaves like any other ChildProcess.
            //
            // TEARDOWN is by kernel refcount, not by pid: the relay holds the only handle to a Job Object
            // carrying JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so killing the relay kills the contained node —
            // This gives deterministic teardown: the job limit is set before the child's first instruction.
            child = acLaunch.child;
        } else if (cgroupOk) {
            // PREVENTIVE cgroup v2 caps: run the child in a transient --user scope with MemoryMax (the kernel
            // OOM-kills it by construction at the resident budget — no poll race; blast radius = the child)
            // and, when configured, CPUQuota (the anti-DoS core cap). cgroupResourceProps() is the SAME set
            // the probe validated, so activation guarantees these exact caps start. --scope runs node as a
            // direct child of systemd-run, inheriting the IPC fd (probe-verified); child.pid is systemd-run
            // and the kernel is the cap, so the /proc poll is skipped below.
            cgroupUnit = `wjp-${key.replace('theme:', 'theme-').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}-${process.pid}-${++cgroupSeq}.scope`;
            // F-04: give the systemd-run CLIENT the session-bus vars (cgroupClientEnv) so `--user` connects
            // to the per-user manager, then SCOPE_ENV_STRIP (`env -u …`) removes them again inside the scope
            // so the plugin process's env is exactly workerEnv (bus vars never leak to the plugin).
            child = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--unit', cgroupUnit,
                ...cgroupResourceProps(), '--',
                ...SCOPE_ENV_STRIP,
                ...zeroConfPre, process.execPath, ...execArgv, HEAP_FLAG, WORKER_FILE, childCfg],
                { stdio: childStdio, serialization: 'advanced', env: cgroupClientEnv(workerEnv) });
        } else if (capKb) {
            // KERNEL-capped path: prlimit sets RLIMIT_AS (and RLIMIT_NOFILE), then execs node KEEPING the
            // inherited IPC fd (NODE_CHANNEL_FD + serialization mode are injected into the child env by the
            // 'ipc' stdio and survive the exec). argv after `--` = [node, …execArgv, HEAP_FLAG, WORKER, cfg],
            // so cfg lands at process.argv[2] exactly like fork(WORKER,[cfg]). No shell is involved.
            // Each platform contributes at most one native prefix. Current macOS does not reach this
            // branch because its enforcement probe correctly rejects Darwin's inert RLIMIT_AS alias.
            // Two prefixes, ONE slot, and at most one is non-empty: Seatbelt on macOS, Landlock on Linux.
            //   prlimit --as=N --nofile=M -- /usr/bin/perl <shim> <zones> 1 -- node …
            // i.e. prlimit sets the rlimits and execs perl, which confines ITSELF and execs node. Three
            // execs at most, no fork, no change to the descriptor table — so fd 3 (the IPC socketpair)
            // reaches node exactly as it does through prlimit alone.
            const nodeArgv = [...seatbeltPre, ...zeroConfPre, nativeNodePath, ...execArgv, HEAP_FLAG, WORKER_FILE, childCfg];
            // Also cap file descriptors (RLIMIT_NOFILE, per-process) alongside the RLIMIT_AS memory backstop,
            // so a plugin can't exhaust the host fd table, wherever the probe found the host allows it.
            // probeOsMemoryCap returned a number, so prlimit was found and is the launcher it validated.
            child = spawn(prlimitPath() as string, [...rlimitArgs(capKb, osCapNofile), ...nodeArgv], {
                stdio: childStdio,
                serialization: 'advanced',
                env: workerEnv,
                cwd: childCwd,
            });
        } else if (seatbeltPre.length) {
            // macOS with a CERTIFIED Seatbelt profile but no RLIMIT_AS wrapper on this host: launch node
            // THROUGH sandbox-exec directly.
            // sandbox-exec applies the profile to its own process and then execve()s node, so the
            // fork-style IPC fd survives — the property probeSeatbelt() exists to prove, and refuses to
            // report 'active' without.
            child = spawn(seatbeltPre[0], [...seatbeltPre.slice(1), nativeNodePath, ...execArgv, HEAP_FLAG, WORKER_FILE, childCfg], {
                stdio: childStdio,
                serialization: 'advanced',
                env: workerEnv,
                cwd: childCwd,
            });
        } else if (zeroConfPre.length) {
            // LINUX with the zero-config floor certified but no RLIMIT_AS wrapper on this host (no usable
            // `sh`, or probeOsMemoryCap failed): launch node THROUGH the shim directly, the same way the
            // Seatbelt branch above does. perl applies Landlock
            // and seccomp to its own process and then execve()s node, so the fork-style IPC fd survives —
            // the property probeLinuxZeroConf() exists to prove and refuses to report 'active' without.
            //
            // child.pid is NODE here, not a wrapper, because the exec replaces perl rather than forking.
            // The reactive RSS poll can therefore read /proc/<child.pid>/statm directly.
            child = spawn(zeroConfPre[0], [...zeroConfPre.slice(1), process.execPath, ...execArgv, HEAP_FLAG, WORKER_FILE, childCfg], {
                stdio: childStdio,
                serialization: 'advanced',
                env: workerEnv,
                cwd: childCwd,
            });
        } else {
            // No kernel cap available (Windows, or sh/rlimit absent): plain fork. Process separation still
            // protects the host; the /proc RSS poll below caps memory where available.
            child = fork(WORKER_FILE, [childCfg], {
                execArgv: [...execArgv, HEAP_FLAG],
                env: workerEnv,
                cwd: childCwd,
                stdio: childStdio,
                serialization: 'advanced',
            });
        }
        // The frame nonce, as the first message on the channel (it is not in argv; see childCfg). Queued by
        // Node until the child attaches its channel, so it always precedes any other host message.
        try { child.send({ kind: 'wjs-frame-nonce', nonce: frameNonce }); } catch { /* child already gone: the load fails on its own */ }
        // Record the pid as OURS-and-alive from the moment it exists (see livePids): the registry entry
        // below is not evidence of a running process, and every teardown path needs an answer that is.
        const spawnedPid: number | undefined = child.pid;
        if (spawnedPid) addLivePid(key, spawnedPid);
        // WINDOWS preventive memory cap: assign the just-forked child to a Job Object whose per-process
        // commit limit (JOB_OBJECT_LIMIT_PROCESS_MEMORY = RSS_BUDGET_BYTES) makes the KERNEL fail any
        // allocation past the budget — the host stays safe even on a fast off-heap balloon, instead of
        // only the reactive poll below catching it. Assigned AFTER fork (IPC untouched); the job + cap
        // persist for the child's lifetime via the kernel job refcount (see buildJobCapScript). Async +
        // best-effort: the ~1–2 s assign latency is covered by the RSS poll exactly as before, and any
        // failure just leaves that poll as the only cap (zero regression). Only meaningful on win32
        // (jobCapOk is false elsewhere). The poll stays as a backstop for the brief assign window.
        //
        // NOT ON THE AppContainer PATH (`!acLaunch`), and this exclusion is load-bearing in BOTH
        // directions. `child.pid` there is powershell.exe, so capping it would (a) put a 768 MB commit
        // limit on the RELAY, which is not the thing that can balloon, and (b) leave the actual plugin
        // process uncapped while the log said a cap had been applied — a cap that reports success and
        // binds nothing. The contained child already carries the same ProcessMemoryLimit (plus the
        // ActiveProcessLimit fork-bomb cap and the CPU rate cap), applied by the relay BEFORE the child's
        // first instruction runs, which is strictly earlier than this post-spawn assignment could manage.
        let jobCapApplied = false; // set only when the kernel Job Object cap is CONFIRMED on this child
        if (jobCapOk && process.platform === 'win32' && child.pid && !acLaunch) {
            assignProcessToJobObject(child.pid, RSS_BUDGET_BYTES)
                .then((ok) => { jobCapApplied = ok; })
                .catch(() => { /* poll remains the cap */ });
        }
        // Forward + rate-limit the child's piped stdout/stderr (see IPC_STDIO above).
        attachLogLimiter(key, child);
        // THE SHIM'S LAST WORDS, KEPT FOR THE LOAD VERDICT. When the Linux shim fronts this launch and
        // refuses before exec (exit 79 `SHIM-FAIL: …`, exit 78 `SHIM-UNSUPPORTED: …`), that line is the
        // reason the plugin did not start, and the activation must be able to say so instead of "exited
        // during startup (code 79)". A second, bounded listener beside the log limiter, startup only;
        // what may be ATTRIBUTED from it is decided by sandbox-linux's classifyShimLaunchFailure, which
        // refuses everything printed after the confinement was applied (plugin output can say anything).
        let startupStderr = '';
        if (zeroConfPre.length && child.stderr) {
            try {
                child.stderr.on('data', (d: any) => {
                    if (!settled && startupStderr.length < 8192) startupStderr += String(d);
                });
            } catch { /* no stderr to read ⇒ nothing is attributed; the load fails generically */ }
        }
        // Worker-like adapter so the rest of this module stays transport-agnostic (postMessage/on/terminate).
        const worker: any = {
            // Reports whether the message could be handed to a LIVE child. This used to swallow the
            // failure silently, which meant an RPC to a dead worker settled only on the 30s timeout —
            // so any request that still reached a dead isolate (e.g. via a route the teardown missed)
            // held a socket, a req/res pair and a timer for half a minute instead of failing at once.
            // `connected` is the precise signal: child.send() also returns false under mere backpressure,
            // where the message IS still queued, but the IPC channel goes unconnected only once the
            // child is really gone.
            // Returns `true` (handed over), `false` (child gone) or an Error (the MESSAGE could not be
            // serialized onto a LIVE channel — see classifySendFailure). The reply-path callers below
            // ignore the return value; only rpcSend reads it.
            postMessage: (m: any): true | false | Error => {
                if (!child.connected) return false;
                try { child.send(m); return true; } catch (e) {
                    return classifySendFailure(e, child.connected) === 'not-running' ? false : new PluginRequestUnserializableError();
                }
            },
            terminate: () => {
                try { child.kill('SIGKILL'); } catch { /* already gone */ }
                // cgroup mode: child.pid is systemd-run; also kill the SCOPE so the node grandchild can't
                // outlive it (scopes are manager-tracked, not tied to systemd-run's lifetime).
                if (cgroupUnit) { try { spawn('systemctl', ['--user', 'kill', '--signal=SIGKILL', cgroupUnit], { stdio: 'ignore' }); } catch { /* */ } }
            },
            on: child.on.bind(child),
            _child: child,
        };
        // This child's network egress: it has no direct network at the kernel layer, so a network-granted
        // plugin's connections and name lookups are decided and opened here (core/egress-tunnel). The
        // policy is read when each connection opens, so an approval or a withdrawal applies to the next one.
        const egressTunnel = require('./egress-tunnel').createEgressTunnelHost({
            slug,
            send: (m: any) => worker.postMessage(m),
            policy: () => {
                const perms = require('./plugin-permissions');
                return {
                    network: isNetworkGrantedFor(slug),
                    loaded: egressPolicyLoaded(),
                    allowedHosts: (() => { try { return perms.getEgressAllowlist(slug) || []; } catch { return []; } })(),
                    privateDestinations: (() => { try { return perms.getPrivateDestinations(slug) || []; } catch { return []; } })(),
                    ports: egressTcpPortsFor(slug),
                };
            },
        });
        child.on('exit', () => egressTunnel.closeAll());
        let settled = false; // load Promise settled (ready / init-error / early exit / ready timeout)
        let readyTimer: any = null; // startup deadline — see READY_TIMEOUT_MS; cleared by 'ready' and failLoad
        // Reactive per-child RSS poll — the FALLBACK resident cap when the preventive cgroup cap isn't
        // available (Windows, macOS, non-systemd). Runs on the HOST loop reading the child's OWN rss, so
        // it's immune to the child blocking its own loop; covers Linux /proc, Windows tasklist, macOS ps.
        // Skipped in cgroup mode (the kernel memory.max IS the cap, and child.pid there is systemd-run,
        // not the node child). RSS_BUDGET_BYTES is defined above (shared with cgroup memory.max).
        let rssPoll: any = null;
        // WHICH PID THE RESIDENT POLL MUST READ.
        //
        // Everywhere except the AppContainer path this is `child.pid`, unchanged. THERE, `child.pid` is
        // the PowerShell relay: polling it would measure a ~60 MB supervisor that never crosses the
        // budget, so the resident cap would stop biting and NOTHING would say so — a cap that silently
        // stops enforcing is worse than one that was never there, because the health surface still shows
        // green. Read the CONTAINED pid instead.
        //
        // When the relay never reported one, do not poll AT ALL rather than poll the wrong process, and
        // say so out loud. That is not a gap: the relay assigns the contained child a Job Object carrying
        // the same ProcessMemoryLimit before its first instruction runs, so the resident cap there is
        // PREVENTIVE and kernel-enforced — exactly the trade the cgroup path already makes when it skips
        // this poll because `child.pid` is systemd-run.
        const pollPid: number | null = acLaunch ? containedPid : (child.pid || null);
        if (acLaunch && !containedPid) {
            log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] the AppContainer relay reported no contained pid — the reactive RSS poll is SKIPPED for this child; its resident cap is the relay's kernel Job Object alone.`);
        }
        const killOverBudget = (rssBytes: number) => {
            getHealth(key).rssBytes = rssBytes; // single choke point for RSS across all platforms → health surface
            if (rssBytes > RSS_BUDGET_BYTES) {
                log.error({ slug: logSafe(slug), rssBytes: logSafe(rssBytes) }, `[Isolate ${logSafe(slug)}] killed: child rss over budget (${logSafe(rssBytes)} bytes).`);
                // `child` is the relay on the AppContainer path, and killing it is still the correct and
                // complete action: KILL_ON_JOB_CLOSE takes the contained node down with it.
                try { child.kill('SIGKILL'); } catch { /* gone */ }
            }
        };
        // REACTIVE CPU watchdog (see CPU_BURN_RATIO above). It rides the SAME poll as the rss reading, so
        // it costs one extra /proc read on Linux, NOTHING on macOS (a single `ps` returns both columns) and
        // NOTHING measurable on Windows (`/V` widens the tasklist row this poll already spawns: 10 calls
        // each on the development host averaged 121.4 ms without it and 121.6 ms with it).
        //
        // WHERE IT STANDS DOWN — and the rule is now exactly one thing: a PREVENTIVE cap is really
        // installed for THIS child. preventiveCpuCapActive() decides that from the launch's own facts, and
        // it is FALSE on a stock install everywhere, because sandbox.cpuQuotaPercent defaults to 0.
        //   • win32 — SAMPLED, via `tasklist /V` on the poll below. The old rule claimed a "default-on"
        //     Job Object CPU rate cap; there is no such thing. The rate cap exists only on the
        //     AppContainer path and only when 0 < cpuQuotaPercent < 100, and the non-AppContainer Job
        //     Object carries a memory limit alone. A stock Windows host had NO CPU bound whatsoever.
        //   • Linux without cgroup mode, macOS — SAMPLED, unchanged (/proc, ps).
        //   • cgroup mode — the one place still not sampled, because `child.pid` is systemd-run rather
        //     than the node grandchild, exactly as for the RSS poll. WITH a quota that is fine (CPUQuota
        //     is the kernel ceiling); WITHOUT one the child has no CPU bound at all, so that combination
        //     warns once, out loud, instead of being counted as covered.
        const cpuWindowMs = cpuBurstWindowMs();
        // Not a const: the AppContainer relay's rate cap is BEST-EFFORT (see the stderr watch below), so
        // "capped" is a claim this child can lose while it runs.
        let preventiveCpuCap = preventiveCpuCapActive({
            platform: process.platform,
            appContainer: !!acLaunch,
            cgroupOk,
            quotaPercent: configuredCpuQuotaPercent(),
        });
        // THE BOUND THIS CHILD ACTUALLY GOT, latched for the health surface (`sandbox.cpu`). "Sampled"
        // is the RSS poll's OWN condition below, not the config's: the CPU watchdog rides that same
        // tick, so wherever the poll does not run the watchdog does not either.
        const cpuSampled = cpuWindowMs > 0 && (
            (process.platform === 'linux' && !cgroupOk && !!child.pid)
            || ((process.platform === 'win32' || process.platform === 'darwin') && !!pollPid)
        );
        sandboxCpuBound = preventiveCpuCap ? 'preventive' : (cpuSampled ? 'reactive' : 'unbounded');
        if (cgroupOk && !preventiveCpuCap && !cgroupNoCpuQuotaWarned) {
            cgroupNoCpuQuotaWarned = true;
            log.warn('[Sandbox] cgroup mode is ON but sandbox.cpuQuotaPercent is 0: isolated plugins have NO CPU bound on this host. The preventive CPUQuota is not in the scope, and the reactive CPU watchdog cannot cover it either (under a --scope, child.pid is systemd-run, not the plugin). Set sandbox.cpuQuotaPercent to install the preventive cap.');
            // …and the same sentence somewhere it survives the boot log.
            raiseCgroupCpuNotice();
            // The `else if` below is guarded on the bound itself, not on this branch, so the SECOND
            // launch on a quota-less cgroup host (where the latch is already set) still cannot retire
            // the notice: sandboxCpuBound is 'unbounded' there.
        } else if (!cgroupCpuBoundConfirmed && sandboxCpuBound !== 'unbounded') {
            // A launch that really does have a bound retires the notice a previous boot left behind —
            // the operator who sets cpuQuotaPercent must see the panel agree on the next restart.
            cgroupCpuBoundConfirmed = true;
            retireCgroupCpuNotice();
        }
        // The relay installs the rate cap best-effort: SetInformationJobObject failing there prints
        // `WJSAC WARN setcpurate <gle>` on the relay's stderr and the contained child runs on UNCAPPED.
        // Watch for that line and hand the child back to the reactive watchdog — a cap that reports
        // success and binds nothing is the precise failure the pollPid note above refuses to accept.
        if (preventiveCpuCap && acLaunch && child.stderr) {
            try {
                child.stderr.on('data', (d: any) => {
                    if (!preventiveCpuCap || !/WJSAC WARN setcpurate/.test(String(d))) return;
                    preventiveCpuCap = false;
                    // The health surface must lose the claim WITH the cap: this child is now covered by
                    // the poll below (pollPid is set on the AppContainer path), i.e. reactive, not
                    // preventive. A panel that keeps saying 'preventive' here is the "reports success
                    // and binds nothing" failure this watch exists to catch.
                    sandboxCpuBound = 'reactive';
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] the AppContainer relay could not install the Job Object CPU rate cap — the reactive CPU watchdog takes over for this child.`);
                });
            } catch { /* no stderr to watch ⇒ the claim stands, as it did before */ }
        }
        const cpuSamples: CpuSample[] = [];
        let lastCpu: { at: number; seconds: number } | null = null;
        let cpuKilled = false;
        const noteCpuSeconds = (cpuSeconds: number) => {
            if (cpuKilled || cpuWindowMs <= 0 || !(cpuSeconds >= 0)) return;
            const now = Date.now();
            const prev = lastCpu;
            lastCpu = { at: now, seconds: cpuSeconds };
            if (!prev) return; // the first reading only establishes a baseline — a delta needs two
            const dWall = now - prev.at;
            if (dWall <= 0) return;
            const dCpu = cpuSeconds - prev.seconds;
            // A counter that went BACKWARDS means we are no longer reading the same process (pid reuse
            // after the child died) or read garbage. Drop the whole run rather than record a negative
            // ratio: distrusting the history is the fail-safe choice, an invented sample is not.
            if (dCpu < 0) { cpuSamples.length = 0; return; }
            cpuSamples.push({ at: now, ratio: (dCpu * 1000) / dWall });
            // Bounded retention: twice the window is strictly more than the decision can ever read, so the
            // array cannot grow with uptime AND pruning can never shorten a run that already qualifies.
            const cutoff = now - cpuWindowMs * 2;
            while (cpuSamples.length > 2 && cpuSamples[0].at < cutoff) cpuSamples.shift();
            if (!isSustainedCpuBurn(cpuSamples, CPU_BURN_RATIO, cpuWindowMs)) return;
            cpuKilled = true;
            const reason = `child cpu over budget (>=${Math.round(CPU_BURN_RATIO * 100)}% of one core sustained for ${Math.round(cpuWindowMs / 1000)}s)`;
            // Unlike the rss overage, this reason is also parked on the health surface: a CPU kill has no
            // other trace (no fatal IPC frame, no exit message), so without this the admin health panel
            // would show a bare restart with lastError null and nobody could tell why the plugin died.
            getHealth(key).lastError = reason;
            log.error({ slug: logSafe(slug), reason: logSafe(reason) }, `[Isolate ${logSafe(slug)}] killed: ${reason}.`);
            try { child.kill('SIGKILL'); } catch { /* gone */ }
        };
        if (!cgroupOk && process.platform === 'linux' && child.pid) {
            // Cheapest path: synchronous /proc read on the host loop (field 2 of statm = resident pages).
            // The Landlock shim execs Node in place, so child.pid is always the process being measured.
            const fsmod = require('fs');
            const rssBytesOf = (pid: number): number => {
                try { return (parseInt(String(fsmod.readFileSync(`/proc/${pid}/statm`, 'utf8')).split(' ')[1], 10) || 0) * 4096; } catch { return 0; }
            };
            rssPoll = setInterval(() => {
                try { killOverBudget(rssBytesOf(child.pid)); } catch { /* child gone / statm unavailable */ }
                // Cumulative CPU from /proc/<pid>/stat on the SAME tick, so Δcpu and Δwall describe the
                // same interval. Guarded separately: an unreadable stat must not skip the rss reading.
                try { if (child.pid) noteCpuSeconds(procCpuSeconds(child.pid)); } catch { /* child gone / stat unavailable */ }
            }, 250);
            if (rssPoll.unref) rssPoll.unref();
        } else if ((process.platform === 'win32' || process.platform === 'darwin') && pollPid) {
            // No /proc: ask the OS for the child's rss on the HOST loop (tasklist on Windows, ps on
            // macOS). Heavier (spawns a query), so poll less often and never overlap queries. Best-effort
            // — an unparsed result just skips that tick (falls back to process separation), never throws.
            // `pollPid` is `child.pid` on every path but the AppContainer one, where it is the CONTAINED
            // pid (see its declaration above): a Seatbelt child is exec'd in place, so there is no
            // indirection to unwind there and `pollPid === child.pid`.
            let busy = false;
            let tick = 0;
            // win32 only: when the last reading was FED to the CPU watchdog. Readings are spaced at least
            // WIN_CPU_SAMPLE_MIN_MS apart because tasklist's CPU Time column has 1 s resolution (see that
            // constant for the measurement). 0 = none yet, so the first tick establishes the baseline.
            let lastWinCpuAt = 0;
            // macOS only: has the two-column `ps` been proven to work on this host? The rss column is the
            // ENFORCEMENT path here (macOS has no preventive resident cap at all), and the CPU watchdog
            // added a second `-o cputime=` to that very command. If some macOS build rejected the keyword,
            // ps would exit non-zero with EMPTY stdout, rssBytes would stay -1 on every tick, and the
            // resident cap would silently stop enforcing while the health surface still showed green — the
            // exact failure mode the pollPid comment above refuses to accept. So the FIRST rejected query
            // demotes this child permanently to the original rss-only command and gives up its CPU
            // watchdog, out loud. Losing the watchdog is a downgrade; losing the memory cap is not an option.
            let psTwoColumn = true;
            rssPoll = setInterval(() => {
                if (busy || !pollPid) return;
                // Once the kernel Job Object cap is confirmed (win32), RESIDENT enforcement is preventive
                // and this poll is telemetry only — spawn the query 1 tick in 10 instead of every tick
                // (with 5 plugins the per-second tasklist spawns cost ~25% of a core at idle). Until
                // that confirmation (and always on macOS) the poll stays the enforcement backstop.
                // That downshift is safe for the CPU watchdog too: 1 tick in 10 at 1000 ms is one row
                // per 10 s, three times the rate the Windows sampler feeds at (WIN_CPU_SAMPLE_MIN_MS).
                if (jobCapApplied && (tick++ % 10) !== 0) return;
                busy = true;
                let proc: any;
                try {
                    proc = (process.platform === 'win32')
                        // `/V` widens the row with Status, User Name, CPU Time and Window Title. It is
                        // what makes the CPU watchdog possible here, and it is free: 10 calls each on the
                        // development host averaged 121.4 ms plain and 121.6 ms verbose, so there is no
                        // reason to keep two query shapes alive.
                        ? spawn('tasklist', ['/V', '/FI', `PID eq ${pollPid}`, '/NH', '/FO', 'CSV'], { windowsHide: true })
                        // macOS: ONE ps returns BOTH columns, so the CPU watchdog adds no extra spawn to a
                        // poll that already costs one. Two separate `-o` flags rather than `-o rss=,cputime=`
                        // because in BSD ps an `=` header swallows the rest of its argument, which would
                        // collapse the two columns into one mis-named field. Demoted to the original
                        // rss-only form for the rest of this child's life if the host ever rejects it.
                        : spawn('ps', psTwoColumn
                            ? ['-o', 'rss=', '-o', 'cputime=', '-p', String(pollPid)]
                            : ['-o', 'rss=', '-p', String(pollPid)]);
                } catch { busy = false; return; }
                let out = '';
                try { proc.stdout.on('data', (d: any) => { out += d.toString(); }); } catch { /* */ }
                proc.on('error', () => { busy = false; });
                proc.on('close', (code: any) => {
                    busy = false;
                    // A non-zero ps with NOTHING on stdout means the command shape was rejected — not that
                    // the pid is gone (a dead pid also exits non-zero with empty output, which is why this
                    // only ever demotes the query and never kills; a dead child stops the poll through its
                    // own exit handler). Demoting on a dead pid costs at most one child's watchdog.
                    if (process.platform === 'darwin' && psTwoColumn && code !== 0 && !out.trim()) {
                        psTwoColumn = false;
                        log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] this host's ps rejected '-o cputime=' — falling back to the rss-only query; the reactive CPU watchdog is OFF for this child (the resident cap is unaffected).`);
                    }
                    try {
                        const now = Date.now();
                        let rssBytes = -1;
                        if (process.platform === 'win32') {
                            // CSV row read by COLUMN POSITION, never by header text: `/NH` removes the
                            // headers and they are LOCALIZED anyway (this was developed on a Spanish
                            // host). With `/V` the columns are
                            //   0 Image Name  1 PID  2 Session Name  3 Session#  4 Mem Usage
                            //   5 Status      6 User Name           7 CPU Time  8 Window Title
                            // and index 4 is Mem Usage in BOTH shapes, because it is also the last column
                            // of the non-verbose row.
                            const fields = out.match(/"[^"]*"/g);
                            if (fields && fields.length >= 5) {
                                // Mem Usage is locale-formatted KiB ("56.724 KB" / "56,724 K"): strip ALL
                                // non-digits (separators + unit). Index 4 and NOT "the last field", which
                                // is what this read used to be: under `/V` the last field is the window
                                // title ("N/D" for a console child), so the old expression would leave
                                // rssBytes at -1 on every tick and the resident cap would stop enforcing
                                // while the health surface stayed green — the exact silent-cap failure the
                                // pollPid note above exists to refuse.
                                const digits = fields[4].replace(/\D/g, "");
                                if (digits) rssBytes = parseInt(digits, 10) * 1024;
                                // CPU Time on the SAME row, so Δcpu and Δwall describe the same interval.
                                // Fed only when no preventive cap holds this child (a HARD_CAP rate limit
                                // makes the ratio unreachable anyway) and only every WIN_CPU_SAMPLE_MIN_MS,
                                // because the column's 1 s resolution makes a shorter delta unusable.
                                // Unparsed ("N/D", or a row for a pid that just died) => -1 => the tick is
                                // skipped by noteCpuSeconds; the rss cap above is untouched either way.
                                if (!preventiveCpuCap && fields.length >= 8 && (now - lastWinCpuAt) >= WIN_CPU_SAMPLE_MIN_MS) {
                                    lastWinCpuAt = now;
                                    noteCpuSeconds(parseTasklistCpuTime(fields[7]));
                                }
                            }
                        } else {
                            const kb = parseInt(out.trim(), 10); // ps -o rss= → KiB (leading column)
                            if (!isNaN(kb)) rssBytes = kb * 1024;
                            // Second column is `cputime=` — [[dd-]hh:]mm:ss[.frac] of cumulative CPU. Absent
                            // or unparseable (older ps, dead pid) => parsePsCpuTime returns -1 and
                            // noteCpuSeconds ignores the tick; the rss cap above is untouched either way.
                            const cpuField = psTwoColumn ? out.trim().split(/\s+/)[1] : undefined;
                            if (cpuField !== undefined) noteCpuSeconds(parsePsCpuTime(cpuField));
                        }
                        if (rssBytes >= 0) killOverBudget(rssBytes);
                    } catch { /* unparseable → skip this tick */ }
                });
                // macOS has NO preventive kernel cap (cgroup=Linux, Job Object=win32), so this reactive
                // poll is the only resident cap there — tighten its window vs Windows (which has the Job
                // Object preventive cap) so a fast synchronous allocation balloon is caught sooner.
            }, process.platform === 'darwin' ? 400 : 1000);
            if (rssPoll.unref) rssPoll.unref();
        }
        child.on('exit', () => {
            if (rssPoll) clearInterval(rssPoll);
            // cgroup path: confirm the transient scope is actually gone before declaring the pid dead — the
            // wrapper can exit while the scoped node is still being SIGKILLed. Other paths: child.pid IS the
            // plugin, so its exit is authoritative.
            if (cgroupUnit && spawnedPid) dropLivePidWhenScopeGone(key, spawnedPid, cgroupUnit);
            else dropLivePid(key, spawnedPid);
        });
        const api = createPluginApi(slug);
        let invokeId = 0;
        // Backpressure: bound concurrent worker→host bridge calls so a runaway/malicious plugin can't
        // flood the host with privileged RPCs (each runs a permission-checked bridge call here).
        let inflightCalls = 0;
        let callBackpressureRejections = 0;
        const MAX_INFLIGHT_CALLS = 200;

        // Inbound IPC message-rate guard (#5): a malicious child can spam ANY message kind — including
        // spoofed invoke-reply/route-reply with unknown ids (rpcSettle no-ops) or unrecognized kinds —
        // none of which the call/registration flood guards count, yet each still wakes + runs this host
        // handler. Bound messages per sliding window and recycle a flooding child (host event-loop DoS).
        const MSG_WINDOW_MS = 1000, MAX_MSGS_PER_WINDOW = 20000;
        let msgWindowStart = Date.now(), msgWindowCount = 0;
        // Bridge-call RATE guard (#6): concurrency is capped (MAX_INFLIGHT_CALLS) but a child can still
        // sustain a high call rate within that limit, pinning the host's shared DB handle. Token bucket:
        // burst up to CALL_BUCKET_MAX, refilled CALL_REFILL_PER_SEC; over-budget calls are rejected and
        // counted toward the existing flood-kill. (Per-QUERY cost/timeout is a separate driver-level item.)
        const CALL_BUCKET_MAX = 2000, CALL_REFILL_PER_SEC = 1000;
        let callTokens = CALL_BUCKET_MAX, callBucketTs = Date.now();

        // Registration caps: 'call' is bounded by MAX_INFLIGHT_CALLS, but the fire-and-forget
        // register-* kinds (hooks/routes/shortcodes) were unbounded — a plugin could spam them to
        // exhaust host memory (accumulated shims) and flood the event loop. Cap per kind, and hard-kill
        // a worker that keeps spamming after being capped (event-loop-flood DoS).
        const MAX_HOOKS = 500, MAX_ROUTES = 200, MAX_SHORTCODES = 200, MAX_WIDGETS = 50;
        const MAX_PER_HOOK = 16; // cap callbacks on a SINGLE hook name (latency-amplification DoS)
        const hookNameCounts = new Map<string, number>();
        let registrationAttempts = 0;
        let registrationCapWarned = false;
        const registrationRejected = (arr: any[], max: number, kind: string): boolean => {
            registrationAttempts++;
            if (registrationAttempts > 10000) {
                log.error({ slug: logSafe(slug), registrationAttempts: logSafe(registrationAttempts) }, `[Isolate ${logSafe(slug)}] terminated: registration flood (${logSafe(registrationAttempts)} attempts).`);
                try { worker.terminate(); } catch { /* already gone */ }
                return true;
            }
            if (arr.length >= max) {
                if (!registrationCapWarned) {
                    registrationCapWarned = true;
                    log.warn({ slug: logSafe(slug), kind: logSafe(kind), max: logSafe(max) }, `[Isolate ${logSafe(slug)}] registration cap reached (${logSafe(kind)} >= ${logSafe(max)}); ignoring further registrations (possible DoS).`);
                }
                return true;
            }
            return false;
        };

        // Every host→worker RPC carries a hard timeout: a plugin that never replies (hang or DoS)
        // must not pin an HTTP request open or leak a pending entry forever. rpcSettle clears it.
        const RPC_TIMEOUT_MS = 30000;
        const rpcSend = (map: Map<number, any>, message: any): Promise<any> => new Promise((res, rej) => {
            const id = ++invokeId;
            const timer = setTimeout(() => {
                if (map.has(id)) {
                    map.delete(id);
                    rej(new Error(`Isolated plugin '${slug}' RPC timed out`));
                    // A handler that blew the timeout is wedged (hang / synchronous spin) — recycle the
                    // worker so it can't keep leaking pending requests or pinning host timers/sockets.
                    log.error({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] terminated: RPC timeout (wedged handler).`);
                    try { worker.terminate(); } catch { /* already gone */ }
                }
            }, RPC_TIMEOUT_MS);
            if ((timer as any).unref) (timer as any).unref();
            map.set(id, { res, rej, timer });
            // Fail FAST when the child is already gone: waiting out RPC_TIMEOUT_MS for a reply that can
            // never arrive is what turns a stale registration into a socket-exhaustion lever.
            // An Error return means the child is alive but THIS message cannot be serialized (a client-
            // crafted too-deep body): reject with it so the route answers 400, and leave the child alone —
            // it is not wedged, so no terminate, no strike, no restart.
            const sent = worker.postMessage({ id, ...message });
            if (sent !== true) {
                clearTimeout(timer);
                map.delete(id);
                rej(sent === false ? new Error(`Isolated plugin '${slug}' is not running`) : sent);
            }
        });
        // Cap a single worker->host reply payload to protect the HOST heap (the worker is also
        // memory-capped on its own side, so this is the second bound). Cheap size check for string/
        // buffer replies; object replies are bounded by the worker's memory watchdog.
        const MAX_REPLY_BYTES = 32 * 1024 * 1024;
        const replySize = (v: any, maxNodes = 1_000_000): number => {
            if (typeof v === 'string') return Buffer.byteLength(v);
            // Binary data counts its real size wherever it sits — an ArrayBuffer, a view (Buffer, typed array,
            // DataView: the bytes it covers) — at the top OR nested. Nested binary, Map and Set values used to
            // measure as a few bytes, so a reply carrying 80 MB inside them passed the cap.
            const binarySize = (x: any): number => {
                if (x instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && x instanceof SharedArrayBuffer)) return x.byteLength;
                if (ArrayBuffer.isView(x)) return x.byteLength;
                return -1;
            };
            const top = binarySize(v);
            if (top >= 0) return top;
            if (v && typeof v === 'object') {
                // Bounded structural estimate so a giant nested object/array reply ALSO trips the cap
                // (it was already structured-cloned onto the host; we reject + recycle to stop repeats).
                // Each object is visited once: the advanced serialization keeps references, so a cycle (or a
                // shared sub-tree) is one node, not an endless walk.
                let bytes = 0, n = 0;
                const seen = new Set<any>();
                const stack: any[] = [v];
                while (stack.length) {
                    const cur = stack.pop();
                    if (++n > maxNodes) return Number.MAX_SAFE_INTEGER; // pathological node count → over budget
                    if (typeof cur === 'string') bytes += cur.length;
                    else if (cur && typeof cur === 'object') {
                        if (seen.has(cur)) continue;
                        seen.add(cur);
                        const bin = binarySize(cur);
                        if (bin >= 0) bytes += bin;
                        else if (cur instanceof Map) { for (const [k, val] of cur) { stack.push(k); stack.push(val); } bytes += 16; }
                        else if (cur instanceof Set) { for (const val of cur) stack.push(val); bytes += 16; }
                        else { for (const k of Object.keys(cur)) { bytes += k.length; stack.push((cur as any)[k]); } bytes += 16; }
                    }
                    else bytes += 8;
                    if (bytes > MAX_REPLY_BYTES) return bytes;
                }
                return bytes;
            }
            return 0;
        };
        const rpcSettle = (map: Map<number, any>, msg: any, value: any) => {
            const p = map.get(msg.id);
            if (!p) return;
            map.delete(msg.id);
            clearTimeout(p.timer);
            if (!msg.ok) {
                const e: any = new Error(typeof msg.error === 'string' ? msg.error.slice(0, 500) : 'plugin callback failed');
                // A client refusal the plugin chose (see plugin-worker.js 'invoke'): kept only in that
                // shape, so a worker cannot make the host answer with a 5xx or an arbitrary code.
                if (Number.isInteger(msg.status) && msg.status >= 400 && msg.status <= 499) e.pluginStatus = msg.status;
                if (typeof msg.code === 'string' && /^rest_[a-z0-9_]{1,60}$/.test(msg.code)) e.pluginCode = msg.code;
                p.rej(e);
                return;
            }
            if (replySize(value) > MAX_REPLY_BYTES) {
                log.error({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] terminated: oversized RPC reply.`);
                try { worker.terminate(); } catch { /* already gone */ }
                p.rej(new Error(`Isolated plugin '${slug}' returned an oversized reply`));
                return;
            }
            p.res(value);
        };

        const pendingInvoke = new Map<number, any>();
        const invokeWorker = (cbId: string, args: any[]) => rpcSend(pendingInvoke, { kind: 'invoke', cbId, args });

        const pendingRoute = new Map<number, any>();
        const invokeRoute = (routeId: string, req: any) => rpcSend(pendingRoute, { kind: 'invoke-route', routeId, req });

        const pendingShortcode = new Map<number, any>();
        // Everything the plugin registers in host-side state, tracked so we can fully tear it
        // down on unload/reload — otherwise a stale route/hook/shortcode would RPC a dead worker.
        const registeredShortcodes: string[] = [];                                  // shortcode tags
        const registeredRoutes: Array<{ m: string; full: string; handler: any; webhook?: boolean }> = []; // mounted Express routes
        const registeredHooks: Array<{ hook: string; type: string; shim: (...args: any[]) => any }> = []; // hook/filter shims
        let providedMail = false;                                                   // did this plugin become the mail sender
        let mailProviderFn: ((m: any) => any) | null = null;                        // ...with this function, for its site only
        const invokeShortcode = (scId: string, payload: any) => rpcSend(pendingShortcode, { kind: 'invoke-shortcode', scId, ...payload });
        // Sidebar widgets (wordjs.widgets.register): the renderer lives in the child, like a shortcode's.
        const pendingWidget = new Map<number, any>();
        const registeredWidgetIds: string[] = [];
        const invokeWidget = (wId: string, settings: any) => rpcSend(pendingWidget, { kind: 'invoke-widget', wId, settings });
        // GraphQL (wordjs.graphql.extend): the plugin's GET routes, also reachable by the GraphQL bridge.
        const graphRouter = require('express').Router();
        let graphqlRegistrations = 0;
        const MAX_GRAPHQL_EXTENSIONS = 5;
        pluginGraphRouters.set(isolateKey(slug, siteId), graphRouter);

        const pendingMail = new Map<number, any>();
        const invokeMail = (mailMsg: any) => rpcSend(pendingMail, { kind: 'invoke-mail', msg: mailMsg });

        const pendingTransport = new Map<number, any>();
        const invokeNotifyTransport = (name: string, notification: any) => rpcSend(pendingTransport, { kind: 'invoke-notify-transport', name, notification });

        // smtp:inbound — the HOST listens on the plugin's behalf (core/inbound-smtp.ts) and asks the plugin
        // what to do at each SMTP step over this channel.
        const pendingSmtp = new Map<number, any>();
        const invokeSmtp = (phase: string, args: any[]) => rpcSend(pendingSmtp, { kind: 'invoke-smtp', phase, args });
        const claimedPortsOf = (): number[] => {
            // The ports the plugin's manifest declares (`claimPorts`), read from its own directory.
            for (const dir of [path.dirname(entryFile), path.dirname(path.dirname(entryFile))]) {
                try {
                    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
                    if (m && Array.isArray(m.claimPorts)) return m.claimPorts.filter((p: any) => Number.isInteger(p) && p > 0 && p < 65536);
                    if (m) return [];
                } catch { /* try the parent */ }
            }
            return [];
        };

        // Every frame from this child is handled AS ITS SITE: its bridge calls read and write that site's
        // database, its registrations land in that site's tables, its grants are that site's.
        worker.on('message', (msg: any) => siteContext.runWithSite(siteId, async () => {
          // A malicious child can postMessage ANY object. An uncaught throw in a branch below would
          // reject this async handler → unhandledRejection → host process crash (Node >= 15 default).
          // Contain every message: log and drop a poison/malformed one instead of crashing the host.
          try {
            // (#5) Global inbound-message rate cap — counts EVERY message (incl. spoofed replies and
            // unknown kinds the per-kind guards skip) so a child can't saturate the host loop with them.
            const _now = Date.now();
            if (_now - msgWindowStart > MSG_WINDOW_MS) { msgWindowStart = _now; msgWindowCount = 0; }
            if (++msgWindowCount > MAX_MSGS_PER_WINDOW) {
                log.error({ slug: logSafe(slug), msgWindowCount: logSafe(msgWindowCount) }, `[Isolate ${logSafe(slug)}] terminated: IPC message-rate flood (${logSafe(msgWindowCount)} in ${logSafe(MSG_WINDOW_MS)}ms).`);
                try { worker.terminate(); } catch { /* already gone */ }
                return;
            }
            // AUTHENTICATE FRAME ORIGIN. The host trusts a frame by its `kind`, so only the worker may
            // drive these handlers. The worker stamps every frame it sends with the per-spawn nonce (it
            // scrubs the nonce out of the child's argv before plugin code runs), so a frame a plugin writes
            // straight to the inherited IPC fd — a forged {kind:'ready'} that resolves the load before
            // init(), a {kind:'fatal'}, a {kind:'register-route'} — lacks the nonce and is dropped here.
            // Counted against the rate cap above first, so a forge flood is still bounded. (IPC-FORGE)
            if (!msg || typeof msg !== 'object' || msg.__wjn !== frameNonce) {
                log.error({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] dropped an unauthenticated IPC frame (kind=${logSafe(String(msg && msg.kind))}).`);
                return;
            }
            if (msg.kind === 'ready') {
                settled = true;
                if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; } // the startup deadline is met
                resolve({ worker, slug });
            } else if (msg.kind === 'fatal') {
                // The child hit an unrecoverable condition (guard-install failed, ESM guard unavailable,
                // memory budget exceeded) and is exiting. These messages were previously DROPPED, so the
                // death showed only as a bare 'code 1'. Capture the precise reason for the health surface.
                const reason: string = String(msg.error || 'fatal error in sandbox');
                getHealth(key).lastError = reason;
                log.error({ slug: logSafe(slug), reason: logSafe(reason) }, `[Isolate ${logSafe(slug)}] fatal: ${logSafe(reason)}`);
                // failLoad, not a bare reject: the child is registered and hook-wired by now (see it).
                failLoad(new Error(reason));
            } else if (msg.kind === 'init-error') {
                // The plugin's init() threw. plugin-worker.js does NOT exit after sending this, so the
                // child stays alive with everything it registered before the throw still applying to
                // host content — failLoad is what makes the rejection mean "nothing of it is left".
                failLoad(new Error(msg.error));
            } else if (msg.kind === 'net') {
                // A tunnelled connection or name lookup (core/egress-tunnel judges and opens it).
                egressTunnel.handle(msg);
            } else if (msg.kind === 'call') {
                // The isolate invoked a wordjs.* method — run it here, in the plugin's context.
                if (inflightCalls >= MAX_INFLIGHT_CALLS) {
                    // Over-limit calls are cheap-rejected, but a worker that floods far faster than the
                    // host can drain (thousands of calls while pinned at the limit) is hammering the
                    // event loop — terminate it as abusive (DoS containment, like registrationRejected).
                    if (++callBackpressureRejections > 50000) {
                        log.error({ slug: logSafe(slug), callBackpressureRejections: logSafe(callBackpressureRejections) }, `[Isolate ${logSafe(slug)}] terminated: bridge-call flood (${logSafe(callBackpressureRejections)} over-limit calls).`);
                        try { worker.terminate(); } catch { /* already gone */ }
                        return;
                    }
                    worker.postMessage({ kind: 'reply', id: msg.id, ok: false, error: `Isolated plugin '${slug}' exceeded concurrent bridge-call limit` });
                    return;
                }
                // (#6) Rate-limit calls (token bucket) ON TOP OF the concurrency cap, so a sustained high
                // call rate can't pin the host's shared DB handle even while under MAX_INFLIGHT_CALLS.
                const _cnow = Date.now();
                callTokens = Math.min(CALL_BUCKET_MAX, callTokens + ((_cnow - callBucketTs) / 1000) * CALL_REFILL_PER_SEC);
                callBucketTs = _cnow;
                if (callTokens < 1) {
                    if (++callBackpressureRejections > 50000) {
                        log.error({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] terminated: bridge-call flood (sustained rate).`);
                        try { worker.terminate(); } catch { /* already gone */ }
                        return;
                    }
                    worker.postMessage({ kind: 'reply', id: msg.id, ok: false, error: `Isolated plugin '${slug}' exceeded bridge-call rate limit` });
                    return;
                }
                callTokens -= 1;
                // (#3/#2) Bound INBOUND call-arg size — the reply guard covers only the outbound path. Use
                // a LOW node cap (legit bridge args are tiny): a cheap-to-send / expensive-to-walk payload
                // (~5M one-char strings) would otherwise pin the host loop ~440ms inside this very check.
                // 100k nodes bounds the walk to a few ms while still rejecting the flood as over-budget.
                if (replySize(msg.args, 100_000) > MAX_REPLY_BYTES) {
                    worker.postMessage({ kind: 'reply', id: msg.id, ok: false, error: `Isolated plugin '${slug}' sent oversized bridge-call args` });
                    return;
                }
                inflightCalls++;
                try {
                    const value = await runWithContext(slug, () => callApi(api, msg.method, msg.args));
                    worker.postMessage({ kind: 'reply', id: msg.id, ok: true, value });
                } catch (e: any) {
                    worker.postMessage({ kind: 'reply', id: msg.id, ok: false, error: String(e && e.message || e) });
                } finally {
                    inflightCalls--;
                }
            } else if (msg.kind === 'register') {
                if (registrationRejected(registeredHooks, MAX_HOOKS, 'hooks')) return;
                // HOOK ACCESS POLICY (core/hook-access). A subscription is a READ of everything the hook
                // carries, serialized into this child. Raw-HTML output hooks are denied to every plugin
                // (#3, stored XSS); hooks carrying other parties' data — commenter email/IP, notification
                // content, draft/private post bodies, option values — require the matching read grant.
                // Before this gate a ZERO-permission plugin could subscribe to all of them. Decided here,
                // host-side: the child's own bridge code is not trusted to have asked.
                const hookName = typeof msg.hook === 'string' ? msg.hook : '';
                const access = hookAccess.checkHookSubscription(slug, hookName);
                if (!access.ok) {
                    log.warn({ slug: logSafe(slug), reason: logSafe(access.reason) }, `[Isolate ${logSafe(slug)}] denied hook subscription: ${logSafe(access.reason)}.`);
                    return;
                }
                if (msg.hookType !== 'filter' && msg.hookType !== 'action') {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] rejected hook registration with invalid type '${logSafe(String(msg.hookType))}'.`);
                    return;
                }
                // Cap callbacks PER hook NAME too: many shims on one core hook (e.g. the_content)
                // amplify per-request latency even with the per-shim timeout below.
                const hookCnt = (hookNameCounts.get(hookName) || 0) + 1;
                hookNameCounts.set(hookName, hookCnt);
                if (hookCnt > MAX_PER_HOOK) {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] too many callbacks on hook '${logSafe(hookName)}' (cap ${logSafe(MAX_PER_HOOK)}) — ignoring further.`);
                    return;
                }
                // Install a shim in the real hook system that calls back into the isolate. Cap the
                // latency a plugin shim can inject into a CORE hook: race the worker call against a short
                // timeout that falls back to the unchanged value (filters) / no-op (actions), so a slow
                // or hung plugin can't add up to RPC_TIMEOUT_MS (30s) to every request that fires the
                // hook. The underlying RPC still times out and recycles the wedged worker separately.
                const HOOK_SHIM_TIMEOUT_MS = 2000;
                const isFilter = msg.hookType === 'filter';
                // FAIL CLOSED where the hook's contract says a failing callback stops the operation
                // (hook-access failClosed: comments:pre_insert). There, a callback that throws — or does
                // not answer in time — REJECTS the filter instead of returning the value unchanged: a
                // broken or wedged anti-spam plugin must refuse comments, not wave every one through.
                // The plugin's own 4xx status and rest_* code are kept (its deliberate, visible refusal);
                // any other failure is a 503 that names no plugin internals.
                const failClosed = isFilter && hookAccess.isFailClosedHook(hookName);
                const refusal = (cause: any) => {
                    const e: any = new Error(cause && cause.pluginStatus
                        ? String(cause.message || 'Refused by a plugin.')
                        : 'This could not be checked right now. Please try again later.');
                    e.status = (cause && cause.pluginStatus) || 503;
                    e.code = (cause && cause.pluginCode) || 'rest_plugin_check_failed';
                    return e;
                };
                const shim = (...args: any[]) => {
                    // Re-decided on EVERY delivery, not only at registration: a grant revoked since then
                    // stops the flow at once, and the payload is always minimized for THIS plugin's grants
                    // (no secrets, no commenter PII without comments:pii). Not delivered ⇒ a filter keeps
                    // its value unchanged, an action is a no-op — exactly the timeout fallback below.
                    const safeArgs = hookAccess.argsForPlugin(slug, hookName, args);
                    if (!safeArgs) return Promise.resolve(isFilter ? args[0] : undefined);
                    let t: any;
                    const fallback = new Promise((resolve, reject) => {
                        t = setTimeout(() => {
                            if (failClosed) {
                                log.warn({ slug: logSafe(slug), hook: logSafe(hookName) }, `[Isolate ${logSafe(slug)}] '${logSafe(hookName)}' did not answer in ${HOOK_SHIM_TIMEOUT_MS} ms — refusing (fail-closed hook).`);
                                reject(refusal(null));
                            } else resolve(args[0]);
                        }, HOOK_SHIM_TIMEOUT_MS);
                        if (t.unref) t.unref();
                    });
                    return Promise.race([
                        invokeWorker(msg.cbId, safeArgs).then((v) => { clearTimeout(t); return v; }, (err: any) => {
                            clearTimeout(t);
                            if (!failClosed) return args[0];
                            if (!(err && err.pluginStatus)) log.warn({ slug: logSafe(slug), hook: logSafe(hookName), err }, `[Isolate ${logSafe(slug)}] '${logSafe(hookName)}' callback failed — refusing (fail-closed hook).`);
                            throw refusal(err);
                        }),
                        fallback,
                    ]);
                };
                registeredHooks.push({ hook: hookName, type: msg.hookType, shim });
                runWithContext(slug, () => {
                    if (isFilter) hooks.addFilter(hookName, shim, msg.priority);
                    else hooks.addAction(hookName, shim, msg.priority);
                });
            } else if (msg.kind === 'invoke-reply') {
                rpcSettle(pendingInvoke, msg, msg.value);
            } else if (msg.kind === 'register-route') {
                // ENFORCE THE GRANT. Mounting a host HTTP route is the `express:register_route` permission
                // — a high-power verb the admin must grant explicitly (isGranted does not imply it from
                // admin, same as email:provider). It was validated for verb/path/cap below but never checked
                // against the grant, so a plugin mounted /api/v1/plugin/<slug>/* regardless of grant/revoke.
                // Gate it here like register-mail-provider / register-notify-transport already do.
                if (!isGrantedFor(slug, 'express', 'register_route')) {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] denied route registration: express:register_route not granted.`);
                    return;
                }
                if (registrationRejected(registeredRoutes, MAX_ROUTES, 'routes')) return;
                // msg.method is attacker-controlled (a malicious child sends any message): allowlist HTTP
                // verbs so app[m] below can't invoke an ARBITRARY Express app method (use/set/engine/
                // listen/…) or throw a TypeError on a non-method (which would crash the host handler).
                const routeMethod = String(msg.method).toLowerCase();
                if (!['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all'].includes(routeMethod)) {
                    log.warn({ slug: logSafe(slug), routeMethod: logSafe(routeMethod) }, `[Isolate ${logSafe(slug)}] rejected route registration with invalid method '${logSafe(routeMethod)}'.`);
                    return;
                }
                // SECURITY (host DoS): `routePath` is attacker-controlled — a malicious child sends any
                // string — and it is concatenated into the Express route pattern below, which Express 4
                // compiles with path-to-regexp 0.1.x. That compiler passes a `:param(<regex>)` custom
                // regex THROUGH into the router's matcher, so a plugin can inject a catastrophic-
                // backtracking pattern (e.g. `/:p((a+)+b)`): one unauthenticated GET to
                // `/api/v1/plugin/<slug>/aaaa…!` then pins the SHARED host event loop for tens of seconds
                // (measured: 32 chars → 22 s), a full-site DoS from an unprivileged sandboxed plugin.
                // Plugins only ever need static segments, `:params` and a `*` wildcard — never a custom
                // regex — so allow exactly that charset and reject everything that could inject regex
                // structure (parens/quantifiers/anchors/classes). This kills the whole ReDoS class at the
                // door rather than trying to detect evil regexes.
                const routePath = String(msg.routePath == null ? '' : msg.routePath);
                if (routePath.length > 200 ||
                    !/^\/[A-Za-z0-9_./:*-]*$/.test(routePath) ||   // static + :param + * only, no regex metachars
                    routePath.includes('::') ||                    // malformed param
                    (routePath.match(/\*/g) || []).length > 2 ||   // cap wildcards (bounds (.*) polynomial blowup)
                    routePath.includes('..')) {                    // no traversal-looking segments
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] rejected route registration with unsafe path '${logSafe(routePath.slice(0, 80))}'.`);
                    return;
                }
                // Mount an Express route owned by the host; run the real auth middleware, then forward
                // a serialized request to the isolate and write back its response descriptor.
                const { getApp } = require('./appRegistry');
                const app = getApp();
                if (!app) return;
                // A WEBHOOK route (core/plugin-webhooks): POST only, CSRF-exempt, raw body forwarded — and
                // therefore identity-free. Asking for a webhook that also authenticates is refused outright:
                // the exemption is safe only because no ambient credential ever reaches the handler.
                const isWebhook = !!(msg.opts && msg.opts.webhook);
                if (isWebhook && (routeMethod !== 'post' || msg.opts.auth || msg.opts.admin || msg.opts.multipart)) {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] rejected webhook route '${logSafe(routePath.slice(0, 80))}': a webhook is a plain POST with no auth/admin/multipart.`);
                    return;
                }
                // A pattern is mounted but never exempted: the exemption covers one exact path.
                const exempt = isWebhook && require('./plugin-webhooks').isFixedWebhookPath(routePath);
                if (isWebhook && !exempt) {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] webhook route '${logSafe(routePath.slice(0, 80))}' keeps the CSRF check, so a server that calls it gets 403: a webhook path must be fixed, with no ':param' or '*'. Register a fixed path (for example '/hook/ack') and send the id in the body or the query string.`);
                }
                // Multisite: every site's worker of this plugin mounts the same path. Each mount answers only
                // its own site's requests and passes the others on ('route' skips this mount's handlers, auth
                // included), so a request reaches the worker of the site it was addressed to — or, when the
                // plugin is not active on that site, no worker at all (404).
                const siteGate = (req: any, res: any, next: any) => (siteContext.currentSiteIdOrNull() === siteId ? next() : next('route'));
                const mw: any[] = [siteGate];
                // The webhook CSRF exemption is decided by path, before routing: it holds only when a webhook on that
                // exact path serves the request. Every other route, a webhook with a pattern included, checks.
                if (!exempt) mw.push(require('../middleware/auth').csrfUnlessWebhookHandler);
                if (msg.opts && msg.opts.auth) mw.push(require('../middleware/auth').authenticate);
                if (msg.opts && msg.opts.admin) mw.push(require('../middleware/permissions').isAdmin);
                // Multipart uploads can't be serialized over RPC, so the HOST parses them (multer)
                // and forwards the saved file's metadata to the isolate. opts.multipart = field name.
                if (msg.opts && msg.opts.multipart) {
                    try {
                        const multer = require('multer');
                        // Cap upload size: this was the ONE multer instance with no fileSize limit, so a
                        // plugin multipart route (e.g. mail attachments) accepted multi-GB bodies → tmp-disk DoS.
                        // The cap is the panel's upload limit (Settings → Media), read per request: a fixed
                        // number here ignored it, so a site set to 30 MB still refused a 12 MB attachment.
                        // One multer instance per distinct limit, built on first use.
                        // Staged INSIDE the plugin's own private tmp storage, the one place its sandbox can
                        // read the file it is handed as req.file.path (the OS temp dir was not: every upload
                        // was unreadable to the handler). Created by the host, before the first request.
                        const stagingDir = require('./sandbox-paths').uploadStagingDir(path.resolve(__dirname, '..', '..'), slug, siteId);
                        require('fs').mkdirSync(stagingDir, { recursive: true });
                        // Bound the NON-file parts too: busboy holds every text field in memory, and a plugin
                        // route without auth takes this from anyone. A plugin form needs a handful of small
                        // fields next to its one file.
                        const field = String(msg.opts.multipart);
                        const byLimit = new Map<number, any>();
                        mw.push((req: any, res: any, next: any) => {
                            require('./upload-limit').maxUploadBytes().then((limit: number) => {
                                let up = byLimit.get(limit);
                                if (!up) {
                                    up = multer({ dest: stagingDir, limits: MULTIPART_LIMITS(limit) }).single(field);
                                    if (byLimit.size > 8) byLimit.clear();
                                    byLimit.set(limit, up);
                                }
                                up(req, res, next);
                            }, next);
                        });
                        startUploadReaper(stagingDir); // sweep crash-orphaned temp uploads (the per-request unlink handles the happy path)
                    } catch (e: any) { log.warn({ slug: logSafe(slug), err: e }, `[Isolate ${logSafe(slug)}] multipart unavailable`); }
                }
                const cookieNs = `wjp_${slug.replace('theme:', 'theme-').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()}_`;
                const finalHandler = async (req: any, res: any) => {
                    // Delete the multer temp file once the response completes. The isolate only receives the
                    // path (never owns the file), so nothing else would ever unlink it → unbounded os-tmp
                    // disk-fill. Fire on both finish and close (client abort), once.
                    if (req.file && req.file.path) {
                        const tmpPath = req.file.path;
                        let cleaned = false;
                        const cleanup = () => { if (cleaned) return; cleaned = true; require('fs').unlink(tmpPath, () => { /* best effort */ }); };
                        res.on('finish', cleanup);
                        res.on('close', cleanup);
                    }
                    // (#2) Never hand the host's HttpOnly auth JWT (wordjs_token) to a plugin's handler —
                    // the authenticated identity is already provided via reqData.user, so the raw token is
                    // not needed. ALWAYS strip auth/session cookies before forwarding (no trust exemption).
                    const fwdCookies = isWebhook ? {} : Object.fromEntries(Object.entries(req.cookies || {}).filter(([k]) => !HOST_AUTH_COOKIE_RE.test(k)));
                    // A STABLE, privacy-preserving per-client key so a plugin can rate-limit / dedup by caller
                    // WITHOUT ever seeing the raw IP: an HMAC of the caller's rate-limit identity (an IPv6
                    // client is its /64) under the install's secret — see core/client-ip pluginClientKey.
                    const clientKey = require('./client-ip').pluginClientKey(req);
                    const reqData = {
                        method: req.method, path: req.path, query: req.query, params: req.params, body: req.body,
                        clientKey,
                        cookies: fwdCookies,
                        // Selected non-sensitive headers; a webhook gets its provider's signature headers instead.
                        headers: isWebhook ? require('./plugin-webhooks').webhookHeaders(req) : { 'x-portal-token': req.headers['x-portal-token'] },
                        // The body exactly as received (express.json's verify hook keeps it for webhook paths only).
                        ...(isWebhook ? { rawBody: typeof req.rawBody === 'string' ? req.rawBody : '' } : {}),
                        // Saved-upload metadata (multer) — the isolate gets the path/name, not the stream.
                        file: req.file ? { path: req.file.path, originalname: req.file.originalname, mimetype: req.file.mimetype, size: req.file.size, filename: req.file.filename } : undefined,
                        // `pluginCapabilities` / `accountCapabilities` — see projectRouteUser. Rebuilt per
                        // request from req.user, so revoking a grant denies the very next request.
                        user: isWebhook ? null : projectRouteUser(req.user, slug)
                    };
                    try {
                        const r = await invokeRoute(msg.routeId, reqData);
                        // PRIVATE MEDIA DELIVERY (res.sendPrivateMedia in the isolate). The plugin names a
                        // media id; the HOST checks the grant, refuses anything that is not a private
                        // attachment and streams the file with its own download headers — plugin headers are
                        // NOT applied to this response (no Content-Type/Encoding games on file bytes). Only
                        // the clamped cookie path below still runs. Bytes never cross the IPC channel.
                        if (r && r.media && typeof r.media === 'object') {
                            const granted = runWithContext(slug, () => require('./plugin-context').hasPermission('media', 'private_read'));
                            if (!granted) {
                                log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] denied private media delivery: media:private_read not granted.`);
                                res.status(403).json({ error: 'Plugin is not allowed to deliver private media (media:private_read not granted).' });
                                return;
                            }
                            applyRouteCookies(r.cookies);
                            await require('./private-media').streamPrivateMedia(res, r.media.id, { filename: r.media.filename });
                            return;
                        }
                        if (r.headers) {
                            // (#3) A plugin must not set response headers verbatim: Set-Cookie would
                            // re-inject a host cookie (e.g. wordjs_token), bypassing the clamped r.cookies
                            // path below, and CSP/HSTS/Location let it weaken host security or open-redirect.
                            // ALWAYS drop those (no trust exemption); cookies must flow through the clamped path.
                            // Also drop content-type (a plugin forcing text/html on the JSON body = same-origin
                            // XSS on the API origin, #15), refresh (open redirect, #21) and every access-control-*
                            // header (CORS override, #21). The body is ALWAYS sent via res.json below, so dropping
                            // content-type lets Express set the correct application/json.
                            // An ALLOWLIST, written header by header: a list of what to refuse has to name every
                            // header that matters, and handing Express an object lets it walk inherited keys.
                            for (const [k, v] of Object.entries(r.headers)) {
                                if (!pluginHeaderAllowed(k) || (typeof v !== 'string' && typeof v !== 'number')) continue;
                                res.setHeader(k, String(v));
                            }
                        }
                        // Replay cookies the isolate set/cleared on the real response.
                        applyRouteCookies(r.cookies);
                        if (r.body instanceof Uint8Array) {
                            pluginBytesReply(res, r.status, r.body, r.headers);
                            return;
                        }
                        res.status(r.status || 200);
                        if (r.body === undefined) res.end(); else res.json(r.body);
                    } catch (e: any) {
                        // A request the host could not even hand to the (live) child — a body too deep to
                        // structured-clone — is the CLIENT's fault: 400, not a 502 blaming the plugin.
                        if (e && e.statusCode === 400) {
                            res.status(400).json({ error: 'Bad request', detail: String(e.message) });
                            return;
                        }
                        if (res.headersSent) { try { res.destroy(); } catch { /* already closed */ } return; }
                        // A missing permission is not a crash: say which one and where to grant it (S4-17).
                        const refusal = require('./plugin-context').describePermissionRefusal(e && e.message);
                        if (refusal) {
                            res.status(403).json({ code: 'plugin_permission_denied', permission: refusal.permission, plugin: refusal.plugin, error: refusal.error });
                            return;
                        }
                        res.status(502).json({ error: 'Isolated plugin error', detail: String(e && e.message || e) });
                    }
                    function applyRouteCookies(cookies: any) {
                        if (Array.isArray(cookies)) {
                            for (const c of cookies.slice(0, 20)) { // (#5) cap cookies per reply
                                let name = String(c.name || '');
                                // Only the fields a plugin may choose, copied by name: nothing it sends is merged.
                                const given = c.options && typeof c.options === 'object' ? c.options : {};
                                const options: any = {};
                                for (const f of ['httpOnly', 'secure', 'sameSite', 'maxAge', 'signed']) {
                                    if (Object.prototype.hasOwnProperty.call(given, f)) options[f] = given[f];
                                }
                                // (#5) Plugins may set cookies ONLY in their own namespace and scope: never
                                // overwrite a host cookie (wordjs_token/session), never widen scope via
                                // `domain`, and never escape their route path; clamp lifetime. Applied to ALL
                                // plugins (no trust exemption).
                                if (HOST_AUTH_COOKIE_RE.test(name)) { log.warn({ slug: logSafe(slug), name: logSafe(name) }, `[Isolate ${logSafe(slug)}] dropped cookie '${logSafe(name)}' (would shadow a host cookie).`); continue; }
                                if (!name.startsWith(cookieNs)) name = cookieNs + name;
                                options.path = `/api/v1/plugin/${slug.replace('theme:', 'theme-')}`;
                                const MAX_AGE = 7 * 24 * 3600 * 1000;
                                // Express also accepts a numeric STRING ('99999999999'), which skipped a numbers-only clamp.
                                if (options.maxAge !== undefined) {
                                    const age = Number(options.maxAge);
                                    if (!Number.isFinite(age) || age < 0) delete options.maxAge;
                                    else options.maxAge = Math.min(age, MAX_AGE);
                                }
                                if (c.clear) res.clearCookie(name, options);
                                else res.cookie(name, c.value, options);
                            }
                        }
                    }
                };
                const m = routeMethod; // validated against the HTTP-verb allowlist above
                // ALL plugins are namespaced under /api/v1/plugin/<slug> (no route hijack). No trust tier
                // exists to opt into an absolute path — every plugin's routes are confined to its namespace.
                const full = `/api/v1/plugin/${slug.replace('theme:', 'theme-')}${routePath}`;
                // Register WITHOUT the plugin's ALS context. appRegistry patches the app/Router route
                // methods to wrap EVERY handler registered while a plugin is the effective plugin, so an
                // IN-PROCESS plugin's own handler re-enters its sandbox on each request. But for an
                // ISOLATED plugin the handlers mounted here are ALL trusted HOST code: the auth middleware
                // (authenticate/isAdmin — which read the users DB) and finalHandler (which does the IPC to
                // the child). Wrapping them in the plugin context made authenticate's `User.findById` run
                // "as the plugin", get denied by the sandbox, and every { auth: true } isolated route 401'd
                // with "Invalid token." The real plugin code runs in the child process (OS-isolated) and
                // sets its own context there (plugin-worker.js), so the host middleware MUST run with host
                // privileges. Registering outside runWithContext leaves getEffectivePlugin() null here, so
                // appRegistry does not wrap this trusted host code. (No sandbox weakening: the child is
                // unchanged, and callApi() at bridge time still runs in-context for permission checks.)
                app[m](full, ...mw, finalHandler);
                if (exempt) require('./plugin-webhooks').registerWebhookPath(full);
                // Keep the HANDLER, not just the verb: teardown matches on handler identity because
                // the verb is not reliably recoverable from the layer (see the teardown comment).
                registeredRoutes.push({ m, full, handler: finalHandler, webhook: exempt });
                // A read route is also what the GraphQL bridge may resolve a declared field through: the
                // same middleware (site gate, auth, admin) and handler, on the plugin's own router.
                if ((m === 'get' || m === 'all') && !(msg.opts && msg.opts.multipart)) graphRouter.get(routePath, ...mw, finalHandler);
            } else if (msg.kind === 'route-reply') {
                rpcSettle(pendingRoute, msg, msg.response);
            } else if (msg.kind === 'register-shortcode') {
                if (registrationRejected(registeredShortcodes, MAX_SHORTCODES, 'shortcodes')) return;
                // Register a shortcode shim that forwards {attrs,content,tag} to the isolate and
                // resolves its HTML asynchronously (works with doShortcodeAsync).
                // Cap at 2s like hook callbacks: shortcodes run inside PUBLIC post reads, so without
                // this a hung worker held every reader of that post for the full 30s RPC timeout.
                // On timeout the tag renders as empty (same as an unknown shortcode) — never a hang.
                const shim = (attrs: any, content: any, tag: any) => {
                    let timer: any;
                    const capped = new Promise((resolve) => {
                        timer = setTimeout(() => resolve(''), 2000);
                        if (timer && timer.unref) timer.unref();
                    });
                    return Promise.race([invokeShortcode(msg.scId, { attrs, content, tag }), capped])
                        .finally(() => clearTimeout(timer));
                };
                registeredShortcodes.push(msg.tag);
                runWithContext(slug, () => addShortcode(msg.tag, shim));
            } else if (msg.kind === 'shortcode-reply') {
                rpcSettle(pendingShortcode, msg, msg.value);
            } else if (msg.kind === 'register-widget') {
                if (registrationRejected(registeredWidgetIds, MAX_WIDGETS, 'widgets')) return;
                const id = typeof msg.id === 'string' ? msg.id : '';
                if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id) || typeof msg.wId !== 'string') {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] widgets.register refused: the widget id must be letters, digits, '_' or '-' (64 at most).`);
                    return;
                }
                // The sidebar renders inside a PUBLIC request, so the child's renderer is capped at 2 s like a
                // shortcode's: a hung worker renders the widget empty, never holds the page.
                const render = (settings: any) => {
                    let timer: any;
                    const capped = new Promise((resolve) => {
                        timer = setTimeout(() => resolve(''), 2000);
                        if (timer && timer.unref) timer.unref();
                    });
                    // A plugin's markup lands in every page's sidebar, so it is sanitized HERE with the post-content
                    // sanitizer (core/formatting) — raw-HTML output is never a plugin's to emit (hook-access RAW_HTML).
                    return Promise.race([invokeWidget(msg.wId, settings), capped])
                        .then((v) => require('./formatting').sanitizeContent(v == null ? '' : String(v)), () => '')
                        .finally(() => clearTimeout(timer));
                };
                // Registered IN the plugin's context: core/widgets records it as this plugin's, on this site,
                // and refuses an id core or another plugin already holds.
                const registered = runWithContext(slug, () => require('./widgets').registerWidget(id, String(msg.name || id).slice(0, 100), {
                    description: String(msg.description || '').slice(0, 300),
                    fields: Array.isArray(msg.fields) ? msg.fields.slice(0, 30) : undefined,
                    render,
                }));
                if (registered) registeredWidgetIds.push(id);
            } else if (msg.kind === 'widget-reply') {
                rpcSettle(pendingWidget, msg, msg.value);
            } else if (msg.kind === 'register-graphql') {
                if (++graphqlRegistrations > MAX_GRAPHQL_EXTENSIONS) {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] graphql.extend refused: at most ${MAX_GRAPHQL_EXTENSIONS} extensions per plugin.`);
                    return;
                }
                // Declarative only: the resolvers are built HERE from data (core/graphql/plugin-bridge) and
                // resolve through this worker's own GET routes — no function crosses the boundary.
                const ext = require('./graphql/plugin-bridge').buildPluginExtension(slug, siteId, { typeDefs: msg.typeDefs, fields: msg.fields },
                    () => pluginGraphRouters.get(isolateKey(slug, siteId)) || null);
                if (typeof ext === 'string') {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] graphql.extend refused: ${logSafe(ext)}`);
                    return;
                }
                require('./graphql').registerGraphQLExtension(ext);
            } else if (msg.kind === 'register-mail-provider') {
                // Becoming the host-wide mail sender is host-level hijack potential, so it requires an
                // explicit admin grant of the email:provider capability (Android-style, default-deny).
                if (isGrantedFor(slug, 'email', 'provider')) {
                    // The provider of THIS worker's site only (core/mail-provider: site 1 keeps the global).
                    mailProviderFn = (mailMsg: any) => invokeMail(mailMsg);
                    require('./mail-provider').setMailProvider(mailProviderFn, slug);
                    providedMail = true;
                } else {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] provideMail denied: the email:provider permission is not granted (grant it in /admin/plugins).`);
                }
            } else if (msg.kind === 'mail-reply') {
                rpcSettle(pendingMail, msg, msg.value);
            } else if (msg.kind === 'register-notify-transport') {
                // Registering a core notification transport can intercept dispatched notifications, so it
                // requires an explicit admin grant of the notifications:provider capability (default-deny).
                if (isGrantedFor(slug, 'notifications', 'provider')) {
                    try {
                        // Register IN the plugin's ALS context (like the shortcode registration above) so
                        // notifications.registerTransport records pluginSlug=<slug>. Without this it stored
                        // pluginSlug=null, so unregisterPluginTransports(slug) never matched it on unload and
                        // every later notify() RPC'd a DEAD worker and hung to the 30s timeout.
                        runWithContext(slug, () => require('./notifications').registerTransport(msg.name, (notification: any) => invokeNotifyTransport(msg.name, notification)));
                    } catch (e: any) { log.warn({ slug: logSafe(slug), err: e }, `[Isolate ${logSafe(slug)}] notify transport register failed`); }
                } else {
                    log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] notify.registerTransport denied: the notifications:provider permission is not granted (grant it in /admin/plugins).`);
                }
            } else if (msg.kind === 'notify-transport-reply') {
                rpcSettle(pendingTransport, msg, msg.value);
            } else if (msg.kind === 'register-smtp-listener') {
                // Receiving the internet's mail is the EXCLUSIVE smtp:inbound capability (one plugin at a
                // time, admin-granted). Without it the answer says so and the plugin may fall back to its
                // own listener where its platform allows one.
                let value: any;
                if (siteId !== siteContext.PRIMARY_SITE_ID) {
                    // Multisite: the inbound SMTP listener is ONE host-wide port with one owner; it stays the
                    // main site's in this version (another site's worker of a mail plugin gets no listener).
                    value = { ok: false, granted: false, error: 'the inbound SMTP listener belongs to the main site of the network' };
                } else if (!isGrantedFor(slug, 'smtp', 'inbound')) {
                    value = { ok: false, granted: false, error: 'the smtp:inbound permission is not granted (grant it in /admin/plugins)' };
                } else {
                    try {
                        value = { granted: true, ...(await require('./inbound-smtp').start(slug, msg.opts || {}, claimedPortsOf(), invokeSmtp)) };
                    } catch (e: any) {
                        value = { ok: false, granted: true, error: String((e && e.message) || e) };
                    }
                }
                worker.postMessage({ kind: 'reply', id: msg.id, ok: true, value });
            } else if (msg.kind === 'smtp-status') {
                const st = require('./inbound-smtp').getStatus();
                // The listener's addresses and TLS state are its owner's: any other plugin learns only that it is not its own.
                const mine = st.owner === slug && siteId === siteContext.PRIMARY_SITE_ID;
                worker.postMessage({ kind: 'reply', id: msg.id, ok: true, value: mine ? { ...st, mine } : { mine: false } });
            } else if (msg.kind === 'smtp-reply') {
                rpcSettle(pendingSmtp, msg, msg.value);
            }
          } catch (e: any) {
            log.error({ slug: logSafe(slug), err: e }, `[Isolate ${logSafe(slug)}] dropped malformed/poison IPC message (kind=${logSafe(msg && msg.kind)})`);
          }
        }));

        // Remove every host-side registration this plugin made. Idempotent (safe to call twice)
        // so it can run both from unloadIsolatedPlugin and as a crash safety-net in 'exit'.
        const teardown = () => siteContext.runWithSite(siteId, () => {
            // Routes: splice the plugin's layers out of the Express stack (Express 4 has no public
            // unmount API), so a request to its path no longer reaches a dead worker.
            try {
                const { getApp } = require('./appRegistry');
                const app = getApp();
                const stack = app && app._router && app._router.stack;
                if (Array.isArray(stack) && registeredRoutes.length) {
                    for (const { full, handler } of registeredRoutes) {
                        for (let i = stack.length - 1; i >= 0; i--) {
                            const r = stack[i] && stack[i].route;
                            // Match the HANDLER we mounted, never the registration verb. `app.all()`
                            // is implemented by looping the HTTP method list, so route.methods ends up
                            // with every concrete verb and NEVER a key named 'all' — keying the unmount
                            // on the verb silently left every `all` route mounted after the worker died.
                            // A request then reached a dead child, whose IPC send fails asynchronously,
                            // so it hung for the full 30s RPC timeout instead of 404ing. Handler identity
                            // is exact and immune to any future method aliasing.
                            if (r && r.path === full && Array.isArray(r.stack)
                                && r.stack.some((l: any) => l && l.handle === handler)) {
                                stack.splice(i, 1);
                            }
                        }
                    }
                }
            } catch { /* */ }
            // Webhook paths stop being CSRF-exempt / raw-body-captured with the route that needed it.
            for (const r of registeredRoutes) {
                // Cleared as it goes, so a second teardown (crash safety-net) does not unregister twice.
                if (r.webhook) { r.webhook = false; try { require('./plugin-webhooks').unregisterWebhookPath(r.full); } catch { /* */ } }
            }
            for (const { hook, type, shim } of registeredHooks) {
                try { if (type === 'filter') hooks.removeFilter(hook, shim); else hooks.removeAction(hook, shim); } catch { /* */ }
            }
            // Unregister IN the plugin's context so the shortcodes owner-guard applies: a tag the plugin
            // tried to squat (refused at add time, but still tracked here) is owned by core/another plugin,
            // so removeShortcode safely skips it instead of deleting a victim's shortcode from host context.
            for (const tag of registeredShortcodes) { try { runWithContext(slug, () => removeShortcode(tag)); } catch { /* */ } }
            // Same owner guard for widgets: only this plugin's own registrations on this site are removed.
            for (const id of registeredWidgetIds) { try { runWithContext(slug, () => require('./widgets').unregisterWidget(id)); } catch { /* */ } }
            // GraphQL: this site's extensions of this plugin, and the router its fields resolved through.
            if (graphqlRegistrations) { try { require('./graphql').unregisterGraphQLExtensions(slug, siteId); } catch { /* */ } }
            if (pluginGraphRouters.get(isolateKey(slug, siteId)) === graphRouter) pluginGraphRouters.delete(isolateKey(slug, siteId));
            if (providedMail) { try { require('./mail-provider').clearMailProvider(mailProviderFn || undefined); } catch { /* */ } }
            try { require('./notifications').unregisterPluginTransports(slug); } catch { /* */ }
            try { require('./adminMenu').unregisterAdminMenu(slug); } catch { /* */ }
            // The inbound SMTP listener the host opened for this plugin (no-op if it owns none). Only the main
            // site's worker can own it, so another site's teardown must never stop it.
            if (siteId === siteContext.PRIMARY_SITE_ID) { try { require('./inbound-smtp').stop(slug).catch(() => { /* */ }); } catch { /* */ } }
        });

        /**
         * THE ONLY WAY THIS LOAD MAY FAIL. Every reject path goes through here.
         *
         * `isolates.set()` runs at the END of this executor — synchronously, before the child has said
         * anything — so by the time the child reports 'init-error'/'fatal', or errors, the isolate is
         * ALREADY registered and the child is ALREADY wiring hooks, routes, shortcodes and providers
         * into the host through the message handler above. Rejecting from those branches without
         * undoing any of it left a live, registered, hook-applying child for a plugin whose activation
         * had just returned 500 with `active_plugins` clean: nothing supervised it, deactivatePlugin
         * early-returned 'Plugin not active', and only DELETE could clear it. The child does not even
         * exit on its own — plugin-worker.js sends 'init-error' and keeps running.
         *
         * Wrapping the caller's `await` would only cover the callers that remembered to; the module that
         * OWNS the child is the one place that can guarantee it, so the guarantee lives here: after a
         * rejected loadIsolatedPlugin there is no registry entry, no host-side registration and no live
         * process for this slug. Idempotent (a second failure signal is a no-op) and never rejects.
         */
        const failLoad = (err: Error, opts: { alreadyExited?: boolean } = {}) => {
            if (settled) return;
            settled = true;
            // Is the slug currently owned by a DIFFERENT child (a reload that already replaced us)? If
            // so, only our own process may be touched: `teardown` splices route layers by path+method
            // and unregisters slug-wide transports/menus, and health is keyed by slug — all of which now
            // describe the new child. Same guard the 'exit' handler uses, for the same reason. Note that
            // "already absent" is NOT "owned by another": the exit handler deregisters before calling
            // in here, and that case must still clean up.
            const cur = isolates.get(key);
            const ownedByAnother = !!(cur && cur.worker !== worker);
            if (readyTimer) { try { clearTimeout(readyTimer); } catch { /* */ } readyTimer = null; }
            if (rssPoll) { try { clearInterval(rssPoll); } catch { /* */ } rssPoll = null; }
            if (!ownedByAnother) {
                // A supervised restart armed for this slug must not resurrect what we are tearing down.
                const pendingRestart = restartTimers.get(key);
                if (pendingRestart) { clearTimeout(pendingRestart); restartTimers.delete(key); }
                if (cur) {
                    isolates.delete(key);
                    try { teardown(); } catch (e: any) { log.error({ slug: logSafe(slug), err: e }, `[Isolate ${logSafe(slug)}] teardown after a failed load`); }
                }
            }
            if (!opts.alreadyExited) { try { worker.terminate(); } catch { /* already gone */ } }
            const h = getHealth(key);
            if (!ownedByAnother) { h.state = 'stopped'; h.pid = null; }
            h.lastError = String((err && err.message) || err);
            reject(err);
        };

        // A child that never says ANYTHING is the one failure the message/exit/error handlers cannot see.
        // Arm the deadline here (the child exists from this point) and let failLoad clear it — .unref()
        // so this timer alone never holds the process open, which is what turned an orphaned timer into
        // a CI kill mid-IPC the last time (see the `--test-force-exit` flake).
        const readyTimeoutMs = Number.isFinite(opts.readyTimeoutMs as number) && (opts.readyTimeoutMs as number) >= 0
            ? (opts.readyTimeoutMs as number)
            : READY_TIMEOUT_MS;
        if (readyTimeoutMs > 0) {
            readyTimer = setTimeout(() => {
                readyTimer = null;
                log.error({ slug: logSafe(slug), readyTimeoutMs: logSafe(readyTimeoutMs) }, `[Isolate ${logSafe(slug)}] load timed out: no 'ready' within ${logSafe(readyTimeoutMs)}ms (init() never returned) — failing the load.`);
                failLoad(new Error(`Isolated plugin '${slug}' did not become ready within ${readyTimeoutMs}ms`));
            }, readyTimeoutMs);
            if (readyTimer.unref) readyTimer.unref();
        }

        worker.on('error', (err: any) => { log.error({ slug: logSafe(slug), err }, `[Isolate ${logSafe(slug)}] child error`); failLoad(err instanceof Error ? err : new Error(String(err))); });
        worker.on('exit', (code: number) => {
            // Only act if WE are still the registered isolate — on reload a fresh child has already
            // replaced us, and tearing down here would rip out the new child's registrations.
            const cur = isolates.get(key);
            const wasCurrent = cur && cur.worker === worker;
            if (wasCurrent) { isolates.delete(key); try { teardown(); } catch { /* */ } }
            if (code !== 0) log.warn({ slug: logSafe(slug), code: logSafe(code) }, `[Isolate ${logSafe(slug)}] child exited with code ${logSafe(code)}`);
            // CONSUME the intentional-stop mark here, BEFORE any early return, and remember the answer.
            //
            // `stopping` is written by unloadIsolatedPlugin and read by exactly one place — this handler —
            // so a mark that is not consumed here is never consumed at all. It used to be read below the
            // `!settled` early return, which is reachable: unloadIsolatedPlugin only needs a REGISTERED
            // isolate, and `isolates.set` runs at the end of this executor while the load stays unsettled
            // until the child sends 'ready'. An unload landing in that window (the DELETE route, the
            // activate backstop, a cross-node deactivate) therefore marked the slug, killed the child,
            // and returned through the failed-load branch — stranding the mark forever. The NEXT child
            // for that slug then had its very first crash classified as an intentional stop: no teardown
            // of the crash path, no supervised restart, no 'crashed' health state, silently.
            const wasIntentional = stopping.delete(key);
            // child_process: a crash DURING init emits 'exit' (not 'error'); reject the load Promise so it
            // doesn't hang forever if the child died before sending 'ready' / 'init-error'. Routed through
            // failLoad so this path clears the same state as every other failure (alreadyExited: the
            // process is gone, so there is nothing left to terminate).
            if (!settled) {
                const startupFailure = () => new Error(`Isolated plugin '${slug}' exited during startup (code ${code})`);
                if (zeroConfPre.length && (code === 78 || code === 79 || code === 127)) {
                    // A shim exit code: the verdict waits (bounded) for stderr to drain, because 'exit'
                    // can fire before the `SHIM-FAIL:` line has been read - and decides from that line
                    // whether the SANDBOX refused (409 sandbox_unavailable) or this is an ordinary failed
                    // start. failLoad is idempotent, so the ready timer firing meanwhile is harmless.
                    const lz = require('./sandbox-linux');
                    lz.afterStreamDrained(child.stderr, 1000, () => {
                        const refusal = lz.classifyShimLaunchFailure(code, startupStderr);
                        if (!refusal) { failLoad(startupFailure(), { alreadyExited: true }); return; }
                        log.warn({ slug: logSafe(slug), code: logSafe(code) }, `[Sandbox] the Linux shim refused to launch isolated plugin '${logSafe(slug)}' (exit ${logSafe(code)}): ${logSafe(refusal.line)}`);
                        failLoad(require('./sandbox-refusal').sandboxUnavailable(slug, {
                            mechanism: 'landlock',
                            state: linuxZeroConfState,
                            reason: refusal.kind === 'launcher'
                                ? 'The Linux sandbox launcher (/usr/bin/perl and the Landlock/seccomp shim) could not be executed for this plugin.'
                                : refusal.kind === 'unsupported'
                                    ? 'The Landlock/seccomp shim reported that this kernel cannot provide the sandbox, so the plugin was not started.'
                                    : 'The Landlock/seccomp shim refused to confine this plugin, so it was not started.',
                            failure: refusal.line,
                        }), { alreadyExited: true });
                    });
                    return;
                }
                failLoad(startupFailure(), { alreadyExited: true });
                return;
            }

            // Settled = the child had been RUNNING, so this is a RUNTIME exit.
            const h = getHealth(key);
            h.lastExitCode = code;
            if (wasIntentional) { h.state = 'stopped'; return; } // intentional unload/deactivate/reload
            if (!wasCurrent) return; // a newer child already replaced us (reload race) — not our crash to supervise
            h.state = 'crashed';
            log.warn({ slug: logSafe(slug), code: logSafe(code) }, `[Isolate ${logSafe(slug)}] child crashed at runtime (code ${logSafe(code)}) — supervising.`);
            superviseRestart(key, entryFile);
        });

        // Register the live handle + refresh per-child health telemetry.
        //
        // INVARIANT: THE MAP NEVER LOSES ITS REFERENCE TO A LIVE CHILD. One slug, one handle — so if a
        // handle is already here it is about to be overwritten, and an overwritten child is an ORPHAN:
        // absent from `isolates` and from `restartTimers`, invisible to listIsolates(), unreachable by
        // unloadIsolatedPlugin and by the theme sweep, yet running and still applying the hooks, filters
        // and shortcodes it registered. Retire it here, at the single line that can lose it, so the
        // invariant holds for every caller — including sequential loads (an activate for a slug that is
        // already loaded), which the join in loadIsolatedPlugin cannot see because they never overlap.
        //
        // Teardown-then-terminate, the same order unloadIsolatedPlugin uses, and NOT via `stopping`: that
        // mark is keyed by slug and consumed by whichever child exits first, so marking here could silence
        // the supervisor for the NEW child's first crash. The displaced child needs no mark — its exit
        // handler already sees a registry entry that is not its own and returns without supervising.
        // Safe against the incoming child's registrations: this executor is synchronous, so at this line
        // the new child has not sent a single message and `teardown()` can only remove the old one's.
        const displaced = isolates.get(key);
        if (displaced && displaced.worker !== worker) {
            log.warn({ slug: logSafe(slug) }, `[Isolate ${logSafe(slug)}] a second load replaced a live child for this slug — retiring the displaced one so it cannot be orphaned.`);
            try { if (displaced.teardown) displaced.teardown(); } catch (e: any) { log.error({ slug: logSafe(slug), err: e }, `[Isolate ${logSafe(slug)}] teardown of the displaced child`); }
            try { displaced.worker.terminate(); } catch { /* already gone */ }
        }
        isolates.set(key, { worker, teardown, entryFile });
        const h = getHealth(key);
        // Report the pid of the process that IS the plugin. On the AppContainer path `child.pid` is the
        // PowerShell relay, and an operator reading the admin plugin list would otherwise be shown a pid
        // that Task Manager labels "powershell.exe" — and would find nothing when they went looking for
        // their plugin. This is the same pid the resident poll reads (see `pollPid`), so the health row
        // and the memory telemetry always describe the same process.
        h.state = 'running'; h.pid = containedPid || (child && child.pid) || null; h.startedAt = Date.now();
        h.sandbox = null; // a refusal recorded by an earlier launch no longer describes this child
        // A clean MANUAL (re)start (activate / grants-reload / dev-reload / admin restart) resets the
        // crash accounting; a supervised auto-restart keeps counting toward the crash-loop cap. It also
        // drops the last error: that error described an earlier attempt (a launch refused before the
        // permissions were granted, say), and kept beside `running` it read as a fault of THIS run, even after
        // an uninstall and reinstall (QA S3R-10). A supervised restart keeps it: it is why the child restarted.
        if (!opts.supervised) { h.crashWindow = []; h.restarts = 0; h.lastError = null; h.lastExitCode = null; stopping.delete(key); }
    });
}

// Returns void on the ordinary synchronous path, and a Promise only when it has to wait out an in-flight
// load (see below). The annotation is required: the function references itself in a return expression.
function unloadIsolatedPlugin(slug: string): void | Promise<void> {
    return unloadKey(isolateKey(slug));
}
function unloadKey(key: string): void | Promise<void> {
    // A load for this slug is IN FLIGHT — its `isolates.set` has not landed yet. The synchronous body below
    // would therefore find no handle, do nothing, and leave a live child behind the moment that load
    // completes: the unload silently lost. awaitIsolateSettled is the documented primitive for "I intend to
    // retire what I enumerate", but only the theme sweep and reloadIsolatedPlugin were calling it — plain
    // deactivate (core/plugins.ts), cross-node deactivate and DELETE all unloaded same-tick. Enforcing it
    // HERE makes the contract hold for every caller instead of asking each one to remember it.
    // Deliberately NOT made async: five call sites invoke this synchronously inside try/catch, and turning
    // it into a promise there would let a rejection escape the catch that is meant to contain it. A promise
    // is returned only on this path, so `await`ing callers get the deferred work and the rest still end up
    // with the child retired.
    // NOT simply `loading.has(slug)`: `isolates.set` runs at the END of the executor while the load stays
    // unsettled until the child reports ready, so there is a window where the slug is REGISTERED and the
    // load is still pending. In THAT window the synchronous body is correct and load-bearing — it marks the
    // stop, kills the child, and the exit handler consumes the mark (see the 'unload that lands MID-LOAD'
    // test). Deferring there would be a regression. Only the no-handle-yet case is the silent no-op.
    if (!isolates.has(key) && loading.has(key)) {
        return awaitKeySettled(key).then(() => {
            // Settled ⇒ recursing hits the sync path. If it never settled we would spin, so stop instead:
            // a load stuck past the timeout has bigger problems than a missed unload.
            if (loading.has(key)) return;
            return unloadKey(key);
        });
    }
    // Cancel any pending backoff restart from an earlier crash. Unconditional: the whole point of the
    // no-handle case is that a crashed plugin has NO registered isolate while its restart timer is armed.
    const pending = restartTimers.get(key);
    if (pending) { clearTimeout(pending); restartTimers.delete(key); }
    const health = isolateHealth.get(key);
    if (health) health.state = 'stopped';
    const h = isolates.get(key);
    // Nothing registered ⇒ nothing to kill, and — crucially — no 'exit' is coming. `stopping` is
    // consumed by a child's exit handler, so marking a slug with no handle leaves an entry that is never
    // read and never removed: it accumulated on EVERY delete and on the activate backstop, and the next
    // child's exit would then be silently classified as an intentional stop instead of a crash to
    // supervise. Only mark the stop when there is actually a child whose exit will consume it.
    if (!h) return;
    // INTENTIONAL stop — so the exit handler doesn't mistake it for a crash and auto-restart it.
    stopping.add(key);
    try { if (h.teardown) h.teardown(); } catch (e) { /* */ }
    try { h.worker.terminate(); } catch (e) { /* */ }
    isolates.delete(key);
    spawnPolicies.delete(key);
}

// Tear the plugin down and start it again, reusing the entry file from the original load. Used when a
// plugin's permission grants change so it re-registers its routes and re-evaluates host-capability
// gates (mail/notify providers, network) without a full server restart. No-op if not loaded.
async function reloadIsolatedPlugin(slug: string): Promise<any> {
    // A reload landing WHILE a load for the same slug is in flight would either join that load (and hand
    // back a child started under the OLD grants — the exact thing a grants-change reload exists to
    // replace) or read `isolates` before the load registers and no-op. Let the load settle first, then
    // reload what it produced.
    await awaitIsolateSettled(slug);
    const h = isolates.get(isolateKey(slug));
    if (!h || !h.entryFile) return null;
    const entryFile = h.entryFile;
    unloadIsolatedPlugin(slug);
    const result = await loadIsolatedPlugin(slug, entryFile);
    // The reloaded child re-registers its Express routes at the END of the app stack — AFTER the
    // notFound/errorHandler layers that boot appended — so every one of its routes would answer
    // rest_no_route 404. The activation path already fixes this ordering after loading; do the
    // same here (covers the grants-change reload, the admin reload endpoint, and dev hot-reload).
    try { require('./plugins').fixMiddlewareOrder(); } catch { /* ordering fix is best-effort */ }
    return result;
}

module.exports = { _pluginHeaderAllowed: pluginHeaderAllowed, _pluginBytesReply: pluginBytesReply,
    loadIsolatedPlugin, unloadIsolatedPlugin, reloadIsolatedPlugin,
    isIsolated: (slug: string) => isolates.has(isolateKey(slug)),
    // The policy fingerprint the RUNNING child of `slug` was spawned with (undefined when none is running).
    spawnPolicyFingerprint: (slug: string) => { const key = isolateKey(slug); return isolates.has(key) ? spawnPolicies.get(key) : undefined; },
    listIsolates, listIsolateKeys, isolateKey, splitIsolateKey, getPluginGraphRouter, MULTIPART_LIMITS,
    // Network-wide: stop one isolate by key (core/plugins, when a plugin leaves the network or a site).
    unloadIsolateKey: unloadKey,
    // What a plugin route handler receives as req.user (incl. its own pluginCapabilities).
    projectRouteUser,
    pluginCapabilitiesOf,
    getLivePids, awaitIsolateStopped, awaitIsolateSettled, awaitOtherSitesStopped,
    getIsolateStatus, getAllIsolateStatuses,
    assignProcessToJobObject, probeJobObjectCap, getSandboxHardeningState,
    getPermissionModelState, probePermissionModel, probeKernelHardening,
    // Whether this Node's permission model gates the network, and the flags a network-granted plugin needs.
    getNetPermissionState, probeNetPermission,
    // This platform's native kernel confinement layer (Landlock / AppContainer / Seatbelt / none).
    probePlatformConfinement, getSandboxPlatformState, getSandboxPlatformNetworkState,
    getSandboxPlatformConfinement, platformKernelMechanism, isolatedLaunchPosture,
    // The CPU bound this host actually has ('preventive' | 'reactive' | 'unbounded') — read by
    // routes/health.ts for `sandbox.cpu`. The cgroup-without-a-quota residual is the only value that
    // means "no bound at all", and it also raises a persistent admin notice at the launch that finds it.
    getSandboxCpuBound,
    // Exported for its test only. The forwarding sink is line-buffered, and the bug it hid — a child
    // that dies mid-line losing its only output — is invisible from outside: you would have to spawn a
    // real plugin that crashes in exactly that shape to observe it. Reaching it directly is what lets
    // the test drive the flush with a fake stream.
    attachLogLimiter,
    // Linux-specific diagnostic aliases.
    getLinuxZeroConfState, linuxFloorInForce,
    // The probe's own shim refusal line, read by the host-privilege diagnosis (core/host-privilege.ts)
    // before it may call a capability "the cause" of a degraded sandbox.
    getLinuxZeroConfShimFailure,
    // The fail-closed gate's refusal, exported as a function of its inputs so the 409 an administrator
    // sees is pinned by backend/src/tests/sandbox-unavailable-activation.test.ts on every host.
    __nativeGateRefusal: nativeGateRefusal,
    // The boot banner, from the launch posture (index.ts prints it; its test pins the wording per posture).
    sandboxBootBanner,
    // Derived: TRUE only in the dangerous "the operator turned this layer ON and it is not there" state.
    // 'unsupported' (no such mechanism) and 'disabled' (not asked for) are chosen postures, not failures.
    isSandboxPlatformConfinementDegraded: () => sandboxPlatformState === 'degraded',
    // Derived admin-facing flag: TRUE only in the dangerous "looks secure but isn't" state.
    // 'unsupported' (non-Linux) and 'disabled' (opt-out) are known/chosen postures, not degradation.
    isSandboxHardeningDegraded: () => sandboxHardeningState === 'degraded',
    // The FALLBACK is the property most likely to break and the one that would hurt real users, so the
    // decision that produces it is exported as a pure function and pinned by
    // backend/src/tests/sandbox-platform-fallback.test.ts on every host, including the ones where these
    // layers can never be active.
    __platformLaunchDecision: platformLaunchDecision,
    __nativeSandboxRequired: nativeSandboxRequired,
    __sourceWorkerExempt: sourceWorkerExempt,
    __egressTcpPortsFor: egressTcpPortsFor,
    __rlimitArgs: rlimitArgs,
    __prlimitCandidates: PRLIMIT_CANDIDATES,
    __appContainerLaunchZones: appContainerLaunchZones,
    // The reactive CPU watchdog's DECISION, exported as a PURE function for exactly the reason
    // __platformLaunchDecision is: the property that matters — an unbroken 60 s burn kills, a shorter
    // burst does not, one quiet tick resets — cannot be asserted by actually pegging a core for a minute
    // in CI. Its input parser ships with it, because a cputime string the watchdog mis-reads is a watchdog
    // that never fires. Pinned by backend/src/tests/plugin-isolate-cpu-watchdog.test.ts on every host.
    // preventiveCpuCapActive ships with them for the same reason ONE step earlier: it decides whether the
    // watchdog runs at all, its truth table spans platforms no single host can exercise, and the previous
    // version of that decision — "Windows has a default-on CPU rate cap" — was simply false.
    isSustainedCpuBurn, parsePsCpuTime, parseTasklistCpuTime, parseProcStatCpuTicks,
    CPU_BURN_RATIO, CPU_BURST_SECONDS_DEFAULT, WIN_CPU_SAMPLE_MIN_MS,
    __cpuBurstWindowMs: cpuBurstWindowMs,
    __preventiveCpuCapActive: preventiveCpuCapActive,
    // The Linux floor choice, exported as a PURE function for the same reason and pinned by
    // backend/src/tests/sandbox-linux-zeroconf-wiring.test.ts on every host — including Windows and
    // macOS boxes, where neither Linux floor can ever exist and the fallback is therefore the ONLY
    // behaviour there is to assert. LINUX_FLOOR_LAYERS is exported WITH it because the test's
    // exhaustiveness gate reads it: a layer added to that list and to nothing else turns the suite RED
    // instead of quietly becoming a floor with no argv.
    __linuxFloorDecision: linuxFloorDecision,
    __linuxFloorLayers: LINUX_FLOOR_LAYERS,
    // The permission-model argv one plugin is launched with, as a function of its inputs, so the test
    // pins that the network flags reach a network-granted plugin and never one without the grant.
    __permissionModelArgv: permissionModelArgv,
    // Diagnostic: is this slug marked as an INTENTIONAL stop, i.e. is there a pending child exit that
    // must not be supervised as a crash? The mark is consumed by that exit, so a mark with no child
    // behind it is a leak — it never goes away and it silences the supervisor for the NEXT child.
    __stopIntentMarked: (slug: string) => stopping.has(isolateKey(slug)),
    // Test seams for the IPC-frame containment guard (see the regression test): the classifier that
    // decides whether an uncaughtException is the child_process advanced-deserializer framing error, and
    // the ref-counted install/uninstall so a test can exercise the lifecycle without a real plugin.
    __isIpcFrameDeserializeError: isIpcFrameDeserializeError,
    __retainIpcFrameGuard: retainIpcFrameGuard,
    __releaseIpcFrameGuard: releaseIpcFrameGuard,
    __ipcFrameGuardActive: () => ipcGuardInstalled,
    // Test seams for the send-side twin (see the regression test): the classifier that decides whether a
    // synchronous child.send() throw means the CHANNEL is gone (→ "not running") or the MESSAGE is
    // unserializable (→ 400, child untouched), and the error type rpcSend rejects with in the latter case.
    __classifySendFailure: classifySendFailure,
    __PluginRequestUnserializableError: PluginRequestUnserializableError,
};
