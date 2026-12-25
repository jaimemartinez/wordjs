/**
 * WordJS — broken links and images (Admin → Broken links, /seo/links).
 *
 * WHAT IS READ. What any visitor can read: published entries of public types, without the password-protected
 * and the members-only ones. No draft, private entry or gated address ever reaches another server or the report.
 *
 * WHERE IT RUNS. Only from the scheduler. POST /seo/links/scan (and the weekly event) stores a request;
 * LINK_CHECK_RUN_HOOK, fired by the cron leader once a minute while a scan is pending, starts the work beside
 * the cron pass, never inside it, so a slow site cannot delay scheduled publishing or backups. One scan per
 * site at a time (core/dist-lock on a shared database, a flag in the process otherwise) and one per process.
 * A run stops after MAX_RUN_MS and the next tick continues from the saved position; so does a scan whose
 * server stopped halfway.
 *
 * WHAT IS DECIDED. Addresses of this site are looked up in the database and on disk (or in the media store),
 * without HTTP. Addresses of other sites go through core/link-probe, unless the site turned that off. What
 * cannot be decided is counted as "not checked" and never reported as broken.
 *
 * WHERE IT IS KEPT. Options, per site: `link_check_settings`, `link_check_scan` (the scan in progress),
 * `link_check_report` (the last finished one) and `link_check_ignored`. None is a public setting, and plugins
 * cannot read or write them (core/plugin-api PROTECTED_OPTION_NAMES). The scan row is written with a guard on
 * its previous text, so a run that lost its lease stops at its next save instead of overwriting the new one.
 */

import type { LinkKind, Extracted } from './link-extract';
import type { ProbeResult, ProbeState } from './link-probe';

const crypto = require('crypto');
const fs = require('fs');
const { dbAsync } = require('../config/database');
const { updateOption, readStoredOption, persistOption } = require('./options');
const { addAction } = require('./hooks');
const { extractAddresses } = require('./link-extract');
const linkProbe = require('./link-probe');
const log = require('./module-logger').moduleLogger('core/link-check');

const LINK_CHECK_HOOK = 'wordjs_link_check';
const LINK_CHECK_RUN_HOOK = 'wordjs_link_check_run';
const LOCK_NAME = 'wordjs:link-check';
const NOTICE_ID = 'links.broken';

const SETTINGS_OPTION = 'link_check_settings';
const SCAN_OPTION = 'link_check_scan';
const REPORT_OPTION = 'link_check_report';
const IGNORED_OPTION = 'link_check_ignored';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const TICK_MS = 60_000;
/** One run's limit; the scan continues on a later tick. */
const MAX_RUN_MS = 15 * 60_000;
/** A pending scan nobody has saved for this long may be started again from the panel. */
const STALLED_MS = 10 * 60_000;
const SAVE_EVERY_MS = 15_000;
const ID_PAGE = 100;
/** Bodies read at once: an entry can weigh megabytes. */
const BODY_BATCH = 10;
const MAX_EXTERNAL = 2000;
const MAX_PROBLEMS = 500;
const MAX_IGNORED = 500;
const MAX_ENTRIES_PER_PROBLEM = 10;
/** Addresses remembered between runs (13 characters each). Past it an address may be counted twice. */
const MAX_SEEN = 20_000;
const SQL_CHUNK = 200;
/** A scan that keeps failing at the same place is dropped, not retried for ever. */
const MAX_FAILURES = 5;

export type Verdict = { state: ProbeState | 'unchecked'; reason?: string; status?: number };
export interface Problem {
    id: string;
    address: string;
    kind: LinkKind;
    state: 'broken' | 'unverified';
    reason: string;
    status?: number;
    /** The first entries that hold it, in id order, and how many there are. */
    entries: number[];
    entryCount: number;
    lastEntry: number;
}
export interface Counts { entries: number; addresses: number; broken: number; unverified: number; unchecked: number }
interface Settings { external: boolean; weekly: boolean }
interface Scan {
    id: string;
    status: 'queued' | 'running';
    requestedAt: number;
    startedAt: number | null;
    savedAt: number;
    /** Every entry up to this id is done. */
    cursor: number;
    total: number;
    external: boolean;
    externalCount: number;
    /** Another site answered: this server can reach the internet, so an unknown host is really unknown. */
    online: boolean;
    limited: boolean;
    /** Runs that ended in an error since the scan last moved on. */
    failures: number;
    counts: Counts;
    /** 12 hex characters of the address's hash + its state's first letter, one after another. */
    seen: string;
    problems: Problem[];
}
export interface Report {
    startedAt: number;
    finishedAt: number;
    external: boolean;
    limited: boolean;
    counts: Counts;
    problems: Problem[];
}
interface RunOptions { maxRunMs?: number; probe?: (address: string) => Promise<ProbeResult>; canResolveNames?: () => Promise<boolean>; maxExternal?: number }

