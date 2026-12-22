/**
 * WordJS — the backend's most recent log lines, kept in memory for Security → Server (QA X1R-02).
 *
 * An administrator who could not reach a shell had no way to read why something failed: the logs go to
 * stdout (a service journal, a container log, a terminal) and the panel showed none of it. This keeps
 * the last lines this process emitted in a fixed ring — nothing on disk, nothing new to configure, gone
 * at restart — and GET /system/server/logs (routes/server-settings.ts) serves them to an administrator.
 *
 * The lines are taken AFTER the logger's own redaction and secret scrub (core/logger: redacted paths,
 * scrubSecrets on messages), and every other field gets scrubSecrets here too. Each kept line is capped, so a
 * huge payload logged once cannot fill the memory, and the ring has a fixed number of slots.
 */

const RING_SIZE = 2000;
const MAX_LINE_CHARS = 4000;
const MAX_MESSAGE_CHARS = 2000;
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

interface LogEntry {
    seq: number;
    time: string | null;
    level: string;
    msg: string;
    module: string | null;
    requestId: string | null;
    /** The other fields of the line, as JSON (capped). */
    extra: string | null;
}

const ring: Array<LogEntry | undefined> = new Array(RING_SIZE);
let next = 0;
let seq = 0;
let installed = false;
const startedAt = new Date().toISOString();

function scrub(s: string): string {
    try { return require('./logger').scrubSecrets(s); } catch { return s; }
}

function clip(s: string, n: number): string {
    return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** One emitted line (pino's NDJSON) into the ring. Never throws: logging must not depend on it. */
function record(line: string): void {
    try {
        const text = String(line || '').trim();
        if (!text) return;
        let entry: LogEntry;
        try {
            const o = JSON.parse(text.length > 64 * 1024 ? '{}' : text) || {};
            const { time, level, msg, module, mod, requestId, service, pid, hostname, legacy, ...rest } = o;
            void service; void pid; void hostname; void legacy;
            // The message was scrubbed by the logger; the other fields only lost the redacted paths, so they
            // get the same scrub here before an administrator's screen shows them.
            const restJson = Object.keys(rest).length ? clip(scrub(JSON.stringify(rest)), MAX_LINE_CHARS) : null;
            entry = {
                seq: ++seq,
                time: typeof time === 'string' ? time : typeof time === 'number' ? new Date(time).toISOString() : null,
                level: LEVELS.includes(level) ? level : typeof level === 'number' ? (LEVELS[Math.max(0, Math.min(5, Math.floor(level / 10) - 1))] || 'info') : 'info',
                msg: clip(scrub(typeof msg === 'string' ? msg : (text.length > 64 * 1024 ? text.slice(0, MAX_MESSAGE_CHARS) : '')), MAX_MESSAGE_CHARS),
                module: typeof module === 'string' ? clip(module, 80) : typeof mod === 'string' ? clip(mod, 80) : null,
                requestId: typeof requestId === 'string' ? clip(requestId, 80) : null,
                extra: restJson,
            };
        } catch {
            // The development pretty stream, or a line that is not JSON: keep it as text.
            entry = { seq: ++seq, time: new Date().toISOString(), level: 'info', msg: clip(scrub(text), MAX_MESSAGE_CHARS), module: null, requestId: null, extra: null };
        }
        ring[next] = entry;
        next = (next + 1) % RING_SIZE;
    } catch {
        /* never break logging */
    }
}

/** Start keeping lines (idempotent). Called at boot, right after the logger is set up. */
function install(): void {
    if (installed) return;
    installed = true;
    require('./logger').addLogSink(record);
}

/**
 * The kept lines, oldest first, after `after` (a seq), at `minLevel` or above, containing `q` (case
 * ignored, in the message, the module or the other fields), the newest `limit` of them.
 */
function query(opts: { minLevel?: string; q?: string; limit?: number; after?: number } = {}): { entries: LogEntry[]; capacity: number; kept: number; since: string; lastSeq: number } {
    const min = LEVELS.indexOf(String(opts.minLevel || 'trace'));
    const needle = typeof opts.q === 'string' && opts.q.trim() ? opts.q.trim().toLowerCase().slice(0, 200) : null;
    const limit = Math.max(1, Math.min(1000, Math.floor(Number(opts.limit) || 200)));
    const after = Number.isFinite(Number(opts.after)) ? Number(opts.after) : 0;
    const all: LogEntry[] = [];
    for (let i = 0; i < RING_SIZE; i++) {
        const e = ring[(next + i) % RING_SIZE];
        if (e) all.push(e);
    }
    const out = all.filter((e) => e.seq > after
        && LEVELS.indexOf(e.level) >= (min < 0 ? 0 : min)
        && (!needle || `${e.msg}\n${e.module || ''}\n${e.extra || ''}\n${e.requestId || ''}`.toLowerCase().includes(needle)));
    return { entries: out.slice(-limit), capacity: RING_SIZE, kept: all.length, since: startedAt, lastSeq: seq };
}

/** Tests only. */
function _reset(): void {
    ring.fill(undefined);
    next = 0;
    seq = 0;
}

module.exports = { install, query, record, LEVELS, RING_SIZE, _reset };
