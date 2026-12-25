/**
 * WordJS — redirects and missing pages.
 *
 * REDIRECTS (`redirects`): a public address that no longer answers, and where its visitors go. Three
 * origins: `manual` (typed in the panel), `import` (a CSV file) and `auto` (a public entry changed its
 * address, models/Post.update). The public pages ask resolveRedirect() only after they found nothing at the
 * address (frontend/src/lib/publicRedirects.ts), and resolveRedirect() checks again, so an existing page
 * always wins over a redirect.
 *
 * An `auto` rule stores the ENTRY, not an address: its target is computed when it is asked for, so a second
 * rename needs no chain, and an entry that is not public any more redirects nowhere.
 *
 * MISSING PAGES (`missing_pages`): the addresses that answered 404, with a count. Only the path is kept —
 * no visitor, no query string, no referrer — and a path that looks like it names a person or carries a
 * token is not kept at all. The table is bounded (MAX_MISSING), and so is the rate of new rows.
 *
 * NOTHING THE VISITOR SENDS REACHES THE TARGET: a rule answers its own stored target, or an entry's address.
 * A `prefix` rule sends everything under it to that one address; it does not append the rest of the path.
 */

const crypto = require('crypto');
const database = require('../config/database');
const log = require('./module-logger').moduleLogger('core/redirects');
const { dbAsync } = database;

type MatchKind = 'exact' | 'prefix';
type Origin = 'manual' | 'auto' | 'import';
interface RedirectRow {
    id: number;
    source_path: string;
    source_hash: string;
    match_kind: MatchKind;
    target: string;
    status: number;
    origin: Origin;
    post_id: number | null;
    enabled: number;
    created_at: number;
    updated_at: number;
}
/** The addressing half of a posts row. */
interface EntryRow { id: number; post_name: string; post_type: string; post_status: string; post_parent: number }

const MAX_PATH = 500;
const MAX_TARGET = 2000;
const MAX_SEGMENTS = 30;
const MAX_HOPS = 10;
/** Manual and imported rules one site may hold. Automatic ones are bounded by the site's own entries. */
const MAX_RULES = 10000;
const MAX_IMPORT_ROWS = 5000;
const MAX_IMPORT_CHARS = 2 * 1024 * 1024;
const MAX_REFUSED_LISTED = 200;
const MAX_MISSING = 1000;
/** New missing addresses recorded per minute, per site and process, whoever sends them. */
const MAX_NEW_MISSING_PER_MINUTE = 60;
/** Entries below a renamed parent whose nested address is kept. */
const MAX_DESCENDANTS = 1000;
const MAX_DEPTH = 20;
const ANY_RULE_KEY = 'redirects:any';
const ANY_RULE_TTL_S = 30;

/**
 * First segments that are never a public page: the backend's own prefixes, Next's assets, and the
 * application's screens (frontend/src/proxy.ts NOT_PUBLIC_PAGES, plus what the gateway routes itself).
 */
const PROTECTED_SEGMENTS: ReadonlySet<string> = new Set([
    'api', '_next', 'admin', 'login', 'register', 'reset-password', 'verify-email', 'install', 'migration',
    'portal', 'health', 'healthz', 'readyz', 'metrics', 'public', 'uploads', 'themes', 'plugins', 'fonts',
    'wjs-site', 'preview', 'socket.io',
]);
/** The endings an old site's PAGES have. Any other file ending is a file: media, assets, feeds, robots.txt. */
const PAGE_ENDINGS: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml', 'shtml', 'php', 'asp', 'aspx', 'jsp', 'cfm', 'cgi']);
/** Archive roots, whose pages this module does not look up: what they answer is the public site's to say. */
const ARCHIVE_ROOTS: ReadonlySet<string> = new Set(['category', 'tag', 'author', 'taxonomy', 'archive', 'page', 'search']);

/** A refused rule. `code` is stable (the panel translates it). */
class RedirectError extends Error {
    code: string;
    status: number;
    constructor(code: string, message: string, status = 400) {
        super(message);
        this.name = 'RedirectError';
        this.code = code;
        this.status = status;
    }
}

const MESSAGES: Record<string, string> = {
    redirect_source_invalid: 'The old address must be a path of this site, such as /old-page.',
    redirect_source_query: 'The old address cannot contain a query string.',
    redirect_source_home: 'The home page cannot be redirected.',
    redirect_source_protected: 'Addresses of the panel, the API, sign-in, plugins and media cannot be redirected.',
    redirect_source_file: 'Addresses of files cannot be redirected, only pages.',
    redirect_target_invalid: 'The new address must be a path of this site or an http(s) address.',
    redirect_loop: 'This redirect would lead back to itself.',
    redirect_chain: 'This redirect goes through too many other redirects.',
    redirect_duplicate: 'There is already a redirect for this address.',
    redirect_limit: `This site already has the maximum of ${MAX_RULES} redirects.`,
    redirect_status_invalid: 'The type must be 301 (permanent) or 302 (temporary).',
    redirect_match_invalid: 'The match must be exact or prefix.',
    redirect_regex: 'Regular expressions are not supported.',
    redirect_import_empty: 'The file has no rows.',
    redirect_import_columns: 'The file needs a source column and a target column.',
    redirect_import_too_large: `A file can hold at most ${MAX_IMPORT_ROWS} rows.`,
};
const refuse = (code: string, status = 400) => new RedirectError(code, MESSAGES[code] || code, status);
const nowSeconds = () => Math.floor(Date.now() / 1000);