const addressId = (address: string): string => crypto.createHash('sha256').update(address).digest('hex').slice(0, 12);
const marks = (n: number): string => Array(n).fill('?').join(',');
const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

// ── Stored state ────────────────────────────────────────────────────────────────────────────────────

async function getSettings(): Promise<Settings> {
    const { value } = await readStoredOption(SETTINGS_OPTION);
    const s = isObject(value) ? value : {};
    return { external: s.external !== false, weekly: s.weekly === true };
}

/** The scan in progress (or waiting), with the stored text the next guarded write is made against. */
async function readScan(): Promise<{ raw: string | null; scan: Scan | null }> {
    const { raw, value } = await readStoredOption(SCAN_OPTION);
    return { raw, scan: isObject(value) && typeof value.id === 'string' ? (value as Scan) : null };
}

/**
 * Write one of this module's options over exactly the text that was read. The `updated_option` event is not
 * fired: these rows are the module's own bookkeeping, saved every few seconds, and nobody outside reads them.
 */
async function writeGuarded(name: string, value: unknown, expectedRaw: string | null): Promise<boolean> {
    return (await persistOption(name, value, 'no', { expectedRaw })).written;
}

async function getReport(): Promise<Report | null> {
    const { value } = await readStoredOption(REPORT_OPTION);
    return isObject(value) && Array.isArray(value.problems) ? (value as Report) : null;
}

async function getIgnored(): Promise<string[]> {
    const { value } = await readStoredOption(IGNORED_OPTION);
    return Array.isArray(value) ? value.filter((a) => typeof a === 'string') : [];
}

/** Hide or show one address of the report. 'full' when the list has no room, 'unknown' for any other address. */
async function setIgnored(address: string, ignored: boolean): Promise<'ok' | 'full' | 'unknown'> {
    if (ignored && !(await getReport())?.problems.some((p) => p.address === address)) return 'unknown';
    for (let attempt = 0; attempt < 5; attempt++) {
        const { raw, value } = await readStoredOption(IGNORED_OPTION);
        const list: string[] = Array.isArray(value) ? value.filter((a) => typeof a === 'string') : [];
        if (list.includes(address) === ignored) return 'ok';
        if (ignored && list.length >= MAX_IGNORED) return 'full';
        const next = ignored ? [...list, address] : list.filter((a) => a !== address);
        if (await writeGuarded(IGNORED_OPTION, next, raw)) return 'ok';
    }
    throw new Error('The list of ignored addresses is being changed by someone else.');
}

// ── Asking for a scan ───────────────────────────────────────────────────────────────────────────────

async function armRun(at: number): Promise<void> {
    await require('./cron').scheduleSingleEvent(at, LINK_CHECK_RUN_HOOK);
}

const isStalled = (scan: Scan): boolean => Date.now() - Number(scan.savedAt || 0) > STALLED_MS;

function newScan(): Scan {
    const now = Date.now();
    return {
        id: crypto.randomUUID(), status: 'queued', requestedAt: now, startedAt: null, savedAt: now, cursor: 0, total: 0,
        external: true, externalCount: 0, online: false, limited: false, failures: 0,
        counts: { entries: 0, addresses: 0, broken: 0, unverified: 0, unchecked: 0 }, seen: '', problems: [],
    };
}

/**
 * Store a request for a scan and arm the scheduler. A scan already pending is kept as it is (`started`
 * false), and its next tick is armed again, which is what revives one whose event was lost.
 */
async function requestScan(): Promise<{ started: boolean }> {
    const { raw, scan } = await readScan();
    let started = false;
    if (!scan) started = await writeGuarded(SCAN_OPTION, newScan(), raw);
    await armRun(Date.now());
    return { started };
}

/** Save the two switches and bring the weekly event in line with them. */
async function saveSettings(change: Partial<Settings>): Promise<Settings> {
    const next = { ...(await getSettings()), ...change };
    await updateOption(SETTINGS_OPTION, next, 'no');
    await syncSchedule(next);
    return next;
}

