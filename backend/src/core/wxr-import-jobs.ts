/**
 * WordJS - WordPress imports run as background jobs.
 *
 * An import with media downloads takes minutes. Run inside the request, it outlived the proxies in front
 * of the site (cut at 60 s); the browser then sent the same POST again while the first run was still
 * going, and two runs over the same export raced past the importer's "already imported" checks: a site
 * with 93 posts ended with 139.
 *
 * So the route hands the work to a job here and answers at once (or as soon as a quick import is done):
 *   - ONE import at a time per site. The same file with the same options while it runs returns the job
 *     that is already running (a retried POST), anything else is refused (`import_running`).
 *   - The job reports how many items of the export it has handled, for the panel's progress bar.
 *
 * Importing the same file again AFTER a job finished starts a new run: the importer itself is idempotent
 * run after run (it skips what is already there), the race was only between runs at the same time.
 * Jobs live in this process's memory: a restart forgets them. Finished jobs are kept for an hour, at most 50.
 */
const crypto = require('crypto');
const siteContext = require('./site-context');

type JobStatus = 'running' | 'done' | 'failed';

interface ImportJob {
    id: string;
    siteId: number;
    fingerprint: string;
    userId: number;
    status: JobStatus;
    startedAt: string;
    finishedAt: string | null;
    progress: { done: number; total: number };
    summary: any;
    error: { code: string; message: string } | null;
    finishedMs: number;
    promise: Promise<void>;
}

const KEEP_FINISHED_MS = 60 * 60 * 1000;
const MAX_JOBS = 50;
const jobs = new Map<string, ImportJob>();

class ImportJobError extends Error {
    status: number;
    code: string;
    job: any;
    constructor(message: string, status: number, code: string, job?: any) {
        super(message);
        this.status = status;
        this.code = code;
        this.job = job;
    }
}

function siteId(): number {
    return siteContext.currentSiteIdOrNull() ?? siteContext.PRIMARY_SITE_ID;
}

function prune(now: number): void {
    for (const [id, job] of jobs) {
        if (job.status !== 'running' && now - job.finishedMs > KEEP_FINISHED_MS) jobs.delete(id);
    }
    if (jobs.size <= MAX_JOBS) return;
    const finished = [...jobs.values()].filter((j) => j.status !== 'running').sort((a, b) => a.finishedMs - b.finishedMs);
    for (const j of finished) {
        if (jobs.size <= MAX_JOBS) break;
        jobs.delete(j.id);
    }
}

/** What the API shows of a job (never the promise or the fingerprint). */
function view(job: ImportJob) {
    return {
        id: job.id,
        status: job.status,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        progress: { ...job.progress },
        summary: job.status === 'done' ? job.summary : null,
        error: job.error,
    };
}

/** A stable key for "the same import": the export's bytes and every option that changes the result. */
function fingerprintOf(xml: string, options: Record<string, unknown>): string {
    const opts = Object.keys(options).filter((k) => typeof options[k] !== 'function').sort().map((k) => [k, options[k]]);
    return crypto.createHash('sha256').update(xml).update('\0').update(JSON.stringify(opts)).digest('hex');
}

/**
 * Start an import of `xml` on the current site, or return the job that already is this import.
 * `run(onProgress)` does the work (core/wxr-import importWxr). Throws ImportJobError 409 when another
 * import is running on this site.
 */
function startImport(
    xml: string,
    options: Record<string, unknown>,
    userId: number,
    run: (onProgress: (p: { done: number; total: number }) => void) => Promise<any>,
): { job: ReturnType<typeof view>; reused: boolean; settled: Promise<void> } {
    const now = Date.now();
    prune(now);
    const site = siteId();
    const fingerprint = fingerprintOf(xml, options);
    for (const job of jobs.values()) {
        if (job.siteId !== site) continue;
        if (job.status === 'running') {
            if (job.fingerprint === fingerprint) return { job: view(job), reused: true, settled: job.promise };
            throw new ImportJobError('Another WordPress import is running on this site. Wait for it to finish, then import again.', 409, 'import_running', view(job));
        }
    }
    const job: ImportJob = {
        id: crypto.randomBytes(12).toString('hex'),
        siteId: site,
        fingerprint,
        userId,
        status: 'running',
        startedAt: new Date(now).toISOString(),
        finishedAt: null,
        progress: { done: 0, total: 0 },
        summary: null,
        error: null,
        finishedMs: 0,
        promise: Promise.resolve(),
    };
    jobs.set(job.id, job);
    // Runs in the caller's async context (the request's site), detached from the response.
    job.promise = Promise.resolve()
        .then(() => run((p) => {
            if (p && Number.isFinite(p.done) && Number.isFinite(p.total)) job.progress = { done: p.done, total: p.total };
        }))
        .then((summary) => {
            job.summary = summary;
            job.status = 'done';
            job.progress = { done: job.progress.total, total: job.progress.total };
        }, (e: any) => {
            job.status = 'failed';
            const invalid = /valid WordPress WXR/i.test(String(e && e.message || ''));
            job.error = { code: invalid ? 'invalid_wxr' : 'import_failed', message: String(e && e.message || e).slice(0, 500) };
        })
        .finally(() => {
            job.finishedMs = Date.now();
            job.finishedAt = new Date(job.finishedMs).toISOString();
        });
    return { job: view(job), reused: false, settled: job.promise };
}

/** The job `id` of the current site, or null. */
function getJob(id: string) {
    const job = jobs.get(String(id || ''));
    if (!job || job.siteId !== siteId()) return null;
    return view(job);
}

/** Wait up to `ms` for `settled`; true when it settled in time. */
async function settleWithin(settled: Promise<void>, ms: number): Promise<boolean> {
    let timer: any;
    const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
    try {
        return await Promise.race([settled.then(() => true), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

// How long POST /import/wordpress waits for its job before answering 202: under the 60 s that proxies in
// front of a site commonly cut a request at. Tests shorten it.
let answerMs = 25_000;
function answerWithinMs(): number { return answerMs; }
function _setAnswerMs(ms: number): void { answerMs = ms; }

module.exports = { startImport, getJob, settleWithin, answerWithinMs, ImportJobError, _jobs: jobs, _fingerprintOf: fingerprintOf, _setAnswerMs };