function hasControlCharacter(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        if (c < 32 || c === 127) return true;
    }
    return false;
}

/**
 * The one spelling of a public path: decoded once, leading slash, no empty segments, no trailing slash, no
 * query or fragment. Null when it is not a path (dot segments, backslash, control characters, too long).
 */
function normalizePath(raw: unknown): string | null {
    if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > MAX_PATH * 6) return null;
    let path = raw.split(/[?#]/, 1)[0];
    try { path = decodeURIComponent(path); } catch { return null; }
    if (path.includes('\\') || hasControlCharacter(path)) return null;
    const segments = path.normalize('NFC').split('/').filter(Boolean);
    if (segments.length > MAX_SEGMENTS || segments.some((s) => s === '.' || s === '..')) return null;
    const out = '/' + segments.join('/');
    return out.length > MAX_PATH ? null : out;
}

/** Addresses are matched without regard to case; this is the compared form. */
const pathKey = (path: string): string => path.toLowerCase();
const hashOf = (path: string): string => crypto.createHash('sha256').update(pathKey(path)).digest('hex');
const segmentsOf = (path: string): string[] => path.split('/').filter(Boolean);

/** Why `path` (normalized) may never be redirected, or null when it may. */
function sourceProblem(path: string): string | null {
    const segments = segmentsOf(path);
    if (segments.length === 0) return 'redirect_source_home';
    if (PROTECTED_SEGMENTS.has(segments[0].toLowerCase()) || segments.some((s) => s.startsWith('.'))) return 'redirect_source_protected';
    const ending = /\.([a-z][a-z0-9]*)$/i.exec(segments[segments.length - 1]);
    if (ending && !PAGE_ENDINGS.has(ending[1].toLowerCase())) return 'redirect_source_file';
    return null;
}

/** This site's own host: a full address on it is a path of this site, whichever scheme it was copied with. */
function siteHost(): string | null {
    try { return new URL(require('./network').currentSiteUrl()).host; } catch { return null; }
}

/** A source as an administrator types it: a path, or this site's full address. Throws RedirectError. */
function parseSource(raw: unknown): string {
    if (typeof raw !== 'string' || !raw.trim()) throw refuse('redirect_source_invalid');
    let text = raw.trim();
    if (/^https?:\/\//i.test(text)) {
        let url: URL;
        try { url = new URL(text); } catch { throw refuse('redirect_source_invalid'); }
        if (url.host !== siteHost()) throw refuse('redirect_source_invalid');
        text = url.pathname + url.search;
    }
    // Dropping `?id=3` would redirect every address of that page.
    if (text.includes('?')) throw refuse('redirect_source_query');
    if (!text.startsWith('/')) text = `/${text}`;
    if (text.startsWith('//')) throw refuse('redirect_source_invalid');
    const path = normalizePath(text);
    if (!path) throw refuse('redirect_source_invalid');
    const problem = sourceProblem(path);
    if (problem) throw refuse(problem);
    return path;
}

/**
 * A target in its stored form: a path of this site (with its query and fragment, if any) or an absolute
 * http(s) URL. Anything a browser could read as another site (`//host`, a backslash, a dot segment that
 * collapses into `//host`) or as another scheme is refused. This site's own full address becomes a path.
 */
function parseTarget(raw: unknown): string {
    if (typeof raw !== 'string') throw refuse('redirect_target_invalid');
    const text = raw.trim();
    if (!text || text.length > MAX_TARGET || text.includes('\\') || hasControlCharacter(text)) throw refuse('redirect_target_invalid');
    const BASE = 'http://site.invalid';
    let url: URL;
    if (text.startsWith('/')) {
        if (text.startsWith('//')) throw refuse('redirect_target_invalid');
        try { url = new URL(text, BASE); } catch { throw refuse('redirect_target_invalid'); }
        if (url.origin !== BASE) throw refuse('redirect_target_invalid');
    } else {
        if (!/^https?:\/\/[^/]/i.test(text)) throw refuse('redirect_target_invalid');
        try { url = new URL(text); } catch { throw refuse('redirect_target_invalid'); }
        if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname || url.username || url.password) throw refuse('redirect_target_invalid');
        if (url.host !== siteHost()) return bounded(url.href);
    }
    const local = url.pathname + url.search + url.hash;
    if (!local.startsWith('/') || local.startsWith('//')) throw refuse('redirect_target_invalid');
    return bounded(local);
}
function bounded(target: string): string {
    if (target.length > MAX_TARGET) throw refuse('redirect_target_invalid');
    return target;
}

function parseStatus(raw: unknown): 301 | 302 {
    if (raw === undefined || raw === null || raw === '') return 301;
    const text = typeof raw === 'number' || typeof raw === 'string' ? String(raw).trim() : '';
    // 308 and 307 are what 301 and 302 are sent as; files exported by other tools name either.
    if (text === '301' || text === '308') return 301;
    if (text === '302' || text === '307') return 302;
    throw refuse('redirect_status_invalid');
}
function parseMatch(raw: unknown): MatchKind {
    if (raw === undefined || raw === null || raw === '' || raw === 'exact') return 'exact';
    if (raw === 'prefix') return 'prefix';
    throw refuse('redirect_match_invalid');
}