/** The weekly event exists exactly while the setting is on; first a week after the last finished check. */
async function syncSchedule(settings: Settings): Promise<void> {
    const cron = require('./cron');
    const planned = await cron.nextScheduled(LINK_CHECK_HOOK);
    if (settings.weekly && planned === false) {
        const report = await getReport();
        const first = report ? Math.max(Date.now(), report.finishedAt + WEEK_MS) : Date.now();
        await cron.scheduleEvent(first, 'weekly', LINK_CHECK_HOOK);
    } else if (!settings.weekly && planned !== false) await cron.clearScheduledHook(LINK_CHECK_HOOK);
}

/** At start-up: a weekly check that lost its event (a restored or edited `cron` option) gets it back. */
async function initLinkCheckSchedule(): Promise<void> {
    const settings = await getSettings();
    if (settings.weekly) await syncSchedule(settings);
}

// ── Addresses of this site ──────────────────────────────────────────────────────────────────────────

/** First segments that are not an entry: other routes of the site, whose content this module cannot judge. */
const OTHER_ROUTES = new Set([
    'admin', 'api', 'archive', 'comments', 'health', 'healthz', 'readyz', 'metrics', 'install', 'login', 'migration', 'page',
    'plugins', 'portal', 'preview', 'public', 'register', 'reset-password', 'search', 'sitemap', 'taxonomy', 'themes',
    'verify-email', 'wjs-site', '_next', '.well-known',
]);
const OK: Verdict = { state: 'ok' };
const UNCHECKED: Verdict = { state: 'unchecked' };
const NOT_FOUND: Verdict = { state: 'broken', reason: 'not_found' };
const NOT_PUBLISHED: Verdict = { state: 'broken', reason: 'not_published' };

interface EntryRow { id: number; post_name: string; post_type: string; post_status: string; post_parent: number }

/** A slug as it may be stored: as typed, or percent-encoded with either case of hex digits (imports). */
function slugForms(slug: string): string[] {
    const encoded = encodeURIComponent(slug);
    return Array.from(new Set([slug, encoded, encoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase())]));
}
/** An id the 32-bit columns can hold, or null. */
function idOf(slug: string): number | null {
    const n = /^[1-9]\d{0,9}$/.test(slug) ? Number(slug) : 0;
    return n > 0 && n <= 2147483647 ? n : null;
}

async function entryRows(slug: string): Promise<EntryRow[]> {
    const forms = slugForms(slug);
    const columns = 'id, post_name, post_type, post_status, post_parent';
    const rows: EntryRow[] = await dbAsync.all(
        `SELECT ${columns} FROM posts WHERE post_name IN (${marks(forms.length)}) AND post_type <> 'revision' LIMIT 50`, forms);
    // The site compares slugs exactly; a case-insensitive collation answers more than that.
    const exact = (rows || []).filter((r) => forms.includes(String(r.post_name)));
    const id = idOf(slug);
    if (exact.length || id === null) return exact;
    const byId = await dbAsync.get(`SELECT ${columns} FROM posts WHERE id = ? AND post_type <> 'revision'`, [id]);
    return byId ? [byId] : [];
}

function judgeRow(row: EntryRow): Verdict {
    if (row.post_type === 'attachment') return UNCHECKED; // its visibility follows the entry it hangs off
    const type = require('./post-types').getPostType(row.post_type);
    if (row.post_status !== 'publish') return NOT_PUBLISHED;
    if (!type) return UNCHECKED; // e.g. the type of a plugin that is not active
    if (row.post_type === 'wjs_symbol') return NOT_FOUND; // a fragment of other pages, never a page
    return type.public !== false ? OK : NOT_PUBLISHED;
}

/** The best answer among the rows that hold a slug: one published entry is enough for the address to work. */
function judgeRows(rows: EntryRow[]): Verdict {
    const verdicts = rows.map(judgeRow);
    return verdicts.find((v) => v.state === 'ok') || verdicts.find((v) => v.state === 'unchecked') || verdicts[0] || NOT_FOUND;
}

