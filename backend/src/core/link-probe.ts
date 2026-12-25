/**
 * WordJS — one request to another site, for the link check (core/link-check).
 *
 * WHERE IT MAY GO. Every hop, redirects included, passes `egress.assertUrlAllowed` (loopback, private,
 * link-local, metadata and the other non-public ranges are refused, and a name that does not resolve fails
 * closed) and connects through `egress.validatingLookup`, so the address that was judged is the address the
 * socket uses: a name that resolves differently a moment later is judged again. There is no exemption here for
 * any environment. No proxy, no connection reuse.
 *
 * WHAT IT SENDS. HEAD, then GET when HEAD is not answered with a success, and the body is never read. A generic
 * user agent; no cookies, no credentials (the ones written in an address are dropped), no Referer: the other
 * site learns nothing it would not learn from any anonymous visitor.
 *
 * HOW MUCH. One request at a time and one per second for each host, at most four at once in this process,
 * whatever number of sites are being checked; ten seconds a request, five redirects.
 *
 * WHAT IT CONCLUDES. Only 404, 410 and a name that does not exist are "broken". A refusal, a limit, a server
 * error, a timeout or a certificate problem says nothing certain about the link: "unverified".
 */

import type { IncomingMessage } from 'http';
const http = require('http');
const https = require('https');
const egress = require('./egress-guard');

const USER_AGENT = 'Mozilla/5.0 (compatible; LinkChecker/1.0)';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;
const MAX_CONCURRENT = 4;
const HOST_INTERVAL_MS = 1000;
const MAX_IDLE_HOSTS = 1000;

export type ProbeState = 'ok' | 'broken' | 'unverified';
export interface ProbeResult { state: ProbeState; reason?: string; status?: number }
export interface ProbeLimits { timeoutMs?: number; hostIntervalMs?: number }

// ── Politeness: process-wide, so two sites being checked never add up on one host ───────────────────

interface HostSlot { tail: Promise<void>; waiting: number; lastEnd: number }
const hosts = new Map<string, HostSlot>();
let active = 0;
const queue: Array<() => void> = [];

async function takeTurn(): Promise<void> {
    if (active < MAX_CONCURRENT) { active++; return; }
    await new Promise<void>((resolve) => queue.push(resolve)); // the slot is handed over, `active` unchanged
}
function endTurn(): void {
    const next = queue.shift();
    if (next) next(); else active--;
}

/** Run `fn` when it is this host's turn, at least `intervalMs` after the previous request to it ended. */
async function onHost<T>(host: string, intervalMs: number, fn: () => Promise<T>): Promise<T> {
    if (hosts.size > MAX_IDLE_HOSTS) {
        for (const [name, s] of hosts) if (!s.waiting && Date.now() - s.lastEnd > 60_000) hosts.delete(name);
    }
    const slot = hosts.get(host) || { tail: Promise.resolve(), waiting: 0, lastEnd: 0 };
    hosts.set(host, slot);
    const previous = slot.tail;
    let done!: () => void;
    slot.tail = new Promise<void>((resolve) => { done = resolve; });
    slot.waiting++;
    try {
        await previous;
        const wait = slot.lastEnd + intervalMs - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        await takeTurn();
        try { return await fn(); } finally { endTurn(); }
    } finally {
        slot.lastEnd = Date.now();
        slot.waiting--;
        done();
    }
}

// ── One request ─────────────────────────────────────────────────────────────────────────────────────

interface Answer { status: number; location: string | null }

function timeoutError(): Error { return Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); }