// ── Entries and their addresses ──────────────────────────────────────────────────────────────────────

/** Is this entry served to anyone at its own address? */
function isPublicEntry(row: { post_type: string; post_status: string } | null | undefined): boolean {
    // A symbol is a fragment of other pages: public to read, never served at an address of its own.
    if (!row || row.post_status !== 'publish' || row.post_type === 'wjs_symbol' || row.post_type === 'attachment') return false;
    return require('./post-capabilities').publicPostTypes().includes(row.post_type);
}

/** An entry's own address. An imported slug may already be percent-encoded: that one is kept as it is. */
function entryPath(slug: string): string {
    return `/${/%[0-9a-f]{2}/i.test(slug) ? slug : encodeURIComponent(slug)}`;
}

const ENTRY_COLUMNS = 'id, post_name, post_type, post_status, post_parent';

async function entriesBySlug(segment: string): Promise<EntryRow[]> {
    const encoded = encodeURIComponent(segment);
    const names = [...new Set([segment, encoded, encoded.toLowerCase()])];
    const rows = await dbAsync.all(
        `SELECT ${ENTRY_COLUMNS} FROM posts WHERE post_name IN (${names.map(() => '?').join(',')}) AND post_status = 'publish'`, names
    );
    return (rows || []).filter(isPublicEntry);
}

async function entryById(id: number): Promise<EntryRow | null> {
    return (await dbAsync.get(`SELECT ${ENTRY_COLUMNS} FROM posts WHERE id = ?`, [id])) || null;
}

/**
 * The segments above an entry in its WordPress-style nested address (`/parent/child`), outermost first:
 * [] for a top-level entry, null when an ancestor is not public (the nested address answers nothing then).
 */
async function ancestorSlugs(parentId: number): Promise<string[] | null> {
    const slugs: string[] = [];
    const seen = new Set<number>();
    let cursor = Number(parentId) || 0;
    while (cursor > 0) {
        if (seen.has(cursor) || seen.size >= MAX_DEPTH) return null;
        seen.add(cursor);
        const row = await entryById(cursor);
        if (!row || !isPublicEntry(row)) return null;
        slugs.unshift(row.post_name);
        cursor = Number(row.post_parent) || 0;
    }
    return slugs;
}

/**
 * Does a page answer at `path`? 'unknown' for the archives, which this module does not look up. The rules
 * are the public site's: `/<slug>` and `/pages/<slug>` serve any entry, `/<x>/<slug>` a post under any
 * first segment, and a whole ancestry any other entry (frontend/src/lib/public).
 */
async function addressState(path: string): Promise<'live' | 'dead' | 'unknown'> {
    const segments = segmentsOf(path);
    if (segments.length === 0) return 'live';
    const first = segments[0].toLowerCase();
    if (ARCHIVE_ROOTS.has(first) && (segments.length > 1 || first === 'search')) return 'unknown';
    if (segments.length === 3 && segments[1] === 'page') return 'unknown';
    const entries = await entriesBySlug(segments[segments.length - 1]);
    if (segments.length === 1 || (segments.length === 2 && first === 'pages')) return entries.length ? 'live' : 'dead';
    if (segments.length === 2 && entries.some((e) => e.post_type === 'post')) return 'live';
    const above = pathKey('/' + segments.slice(0, -1).join('/'));
    for (const entry of entries) {
        if (entry.post_type === 'post' || !Number(entry.post_parent)) continue;
        const slugs = await ancestorSlugs(Number(entry.post_parent));
        const nested = slugs && normalizePath('/' + slugs.join('/'));
        if (nested && pathKey(nested) === above) return 'live';
    }
    return 'dead';
}

// ── Finding and following a rule ─────────────────────────────────────────────────────────────────────

type Finder = (path: string) => Promise<RedirectRow | null> | RedirectRow | null;

/** Every address a rule for `path` could be stored under: its own, then the ones above it. */
function lookupPaths(path: string): string[] {
    const segments = segmentsOf(path);
    const out: string[] = [];
    for (let n = segments.length; n > 0; n--) out.push('/' + segments.slice(0, n).join('/'));
    return out;
}

/** The rule for `path` among candidates: the exact one, else the longest prefix. */
function pickRule(path: string, byHash: Map<string, RedirectRow>, excludeId?: number): RedirectRow | null {
    const paths = lookupPaths(path);
    for (let i = 0; i < paths.length; i++) {
        const rule = byHash.get(hashOf(paths[i]));
        if (!rule || !Number(rule.enabled) || Number(rule.id) === excludeId) continue;
        if (i === 0 || rule.match_kind === 'prefix') return rule;
    }
    return null;
}

async function rulesByHash(hashes: string[]): Promise<Map<string, RedirectRow>> {
    const rows = await dbAsync.all(`SELECT * FROM redirects WHERE source_hash IN (${hashes.map(() => '?').join(',')})`, hashes);
    return new Map((rows || []).map((r: RedirectRow) => [String(r.source_hash), r]));
}