/** `/first/second`: a post under any first segment (it redirects), or a page under its own parent. */
async function judgePair(first: string, second: string): Promise<Verdict> {
    const rows = await entryRows(second);
    const verdict = judgeRows(rows);
    if (verdict.state !== 'ok') return verdict;
    const live = rows.filter((r) => judgeRow(r).state === 'ok');
    if (live.some((r) => r.post_type === 'post')) return OK;
    for (const row of live) {
        if (!Number(row.post_parent)) continue;
        const parent = await dbAsync.get('SELECT post_name, post_parent FROM posts WHERE id = ?', [row.post_parent]);
        if (parent && !Number(parent.post_parent) && slugForms(first).includes(String(parent.post_name))) return OK;
    }
    return UNCHECKED;
}

async function judgeTerm(taxonomy: string, slug: string): Promise<Verdict> {
    const forms = slugForms(slug);
    const rows = await dbAsync.all(
        `SELECT t.slug FROM terms t JOIN term_taxonomy tt ON tt.term_id = t.term_id WHERE tt.taxonomy = ? AND t.slug IN (${marks(forms.length)})`,
        [taxonomy, ...forms]);
    if ((rows || []).some((r: any) => forms.includes(String(r.slug)))) return OK;
    return idOf(slug) !== null ? UNCHECKED : NOT_FOUND;
}

/** The author pages' own rule (routes/seo): by public slug or id, and only once the account has published. */
async function judgeAuthor(slug: string): Promise<Verdict> {
    const id = idOf(slug);
    const user = id !== null
        ? await dbAsync.get('SELECT id FROM users WHERE id = ?', [id])
        : await dbAsync.get("SELECT id FROM users WHERE user_nicename = ? AND user_nicename <> ''", [slug]);
    if (!user) return id === null && await require('./author-aliases').legacyAuthorSlugsEnabled() ? UNCHECKED : NOT_FOUND;
    const post = await dbAsync.get("SELECT id FROM posts WHERE author_id = ? AND post_type = 'post' AND post_status = 'publish' LIMIT 1", [user.id]);
    return post ? OK : NOT_FOUND;
}

/** `/uploads/…`: the file on disk, else in the media store. */
async function judgeUpload(segments: string[]): Promise<Verdict> {
    if (!segments.length || segments.some((s) => s.startsWith('.'))) return UNCHECKED;
    const file = require('./safe-path').resolveWithin(require('./private-media').publicUploadsRoot(), ...segments);
    if (!file) return UNCHECKED;
    try {
        return (await fs.promises.stat(file)).isFile() ? OK : NOT_FOUND;
    } catch (e: any) {
        if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return UNCHECKED;
    }
    const media = require('./media-storage');
    const store = media.resolveMediaStorage();
    const rel = segments.join('/');
    if (store.driver !== 's3') return store.incomplete ? UNCHECKED : NOT_FOUND;
    if (!media.isStorablePath(store, rel)) return NOT_FOUND;
    try { return (await media.getMediaStorage(store).head(rel)) ? OK : NOT_FOUND; } catch { return UNCHECKED; }
}

/** Judge a path of this site without a request. */
async function judgePath(pathname: string): Promise<Verdict> {
    let segments: string[];
    try { segments = pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s)); } catch { return UNCHECKED; }
    if (segments.some((s) => s.includes('\0') || s.length > 255)) return UNCHECKED;
    if (!segments.length) return OK;
    const [first, second] = segments;
    if (first === 'uploads') return judgeUpload(segments.slice(1));
    if (OTHER_ROUTES.has(first)) return UNCHECKED;
    if (first === 'category' || first === 'tag' || first === 'author') {
        const known = segments.length === 2 || (segments.length === 3 && segments[2] === 'feed.xml')
            || (segments.length === 4 && segments[2] === 'page' && /^\d+$/.test(segments[3]));
        if (!known) return UNCHECKED;
        return first === 'author' ? judgeAuthor(second) : judgeTerm(first === 'tag' ? 'post_tag' : 'category', second);
    }
    if (segments[segments.length - 1].includes('.')) return UNCHECKED; // a file of the site, not an entry
    if (segments.length === 1) return judgeRows(await entryRows(first));
    if (first === 'pages' && segments.length === 2) return judgeRows(await entryRows(second));
    if (segments.length === 2) return judgePair(first, second);
    if (segments.length === 3 && second === 'page' && /^\d+$/.test(segments[2])) return judgeRows(await entryRows(first));
    // A deeper nested address works only when it is the page's whole ancestry: sure only when nothing is there.
    const deep = judgeRows(await entryRows(segments[segments.length - 1]));
    return deep.state === 'broken' ? deep : UNCHECKED;
}