/** Judge the address, connect to the judged address, read the status line, drop the rest. */
async function requestOnce(url: URL, method: 'HEAD' | 'GET', timeoutMs: number): Promise<Answer> {
    let timer: NodeJS.Timeout | undefined;
    let req: any = null;
    let expired = false;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { expired = true; const e = timeoutError(); reject(e); if (req) req.destroy(e); }, timeoutMs);
    });
    const run = async (): Promise<Answer> => {
        await egress.assertUrlAllowed(url.href);
        if (expired) throw timeoutError(); // a slow name lookup must not send a request nobody waits for
        return await new Promise<Answer>((resolve, reject) => {
            const secure = url.protocol === 'https:';
            req = (secure ? https : http).request({
                method,
                hostname: url.hostname.replace(/^\[|\]$/g, ''),
                port: url.port || (secure ? 443 : 80),
                path: (url.pathname || '/') + (url.search || ''),
                agent: false,
                lookup: egress.validatingLookup,
                headers: { 'user-agent': USER_AGENT, accept: '*/*' },
            }, (res: IncomingMessage) => {
                resolve({ status: res.statusCode || 0, location: res.headers.location ? String(res.headers.location) : null });
                res.on('error', () => { /* the answer is already in */ });
                res.destroy();
            });
            req.on('error', reject);
            req.end();
        });
    };
    try { return await Promise.race([run(), deadline]); } finally { if (timer) clearTimeout(timer); }
}

function fromError(e: any): ProbeResult {
    const code = String((e && e.code) || '');
    if (/network egress to .* is blocked/.test(String((e && e.message) || ''))) return { state: 'unverified', reason: 'private_address' };
    // core/link-check only keeps this verdict once it knows this server can resolve names at all.
    if (code === 'ENOTFOUND') return { state: 'broken', reason: 'unknown_host' };
    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return { state: 'unverified', reason: 'timeout' };
    if (code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || code.startsWith('CERT_') || /SIGNATURE|SELF_SIGNED|ISSUER_CERT/.test(code)) {
        return { state: 'unverified', reason: 'certificate' };
    }
    return { state: 'unverified', reason: 'no_answer' };
}

function fromStatus(status: number): ProbeResult {
    if (status >= 200 && status < 400) return { state: 'ok' };
    if (status === 404 || status === 410) return { state: 'broken', reason: 'http', status };
    return { state: 'unverified', reason: status === 429 ? 'rate_limited' : 'http', status };
}

/** The web ports, and the unprivileged ones: a link must not make this server speak to a mail or SSH port. */
function portAllowed(url: URL): boolean {
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return port === 80 || port === 443 || port >= 1024;
}

/** Follow `address` to its final answer. Never throws. */
async function probe(address: string, limits: ProbeLimits = {}): Promise<ProbeResult> {
    const timeoutMs = limits.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const intervalMs = limits.hostIntervalMs ?? HOST_INTERVAL_MS;
    const follow = async (method: 'HEAD' | 'GET'): Promise<ProbeResult> => {
        let url = new URL(address);
        for (let hop = 0; ; hop++) {
            if (url.protocol !== 'http:' && url.protocol !== 'https:') return { state: 'unverified', reason: 'redirect' };
            if (!portAllowed(url)) return { state: 'unverified', reason: 'port' };
            const target = url;
            const answer = await onHost(target.hostname, intervalMs, () => requestOnce(target, method, timeoutMs));
            if (answer.status < 300 || answer.status >= 400 || !answer.location) return fromStatus(answer.status);
            if (hop >= MAX_REDIRECTS) return { state: 'unverified', reason: 'redirect' };
            try { url = new URL(answer.location, target); } catch { return { state: 'unverified', reason: 'redirect' }; }
        }
    };
    try {
        const head = await follow('HEAD');
        // Many servers answer HEAD with an error they would not give a visitor: only GET's word counts.
        // A 429 is the exception: asking again is what it asks us not to do.
        if (!head.status || head.status === 429) return head;
        return await follow('GET');
    } catch (e) {
        return fromError(e);
    }
}

/** Can this server resolve public names right now? Without it, every host would look unknown. */
async function canResolveNames(): Promise<boolean> {
    try { await egress.assertUrlAllowed('https://example.com/'); return true; } catch { return false; }
}

module.exports = { probe, canResolveNames, USER_AGENT, MAX_REDIRECTS, MAX_CONCURRENT, HOST_INTERVAL_MS, REQUEST_TIMEOUT_MS };