/** One indexed query: the rule for `path`, or null. */
async function findRule(path: string, excludeId?: number): Promise<RedirectRow | null> {
    const segments = segmentsOf(path);
    const hashes = lookupPaths(path).map(hashOf);
    // `/pages/<slug>` is the same entry as `/<slug>`, and `/<category>/<slug>` the same post.
    const alias = segments.length === 2 && !ARCHIVE_ROOTS.has(segments[0].toLowerCase()) ? hashOf(`/${segments[1]}`) : null;
    if (alias) hashes.push(alias);
    const found = await rulesByHash(hashes);
    const rule = pickRule(path, found, excludeId);
    if (rule || !alias) return rule;
    const other = found.get(alias);
    if (!other || !Number(other.enabled) || other.origin !== 'auto' || Number(other.id) === excludeId) return null;
    if (segments[0].toLowerCase() === 'pages') return other;
    const entry = other.post_id ? await entryById(Number(other.post_id)) : null;
    return entry && entry.post_type === 'post' ? other : null;
}

/** Where a rule leads: its stored target, or its entry's address now. Null when that entry is not public. */
async function targetOf(rule: RedirectRow): Promise<string | null> {
    if (!rule.post_id) return rule.target || null;
    const entry = await entryById(Number(rule.post_id));
    return entry && isPublicEntry(entry) && entry.post_name ? entryPath(entry.post_name) : null;
}

/** Are there any rules at all? A site without them answers a 404 without touching the table. */
async function hasRules(): Promise<boolean> {
    const cache = require('./cache');
    const cached = await cache.get(ANY_RULE_KEY);
    if (cached && typeof cached.any === 'boolean') return cached.any;
    const any = !!(await dbAsync.get('SELECT id FROM redirects WHERE enabled = 1 LIMIT 1'));
    await cache.set(ANY_RULE_KEY, { any }, ANY_RULE_TTL_S);
    return any;
}

/**
 * Where a visitor of `raw`, an address the public site found nothing at, goes — or null for a plain 404.
 * Chains are followed here, so a visitor is redirected once; following stops at the first address a page
 * answers, and a loop answers null.
 */
async function resolveRedirect(raw: unknown): Promise<{ target: string; status: number } | null> {
    let path = normalizePath(raw);
    if (!path || sourceProblem(path) || !(await hasRules())) return null;
    let rule = await findRule(path);
    if (!rule || (await addressState(path)) === 'live') return null;
    let status = Number(rule.status) === 302 ? 302 : 301;
    const visited = new Set<string>([pathKey(path)]);
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const target = await targetOf(rule);
        if (!target) return null;
        path = target.startsWith('/') ? normalizePath(target) : null;
        if (!path || sourceProblem(path)) return { target, status };
        if (visited.has(pathKey(path))) return null;
        visited.add(pathKey(path));
        if (rule.post_id || (await addressState(path)) !== 'dead') return { target, status };
        const next = await findRule(path);
        if (!next) return { target, status };
        if (Number(next.status) === 302) status = 302;
        rule = next;
    }
    return null;
}

/** Throws when following the new rule comes back to it. Strict: a page at an address does not stop it. */
async function assertNoLoop(source: string, match: MatchKind, target: string, find: Finder): Promise<void> {
    const start = pathKey(source);
    const visited = new Set<string>([start]);
    let next = target;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
        const path = next.startsWith('/') ? normalizePath(next) : null;
        if (!path) return;
        const key = pathKey(path);
        if (visited.has(key) || (match === 'prefix' && key.startsWith(`${start}/`))) throw refuse('redirect_loop');
        visited.add(key);
        const rule = await find(path);
        if (!rule || rule.post_id) return;
        next = rule.target;
    }
    throw refuse('redirect_chain');
}

/** The cached answers a rule change makes wrong: this process, its peers, and the rendered public pages. */
function rulesChanged(tags: string[] = []): void {
    const effect = async () => {
        await require('./cache').del(ANY_RULE_KEY);
        require('./frontend-purge').purgeFrontend(['redirects', ...tags], [], { immediate: true });
    };
    if (!database.afterCommit(effect)) effect().catch((e: any) => log.warn({ err: e }, 'redirect cache purge failed'));
}

// ── Automatic rules: an entry changed its address ────────────────────────────────────────────────────

async function publicDescendants(rootId: number): Promise<Array<{ id: number; tail: string }>> {
    const out: Array<{ id: number; tail: string }> = [];
    const seen = new Set<number>([rootId]);
    let level = new Map<number, string>([[rootId, '']]);
    for (let depth = 0; depth < MAX_DEPTH && level.size; depth++) {
        const next = new Map<number, string>();
        const parents = [...level.keys()];
        for (let i = 0; i < parents.length; i += 200) {
            const chunk = parents.slice(i, i + 200);
            const rows = await dbAsync.all(
                `SELECT ${ENTRY_COLUMNS} FROM posts WHERE post_parent IN (${chunk.map(() => '?').join(',')}) AND post_status = 'publish' ORDER BY id`, chunk
            );
            for (const row of rows || []) {
                const id = Number(row.id);
                if (seen.has(id) || row.post_type === 'post' || !isPublicEntry(row)) continue;
                seen.add(id);
                const tail = `${level.get(Number(row.post_parent))}/${row.post_name}`;
                next.set(id, tail);
                out.push({ id, tail });
                if (out.length >= MAX_DESCENDANTS) {
                    log.warn({ post: rootId, max: MAX_DESCENDANTS }, 'an entry with very many children changed its address; only the first ones keep their old nested address');
                    return out;
                }
            }
        }
        level = next;
    }
    return out;
}