/** The same, for a visitor: an address with nothing behind it still works when a redirect leads somewhere that does. */
async function judgeInternal(pathname: string): Promise<Verdict> {
    const verdict = await judgePath(pathname);
    if (verdict.state !== 'broken') return verdict;
    const redirect = await require('./redirects').resolveRedirect(pathname);
    if (!redirect) return verdict;
    // The resolver has followed the rules to the end, so the target is judged as it stands.
    if (!redirect.target.startsWith('/')) return UNCHECKED; // it leaves the site
    return judgePath(redirect.target.split(/[?#]/)[0]);
}

/** Where an address leads: a path of this site, another site, or nowhere this check looks (mailto:, tel:…). */
function classify(address: string, base: URL): { internal: string } | { external: string } | null {
    let url: URL;
    try { url = new URL(address, base); } catch { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.hostname === base.hostname && (url.port === base.port || (!url.port && !base.port))) return { internal: url.pathname };
    url.hash = '';
    return { external: url.href };
}

// ── The scan ────────────────────────────────────────────────────────────────────────────────────────

/** What a visitor can read. Also the filter of the entries the report names. */
function readableSql(): { where: string; params: string[] } {
    const types: string[] = require('./post-types').getPostTypes({ public: true })
        .map((t: any) => String(t.name)).filter((n: string) => n !== 'attachment');
    const { gatedPostSql } = require('./content-access');
    return {
        where: `p.post_status = 'publish' AND p.post_type IN (${types.length ? marks(types.length) : "''"}) ` +
            `AND (p.post_password IS NULL OR p.post_password = '') AND NOT ${gatedPostSql('p.id')}`,
        params: types,
    };
}

async function readBodies(ids: number[]): Promise<Array<{ id: number; slug: string; extracted: Extracted }>> {
    const rows = await dbAsync.all(`SELECT id, post_name, post_content FROM posts WHERE id IN (${marks(ids.length)}) ORDER BY id`, ids);
    const metas = await dbAsync.all(`SELECT post_id, meta_value FROM post_meta WHERE meta_key = '_puck_data' AND post_id IN (${marks(ids.length)})`, ids);
    const trees = new Map<number, string>((metas || []).map((m: any) => [Number(m.post_id), m.meta_value]));
    return (rows || []).map((r: any) => ({
        id: Number(r.id), slug: String(r.post_name || r.id), extracted: extractAddresses(r.post_content, trees.get(Number(r.id))),
    }));
}

/** One run over a scan: everything it changes lives here until the next save. */
class ScanRun {
    private readonly seen = new Map<string, string>();
    private readonly byId = new Map<string, Problem>();
    private readonly rateLimited = new Set<string>();
    private readonly deadline: number;
    private readonly probe: (address: string) => Promise<ProbeResult>;
    private lastSave = Date.now();
    private saving: Promise<boolean> | null = null;
    /** Someone else owns the scan now: write nothing more. */
    private lost = false;

    constructor(private readonly scan: Scan, private raw: string | null, private readonly base: URL, private readonly options: RunOptions) {
        for (let i = 0; i + 13 <= scan.seen.length; i += 13) this.seen.set(scan.seen.slice(i, i + 12), scan.seen[i + 12]);
        for (const p of scan.problems) this.byId.set(p.id, p);
        this.deadline = Date.now() + (options.maxRunMs ?? MAX_RUN_MS);
        this.probe = options.probe || linkProbe.probe;
    }

    private get expired(): boolean { return this.lost || Date.now() >= this.deadline; }

    async save(force = false): Promise<boolean> {
        if (this.lost) return false;
        if (!force && Date.now() - this.lastSave < SAVE_EVERY_MS) return true;
        while (this.saving) await this.saving;
        if (this.lost) return false;
        if (!force && Date.now() - this.lastSave < SAVE_EVERY_MS) return true;
        this.saving = (async () => {
            this.lastSave = Date.now();
            // The site may have turned requests to other sites off since the scan started.
            const { external } = await getSettings();
            // From here to the write nothing may wait: the row must describe one moment of the scan.
            this.scan.external = this.scan.external && external;
            this.scan.savedAt = Date.now();
            this.scan.seen = Array.from(this.seen, ([id, mark]) => id + mark).join('');
            this.scan.problems = Array.from(this.byId.values());
            const text = JSON.stringify(this.scan);
            if (!(await writeGuarded(SCAN_OPTION, this.scan, this.raw))) this.lost = true;
            else this.raw = text;
            return !this.lost;
        })();
        try { return await this.saving; } finally { this.saving = null; }
    }

    private addEntry(problem: Problem, entry: number): void {
        // Entries come in id order, so one that is not past the last was counted already: it holds the address
        // twice, or its batch is being read again after an interruption.
        if (entry <= problem.lastEntry) return;
        problem.lastEntry = entry;
        if (problem.entries.length < MAX_ENTRIES_PER_PROBLEM) problem.entries.push(entry);
        problem.entryCount++;
    }

    /** Record a verdict the first time an address is decided. */
    private settle(id: string, address: string, kind: LinkKind, verdict: Verdict, entries: number[]): void {
        const { counts } = this.scan;
        counts.addresses++;
        if (this.seen.size < MAX_SEEN) this.seen.set(id, verdict.state === 'unverified' ? 'v' : verdict.state[0]);
        if (verdict.state === 'ok') return;
        counts[verdict.state]++;
        if (verdict.state === 'unchecked') return;
        const problem: Problem = {
            id, address, kind, state: verdict.state, reason: verdict.reason || 'no_answer',
            ...(verdict.status ? { status: verdict.status } : {}), entries: [], entryCount: 0, lastEntry: 0,
        };
        if (this.byId.size >= MAX_PROBLEMS) {
            this.scan.limited = true;
            // A broken address is worth more than one that merely gave no answer.
            const weaker = problem.state === 'broken' ? Array.from(this.byId.values()).find((p) => p.state === 'unverified') : undefined;
            if (!weaker) return;
            this.byId.delete(weaker.id);
        }
        this.byId.set(id, problem);
        for (const e of entries) this.addEntry(problem, e);
    }

    private async checkExternal(address: string): Promise<Verdict> {
        const host = new URL(address).hostname;
        if (this.rateLimited.has(host)) return { state: 'unverified', reason: 'rate_limited' };
        const result = await this.probe(address);
        if (result.reason === 'rate_limited') this.rateLimited.add(host);
        if (result.state === 'ok' || result.status) this.scan.online = true;
        return result;
    }

    /** Every address of these entries. False when the run must stop: the batch is read again next time. */
    private async batch(ids: number[]): Promise<boolean> {
        const wanted = new Map<string, { address: string; kind: LinkKind; entries: number[]; target: NonNullable<ReturnType<typeof classify>> }>();
        for (const entry of await readBodies(ids)) {
            if (entry.extracted.partial) this.scan.limited = true;
            // Relative addresses resolve against the entry's own address, as in a browser.
            const here = new URL(`/${encodeURIComponent(entry.slug)}`, this.base);
            for (const { address, kind } of entry.extracted.found) {
                const target = classify(address, here);
                if (!target) continue;
                const shown = 'external' in target ? target.external : target.internal;
                const id = addressId(shown);
                const known = this.byId.get(id);
                if (known) { this.addEntry(known, entry.id); continue; }
                if (this.seen.has(id)) continue;
                const w = wanted.get(id);
                if (w) { if (!w.entries.includes(entry.id)) w.entries.push(entry.id); } else wanted.set(id, { address: shown, kind, entries: [entry.id], target });
            }
        }
        const outside: Array<[string, { address: string; kind: LinkKind; entries: number[] }]> = [];
        for (const [id, w] of wanted) {
            if (this.expired) return false;
            if ('external' in w.target) outside.push([id, w]);
            else this.settle(id, w.address, w.kind, await judgeInternal(w.target.internal), w.entries);
            if (!(await this.save())) return false;
        }
        const worker = async (): Promise<void> => {
            for (let next = outside.shift(); next; next = outside.shift()) {
                if (this.expired) { outside.unshift(next); return; }
                const [id, w] = next;
                let verdict: Verdict = UNCHECKED;
                if (this.scan.external && this.scan.externalCount < (this.options.maxExternal ?? MAX_EXTERNAL)) {
                    this.scan.externalCount++;
                    verdict = await this.checkExternal(w.address);
                } else if (this.scan.external) this.scan.limited = true;
                this.settle(id, w.address, w.kind, verdict, w.entries);
                await this.save();
            }
        };
        await Promise.all(Array.from({ length: linkProbe.MAX_CONCURRENT }, worker));
        return !outside.length && !this.lost;
    }

    /** Work until the scan is complete (true) or this run's time is up (false). */
    async run(): Promise<boolean> {
        const { where, params } = readableSql();
        const { scan } = this;
        if (scan.status === 'queued') {
            scan.status = 'running';
            scan.startedAt = Date.now();
            scan.external = (await getSettings()).external;
            scan.total = Number((await dbAsync.get(`SELECT COUNT(*) AS n FROM posts p WHERE ${where}`, params))?.n || 0);
        }
        if (!(await this.save(true))) return false;
        for (;;) {
            const page = await dbAsync.all(`SELECT p.id FROM posts p WHERE p.id > ? AND ${where} ORDER BY p.id LIMIT ${ID_PAGE}`, [scan.cursor, ...params]);
            const ids: number[] = (page || []).map((r: any) => Number(r.id));
            if (!ids.length) break;
            for (let i = 0; i < ids.length; i += BODY_BATCH) {
                const part = ids.slice(i, i + BODY_BATCH);
                if (this.expired || !(await this.batch(part))) { await this.save(true); return false; }
                scan.cursor = part[part.length - 1];
                scan.counts.entries += part.length;
                scan.failures = 0;
                if (!(await this.save())) return false;
                await new Promise((resolve) => setImmediate(resolve));
            }
        }
        await this.judgeUnknownHosts();
        return this.save(true);
    }

    /** A server without internet (or DNS) finds every host unknown: then none of them is called broken. */
    private async judgeUnknownHosts(): Promise<void> {
        const unknown = Array.from(this.byId.values()).filter((p) => p.reason === 'unknown_host');
        if (!unknown.length || this.scan.online) return;
        if (await (this.options.canResolveNames || linkProbe.canResolveNames)()) return;
        for (const p of unknown) {
            p.state = 'unverified';
            p.reason = 'no_answer';
            this.scan.counts.broken--;
            this.scan.counts.unverified++;
        }
    }

    /** Turn the complete scan into the report, and tell the administrators about what is new. */
    async finish(): Promise<void> {
        const { scan } = this;
        const previous = await getReport();
        const ignored = new Set(await getIgnored());
        const problems = Array.from(this.byId.values());
        const report: Report = {
            startedAt: scan.startedAt || scan.requestedAt, finishedAt: Date.now(), external: scan.external, limited: scan.limited, counts: scan.counts, problems,
        };
        await writeGuarded(REPORT_OPTION, report, (await readStoredOption(REPORT_OPTION)).raw);
        await dbAsync.run('DELETE FROM options WHERE option_name = ? AND option_value = ?', [SCAN_OPTION, this.raw]);
        const broken = problems.filter((p) => p.state === 'broken' && !ignored.has(p.address));
        const before = new Set((previous?.problems || []).filter((p) => p.state === 'broken').map((p) => p.id));
        const fresh = broken.filter((p) => !before.has(p.id)).length;
        const notices = require('./admin-notices');
        if (fresh) {
            await notices.pushAdminNotice({
                id: NOTICE_ID, level: 'warning', title: 'Broken links.',
                message: `The last check found ${fresh} new broken ${fresh === 1 ? 'address' : 'addresses'} in your content. See Broken links in the menu.`,
            });
        } else if (!broken.length) await notices.clearAdminNotice(NOTICE_ID);
    }
}

/**
 * Continue the pending scan for one run. Exported for the tests, which pass their own probe; production
 * reaches it only through the scheduler's tick.
 */
async function runScan(options: RunOptions = {}): Promise<'none' | 'partial' | 'finished'> {
    const { raw, scan } = await readScan();
    if (!scan) return 'none';
    const base = new URL(await require('./site-address').linkBase());
    const run = new ScanRun(scan, raw, base, options);
    try {
        if (!(await run.run())) return 'partial';
        await run.finish();
        return 'finished';
    } catch (e) {
        await noteFailure(scan.id);
        throw e;
    }
}

async function noteFailure(id: string): Promise<void> {
    const { raw, scan } = await readScan();
    if (!scan || scan.id !== id) return;
    const failures = Number(scan.failures || 0) + 1;
    if (failures < MAX_FAILURES) await writeGuarded(SCAN_OPTION, { ...scan, failures }, raw);
    else await dbAsync.run('DELETE FROM options WHERE option_name = ? AND option_value = ?', [SCAN_OPTION, raw]);
}

/** The one scan of this process. The lease keeps other servers out; on SQLite this flag is all there is. */
let running: Promise<void> | null = null;

/**
 * One tick, in the current site's context: arm the next one and start the work beside the cron pass. Ends by
 * itself when no scan is pending.
 */
async function tick(options: RunOptions = {}): Promise<void> {
    if (!(await readScan()).scan) return;
    // On the next whole minute, so two requests end up in one chain of ticks.
    await armRun((Math.floor(Date.now() / TICK_MS) + 1) * TICK_MS);
    if (running) return;
    running = (async () => {
        try {
            await require('./dist-lock').runAsLeader(LOCK_NAME, { ttlMs: 90_000, renewMs: 30_000 }, () => runScan(options));
        } catch (e) {
            log.error({ err: e }, 'Link check failed; it continues at the next tick');
        } finally {
            running = null;
        }
    })();
}

function initLinkCheck(): void {
    addAction(LINK_CHECK_RUN_HOOK, () => tick());
    addAction(LINK_CHECK_HOOK, async () => {
        if (!(await getSettings()).weekly) return;
        await requestScan();
    });
}

// ── What the panel reads ────────────────────────────────────────────────────────────────────────────

export type Filter = 'broken' | 'unverified' | 'ignored';

/** The report's page for the panel, with the entries that still exist and are still readable by anyone. */
async function overview(filter: Filter, wantedPage: number, perPage: number) {
    const [settings, { scan }, report, ignoredList, nextRun] = await Promise.all([
        getSettings(), readScan(), getReport(), getIgnored(), require('./cron').nextScheduled(LINK_CHECK_HOOK),
    ]);
    const ignored = new Set(ignoredList);
    const problems = report?.problems || [];
    const known = new Map(problems.map((p) => [p.address, p]));
    const lists: Record<Filter, Array<Partial<Problem> & { address: string }>> = {
        broken: problems.filter((p) => p.state === 'broken' && !ignored.has(p.address)),
        unverified: problems.filter((p) => p.state === 'unverified' && !ignored.has(p.address)),
        ignored: ignoredList.map((address) => known.get(address) || { address }),
    };
    const list = lists[filter];
    // Ignoring an address or a new check can take the asked page away: the last one is served instead.
    const page = Math.min(wantedPage, Math.max(1, Math.ceil(list.length / perPage)));
    const shown = list.slice((page - 1) * perPage, page * perPage);
    const ids = Array.from(new Set(shown.flatMap((p) => p.entries || [])));
    const entries = new Map<number, { id: number; title: string; type: string }>();
    const { where, params } = readableSql();
    for (let i = 0; i < ids.length; i += SQL_CHUNK) {
        const chunk = ids.slice(i, i + SQL_CHUNK);
        const rows = await dbAsync.all(`SELECT p.id, p.post_title, p.post_type FROM posts p WHERE p.id IN (${marks(chunk.length)}) AND ${where}`, [...chunk, ...params]);
        for (const r of rows || []) entries.set(Number(r.id), { id: Number(r.id), title: String(r.post_title || ''), type: String(r.post_type) });
    }
    return {
        settings: { ...settings, nextRun: nextRun === false ? null : nextRun },
        scan: scan && { status: scan.status, requestedAt: scan.requestedAt, done: scan.counts.entries, total: scan.total, stalled: isStalled(scan) },
        report: report && { startedAt: report.startedAt, finishedAt: report.finishedAt, external: report.external, limited: report.limited, counts: report.counts },
        totals: { broken: lists.broken.length, unverified: lists.unverified.length, ignored: lists.ignored.length },
        filter, page, perPage, total: list.length,
        items: shown.map((p) => ({
            address: p.address, kind: p.kind || null, state: p.state || null, reason: p.reason || null, status: p.status || null,
            entryCount: p.entryCount || 0, entries: (p.entries || []).map((id) => entries.get(id)).filter(Boolean), ignored: ignored.has(p.address),
        })),
    };
}

module.exports = {
    LINK_CHECK_HOOK, LINK_CHECK_RUN_HOOK, SETTINGS_OPTION, SCAN_OPTION, REPORT_OPTION, IGNORED_OPTION,
    MAX_IGNORED, MAX_PROBLEMS,
    initLinkCheck, initLinkCheckSchedule, requestScan, runScan, tick, saveSettings, getSettings, setIgnored, overview, judgeInternal, classify,
    whenIdle: async (): Promise<void> => { while (running) await running; },
};
