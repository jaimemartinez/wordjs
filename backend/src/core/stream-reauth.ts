/**
 * RE-AUTHORIZATION OF A LONG-LIVED RESPONSE — the shared loop.
 *
 * A stream is ONE request that can stay open for hours, so the checks its route ran at open time say
 * nothing about now. `guardStream` runs the caller's own `check` again every STREAM_REAUTH_INTERVAL_MS and
 * whenever an account or policy fact is recorded (`recheck`, called by core/collab-rooms on this node and,
 * through its bus, on every other one), and calls `deny` once when the answer is no.
 *
 * `check` answers false when the caller would no longer be let in and THROWS when it cannot tell: that is
 * tolerated for STREAM_REAUTH_GRACE_MS, then the stream is closed anyway.
 *
 * It runs in the async context of the request that opened the stream, so a check triggered from another
 * request still reads this stream's site.
 */
const { AsyncResource } = require('async_hooks');
const siteContext = require('./site-context');
const log = require('./module-logger').moduleLogger('core/stream-reauth');

const STREAM_REAUTH_INTERVAL_MS = 30 * 1000;
const STREAM_REAUTH_GRACE_MS = 2 * 60 * 1000;

interface GuardedStream { siteId: number | null; userId: number; run: () => void }
const guarded = new Set<GuardedStream>();

/** Keep re-checking a stream until the returned function is called (when it closes) or `deny` ran. */
function guardStream(userId: number, check: () => Promise<boolean>, deny: () => void): () => void {
    let ended = false;
    let checking = false;
    // A fact recorded while a check is running may be newer than what that check read: look once more.
    let again = false;
    let inconclusiveSince = 0;
    const run = AsyncResource.bind(async () => {
        if (ended) return;
        if (checking) { again = true; return; }
        checking = true;
        try {
            do {
                again = false;
                let denied = false;
                try {
                    denied = !(await check());
                    inconclusiveSince = 0;
                } catch (e) {
                    if (!inconclusiveSince) inconclusiveSince = Date.now();
                    log.warn({ err: e, userId }, 'the re-authorization of an open stream was inconclusive');
                    denied = Date.now() - inconclusiveSince >= STREAM_REAUTH_GRACE_MS;
                }
                if (denied && !ended) {
                    stop();
                    deny();
                }
            } while (again && !ended);
        } finally {
            checking = false;
        }
    });
    const entry: GuardedStream = { siteId: siteContext.currentSiteIdOrNull(), userId, run: () => { void run(); } };
    const timer = setInterval(entry.run, STREAM_REAUTH_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    const stop = () => {
        ended = true;
        clearInterval(timer);
        guarded.delete(entry);
    };
    guarded.add(entry);
    return stop;
}

/** Check the current site's guarded streams now: one user's, or every one (a policy change). */
function recheck(userId?: number): void {
    const siteId = siteContext.currentSiteIdOrNull();
    for (const s of [...guarded]) {
        if (s.siteId !== siteId) continue;
        if (userId !== undefined && s.userId !== Number(userId)) continue;
        s.run();
    }
}

module.exports = { guardStream, recheck, STREAM_REAUTH_INTERVAL_MS };