/**
 * An entry's slug or parent changed. Called by Post.update INSIDE its transaction, after the row was
 * written: the rules and the new address are committed together, or neither is.
 *
 * - The addresses it (and what is below it) has now lose any automatic rule pointing at the same entry:
 *   renaming back leaves no stale redirect.
 * - The addresses it was PUBLIC at get a rule to the entry. A draft's old slug was never an address.
 * - A rule an administrator wrote for an address is never replaced.
 */
async function recordAddressChange(before: EntryRow, after: EntryRow): Promise<void> {
    const id = Number(after.id);
    if (before.post_name === after.post_name && Number(before.post_parent || 0) === Number(after.post_parent || 0)) return;
    if (after.post_type === 'revision' || after.post_type === 'nav_menu_item' || after.post_type === 'attachment') return;

    const nestedBase = async (row: EntryRow): Promise<string | null> => {
        if (row.post_type === 'post' || !row.post_name) return null;
        const above = await ancestorSlugs(Number(row.post_parent) || 0);
        return above ? '/' + [...above, row.post_name].join('/') : null;
    };
    const wasPublic = isPublicEntry(before);
    const [oldBase, newBase] = [wasPublic ? await nestedBase(before) : null, await nestedBase(after)];
    const below = oldBase || newBase ? await publicDescendants(id) : [];

    /** address key → entry, for one side of the change. */
    const collect = (own: string, base: string | null): Map<string, { path: string; entry: number }> => {
        const out = new Map<string, { path: string; entry: number }>();
        const add = (raw: string, entry: number) => {
            const path = normalizePath(raw);
            if (path && !sourceProblem(path)) out.set(pathKey(path), { path, entry });
        };
        if (own) add(`/${own}`, id);
        if (base) { add(base, id); for (const child of below) add(base + child.tail, child.id); }
        return out;
    };
    const current = collect(after.post_name, newBase);
    const former = wasPublic ? collect(before.post_name, oldBase) : new Map<string, { path: string; entry: number }>();
    for (const key of current.keys()) former.delete(key);

    const nowAt = [...current.values()];
    for (let i = 0; i < nowAt.length; i += 200) {
        const chunk = nowAt.slice(i, i + 200);
        const rules = await rulesByHash(chunk.map((a) => hashOf(a.path)));
        const stale = chunk.map((a) => ({ rule: rules.get(hashOf(a.path)), entry: a.entry }))
            .filter(({ rule, entry }) => rule && rule.origin === 'auto' && Number(rule.post_id) === entry)
            .map(({ rule }) => Number(rule!.id));
        if (stale.length) await dbAsync.run(`DELETE FROM redirects WHERE origin = 'auto' AND id IN (${stale.map(() => '?').join(',')})`, stale);
    }

    const now = nowSeconds();
    for (const { path, entry } of former.values()) {
        // Two entries can share an address on an imported site: the other one still answers there.
        if ((await addressState(path)) === 'live') continue;
        await dbAsync.run(
            `INSERT INTO redirects (source_path, source_hash, match_kind, target, status, origin, post_id, enabled, created_at, updated_at)
             VALUES (?, ?, 'exact', '', 301, 'auto', ?, 1, ?, ?) ON CONFLICT (source_hash) DO NOTHING`,
            [path, hashOf(path), entry, now, now]
        );
        await dbAsync.run(
            `UPDATE redirects SET post_id = ?, enabled = 1, updated_at = ? WHERE source_hash = ? AND origin = 'auto' AND post_id <> ?`,
            [entry, now, hashOf(path), entry]
        );
    }
    rulesChanged(before.post_name ? [`post:${before.post_name}`] : []);
}

/** An entry is deleted for good (Post.delete, inside its transaction): nothing points at it any more. */
async function forgetEntry(id: number): Promise<void> {
    await dbAsync.run('DELETE FROM redirects WHERE post_id = ?', [id]);
}

// ── The administrator's rules ────────────────────────────────────────────────────────────────────────

/** A rule as the API returns it. `inactive`: 'live' (a page answers there) or 'target' (its entry is not public). */
async function present(rule: RedirectRow) {
    const target = await targetOf(rule);
    let inactive: 'live' | 'target' | null = null;
    if (!target) inactive = 'target';
    else if (rule.match_kind === 'exact' && (await addressState(rule.source_path)) === 'live') inactive = 'live';
    return {
        id: Number(rule.id),
        source: rule.source_path,
        match: rule.match_kind,
        target,
        status: Number(rule.status),
        origin: rule.origin,
        postId: rule.post_id ? Number(rule.post_id) : null,
        enabled: !!Number(rule.enabled),
        inactive,
        createdAt: Number(rule.created_at),
        updatedAt: Number(rule.updated_at),
    };
}

async function getRule(id: number): Promise<RedirectRow | null> {
    return (await dbAsync.get('SELECT * FROM redirects WHERE id = ?', [id])) || null;
}

async function listRules(opts: { page: number; perPage: number; search?: string; origin?: string }) {
    const { containsPattern, containsSql } = require('./sql-like');
    const where: string[] = [];
    const params: any[] = [];
    if (opts.origin) { where.push('origin = ?'); params.push(opts.origin); }
    if (opts.search) {
        where.push(`(${containsSql('source_path')} OR ${containsSql('target')})`);
        params.push(containsPattern(opts.search), containsPattern(opts.search));
    }
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const total = Number((await dbAsync.get(`SELECT COUNT(*) AS n FROM redirects${clause}`, params))?.n || 0);
    const rows = await dbAsync.all(
        `SELECT * FROM redirects${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...params, opts.perPage, (opts.page - 1) * opts.perPage]
    );
    const items: any[] = [];
    for (const row of rows || []) items.push(await present(row));
    return { items, total };
}

async function countOwnRules(): Promise<number> {
    return Number((await dbAsync.get("SELECT COUNT(*) AS n FROM redirects WHERE origin <> 'auto'"))?.n || 0);
}

async function createRule(input: { source: unknown; target: unknown; status?: unknown; match?: unknown }) {
    const source = parseSource(input.source);
    const target = parseTarget(input.target);
    const status = parseStatus(input.status);
    const match = parseMatch(input.match);
    if ((await rulesByHash([hashOf(source)])).size) throw refuse('redirect_duplicate', 409);
    if ((await countOwnRules()) >= MAX_RULES) throw refuse('redirect_limit');
    await assertNoLoop(source, match, target, (p) => findRule(p));
    const now = nowSeconds();
    // The unique index decides between two administrators saving the same address at once.
    const result = await dbAsync.run(
        `INSERT INTO redirects (source_path, source_hash, match_kind, target, status, origin, post_id, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'manual', NULL, 1, ?, ?) ON CONFLICT (source_hash) DO NOTHING`,
        [source, hashOf(source), match, target, status, now, now]
    );
    if (!Number(result?.changes ?? result?.rowCount ?? 0)) throw refuse('redirect_duplicate', 409);
    await dbAsync.run('DELETE FROM missing_pages WHERE path_hash = ?', [hashOf(source)]);
    rulesChanged();
    return present([...(await rulesByHash([hashOf(source)])).values()][0]);
}

/** Null when there is no such rule. Changing where an automatic rule leads makes it the administrator's. */
async function updateRule(id: number, input: { source?: unknown; target?: unknown; status?: unknown; match?: unknown; enabled?: unknown }) {
    const rule = await getRule(id);
    if (!rule) return null;
    const source = input.source === undefined ? rule.source_path : parseSource(input.source);
    const match = input.match === undefined ? rule.match_kind : parseMatch(input.match);
    const status = input.status === undefined ? Number(rule.status) : parseStatus(input.status);
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : !!Number(rule.enabled);
    let target = rule.target;
    let postId = rule.post_id;
    if (input.target !== undefined) {
        const next = parseTarget(input.target);
        // The panel's form sends every field back: an automatic rule's own computed address is no change.
        if (!postId || next !== (await targetOf(rule))) { target = next; postId = null; }
    }
    const own = postId ? rule.origin : (rule.origin === 'auto' ? 'manual' : rule.origin);
    if (hashOf(source) !== rule.source_hash && (await rulesByHash([hashOf(source)])).size) throw refuse('redirect_duplicate', 409);
    if (enabled && !postId) await assertNoLoop(source, match, target, (p) => findRule(p, id));
    try {
        await dbAsync.run(
            'UPDATE redirects SET source_path = ?, source_hash = ?, match_kind = ?, target = ?, status = ?, origin = ?, post_id = ?, enabled = ?, updated_at = ? WHERE id = ?',
            [source, hashOf(source), match, target, status, own, postId, enabled ? 1 : 0, nowSeconds(), id]
        );
    } catch (e: any) {
        if (require('./db-errors').isUniqueViolation(e)) throw refuse('redirect_duplicate', 409);
        throw e;
    }
    rulesChanged();
    return present((await getRule(id))!);
}

async function deleteRule(id: number): Promise<RedirectRow | null> {
    const rule = await getRule(id);
    if (!rule) return null;
    await dbAsync.run('DELETE FROM redirects WHERE id = ?', [id]);
    rulesChanged();
    return rule;
}

// ── CSV ──────────────────────────────────────────────────────────────────────────────────────────────

/** RFC 4180 rows (quoted cells, doubled quotes, CRLF), with the line each starts on. `;` when the header uses it. */
function parseCsv(text: string): Array<{ line: number; cells: string[] }> {
    const src = text.replace(/^\uFEFF/, '');
    const header = src.split(/\r?\n/, 1)[0];
    const separator = header.includes(';') && !header.includes(',') ? ';' : ',';
    const rows: Array<{ line: number; cells: string[] }> = [];
    let cells: string[] = [], cell = '', quoted = false, line = 1, startLine = 1;
    const endRow = () => {
        cells.push(cell);
        if (cells.some((c) => c.trim())) rows.push({ line: startLine, cells: cells.map((c) => c.trim()) });
        cells = []; cell = '';
    };
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (c === '\n') line++;
        if (quoted) {
            if (c !== '"') cell += c;
            else if (src[i + 1] === '"') { cell += '"'; i++; }
            else quoted = false;
        } else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }
        else if (c === separator) { cells.push(cell); cell = ''; }
        else if (c === '\n') { endRow(); startLine = line; }
        else if (c !== '\r') cell += c;
    }
    endRow();
    return rows;
}

const COLUMN_NAMES: Record<string, readonly string[]> = {
    source: ['source', 'source url', 'source_url', 'from', 'old', 'old url'],
    target: ['target', 'target url', 'target_url', 'to', 'destination', 'new', 'new url'],
    status: ['status', 'code', 'http code', 'status code', 'status_code', 'type'],
    match: ['match'],
    regex: ['regex'],
};

/**
 * Import rules from CSV. With `dryRun` nothing is written; the answer is the same, so the preview is what
 * the import does. A row that cannot be a rule is refused with its line and reason, and the rest go in.
 */
async function importCsv(csv: unknown, dryRun: boolean) {
    if (typeof csv !== 'string' || !csv.trim()) throw refuse('redirect_import_empty');
    if (csv.length > MAX_IMPORT_CHARS) throw refuse('redirect_import_too_large');
    const rows = parseCsv(csv);
    const names = (rows[0]?.cells || []).map((c) => c.toLowerCase());
    const column = (key: string) => names.findIndex((n) => COLUMN_NAMES[key].includes(n));
    let at = { source: column('source'), target: column('target'), status: column('status'), match: column('match'), regex: column('regex') };
    if (at.source >= 0 && at.target >= 0) rows.shift();
    // No header: `old address, new address, type`.
    else if (/^(\/|https?:)/i.test(rows[0]?.cells[0] || '') && rows[0].cells.length >= 2) at = { source: 0, target: 1, status: 2, match: 3, regex: -1 };
    else throw refuse('redirect_import_columns');
    if (!rows.length) throw refuse('redirect_import_empty');
    if (rows.length > MAX_IMPORT_ROWS) throw refuse('redirect_import_too_large');

    return dbAsync.transaction(async () => {
        const known = new Map<string, RedirectRow>(
            ((await dbAsync.all('SELECT * FROM redirects')) || []).map((r: RedirectRow) => [String(r.source_hash), r])
        );
        let room = MAX_RULES - (await countOwnRules());
        const refused: Array<{ line: number; source: string; target: string; code: string }> = [];
        const sample: Array<{ source: string; target: string; status: number; match: MatchKind }> = [];
        let refusedCount = 0, accepted = 0;
        const now = nowSeconds();
        for (const { line, cells } of rows) {
            const cell = (i: number) => (i >= 0 ? cells[i] || '' : '');
            try {
                if (/^(1|true|yes)$/i.test(cell(at.regex))) throw refuse('redirect_regex');
                const source = parseSource(cell(at.source));
                const target = parseTarget(cell(at.target));
                const status = parseStatus(cell(at.status));
                const match = parseMatch(cell(at.match).toLowerCase());
                const hash = hashOf(source);
                if (known.has(hash)) throw refuse('redirect_duplicate');
                if (room <= 0) throw refuse('redirect_limit');
                await assertNoLoop(source, match, target, (p) => pickRule(p, known));
                if (!dryRun) {
                    await dbAsync.run(
                        `INSERT INTO redirects (source_path, source_hash, match_kind, target, status, origin, post_id, enabled, created_at, updated_at)
                         VALUES (?, ?, ?, ?, ?, 'import', NULL, 1, ?, ?) ON CONFLICT (source_hash) DO NOTHING`,
                        [source, hash, match, target, status, now, now]
                    );
                }
                known.set(hash, { id: 0, source_path: source, source_hash: hash, match_kind: match, target, status, origin: 'import', post_id: null, enabled: 1, created_at: now, updated_at: now });
                room--; accepted++;
                if (sample.length < 10) sample.push({ source, target, status, match });
            } catch (e: any) {
                if (!(e instanceof RedirectError)) throw e;
                refusedCount++;
                if (refused.length < MAX_REFUSED_LISTED) refused.push({ line, source: cell(at.source).slice(0, 200), target: cell(at.target).slice(0, 200), code: e.code });
            }
        }
        if (!dryRun && accepted) rulesChanged();
        return { dryRun, total: rows.length, accepted, refusedCount, refused, sample };
    });
}

/** Every rule that leads somewhere, as the CSV importCsv() reads. */
async function exportCsv(): Promise<string> {
    const quote = (v: unknown) => (/[",;\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const lines = ['source,target,status,match'];
    for (const rule of (await dbAsync.all('SELECT * FROM redirects ORDER BY source_path')) || []) {
        const target = await targetOf(rule);
        // Encoded, because a stored path is the decoded one and the import decodes once.
        if (target) lines.push([encodeURI(rule.source_path).replace(/[?#]/g, encodeURIComponent), target, rule.status, rule.match_kind].map(quote).join(','));
    }
    return lines.join('\r\n') + '\r\n';
}

/** The rules as a site export carries them (core/import-export): an automatic one names its entry's id. */
async function exportRules(): Promise<any[]> {
    return ((await dbAsync.all('SELECT * FROM redirects ORDER BY id')) || []).map((r: RedirectRow) => ({
        source: r.source_path, match: r.match_kind, target: r.target, status: Number(r.status), origin: r.origin,
        enabled: !!Number(r.enabled), ...(r.post_id ? { entryId: Number(r.post_id) } : {}),
    }));
}

/**
 * Put exported rules back, `entryId` translated by the import's id maps. Each goes through the checks a
 * typed rule does; one whose address is taken, or whose entry was not imported, is skipped.
 */
async function importRules(list: unknown, idMaps: Array<Record<string, any>>): Promise<{ created: number; skipped: number }> {
    const result = { created: 0, skipped: 0 };
    if (!Array.isArray(list)) return result;
    let room = MAX_RULES - (await countOwnRules());
    for (const item of list) {
        try {
            const source = parseSource(encodeURI(String(item?.source ?? '')).replace(/[?#]/g, encodeURIComponent));
            const entry = item.entryId ? Number(idMaps.map((m) => m[item.entryId]).find(Boolean)) || 0 : 0;
            if (item.entryId && !entry) throw refuse('redirect_target_invalid');
            const target = entry ? '' : parseTarget(item.target);
            const match = entry ? 'exact' : parseMatch(item.match);
            if (!entry) {
                if (room-- <= 0) throw refuse('redirect_limit');
                await assertNoLoop(source, match, target, (p) => findRule(p));
            }
            const now = nowSeconds();
            const done = await dbAsync.run(
                `INSERT INTO redirects (source_path, source_hash, match_kind, target, status, origin, post_id, enabled, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source_hash) DO NOTHING`,
                [source, hashOf(source), match, target, parseStatus(item.status), entry ? 'auto' : (item.origin === 'manual' ? 'manual' : 'import'),
                    entry || null, item.enabled === false ? 0 : 1, now, now]
            );
            if (Number(done?.changes ?? done?.rowCount ?? 0)) result.created++; else result.skipped++;
        } catch (e: any) {
            if (!(e instanceof RedirectError)) throw e;
            result.skipped++;
        }
    }
    if (result.created) rulesChanged();
    return result;
}

// ── Missing pages ────────────────────────────────────────────────────────────────────────────────────

/** A path that may name a person (an email, a phone or document number) or carry a token is not stored. */
function mayBePersonal(path: string): boolean {
    if (path.includes('@') || /\d{9,}/.test(path)) return true;
    if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(path)) return true;
    return path.split(/[/\-_.]/).some((part) => part.length >= 20 && /\d/.test(part));
}

const newMissing = require('./site-context').perSite(() => ({ minute: 0, count: 0 }));

/**
 * One visitor saw the 404 page at `raw`. Returns whether it was counted; anything not worth keeping (a
 * protected or file address, one a page or a redirect answers, one that may be personal) is dropped.
 */
async function recordMissing(raw: unknown): Promise<boolean> {
    const path = normalizePath(raw);
    if (!path || sourceProblem(path) || mayBePersonal(path)) return false;
    const hash = hashOf(path);
    const now = nowSeconds();
    const seen = await dbAsync.run('UPDATE missing_pages SET hits = hits + 1, last_seen = ? WHERE path_hash = ?', [now, hash]);
    if (Number(seen?.changes ?? seen?.rowCount ?? 0) > 0) return true;

    // Invented addresses are unlimited, so the rows and lookups they cost are not left to the caller.
    const budget = newMissing.get();
    const minute = Math.floor(now / 60);
    if (budget.minute !== minute) { budget.minute = minute; budget.count = 0; }
    if (++budget.count > MAX_NEW_MISSING_PER_MINUTE) return false;

    if ((await findRule(path)) || (await addressState(path)) === 'live') return false;
    const total = Number((await dbAsync.get('SELECT COUNT(*) AS n FROM missing_pages'))?.n || 0);
    if (total >= MAX_MISSING) {
        // The least asked for leave first, the oldest of them before the rest.
        const out = await dbAsync.all('SELECT path_hash FROM missing_pages ORDER BY hits ASC, last_seen ASC LIMIT ?', [total - MAX_MISSING + 1]);
        const hashes = (out || []).map((r: any) => r.path_hash);
        if (hashes.length) await dbAsync.run(`DELETE FROM missing_pages WHERE path_hash IN (${hashes.map(() => '?').join(',')})`, hashes);
    }
    await dbAsync.run(
        'INSERT INTO missing_pages (path_hash, path, hits, first_seen, last_seen) VALUES (?, ?, 1, ?, ?) ON CONFLICT (path_hash) DO NOTHING',
        [hash, path, now, now]
    );
    return true;
}

async function listMissing(opts: { page: number; perPage: number }) {
    const total = Number((await dbAsync.get('SELECT COUNT(*) AS n FROM missing_pages'))?.n || 0);
    const rows = await dbAsync.all(
        'SELECT * FROM missing_pages ORDER BY hits DESC, last_seen DESC, path_hash ASC LIMIT ? OFFSET ?',
        [opts.perPage, (opts.page - 1) * opts.perPage]
    );
    return {
        items: (rows || []).map((r: any) => ({ id: r.path_hash, path: r.path, hits: Number(r.hits), firstSeen: Number(r.first_seen), lastSeen: Number(r.last_seen) })),
        total,
    };
}

/** Forget one missing address (its id), or all of them. Returns how many left. */
async function deleteMissing(id: string | null): Promise<number> {
    const result = id === null
        ? await dbAsync.run('DELETE FROM missing_pages')
        : await dbAsync.run('DELETE FROM missing_pages WHERE path_hash = ?', [id]);
    return Number(result?.changes ?? result?.rowCount ?? 0);
}

module.exports = {
    RedirectError, MAX_RULES, MAX_IMPORT_ROWS, MAX_MISSING, MAX_NEW_MISSING_PER_MINUTE,
    normalizePath, sourceProblem, parseSource, parseTarget, mayBePersonal, parseCsv,
    resolveRedirect, recordAddressChange, forgetEntry,
    listRules, createRule, updateRule, deleteRule, importCsv, exportCsv, exportRules, importRules,
    recordMissing, listMissing, deleteMissing,
};
