/**
 * WordJS - Plugin Capability Bridge (Phase 1 of the isolation proposal)
 *
 * A single, permission-checked facade that plugins use INSTEAD of require()ing core modules
 * directly. Today it runs in-process (a thin facade over the core modules); under the isolation
 * proposal the SAME surface is served over message-passing to an isolate, so plugin code never
 * touches raw fs/child_process/dbAsync/secrets. Adopting it now is non-breaking: it is passed as
 * the argument to a plugin's init(api) — existing plugins that ignore the arg keep working.
 *
 * Every method enforces the plugin's manifest permissions (via verifyPermission, which resolves
 * the effective plugin) and constrains arguments host-side (key allowlists, table scoping, path
 * confinement) — the plugin is untrusted input.
 *
 * See documentation/archive/plugin-isolation-proposal.md.
 */

const path = require('path');
const fs = require('fs');
const { verifyPermission } = require('./plugin-context');

// NO plugin bypasses the sandbox anymore — there is no "trusted" tier. Every capability is gated by an
// admin GRANT (Android-style, default-deny). Privileged things that used to need trust are now either a
// SAFE host-mediated bridge (users projection, site info, mail provider) gated by a grant, or removed.
// Safe projection for the `users` bridge — NEVER includes user_pass / tokens / meta. Accepts either a
// core User instance (camelCase) or a raw row (snake_case).
/** crypto.hmac: the digests a webhook signature uses. */
const HMAC_ALGORITHMS: ReadonlySet<string> = new Set(['sha256', 'sha1', 'sha512']);
/** crypto.hmac: the largest payload it signs (well above any provider's webhook body). */
const HMAC_MAX_DATA = 2 * 1024 * 1024;

/** posts.get: a published, public, unprotected entry for a plugin with posts:read (host context). */
async function readPublishedPost(n: number): Promise<any> {
    const Post = require('../models/Post');
    const post = await Post.findById(n);
    if (!post || post.postStatus !== 'publish') return null;
    const { readPolicyForType, isPasswordProtected, isInternalPostType, publicPostMeta } = require('./post-capabilities');
    if (isInternalPostType(post.postType) || !readPolicyForType(post.postType).publiclyReadable) return null;
    if (isPasswordProtected(post)) return null;
    const meta = await Post.getAllMeta(post.id);
    const base = String((await require('./site-address').linkBase()) || '').replace(/\/+$/, '');
    const pathName = `/${post.postName || post.id}`;
    return {
        id: post.id,
        type: post.postType,
        status: post.postStatus,
        title: post.postTitle || '',
        slug: post.postName || '',
        path: pathName,
        url: base + pathName,
        date: post.postDate,
        authorId: post.authorId,
        // The author's OWN excerpt only — never one derived from the body (it may be gated).
        excerpt: post.postExcerpt || '',
        content: post.postContent || '',
        accessLevel: require('./content-access').requiredLevel(meta),
        // Unprefixed keys only (what an author writes for plugins to read, e.g. newsletter_audience) —
        // not even the public `_puck_data` tree: `content` is the body this bridge hands over.
        meta: Object.fromEntries(Object.entries(publicPostMeta(meta)).filter(([k]) => !k.startsWith('_'))),
    };
}

function projectUser(u: any): any {
    if (!u) return null;
    return {
        id: u.id,
        userLogin: u.userLogin || u.user_login,
        username: u.userLogin || u.user_login,
        userEmail: u.userEmail || u.user_email,
        displayName: u.displayName || u.display_name,
        role: u.role,
    };
}

/**
 * projectUser + what plugin `slug` may know about the account's grants (see the `users` bridge): its
 * capabilities in the plugin's own namespace from the role, and the ACCOUNT CAPABILITIES an administrator
 * granted it that this plugin declared (core/account-capabilities.ts) — never another plugin's. A plugin
 * must read those, never re-derive a grant from userEmail, which the account itself writes. Every caller
 * of this bridge passes a User loaded via findById/findByLogin/findByEmail/findAll, which run loadMeta();
 * a raw row without meta projects no grant (fail closed).
 */
function projectUserFor(u: any, slug: string): any {
    const projected = projectUser(u);
    if (!projected) return projected;
    projected.pluginCapabilities = require('./plugin-isolate').pluginCapabilitiesOf(u, slug);
    projected.accountCapabilities = require('./account-capabilities').accountCapabilitiesFor(u, slug);
    // DEPRECATED — the field an outdated mail plugin still reads (core/legacy-account-flags.ts).
    Object.assign(projected, require('./legacy-account-flags').legacyProjectionFields(slug, projected.accountCapabilities));
    return projected;
}

const ROOT_DIR = path.resolve(__dirname, '../../');
const PLUGINS_DIR = path.join(ROOT_DIR, 'plugins');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');

// Option keys a plugin may never read/write through the bridge (secrets / security-critical).
// Deliberately broad (matches getProtectedEnv): the previous narrow list let an untrusted plugin
// read options like `stripe_key`, `api_key`, `*_credential`, `encryption_key`, certs, etc.
const PROTECTED_OPTION_RE = /secret|passw(or)?d|pwd|priv(ate)?[_-]?key|privatekey|dkim|\bkey\b|[_-]key\b|key$|api[_-]?key|token|\bsalt\b|jwt|credential|encryption|signing|certificate|\.pem|access[_-]?key/i;
// Security-critical option NAMES that PROTECTED_OPTION_RE misses (no secret-ish word) but control
// authorization / site integrity. Writing 'wordjs_user_roles' rewrites the role->capability map =
// full privilege escalation; 'active_plugins' enables/disables plugins; 'siteurl' is the base of every
// emailed link (password reset included). Off-limits (read AND write) to untrusted plugins.
const PROTECTED_OPTION_NAMES = new Set([
    'wordjs_user_roles', 'user_roles', 'roles', 'active_plugins', 'default_role',
    'users_can_register', 'admin_email', 'siteurl', 'site_url', 'home',
    // 'mfa_policy' says which roles must have a second factor. Its one writer is mfa.setPolicy (PUT
    // /auth/mfa/policy: admin only, refused to a session bound to a secondary address), which validates the
    // roles and owns the enforcement clock; written raw — by a settings:write plugin, or by a site import,
    // which skips every name on this list — it dropped the requirement and could back-date the clock.
    'mfa_policy',
    // 'mfa_policy_fresh_install' marks a site CREATED by the install wizard, so its first MFA policy turns
    // API-token enforcement on by default (core/mfa). Written by a plugin or carried in by a site import it
    // would flip that default on a site that was upgraded, not installed.
    'mfa_policy_fresh_install',
    // The audit log's retention, its hash chain's anchor and its external copy (core/audit, audit-chain,
    // audit-export): a plugin rewriting them could shorten the log, break its verification or redirect
    // the copy that keeps it honest. Written only through PUT /audit/settings, which re-authenticates.
    'audit_retention_days', 'audit_chain_anchor', 'audit_export', 'audit_export_cursor', 'audit_export_last_target',
    // How long form submissions and webhook deliveries are kept (core/record-retention): a plugin shortening
    // either would delete the site's records at the next clean-up.
    'forms_retention_days', 'webhook_deliveries_retention_days',
    // 'author_legacy_slugs' turns on resolving retired, login-derived author slugs on the public site
    // (core/author-aliases) — an administrator's informed choice, never a plugin's.
    'author_legacy_slugs',
    // 'agent_publish_confirmation' decides whether a person must confirm what AI agents publish
    // (core/agent-publishing) — a plugin turning it off would remove that check for every agent.
    'agent_publish_confirmation',
    // Account email (core/account-mail): the built-in relay and the list of provider plugins allowed to
    // carry reset and verification links. A plugin rewriting either could route those links to itself.
    // (The relay password, 'account_mail_smtp_password', is already a secret-shaped name.)
    'account_mail_smtp', 'account_mail_provider_allowed',
    // Settings → Emails (core/email-templates): the words of every core message, password reset and
    // verification included, and the layout around them. Edited only by an administrator.
    'email_templates', 'email_layout',
    // 'ai_provider' says WHERE the site's AI requests go (provider, model, base URL). Its key lives in
    // 'ai_provider_api_key', which PROTECTED_OPTION_RE already covers — but a plugin able to rewrite the
    // base URL would have the host send that key, and every prompt, to a server of its choosing.
    'ai_provider',
    // 'site_address_rev' is the mirror of the config's site-address revision; core/site-address compares
    // it with the file to decide whether a change made at the server still has to be applied. A plugin
    // that could write it could make the backend skip (or replay) a change of the site's address.
    'site_address_rev',
    // 'admin_notices' is rendered in the admin dashboard; a plugin holding an admin-granted settings:write
    // could otherwise stash HTML there for an admin-context stored XSS. Off-limits to plugins.
    'admin_notices',
    // 'trusted_plugins' drives the trust system — writing it self-promotes a plugin to the privileged
    // tier on next boot (full sandbox escape). Off-limits to untrusted plugins.
    'trusted_plugins', 'trusted_plugin', 'trustedsystemplugins',
    // 'plugin_grants' IS the permission-grant store (plugin-permissions.loadGrants reads it verbatim at
    // boot). A plugin with settings:write could otherwise options.set('plugin_grants', {self:[...all...]})
    // and self-escalate to every capability the admin never approved — a full default-deny escape.
    'plugin_grants',
    // 'plugin_egress_hosts' IS the per-plugin egress-allowlist store (plugin-permissions.loadEgressHosts
    // reads it verbatim at boot). A network+settings:write plugin could otherwise options.set it to widen
    // its OWN egress (or tamper with other plugins' entries), routing around the setEgressAllowlist
    // no-self-grant guard — same self-escalation class as plugin_grants. Off-limits to untrusted plugins.
    'plugin_egress_hosts',
    // 'plugin_origins' binds each installed plugin to the catalog SOURCE it came from, gating one-click
    // updates so a second source an admin adds can't push an "update" that takes over the plugin with its
    // approved grants + preserved secrets (see core/plugin-origins.ts). A settings:write plugin rewriting
    // it could forge its own provenance / re-open the takeover hole. Off-limits to untrusted plugins.
    'plugin_origins',
    // 'site_chrome_header'/'site_chrome_footer' hold the composition the public header and footer are
    // BUILT from. They have a dedicated admin-only write API precisely so every composition passes the
    // chrome validator; the generic settings writers already refuse them. Without them here a plugin
    // holding settings:write could still reach them through the options bridge and replace the site's
    // navigation on every page — same stored-content-on-a-public-surface class as 'admin_notices'.
    'site_chrome_header', 'site_chrome_footer',
    // 'cron' is the scheduled-events blob. Writing it raw injects hook callbacks (spoofed/omitted
    // pluginSlug runs core & cross-plugin handlers) and bypasses the capacity caps that only sit on the
    // scheduleEvent API. 'plugin_strikes'/'plugin_health' let a plugin clear its own crash record to
    // dodge the supervisor. All off-limits to untrusted plugins.
    'cron', 'plugin_strikes', 'plugin_health',
    // The marketplace source lists are the URLs the HOST fetches the plugin/theme catalog + zips from. A
    // plugin with settings:write could point them at http://127.0.0.1:… / cloud-metadata and drive host-side
    // SSRF that bypasses the plugin egress guard (options are global, not namespaced), OR swap in a catalog
    // whose sha256 it also controls → admin-assisted supply-chain RCE (audit MEDIUM). The ACTIVE option keys
    // are the PLURAL `marketplace_sources` / `marketplace_theme_sources` (routes/marketplace.ts); the earlier
    // singular-only list left the real keys writable. Cover both singular and plural, plugins and themes.
    'marketplace_source', 'marketplace_sources', 'marketplace_url', 'marketplace_catalog_url',
    'marketplace_theme_source', 'marketplace_theme_sources', 'marketplace_themes_source', 'marketplace_themes_sources',
    // 'template'/'stylesheet' select the ACTIVE THEME, and theme-engine.init() loads the selected
    // directory's functions.js. A settings:write plugin could otherwise point them at
    // '../plugins/<own-slug>' and get its own code executed under another identity (#16). Off-limits.
    //
    // The parenthetical here used to say that functions.js runs "IN-PROCESS on the host". It has not
    // since 2026-07-18: theme-engine loads it through `loadIsolatedPlugin('theme:<slug>', …)`, the same
    // fork and the same OS confinement a plugin gets. The option stays protected anyway — choosing which
    // directory becomes the active theme is choosing which code runs under the `theme:` identity, with
    // that identity's own grants and its own isolate, and no plugin may make that choice for the site.
    'template', 'stylesheet', 'active_theme_layout', 'active_theme_mods', 'theme_mods',
    // HOST BOOKKEEPING THE PERMISSION SYSTEM READS. Each of these is written only by host code and read
    // back as a decision, so a plugin that can rewrite one makes that decision itself:
    //   · 'plugin_assets' is the enqueue registry (core/plugin-assets). Its entries are emitted as
    //     <script src>/<link href> on every public page, which share the admin app's origin. A plugin
    //     holding settings:write but NOT assets:write could write its own public/*.js into it and get
    //     exactly what the assets:write grant (and browser:script) exist to gate.
    //   · 'plugin_browser_capability_migrated' was the only guard of the one-time browser:script upgrade
    //     (core/plugins migrateBrowserCapabilityGrants). Cleared, the next boot re-granted browser:script
    //     to every active plugin with browser code — undoing the administrator's revocations. The marker
    //     now lives inside 'plugin_grants' itself; the old name stays protected for installs that have it.
    'plugin_assets', 'plugin_browser_capability_migrated',
    // 'site_chrome_announcement' is the third chrome part (routes/chrome.ts PARTS), the top bar of every
    // public page, written only through PUT /api/v1/chrome/announcement and its validator — the same
    // dedicated-write-API class as the header and footer above, which were listed while it was not.
    'site_chrome_announcement',
    // The custom content-type and taxonomy REGISTRIES. Their only writers are the admin-only /types and
    // /taxonomies routes, and initPostTypes() turns them into authorization at boot: a schema's
    // visibility.public decides who may read a type's entries and permissions.operations which capability
    // edits them. Rewritten by a settings:write plugin, `invoice` becomes public, or editable with `read`.
    'custom_post_types', 'custom_content_schemas', 'custom_taxonomies',
    // 'plugin_owned_options' records which options each plugin created (core/plugin-owned-options); "delete
    // its data" deletes them. A plugin rewriting it could have ANOTHER plugin's uninstall delete core options.
    'plugin_owned_options',
    // The link check (core/link-check): what it found, and whether it may send requests to other sites. That
    // switch is the administrator's; the report is shown to them as fact.
    'link_check_settings', 'link_check_scan', 'link_check_report', 'link_check_ignored'
]);

// Protected for EVERY plugin now (no trusted bypass). Secret/security-critical options are never
// readable/writable through the generic options bridge; safe non-secret reads go via the `site` bridge.
//
// THE NAME THE GUARD SEES MUST BE THE NAME THE DATABASE SEES: the name is judged in its canonical form
// (core/option-names canonicalOptionName — MySQL compares option names case-, accent- and
// trailing-space-insensitively), and a name that has none (outside printable ASCII, a leading or trailing
// space, not a string) is answered "protected".
const { canonicalOptionName } = require('./option-names');
const isProtectedOption = (key: unknown, _slug?: string): boolean => {
    const name = canonicalOptionName(key);
    if (name === null) return true;
    return PROTECTED_OPTION_RE.test(name) || PROTECTED_OPTION_NAMES.has(name);
};

// Core DB tables a plugin may never touch (mirrors the dbAsync scoping in secure-require).
const PROTECTED_TABLES = new Set(['users', 'user_meta', 'usermeta', 'options', 'user_roles', 'roles', 'sessions']);

// Constrain untrusted-plugin SQL. Beyond the core-table denylist, REJECT dangerous constructs that a
// table-name denylist misses: ATTACH/DETACH (mounts arbitrary host files as a DB -> file read/write),
// PRAGMA (info disclosure / settings), schema catalogs (enumerate/read core schema), and stacked
// statements ('SELECT 1; DROP TABLE x'). Then require the statement to START with one of the caller's
// allowed verbs (positive allowlist). Comments are refused outright (see lexSql). Trusted plugins skip this entirely (see callers).
// Single-pass SQL lexer: walk the raw string ONCE, recognizing `'…'` string literals IN
// CONTEXT — so their contents can NEVER be seen as SQL structure (a `/*` inside a literal is literal text,
// and a comment opener OUTSIDE one is refused), and emitting `"…"`/`[…]`/`` `…` `` quoted identifiers as ONE opaque WORD token (so a quoted
// `")"` alias can't inject a phantom `)` that underflows the walker's scope stack, #1). Returns { toks,
// cleaned }: toks = [{k:'p'|'w', v}] for the table walker; cleaned = lowercased text with string
// literals blanked to a space (for the keyword denylists + multi-statement/verb checks). Bounded O(n).
type SqlTok = { k: string; v: string; q?: boolean };
function lexSql(sql: string): { toks: SqlTok[]; cleaned: string } {
    const s = String(sql || '');
    const toks: SqlTok[] = [];
    let cleaned = '';
    const n = s.length;
    let i = 0;
    const isWord = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$' || c === '.';
    while (i < n) {
        const c = s[i];
        // COMMENTS ARE REFUSED, not interpreted. Every engine reads them differently — MySQL needs
        // whitespace after `--` and also opens a line comment at `#`, Postgres nests `/* /* */ */` and
        // ends `--` at a bare `\r`, SQLite does neither — and any text the guard reads as comment (or
        // as code) while the engine reads it the other way is structure the table walker never judged.
        // Plugin SQL has no use for comments, so the first `--`, `/*` or `#` outside a literal or a
        // quoted identifier ends the check. (Inside a literal they are data, read alike by every engine
        // once backslashes are refused below.)
        if ((c === '-' && s[i + 1] === '-') || (c === '/' && s[i + 1] === '*') || c === '#') {
            throw new Error(`🛡️ Plugin DB access denied: SQL comments (--, /* */, #) are not permitted in plugin SQL.`);
        }
        if (c === "'") { // string literal ('' escapes a quote) — content is NEVER structure/keywords/tables
            i++;
            while (i < n) { if (s[i] === "'") { if (s[i + 1] === "'") { i += 2; continue; } i++; break; } i++; }
            cleaned += ' '; continue;
        }
        if (c === '"' || c === '`' || c === '[') { // quoted identifier → ONE opaque word token, TAGGED q:true
            const close = c === '[' ? ']' : c;
            i++; let id = '';
            while (i < n) { if (s[i] === close) { if (close !== ']' && s[i + 1] === close) { id += close; i += 2; continue; } i++; break; } id += s[i]; i++; }
            const lid = id.toLowerCase();
            // q:true marks this as a QUOTED identifier — it is ALWAYS a name (table / alias / column), NEVER a
            // keyword. Without the tag, `... AS "order"` collapses to the token `order` and the walker treats
            // it as the ENDER keyword ORDER, disarming a following comma cross-join (#1 round-7).
            toks.push({ k: 'w', v: lid, q: true });
            cleaned += ' ' + lid + ' ';
            continue;
        }
        if (c === '(' || c === ')' || c === ',') { toks.push({ k: 'p', v: c }); cleaned += c; i++; continue; }
        if (isWord(c)) { let w = ''; while (i < n && isWord(s[i])) { w += s[i]; i++; } const lw = w.toLowerCase(); toks.push({ k: 'w', v: lw }); cleaned += lw; continue; }
        // Outside a literal or a quoted identifier the name of anything a plugin owns is ASCII. Each engine
        // reads other characters its own way (SQLite takes them as identifier characters), and this lexer
        // would not see them as part of a name.
        if (c > '\x7f') throw new Error(`🛡️ Plugin DB access denied: non-ASCII characters are only permitted inside string literals and quoted identifiers.`);
        cleaned += c; i++; // operators / whitespace / ';' preserved for the denylist + multi-statement check
    }
    return { toks, cleaned };
}

// Extract every TABLE reference by WALKING the lexed token stream. A table token sits right after
// FROM/JOIN/INTO/UPDATE/USING/TABLE, or after a comma while still inside a FROM/USING table-list — at ANY
// paren depth (a subquery/derived table has its own from-list, via the paren stack). CAPTURE EVERY table-slot
// identifier and let the caller prefix-check it — there is NO name-based exemption to poison. (Earlier a CTE
// exemption existed so an unprefixed `FROM cte` wouldn't be flagged; but every attempt to identify "a real
// CTE" was defeated — a WITH inside a derived-table/WHERE subquery is out of scope, and a `<ident> AS (`
// detector also matched WINDOW clauses and aliased-subquery column lists (#1/#2, rounds 5-7). So instead a
// CTE reference must simply use the plugin's own wjp_<slug>_ prefix like any table — then it passes the
// prefix check with no exemption at all.) Quoted-identifier tokens (q) are ALWAYS names, never keywords.
// The object a CREATE/ALTER/DROP INDEX|VIEW|TRIGGER names, read from the TOKENS (a quoted name stays ONE
// token, spaces and all, so it fails the identifier test instead of splitting into words). ['', kind, name] (regex-match shape) | null.
function ddlObjectName(toks: SqlTok[]): [string, string, string] | null {
    const w = (i: number) => (toks[i] && toks[i].k === 'w' && !toks[i].q ? toks[i].v : '');
    if (!['create', 'alter', 'drop'].includes(w(0))) return null;
    let i = 1;
    if (w(i) === 'or' && w(i + 1) === 'replace') i += 2;
    if (w(i) === 'temp' || w(i) === 'temporary') i++;
    if (w(i) === 'unique') i++;
    const kind = w(i);
    if (!['index', 'view', 'trigger'].includes(kind)) return null;
    i++;
    if (w(i) === 'if') { i++; if (w(i) === 'not') i++; if (w(i) === 'exists') i++; }
    const t = toks[i];
    return ['', kind, t && t.k === 'w' ? t.v : '(none)'];
}

function collectTableTokens(toks: SqlTok[]): string[] {
    // `straight_join` is MySQL/MariaDB's single-token inner-join operator — it introduces a table exactly
    // like JOIN, but lexes as ONE word (the `_` is a word char), so it MUST be an opener or the right-hand
    // table (a core `users` or another plugin's table) is never captured/prefix-checked (adversarial pass 7).
    const OPENERS_FROM = new Set(['from', 'join', 'using', 'straight_join']); // starts/continues a FROM table-list (comma → new table)
    // `references` — a column definition's `REFERENCES users(id)` names a table too: a plugin table with a
    // foreign key into a core table both constrains that core row (its delete now fails) and probes its
    // existence. Neither the walker nor the PROTECTED_TABLES regex saw it, so the documented rule
    // ("out of bounds for any plugin") was not enforced. Treat the token after it as a table.
    const OPENERS_ONE = new Set(['into', 'update', 'table', 'references', 'delete']); // target slot (INSERT INTO / UPDATE / *TABLE / REFERENCES / DELETE)
    // TARGET LISTS. `DROP TABLE a, b`, MySQL's multi-table `UPDATE a, b SET …` and `DELETE a, b FROM …` name
    // SEVERAL targets after one keyword. A comma right after such a target (after its alias, for UPDATE)
    // opens the next one, exactly like a FROM list, so every name is captured — not only the first.
    const LIST_OPENERS = new Set(['table', 'update', 'delete']);
    // UPDATE / DELETE also appear as EVENTS rather than statements — `ON DELETE CASCADE`, `ON UPDATE …`,
    // `ON DUPLICATE KEY UPDATE col = …`, a row lock's `FOR UPDATE`, a trigger's `AFTER INSERT OR UPDATE OF col ON t` — where the next
    // word is an action, a column or `of`/`on`, never a table. After these words the keyword is not an opener.
    const EVENT_CONTEXT = new Set(['on', 'key', 'after', 'before', 'of', 'or', 'for']);
    // Modifiers that sit between a target keyword and its table: `UPDATE IGNORE t`, `DELETE LOW_PRIORITY
    // QUICK FROM t`, Postgres' `UPDATE ONLY t` / `FROM ONLY t`. Skipped, so the table itself is captured.
    const MODIFIERS = new Set(['if', 'not', 'exists', 'only', 'ignore', 'low_priority', 'quick']);
    const ENDERS = new Set(['where', 'group', 'having', 'order', 'limit', 'offset', 'window', 'returning', 'values', 'set', 'union', 'intersect', 'except', 'select', 'with']);
    const out: string[] = [];
    const stack: { fromClause: boolean; expectTable: boolean }[] = [];
    let fromClause = false, expectTable = false;
    // The opener whose target list may continue after a comma ('' = none), and whether the UPDATE target's
    // alias was already seen.
    let pendingList = '', listKind = '', listAliased = false;
    // `INHERITS (a, b)`: the next paren is a LIST of parent tables (Postgres).
    let parenTableList = false;
    let prevWord = '', prevPunct = '';
    let lastCaptured = '';
    // The word right after an unquoted AS is an ALIAS — a name, whatever it spells. `FROM t AS offset, users`:
    // read as the ENDER keyword OFFSET it disarmed the FROM list, so `, users` was never captured.
    let afterAs = false;
    // The slot opened by INSERT / REPLACE (MySQL lets both omit INTO: `INSERT users (…)`, `REPLACE options …`).
    let insertSlot = false;
    const INSERT_MODIFIERS = new Set(['into', 'ignore', 'low_priority', 'delayed', 'high_priority', 'or', 'replace', 'abort', 'fail', 'rollback']);
    // SQLite's `x IN tbl` names a table with no FROM. `IN (` is a list or a subquery, and `IN` inside these
    // functions' own syntax is not a table slot.
    const NOT_A_TABLE_IN = new Set(['position', 'against']);
    const fnStack: string[] = [];
    let afterIn = false;
    const isCreateTable = toks.length > 1 && toks[0].k === 'w' && toks[0].v === 'create'
        && toks.slice(1, 4).some((x) => x.k === 'w' && !x.q && x.v === 'table');
    for (let ti = 0; ti < toks.length; ti++) {
        const tk = toks[ti];
        const next = toks[ti + 1];
        // A keyword followed directly by a comma cannot be acting as that keyword (no ENDER takes a comma
        // next): it is an alias, as in `FROM t offset, users` / `UPDATE t set, users SET …`.
        const commaNext = !!next && next.k === 'p' && next.v === ',';
        if (tk.k === 'p') {
            prevPunct = tk.v;
            afterAs = false;
            if (afterIn) { afterIn = false; expectTable = false; }
            if (tk.v === '(') fnStack.push(prevWord);
            else if (tk.v === ')') fnStack.pop();
            // A paren opened in a table slot / FROM list is itself a table-or-subquery: propagate fromClause
            // in so an intra-paren comma cross-join `FROM (a , b)` re-arms expectTable; restore on `)`.
            if (tk.v === '(') {
                listKind = '';
                const innerFrom: boolean = expectTable || fromClause || parenTableList;
                stack.push({ fromClause, expectTable: false });
                fromClause = innerFrom;
                if (parenTableList) { expectTable = true; parenTableList = false; }
                continue;
            }
            if (tk.v === ')') { listKind = ''; const st = stack.pop() || { fromClause: false, expectTable: false }; fromClause = st.fromClause; expectTable = st.expectTable; continue; }
            if (tk.v === ',') { if (fromClause || listKind) expectTable = true; listAliased = false; continue; }
            continue;
        }
        // A quoted identifier is a NAME, never a keyword/opener/ENDER — and so is the word right after AS.
        const quoted = tk.q === true || afterAs;
        afterAs = false;
        const t = tk.v;
        const before = prevWord;
        const afterPunct = prevPunct;
        prevWord = quoted ? '' : t; prevPunct = '';
        afterIn = false;
        if (expectTable) {
            if (!quoted && insertSlot && INSERT_MODIFIERS.has(t)) continue;                  // INSERT [OR …] [IGNORE] INTO t
            if (!quoted && MODIFIERS.has(t)) continue;                                         // IF [NOT] EXISTS / ONLY / IGNORE …
            if (!quoted && OPENERS_FROM.has(t)) { fromClause = true; listKind = ''; continue; } // `DELETE FROM t` — the FROM list starts here
            if (!quoted && t === 'on') { expectTable = false; listKind = ''; continue; }      // `DELETE … ON` (an event, never a table)
            if (!quoted && ENDERS.has(t) && !commaNext) { expectTable = false; fromClause = false; listKind = ''; insertSlot = false; continue; } // `(SELECT…/VALUES…)` = subquery, not a table
            insertSlot = false;
            out.push(t);                                                                       // CAPTURE — no exemption; the caller prefix-checks it
            lastCaptured = t;
            expectTable = false;
            listKind = pendingList; listAliased = false;
            continue;
        }
        if (listKind) {
            // Only a comma continues a target list. UPDATE's target may carry an alias first (`UPDATE a x, b`);
            // anything else closes the list and is processed normally below.
            if (listKind === 'update' && !listAliased && !quoted && t === 'as') { afterAs = true; continue; }
            if (listKind === 'update' && !listAliased && (quoted || commaNext || !ENDERS.has(t)) && !OPENERS_FROM.has(t)) { listAliased = true; continue; }
            listKind = '';
        }
        if (!quoted && OPENERS_FROM.has(t)) { fromClause = true; expectTable = true; pendingList = ''; }
        else if (!quoted && OPENERS_ONE.has(t)) {
            if ((t === 'update' || t === 'delete') && EVENT_CONTEXT.has(before)) continue;
            expectTable = true; pendingList = LIST_OPENERS.has(t) ? t : '';
        }
        // Names a statement takes from ELSEWHERE: Postgres `PARTITION OF parent`, `INHERITS (a, b)`, and the
        // template of `CREATE TABLE t (LIKE src …)` / MySQL `CREATE TABLE t LIKE src`.
        else if (!quoted && t === 'of' && before === 'partition') { expectTable = true; pendingList = ''; }
        else if (!quoted && t === 'inherits') { parenTableList = true; pendingList = ''; }
        // `ALTER TABLE t [NO] INHERIT parent` (Postgres) names the parent table with no parens.
        else if (!quoted && t === 'inherit') { expectTable = true; pendingList = ''; }
        // `INSERT users (…)` / `REPLACE options SET …` (MySQL, INTO optional) — but not the REPLACE() function,
        // `CREATE OR REPLACE`, nor a trigger's `AFTER INSERT` event.
        else if (!quoted && (t === 'insert' || t === 'replace') && !EVENT_CONTEXT.has(before) && before !== 'row'
            && !(next && next.k === 'p' && next.v === '(')) { expectTable = true; insertSlot = true; pendingList = ''; }
        else if (!quoted && t === 'like' && isCreateTable && (afterPunct === '(' || before === lastCaptured)) { expectTable = true; pendingList = ''; }
        else if (!quoted && t === 'in' && !NOT_A_TABLE_IN.has(fnStack[fnStack.length - 1] || '')) { expectTable = true; afterIn = true; pendingList = ''; }
        else if (!quoted && t === 'on') { expectTable = false; }                              // keep fromClause: `JOIN y ON a=b , z` — z is still a cross-join
        else if (!quoted && t === 'as') { afterAs = true; }                                   // the next word is an alias
        else if (!quoted && ENDERS.has(t) && !(commaNext && fromClause)) { fromClause = false; expectTable = false; }
        // else (incl. ANY quoted token in a non-table slot = alias/column): ignore, and do NOT disarm fromClause
    }
    return out;
}

function assertSqlAllowed(sql: string, allowedVerbs: string[], tablePrefix?: string, slug?: string): { owned: string[] } {
    const raw = String(sql || '');
    // Bound the RAW input BEFORE ANY processing: legitimate plugin SQL is small, and an unbounded string is
    // a cheap way to force super-linear work in the HOST process (the guard runs host-side for isolated
    // plugins too) — an event-loop DoS (#23). Cap FIRST so nothing (not even the lexer or a regex on the
    // comment/literal text) ever runs on an unbounded string.
    if (raw.length > 20000) {
        throw new Error(`🛡️ Plugin DB access denied: SQL statement too long.`);
    }
    // The plugin-owned object names the statement touches (tables, views, rename targets, index/trigger
    // tables), returned so the caller can give a scoped principal exactly these and nothing else.
    const owned: string[] = [];
    // MySQL/MariaDB "executable comments" (`/*! … */`, optionally version-gated `/*!50000 … */`) run the
    // wrapped SQL on those engines while the generic `/* */` lexer below blanks it — the same comment-
    // divergence class as `--0`. Checked on the RAW string BEFORE the lexer strips it. A plugin never needs
    // version-gated SQL, so deny the marker outright rather than trying to reconcile per-engine semantics.
    if (raw.includes('/*!')) {
        throw new Error(`🛡️ Plugin DB access denied: MySQL executable comments (/*! ... */) are not permitted.`);
    }
    // Backslash-escape divergence (adversarial re-verify): MySQL/MariaDB treat `\'` as an ESCAPED quote,
    // while this lexer + SQLite/Postgres treat `\` literally. A `'\''` sentinel therefore pairs the quotes
    // differently in the guard vs MySQL, letting a `UNION`/stacked statement hide INSIDE what the guard
    // scans as a string literal. Plugins pass literal data via BOUND params (?), never inline, so a
    // backslash in untrusted SQL is never legitimate — deny it. This closes the whole class on EVERY
    // engine with no per-engine reconciliation, which is the point: this text guard no longer leans on any
    // session flag. It used to cite NO_BACKSLASH_ESCAPES as reinforcement; no pool sets that mode any more
    // (drivers/mysql.ts SESSION_SQL_MODE — it was itself a data-corruption + injection bug), and a plugin's
    // params now travel as server-side prepared statements via pool.execute() (runAsUser), so they are
    // never interpolated into SQL text at all. Below that layer the guard stands on its own.
    if (raw.includes('\\')) {
        throw new Error(`🛡️ Plugin DB access denied: backslashes are not permitted in plugin SQL; pass literal data via bound parameters (?).`);
    }
    // Postgres dollar-quoting (`$$ … $$` / `$tag$ … $tag$`, where the tag may include NON-ASCII letters such
    // as `$café$`) is an OPAQUE string form this lexer does not recognize: it treats `$` as an ordinary word
    // char and only `'` as a string delimiter, so a `'` INSIDE a dollar-quote opens a PHANTOM guard-string
    // that swallows a following `UNION SELECT … FROM users` / stacked `; …` from the table walker + multi-
    // statement check while Postgres executes it (same divergence class as backslash / `--0` / `/*!`, with
    // NO backslash needed). Per-engine reconciliation is impossible (`$$` is not a delimiter on SQLite/MySQL,
    // where a `;` between `$$…$$` is a real separator). The guard runs on ?-placeholder SQL BEFORE $N
    // translation, so untrusted plugin SQL never legitimately contains ANY `$` — deny it OUTRIGHT. This
    // closes the entire dollar-quote class (incl. non-ASCII tags) structurally, instead of chasing the
    // Postgres tag charset with regexes (two prior ASCII-only regexes here each missed `$café$`).
    if (raw.includes('$')) {
        throw new Error(`🛡️ Plugin DB access denied: '$' is not permitted in plugin SQL (dollar-quoting / dollar params); pass literal data via bound parameters (?).`);
    }
    // Square brackets: SQLite treats `[...]` as identifier quoting and MySQL as a syntax error, but Postgres
    // parses `[...]` as ARRAY SUBSCRIPTING whose index is a FULL expression — including a scalar subquery.
    // lexSql collapses `[...]` to ONE opaque identifier token on every engine, so `v[(SELECT total FROM
    // wjp_other_plugin_orders)]` launders a cross-plugin table reference past the toks-based prefix allowlist
    // (the sole general table-attribution check) and Postgres then executes the subquery — a cross-plugin
    // confidentiality break. Plugins never need bracket-quoted identifiers (the wjp_<slug>_ prefix + column
    // names are [a-z0-9_]; use "…" for a reserved word). Deny `[`/`]` outright — same structural approach as
    // `\` / `$` / `/*!`, and immune to the per-engine lexing divergence that opaque-token handling can't close.
    if (raw.includes('[') || raw.includes(']')) {
        throw new Error(`🛡️ Plugin DB access denied: square brackets [ ] are not permitted in plugin SQL; use "…" to quote an identifier, and bound parameters (?) for data.`);
    }
    // ONE lexer pass recognizes comments + string literals + quoted identifiers TOGETHER, so attacker text
    // inside any of them can't splice out structure (the comment-vs-literal ordering bug #2 and the
    // quoted-identifier phantom-paren #1). `cleaned` = lowercased, comments/literals blanked; `toks` feeds
    // the table walker. Everything below runs on this clean output, never the raw string.
    const { toks, cleaned } = lexSql(raw);
    const lower = cleaned.trim();

    // VACUUM has no `(` and its target is a string literal (blanked by lexSql), so it produces zero table
    // tokens and slips past the prefix allowlist — but `VACUUM INTO '<file>'` writes a full copy of the DB
    // to an attacker-named path. No plugin has a legitimate use for it, so deny the verb outright alongside
    // ATTACH/DETACH/PRAGMA.
    if (/\battach\b/.test(lower) || /\bdetach\b/.test(lower) || /\bpragma\b/.test(lower) || /\bvacuum\b/.test(lower)) {
        throw new Error(`🛡️ Plugin DB access denied: ATTACH/DETACH/PRAGMA/VACUUM are not permitted.`);
    }
    if (/\bsqlite_(master|schema|temp_master|temp_schema)\b/.test(lower) ||
        /\binformation_schema\b/.test(lower) || /\bpg_catalog\b/.test(lower)) {
        throw new Error(`🛡️ Plugin DB access denied: querying the schema catalog is not permitted.`);
    }
    // File / extension / program SQL functions never belong in plugin SQL, and (taking no FROM) they
    // bypass the table-prefix attribution below. Inert on the default better-sqlite3 driver (no such
    // functions / load_extension SQL not authorized), but deny TEXTUALLY so a driver swap or an enabled
    // extension can never open a file-read / file-write / RCE channel from a scoped query.
    if (/\b(?:readfile|writefile|load_extension|load_file|fsdir|zipfile|sqlite3_\w+|lo_\w+|pg_read_file|pg_read_binary_file|pg_ls_\w+|pg_stat_file|pg_sleep\w*|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|set_config|sleep|benchmark|get_lock|release_lock|dblink\w*)\s*\(/.test(lower)) {
        throw new Error(`🛡️ Plugin DB access denied: file/extension/program SQL functions are not permitted.`);
    }
    // Postgres' xml-export family takes a SQL QUERY as a string argument and executes it. That breaks this
    // guard's load-bearing assumption — lexSql blanks literals precisely so their contents can never be seen
    // as SQL structure — by laundering a whole query through a literal: the statement has zero table tokens,
    // so both the prefix allowlist and the PROTECTED_TABLES regex pass vacuously, and
    // `SELECT query_to_xml('select user_pass from users', ...)` reads the users table from a read-scoped
    // plugin. Same reasoning as the file/extension family above, so deny textually on every driver.
    if (/\b(?:query_to_xml|query_to_xmlschema|query_to_xml_and_xmlschema|table_to_xml|table_to_xmlschema|table_to_xml_and_xmlschema|schema_to_xml|schema_to_xmlschema|schema_to_xml_and_xmlschema|database_to_xml|database_to_xmlschema|database_to_xml_and_xmlschema|cursor_to_xml|cursor_to_xmlschema|ts_stat|ts_rewrite)\s*\(/.test(lower)) {
        throw new Error(`🛡️ Plugin DB access denied: query/table/schema-to-XML functions are not permitted.`);
    }
    // Single statement only — strip a single trailing ';' then reject any remaining one.
    if (lower.replace(/;\s*$/, '').includes(';')) {
        throw new Error(`🛡️ Plugin DB access denied: multiple statements are not permitted.`);
    }
    // Positive leading-verb allowlist (e.g. read = SELECT/WITH; write = INSERT/UPDATE/DELETE/...).
    const verb = (lower.match(/^([a-z]+)/) || [])[1] || '';
    if (allowedVerbs.length && !allowedVerbs.includes(verb)) {
        throw new Error(`🛡️ Plugin DB access denied: '${verb || '(empty)'}' statements are not permitted here.`);
    }
    // DATA-MODIFYING CTE. The callers classify a statement as a READ by its leading verb, and `with` is on
    // the read list — so `WITH t AS (INSERT INTO ... ) SELECT 1` demanded only database:read, was validated
    // against the READ verbs, and dispatched as a read. On Postgres the CTE executes to completion whether
    // or not the outer query reads its output, so a plugin whose write grant the admin REVOKED could still
    // mutate its tables: a permission the UI presents as enforced, silently voided. Decide on the LEXED
    // token stream (literals and comments already blanked) rather than a second raw-string regex, and only
    // on the read branch — the write branch legitimately contains these verbs.
    if (verb === 'with' && allowedVerbs.length && !allowedVerbs.includes('insert')
        && /\b(?:insert|update|delete|replace|merge)\b/.test(lower)) {
        throw new Error(`🛡️ Plugin DB access denied: a data-modifying CTE is a write — it requires the 'database:write' permission.`);
    }
    // Core-table denylist (defense in depth alongside the prefix allowlist below). Anchor the match to a
    // table-INTRODUCING keyword (from/join/into/update/using/table) + optional SQL delimiter, so a
    // legitimate COLUMN named like a core table (e.g. a plugin's own `options`/`status`/`type` column in
    // an INSERT column list or UPDATE SET) is NOT a false positive — only an actual table REFERENCE to a
    // core table is blocked. (The prefix allowlist below is the real enforcement.)
    for (const t of PROTECTED_TABLES) {
        // Allow the table-introducing keyword to be glued to a preceding `_` (e.g. MySQL `straight_join`),
        // not just a word boundary — otherwise `\bjoin` never matches inside `straight_join users` and the
        // core-table backstop misses it (adversarial pass 7).
        if (new RegExp(`(?:\\b|_)(?:from|join|into|update|using|table|references)\\s+["\\[\`]?${t}\\b`).test(lower)) {
            throw new Error(`🛡️ Plugin DB access denied: query references core table '${t}', which is off-limits to plugins.`);
        }
    }
    // Allow-by-PREFIX (default-deny): every table the query touches must be one the plugin OWNS
    // (created via createTable under its wjp_<slug>_ prefix). This replaces the leaky denylist with
    // default-deny — a plugin can't read another plugin's tables (e.g. mail-server's received_emails)
    // or any core table, even one not in PROTECTED_TABLES.
    if (tablePrefix) {
        // RETURNING is the scalar-exfil channel for a DELETE/UPDATE...USING that joins another table (and
        // an untrusted plugin gets inserted ids via lastID anyway) — deny it outright for untrusted SQL.
        if (/\breturning\b/.test(lower)) {
            throw new Error(`🛡️ Plugin DB access denied: RETURNING is not permitted; use a separate SELECT.`);
        }
        // DDL OBJECT CLASS (positive allowlist, mirroring the leading-verb allowlist above). Everything
        // that scopes DDL to this plugin below — the table-token walk, the INDEX `ON <table>` check, the
        // VIEW/TRIGGER name check — only ever looks at TABLE, INDEX, VIEW and TRIGGER. A statement whose
        // object is a SCHEMA, DATABASE, ROLE, FUNCTION, EXTENSION, SYSTEM, ... names no table at all, so
        // the walker yields zero tokens and the default-deny prefix rule passed VACUOUSLY. `db.run` then
        // routes create/alter/drop to the ADMIN connection on the stated premise that "the text-guard
        // above already forced the target under the plugin's own prefix" — true only for those four
        // classes. `DROP SCHEMA public CASCADE`, `CREATE ROLE ... SUPERUSER` and a SECURITY DEFINER
        // function reading users (its body is a literal, hence invisible to the guard by design) were all
        // ALLOWED. Infer nothing from the ABSENCE of tokens: require the object class to be one we can
        // actually scope, and deny every other class outright.
        if (/^(?:create|alter|drop)\b/.test(lower)
            // `temp(?:orary)?` — the optional group is load-bearing: without the `?` only the spelling
            // TEMPORARY matched, so `CREATE TEMP TABLE wjp_x_t (…)` was denied as DDL on 'temp' while the
            // sibling regexes below and the documented allowlist (TEMP/TEMPORARY) accept both spellings.
            && !/^(?:create|alter|drop)\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:unique\s+)?(?:table|index|view|trigger)\b/.test(lower)) {
            const obj = (lower.match(/^(?:create|alter|drop)\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:unique\s+)?([a-z_]+)/) || [])[1] || '(unknown)';
            throw new Error(`🛡️ Plugin DB access denied: DDL on '${obj}' is not permitted — a plugin may only create/alter/drop its own TABLE, INDEX, VIEW or TRIGGER.`);
        }
        const isDdl = /^(?:create|alter|drop)\b/.test(lower);
        if (isDdl) {
            // ONE OBJECT PER DROP, and nothing that reaches past it. `DROP TABLE a, b` names several targets
            // after one keyword and CASCADE removes whatever else depends on the target; a plugin drops its
            // own objects one statement at a time.
            if (/^drop\b/.test(lower) && (lower.includes(',') || /\bcascade\b/.test(lower))) {
                throw new Error(`🛡️ Plugin DB access denied: DROP takes exactly one object and no CASCADE in plugin SQL.`);
            }
            // Clauses that hand an object to another principal or place it outside the plugin's tables:
            // a DEFINER / SQL SECURITY / SECURITY DEFINER identity, OWNER TO, SET SCHEMA, a TABLESPACE or
            // DATA/INDEX DIRECTORY, a non-default storage engine (MERGE's UNION=(…) names other tables,
            // FEDERATED's CONNECTION= another server) and a trigger EXECUTE FUNCTION/PROCEDURE (a routine
            // the plugin did not write). None of them belongs in a plugin's own schema.
            if (/\bdefiner\b|\bsql\s+security\b|\bsecurity\s+(?:definer|invoker)\b|\bowner\s+to\b|\bset\s+schema\b|\btablespace\b|\bdirectory\b|\bconnection\s*=|\bunion\s*=|\bengine\s*=?\s*(?!innodb\b)[a-z]|\bexecute\s+(?:function|procedure)\b/.test(lower)) {
                throw new Error(`🛡️ Plugin DB access denied: this DDL clause (definer/security/owner/schema/tablespace/directory/engine/routine) is not permitted in plugin SQL.`);
            }
        }
        // Every object name the statement creates, changes or depends on, judged by ONE ownership rule.
        ensureAllPrefixesClaimed(); // complete the CLAIMED_PREFIXES set so longest-prefix ownership is load-order-independent
        const assertOwned = (tok: string, what: string) => {
            if (!/^[a-z_][a-z0-9_$.]*$/.test(tok) || !tok.startsWith(tablePrefix)) {
                throw new Error(`🛡️ Plugin DB access denied: ${what} '${tok}' is not owned by this plugin — use the '${tablePrefix}' prefix (wordjs.db.tablePrefix).`);
            }
            // AUTHORITATIVE creator check (#12): if this exact table has a RECORDED creator, only that
            // creator may touch it — defeating a prefix-extension squat (attacker slug 'events-ticket'
            // whose prefix is a longer match for the victim 'events' table wjp_events_ticket_types).
            const creator = TABLE_CREATORS.get(tok);
            if (slug && creator && creator !== slug) {
                throw new Error(`🛡️ Plugin DB access denied: table '${tok}' was created by plugin '${creator}', not this plugin.`);
            }
            // startsWith is ambiguous when one plugin's prefix is a prefix of another's (wjp_event_ ⊂
            // wjp_event_tickets_orders): the real owner is the plugin whose CLAIMED prefix is the LONGEST
            // match. If a longer-prefixed sibling owns this table, deny even though our own prefix matches.
            for (const [p, s] of CLAIMED_PREFIXES) {
                if (p.length > tablePrefix.length && tok.startsWith(p)) {
                    throw new Error(`🛡️ Plugin DB access denied: table '${tok}' belongs to plugin '${s}', not this plugin.`);
                }
            }
            if (!owned.includes(tok)) owned.push(tok);
        };
        // A rename retargets an owned table to an arbitrary name, so the pre-rename token (which the walker
        // sees and accepts) says nothing about where it lands: `ALTER TABLE wjp_x_notes RENAME TO users`
        // shadows a core table. Scope the DESTINATION too — in every spelling (`RENAME TO x`, MySQL's
        // `RENAME AS x` / `RENAME x`); `RENAME [COLUMN|INDEX|KEY|CONSTRAINT] a TO b` renames a part, not the table.
        // (Postgres also spells a column rename `RENAME a TO b`, hence the trailing TO test.)
        const renameTo = lower.match(/\brename\s+(?:(?:to|as)\s+)?([^\s(;,]+)(\s+to\b)?/);
        if (renameTo && !renameTo[2] && !['column', 'index', 'key', 'constraint'].includes(renameTo[1])) {
            assertOwned(renameTo[1], 'rename target');
        }
        // Every TABLE the query references (at any depth, in any clause, via any keyword/comma) must be a
        // table this plugin OWNS. The lexed token-walker catches the comma-join / subquery / UNION / FROM(x)
        // / quoted-alias / target-list evasions. FAIL-CLOSED: any non-prefixed table token is denied.
        for (const tok of collectTableTokens(toks)) assertOwned(tok, 'table');
        // INDEX and TRIGGER DDL name their TABLE after `ON` (CREATE [UNIQUE] INDEX <name> ON <table>, MySQL
        // DROP INDEX <name> ON <table>, CREATE TRIGGER <name> … ON <table>, Postgres DROP TRIGGER <name> ON
        // <table>), a slot the generic walker does not read — and a trigger fires its body as part of every
        // write to that table. The first `ON` is that table; it must be one this plugin owns.
        if (/\bindex\b/.test(lower) || (isDdl && /^(?:create|alter|drop)\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?trigger\b/.test(lower))) {
            // From the TOKENS: the first UNQUOTED `on` word and the token after it. The cleaned text keeps a
            // quoted identifier's content as plain words, so ``CREATE TRIGGER `x on wjp_me_t` … ON users``
            // matched the `on` inside the quoted name and the real target was never checked.
            const onAt = toks.findIndex((x) => x.k === 'w' && !x.q && x.v === 'on');
            const onTok = onAt >= 0 ? toks[onAt + 1] : undefined;
            if (onAt >= 0) assertOwned(onTok && onTok.k === 'w' ? onTok.v : '(none)', 'index/trigger target');
        }
        // INDEX / VIEW / TRIGGER object names (missed by the table matcher) must be prefixed too, else a
        // plugin squats an unprefixed object in the shared namespace or shadows another's — whether it is
        // created, replaced, altered or dropped.
        const objName = ddlObjectName(toks);
        if (objName) {
            if (!/^[a-z_][a-z0-9_$.]*$/.test(objName[2]) || !objName[2].startsWith(tablePrefix)) {
                throw new Error(`🛡️ Plugin DB access denied: ${objName[1] === 'index' ? 'index' : 'view/trigger'} name '${objName[2]}' must use the '${tablePrefix}' prefix.`);
            }
            if (objName[1] === 'view') assertOwned(objName[2], 'view');
        }
    }
    return { owned };
}

/** createTable's statement, judged like any plugin DDL: ownership of the table and of every name the columns cite. */
function assertCreateTableAllowed(name: string, columns: unknown, tablePrefix: string, slug: string): void {
    const { buildCreateTable } = require('./safe-sql');
    const sql = buildCreateTable(name, columns); // the exact text createPluginTable builds (it validates the form)
    assertSqlAllowed(sql, ['create'], tablePrefix, slug);
}

// Confine a plugin-supplied relative path to its own dir or the uploads dir; realpath-checked.
function pluginBaseDir(slug: string): string {
    return slug.startsWith('theme:') ? path.join(ROOT_DIR, 'themes', slug.slice(6)) : path.join(PLUGINS_DIR, slug);
}

function resolvePluginPath(slug: string, relPath: string, mustExist: boolean, allowUploads = true): string {
    const base = pluginBaseDir(slug);
    const candidate = path.resolve(base, String(relPath || ''));
    const real = (() => {
        try { return fs.realpathSync(candidate); } catch { return candidate; }
    })();
    const ok = (dir: string) => real === dir || real.startsWith(dir + path.sep);
    // `<plugin dir>/data` is a link to the plugin's own data directory (core/plugin-own-data): its target is
    // the plugin's own storage, so a path that resolves there is inside the plugin's own space.
    const ownData = require('./sandbox-paths').ownDataDir(ROOT_DIR, slug);
    if (!ok(base) && !ok(ownData) && !(allowUploads && ok(UPLOADS_DIR))) {
        throw new Error(`🛡️ Plugin path denied: '${relPath}' is outside the plugin dir${allowUploads ? ' and uploads' : ''}.`);
    }
    if (mustExist && !fs.existsSync(real)) throw new Error(`File not found: ${relPath}`);
    return real;
}

/**
 * Run io-guard's own predicate on the EXACT path the bridge is about to hand to the filesystem, under
 * the calling plugin's context (the bridge may be reached without an ALS frame — an in-process plugin
 * calling wordjs.fs.write directly — and `isPathSafe` decides from the effective plugin, so pin it).
 *
 * (#3) This exists because the bridge had a SECOND, weaker notion of containment: resolvePluginPath
 * proves "inside the plugin dir" and nothing else, while every other rule (published surface,
 * executable extensions, secret-named files, DB files) lives in isPathSafe. Two policies for one
 * boundary is how the published surface stayed writable through wordjs.fs.write.
 */
function assertIoGuard(slug: string, absPath: string, isWrite: boolean): void {
    const { isPathSafe } = require('./io-guard');
    const { runWithContext } = require('./plugin-context');
    const ok = runWithContext(slug, () => isPathSafe(absPath, isWrite));
    if (!ok) {
        throw new Error(`🛡️ Plugin path denied: '${absPath}' is not a path this plugin may ${isWrite ? 'write' : 'read'}.`);
    }
}

/**
 * Build the `wordjs` capability object for a plugin. `slug` is the plugin (or `theme:<slug>`).
 */
// A normalized table prefix -> the slug that first claimed it. Two DIFFERENT slugs that normalize to the
// same prefix would share physical tables; the second one is refused (see below).
const CLAIMED_PREFIXES = new Map<string, string>();

// Longest-prefix table ownership needs EVERY installed plugin/theme prefix known — but per-plugin claims
// happen lazily as each loads, so a plugin querying during boot (before a nested-prefix sibling has
// claimed) could read the sibling's tables (audit HIGH #12). Eagerly seed the full set from disk ONCE at
// module load (no plugin context is active here, so fs is unrestricted → load-order-independent).
// Ownership must survive UNINSTALL-with-keep-data: WordJS deletes a plugin's DIRECTORY on uninstall but
// KEEPS its wjp_<slug>_ tables unless the admin opts to drop them (WordPress parity). A dir-only prefix
// seed would then forget the orphan's prefix, so a still-installed sibling whose prefix NESTS under it
// (wjp_event_ ⊂ wjp_event_tickets_) could read the orphan's tables (#12). Persist every claimed prefix to
// a plugin-untouchable on-disk registry (its basename is in io-guard's BLOCKED_FILES → no plugin can
// read/overwrite it) that is NEVER pruned on uninstall, and seed CLAIMED_PREFIXES from it too. Sync fs in
// host context (no plugin on the stack here) → unrestricted, and no async/query race.
const PREFIX_REGISTRY_FILE = path.join(ROOT_DIR, 'data', 'wjp-prefix-registry.json');
// AUTHORITATIVE table ownership: prefix-longest-match is squattable — a plugin whose slug is a prefix-
// EXTENSION of a victim's table (victim 'events' owns wjp_events_ticket_types; attacker slug 'events-ticket'
// → prefix wjp_events_ticket_ is a LONGER match) would be handed ownership it never created (#12). Record
// the EXACT creator of every table the moment it's created; on access, a table with a recorded creator is
// readable ONLY by that creator, regardless of prefix math. Stored in the same plugin-untouchable registry
// under '@<table>' keys (a real prefix starts with 'wjp_', never '@', so the two namespaces never collide).
const TABLE_CREATORS = new Map<string, string>();
function loadPersistedPrefixesImpl(): void {
    try {
        const obj = JSON.parse(require('fs').readFileSync(PREFIX_REGISTRY_FILE, 'utf8'));
        if (obj && typeof obj === 'object') {
            for (const [k, slug] of Object.entries(obj)) {
                if (typeof k !== 'string') continue;
                if (k[0] === '@') { if (!TABLE_CREATORS.has(k.slice(1))) TABLE_CREATORS.set(k.slice(1), String(slug)); }
                else if (k.startsWith('wjp_') && !CLAIMED_PREFIXES.has(k)) CLAIMED_PREFIXES.set(k, String(slug));
            }
        }
    } catch { /* registry absent/unreadable — the dir seed still applies */ }
}
function persistRegistryImpl(key: string, slug: string): void {
    try {
        const fsm = require('fs');
        let obj: any = {};
        try { obj = JSON.parse(fsm.readFileSync(PREFIX_REGISTRY_FILE, 'utf8')) || {}; } catch { obj = {}; }
        if (obj[key] === slug) return; // already recorded
        obj[key] = slug;
        try { fsm.mkdirSync(path.dirname(PREFIX_REGISTRY_FILE), { recursive: true }); } catch { /* dir may exist */ }
        fsm.writeFileSync(PREFIX_REGISTRY_FILE, JSON.stringify(obj));
    } catch { /* best effort — in-memory + dir seed remain the fallback */ }
}
// THE REGISTRY FILE IS HOST BOOKKEEPING, SO IT IS TOUCHED AS THE HOST. These three run from bridge
// calls made inside runWithContext(slug) (createPluginTable → recordTableCreator, the boot seed), and
// io-guard attributes every fs call in that context to the plugin; data/wjp-prefix-registry.json is on
// its plugin-untouchable list, so the host's own persistence was being refused as a plugin write —
// silently (best effort), which left table ownership in memory only and re-seeded on every boot.
// runAsHost() clears the plugin from the context for exactly these calls; the paths are constants.
function loadPersistedPrefixes(): void { require('./plugin-context').runAsHost(() => loadPersistedPrefixesImpl()); }
function persistRegistry(key: string, slug: string): void { require('./plugin-context').runAsHost(() => persistRegistryImpl(key, slug)); }
function ensureAllPrefixesClaimed() { return require('./plugin-context').runAsHost(() => ensureAllPrefixesClaimedImpl()); }
function persistPrefix(prefix: string, slug: string): void { persistRegistry(prefix, slug); }
// Record `table` as created by `slug` (idempotent, in-memory + on disk). First-creator wins.
/**
 * Does `table` belong to `slug` — the same two rules the SQL guard applies: a RECORDED creator decides
 * outright; otherwise the plugin whose claimed prefix is the LONGEST match owns it. Used to hand a plugin's
 * DB principal only its own tables when one prefix starts another (wjp_event_ ⊂ wjp_event_tickets_).
 */
function isTableOwnedBy(table: string, slug: string): boolean {
    const t = String(table).toLowerCase();
    const prefix = ('wjp_' + String(slug).replace(/[^A-Za-z0-9]+/g, '_') + '_').toLowerCase();
    if (!t.startsWith(prefix)) return false;
    ensureAllPrefixesClaimed();
    const creator = TABLE_CREATORS.get(t);
    if (creator) return creator === slug;
    for (const p of CLAIMED_PREFIXES.keys()) {
        if (p.length > prefix.length && t.startsWith(p)) return false;
    }
    return true;
}

function recordTableCreator(table: string, slug: string): void {
    const t = String(table).toLowerCase();
    if (TABLE_CREATORS.has(t)) return;
    TABLE_CREATORS.set(t, slug);
    persistRegistry('@' + t, slug);
}

let _allPrefixesClaimed = false;
function ensureAllPrefixesClaimedImpl() {
    if (_allPrefixesClaimed) return;
    _allPrefixesClaimed = true;
    try {
        const fs = require('fs');
        const toPrefix = (slug: string) => ('wjp_' + slug.replace(/[^A-Za-z0-9]+/g, '_') + '_').toLowerCase();
        // A theme's identity is `theme:<name>` (resolvePluginPath, createPluginApi), so its tables live under
        // wjp_theme_<name>_ — seeding it as wjp_<name>_ claimed a PLUGIN's prefix for the theme instead.
        for (const [dir, identity] of [[PLUGINS_DIR, (n: string) => n], [path.join(ROOT_DIR, 'themes'), (n: string) => 'theme:' + n]] as const) {
            let names: string[];
            try { names = fs.readdirSync(dir); } catch { continue; }
            for (const name of names) {
                if (typeof name !== 'string' || name.startsWith('.')) continue;
                try { if (!fs.statSync(path.join(dir, name)).isDirectory()) continue; } catch { continue; }
                // A plugin directory with a reserved slug never loads (core/plugin-slug-policy), so it must
                // not claim a prefix either — `plugins/theme-x/` would take theme x's wjp_theme_x_.
                if (dir === PLUGINS_DIR && require('./plugin-slug-policy').isReservedPluginSlug(name)) continue;
                const id = identity(name);
                const pfx = toPrefix(id);
                if (!CLAIMED_PREFIXES.has(pfx)) CLAIMED_PREFIXES.set(pfx, id);
            }
        }
        loadPersistedPrefixes(); // + orphan prefixes whose dir was removed but whose tables persist
    } catch { /* best effort — the per-createPluginApi claims below still populate it */ }
}
ensureAllPrefixesClaimed();

function createPluginApi(slug: string) {
    // Per-plugin table namespace (like WordPress $wpdb->prefix). Untrusted plugins may only create
    // and query tables under this prefix (enforced in createTable + assertSqlAllowed).
    const tablePrefix = ('wjp_' + slug.replace(/[^A-Za-z0-9]+/g, '_') + '_').toLowerCase();
    // Reject a slug whose prefix a DIFFERENT slug already claimed (acme-shop / acme_shop / acme.shop all
    // normalize to wjp_acme_shop_) — otherwise the two plugins silently share each other's tables.
    const claimant = CLAIMED_PREFIXES.get(tablePrefix);
    if (claimant && claimant !== slug) {
        throw new Error(`🛡️ Plugin '${slug}' table prefix '${tablePrefix}' collides with already-loaded plugin '${claimant}'. Rename the plugin slug.`);
    }
    CLAIMED_PREFIXES.set(tablePrefix, slug);
    persistPrefix(tablePrefix, slug); // survive this plugin's later uninstall-with-keep-data (#12)
    return {
        slug,

        options: {
            async get(key: string, def: any = null) {
                verifyPermission('settings', 'read');
                // Secret-named options are off-limits to EVERY plugin (no trusted bypass). A plugin
                // keeps its own secrets in its own wjp_<slug>_ table; non-secret site info via `site`.
                if (isProtectedOption(key, slug)) {
                    throw new Error(`🛡️ Option '${key}' is not readable by plugins.`);
                }
                const { getOption } = require('./options');
                return getOption(key, def);
            },
            async set(key: string, value: any) {
                verifyPermission('settings', 'write');
                if (isProtectedOption(key, slug)) {
                    throw new Error(`🛡️ Option '${key}' is not writable by plugins.`);
                }
                // ALLOWLIST: a plugin writes only options named after it (`<slug>_…`, see
                // plugin-owned-options), plus the values the core reads from the site's mail provider when
                // it holds that grant. Every other option is the site's, set through its own admin screens.
                if (!require('./plugin-owned-options').isPluginWritableOption(slug, key)) {
                    throw new Error(`🛡️ Option '${key}' is not writable by plugins — a plugin's own options are named '${require('./plugin-owned-options').optionNamespace(slug)}…'.`);
                }
                // Record an option this plugin creates, so "delete its data" can remove it (S4-21).
                await require('./plugin-owned-options').noteOptionWrite(slug, key);
                const { updateOption } = require('./options');
                return updateOption(key, value);
            }
        },

        db: {
            // Per-plugin table prefix the plugin must use for its own tables (like $wpdb->prefix).
            tablePrefix,
            // Read-only query (SELECT) — ALWAYS scoped to the plugin's own wjp_<slug>_ tables (no
            // trusted bypass exists anymore); core tables (users/options/…) are unreachable. For user
            // lookups use the safe `users` bridge (projection only, never user_pass).
            async all(sql: string, params: any[] = []) {
                verifyPermission('database', 'read');
                assertSqlAllowed(sql, ['select', 'with'], tablePrefix, slug);
                // Run under the plugin's DB role (Postgres) so the database itself denies any cross-plugin/
                // core read even if the text-guard above is bypassed. Falls back to the shared connection
                // (text-guard only) on SQLite/MySQL or when a role couldn't be provisioned.
                return require('./plugin-db-isolation').runScoped(slug, 'all', sql, params);
            },
            async get(sql: string, params: any[] = []) {
                verifyPermission('database', 'read');
                assertSqlAllowed(sql, ['select', 'with'], tablePrefix, slug);
                return require('./plugin-db-isolation').runScoped(slug, 'get', sql, params);
            },
            // Mutating query (INSERT/UPDATE/DELETE/CREATE/ALTER) — always scoped to own tables.
            async run(sql: string, params: any[] = []) {
                verifyPermission('database', 'write');
                const { owned } = assertSqlAllowed(sql, ['insert', 'update', 'delete', 'create', 'alter', 'drop', 'replace'], tablePrefix, slug);
                const iso = require('./plugin-db-isolation');
                // DDL (CREATE/ALTER/DROP) and DML both run under the plugin's own DB principal, so the
                // database judges them by the plugin's rights, not the admin's (plugin-db-isolation runDdl).
                let res;
                if (/^\s*(?:create|alter|drop)\b/i.test(sql)) {
                    res = await iso.runDdl(slug, sql, params, owned);
                } else {
                    res = await iso.runScoped(slug, 'run', sql, params);
                }
                // Record ownership of any table this CREATE just made (guard forced the prefix), so a later
                // prefix-extension squatter can't claim it (#12), and GRANT the new table to the plugin's role.
                const m = String(sql).toLowerCase().match(/\bcreate\s+(?:temp(?:orary)?\s+)?table\s+(?:if\s+not\s+exists\s+)?["[`]?([a-z_][a-z0-9_$.]*)/);
                if (m) { recordTableCreator(m[1], slug); await iso.grantNewTable(slug, m[1]); }
                return res;
            },
            /**
             * Run SEVERAL statements in ONE host round-trip.
             *
             * Purely a transport optimisation: every statement goes through the SAME permission
             * check and the SAME SQL guard its single-statement counterpart would use, and executes
             * through the same runScoped path — a plugin can do nothing here it could not do with a
             * loop of db.all/get/run, it just stops paying an IPC round-trip per statement (a
             * 20-query handler was ~5-12ms of pure messaging).
             *
             * DDL is deliberately NOT accepted: CREATE/ALTER/DROP carry ownership recording and a
             * GRANT that must stay on the explicit single-statement path.
             *
             * NOT atomic. On Postgres/MySQL each statement runs on the plugin's own role connection
             * (plugin-db-isolation.runScoped), so a host-side transaction could not span them —
             * claiming atomicity here would be a lie that plugin authors would build on. Failure
             * behaves exactly like the equivalent sequential calls: the statements before the
             * failing one have applied.
             */
            async batch(statements: any) {
                if (!Array.isArray(statements) || !statements.length) {
                    throw new Error('db.batch expects a non-empty array of [sql, params] pairs.');
                }
                if (statements.length > 200) {
                    throw new Error('db.batch accepts at most 200 statements per call.');
                }
                const iso = require('./plugin-db-isolation');
                const READ_VERBS = ['select', 'with'];
                const WRITE_VERBS = ['insert', 'update', 'delete', 'replace'];

                // Validate EVERY statement BEFORE running any of them, so a batch with an illegal
                // statement in the middle cannot half-apply the legal ones ahead of it.
                const plan: { method: 'all' | 'run'; sql: string; params: any[] }[] = [];
                for (const entry of statements) {
                    const [sql, params = []] = Array.isArray(entry) ? entry : [entry, []];
                    if (typeof sql !== 'string' || !sql.trim()) {
                        throw new Error('db.batch: each entry must be [sql, params] with a non-empty sql string.');
                    }
                    if (!Array.isArray(params)) {
                        throw new Error('db.batch: params must be an array.');
                    }
                    const isRead = /^\s*(?:select|with)\b/i.test(sql);
                    if (isRead) {
                        verifyPermission('database', 'read');
                        assertSqlAllowed(sql, READ_VERBS, tablePrefix, slug);
                        plan.push({ method: 'all', sql, params });
                    } else {
                        if (/^\s*(?:create|alter|drop)\b/i.test(sql)) {
                            throw new Error('db.batch does not accept DDL (CREATE/ALTER/DROP) — use db.run or db.createTable so table ownership and grants are recorded.');
                        }
                        verifyPermission('database', 'write');
                        assertSqlAllowed(sql, WRITE_VERBS, tablePrefix, slug);
                        plan.push({ method: 'run', sql, params });
                    }
                }

                const results: any[] = [];
                for (const step of plan) {
                    results.push(await iso.runScoped(slug, step.method, step.sql, step.params));
                }
                return results;
            },
            // Create a table — ALWAYS under the plugin's own prefix (no trusted bypass), so it can't
            // create or shadow core / other plugins' tables.
            async createTable(name: string, columns: string[]) {
                verifyPermission('database', 'write');
                if (!String(name).toLowerCase().startsWith(tablePrefix)) {
                    throw new Error(`🛡️ Plugin tables must be named with the '${tablePrefix}' prefix (use wordjs.db.tablePrefix).`);
                }
                // The SAME rule every statement passes (assertSqlAllowed): the table must not belong to another
                // plugin (recorded creator / longer claimed prefix), and whatever the column text names —
                // REFERENCES, LIKE, a subquery in DEFAULT/CHECK — must be this plugin's own too, with no
                // forbidden function. Only the CREATE TABLE statement itself is judged; nothing runs here.
                assertCreateTableAllowed(String(name).toLowerCase(), columns, tablePrefix, slug);
                const { createPluginTable } = require('../config/database');
                const r = await createPluginTable(name, columns);
                recordTableCreator(name, slug); // authoritative creator record (#12)
                await require('./plugin-db-isolation').grantNewTable(slug, name); // let the plugin role use it
                return r;
            },
            // Which SQL dialect is active (so a plugin can branch on Postgres vs SQLite DDL).
            getType() {
                verifyPermission('database', 'read');
                const { getDbType } = require('../config/database');
                return getDbType();
            }
        },

        // CSPRNG bridge (SAFE — no data access, no permission gate). Plugins that need unguessable
        // tokens/access codes must use this instead of Math.random (predictable, state-reconstructable).
        crypto: {
            randomToken(bytes = 16) {
                const n = Math.min(Math.max(Math.floor(Number(bytes) || 16), 8), 64);
                return require('crypto').randomBytes(n).toString('hex');
            },
            randomInt(min: number, max: number) {
                const lo = Math.ceil(Number(min)), hi = Math.floor(Number(max));
                if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo || (hi - lo) > 1e9) {
                    throw new Error('crypto.randomInt: invalid range');
                }
                return require('crypto').randomInt(lo, hi); // uniform in [lo, hi)
            },
            // KEYED HASHING for signed webhooks (Stripe, GitHub, Slack… all sign the raw body with
            // HMAC-SHA256). The static validator blocks require('crypto') in plugin code, so without this a
            // plugin could not verify who sent a webhook and had to fall back to re-fetching every event.
            // Pure computation over the caller's own inputs — no data access, no permission gate. The
            // algorithm is an allowlist and the inputs are bounded (a body larger than the cap is not a
            // webhook any provider sends).
            hmac(algorithm: string, key: string, data: string, encoding: string = 'hex') {
                const algo = String(algorithm || '').toLowerCase();
                if (!HMAC_ALGORITHMS.has(algo)) throw new Error('crypto.hmac: unsupported algorithm');
                if (typeof key !== 'string' || !key || key.length > 4096) throw new Error('crypto.hmac: invalid key');
                if (typeof data !== 'string' || data.length > HMAC_MAX_DATA) throw new Error('crypto.hmac: invalid data');
                const enc = encoding === 'base64' ? 'base64' : 'hex';
                return require('crypto').createHmac(algo, key).update(data, 'utf8').digest(enc);
            },
            // A plain digest (no key) — some providers sign webhooks and checkout requests with SHA-256 over
            // a concatenation that already ends in the shared secret (Wompi's event checksum and integrity
            // signature). Same allowlist and bounds as hmac().
            hash(algorithm: string, data: string, encoding: string = 'hex') {
                const algo = String(algorithm || '').toLowerCase();
                if (!HMAC_ALGORITHMS.has(algo)) throw new Error('crypto.hash: unsupported algorithm');
                if (typeof data !== 'string' || data.length > HMAC_MAX_DATA) throw new Error('crypto.hash: invalid data');
                return require('crypto').createHash(algo).update(data, 'utf8').digest(encoding === 'base64' ? 'base64' : 'hex');
            },
            // Constant-time comparison of two strings (a received signature vs the computed one). Unequal
            // lengths answer false without a short-circuit on content.
            timingSafeEqual(a: string, b: string) {
                if (typeof a !== 'string' || typeof b !== 'string' || a.length > 4096 || b.length > 4096) return false;
                const ba = Buffer.from(a, 'utf8');
                const bb = Buffer.from(b, 'utf8');
                if (ba.length !== bb.length) return false;
                return require('crypto').timingSafeEqual(ba, bb);
            },
        },

        // Subscribing to a hook is a READ of what it carries, so it goes through the same hook-access
        // policy as the isolate's `register` IPC handler (core/hook-access): data hooks need the matching
        // grant, raw-HTML / host-only hooks are refused, and every delivery is minimized for this plugin.
        hooks: {
            addAction(hook: string, cb: (...a: any[]) => any, priority?: number) {
                const hookAccess = require('./hook-access');
                hookAccess.assertHookSubscribable(slug, hook);
                const { addAction } = require('./hooks');
                return addAction(hook, (...args: any[]) => {
                    const safe = hookAccess.argsForPlugin(slug, hook, args);
                    return safe ? cb(...safe) : undefined;
                }, priority);
            },
            addFilter(hook: string, cb: (...a: any[]) => any, priority?: number) {
                const hookAccess = require('./hook-access');
                hookAccess.assertHookSubscribable(slug, hook);
                const { addFilter } = require('./hooks');
                return addFilter(hook, (...args: any[]) => {
                    const safe = hookAccess.argsForPlugin(slug, hook, args);
                    return safe ? cb(...safe) : args[0];
                }, priority);
            },
            doAction(hook: string, ...args: any[]) {
                const hooksMod = require('./hooks');
                // A plugin may fire ONLY its OWN registered callbacks (no trusted bypass) — never
                // arbitrary core / other-plugin action handlers with attacker-controlled args.
                return hooksMod.doActionForPlugin(hook, slug, ...args);
            }
        },

        // Safe, read-only USER lookups (grant: users:read) — returns a PROJECTION only
        // (id/login/email/displayName/role), NEVER user_pass / tokens / meta. Replaces a plugin doing
        // raw `SELECT * FROM users` (which leaked password hashes). The host writes the query (core User
        // model); the plugin passes only a key/term.
        //
        // Each projection also carries `pluginCapabilities`: the account's capabilities in THIS plugin's own
        // namespace — exactly what a route handler gets as req.user.pluginCapabilities (core/plugin-isolate.ts
        // pluginCapabilitiesOf), never a core capability nor another plugin's. With it a plugin can tell
        // which accounts its own screens are open to (conference-manager: who may join its team).
        users: {
            async findByEmail(email: string) { verifyPermission('users', 'read'); return projectUserFor(await require('../models/User').findByEmail(email), slug); },
            async findByLogin(login: string) { verifyPermission('users', 'read'); return projectUserFor(await require('../models/User').findByLogin(login), slug); },
            async findById(id: any) { verifyPermission('users', 'read'); return projectUserFor(await require('../models/User').findById(id), slug); },
            // `offset` pages through the whole list (ordered by id) — a plugin that mails its members has to
            // reach every account, not the first 200.
            async search(term: string, limit = 50, offset = 0) {
                verifyPermission('users', 'read');
                const skip = Math.max(0, Math.floor(Number(offset) || 0));
                const list = await require('../models/User').findAll({ search: String(term || ''), limit: Math.min(Number(limit) || 50, 200), offset: skip });
                return (Array.isArray(list) ? list : []).map((u: any) => projectUserFor(u, slug));
            },
        },

        // PUBLISHED ENTRIES (grant: posts:read — the grant that already delivers post bodies through the
        // wp_insert_post / post_updated hooks). get(id) answers a published entry of a publicly readable
        // type, with its FULL body and its access level (core/content-access): a plugin that mails or
        // syndicates content decides itself what each recipient may receive, so it is handed what it needs
        // to make that decision and nothing about unpublished, private or non-public entries (null).
        posts: {
            async get(id: any) {
                verifyPermission('posts', 'read');
                const n = Number(id);
                if (!Number.isInteger(n) || n < 1) return null;
                // The HOST's own read of core tables, not the plugin's (same as media.getPrivate): run it
                // outside the plugin context so it is not judged against the plugin's database grants.
                const { runAsHost } = require('./plugin-context');
                return runAsHost(() => readPublishedPost(n));
            },
        },

        // Non-secret site info (grant: settings:read). Avoids needing the (blocked) protected-option
        // reads of siteurl/home/admin_email; never exposes secrets. url()/domain() are the site's ONE link
        // base (core/site-address linkBase): plugins build mail domains, HELO names and payment return
        // URLs from them, so they follow the main address and never an alias or a request's Host.
        site: {
            async url() { verifyPermission('settings', 'read'); return require('./site-address').linkBase(); },
            async domain() { verifyPermission('settings', 'read'); try { return await require('./site-address').linkHostname(); } catch { return 'localhost'; } },
            async adminEmail() { verifyPermission('settings', 'read'); const { getOption } = require('./options'); return getOption('admin_email', ''); },
            // Whether visitors may create an account (Settings → General). `users_can_register` itself stays a
            // protected option (writing it opens sign-up); this is the read-only answer a plugin needs to
            // avoid offering "Create account" on a site whose registration is closed.
            async registrationOpen() {
                verifyPermission('settings', 'read');
                const { getOption, toBooleanOption } = require('./options');
                return toBooleanOption(await getOption('users_can_register', 0), false);
            },
        },

        // PRIVATE MEDIA (grant: media:private_read — default-deny, never implied by any other grant).
        // getPrivate(id) answers a PATH-FREE description of a private attachment ({id,title,mimeType,
        // filesize,filename}) or null when the id is not a private attachment. The bytes themselves are
        // delivered by the host as a route reply (res.sendPrivateMedia in the isolate), never handed to
        // the plugin and never given a public URL — see core/private-media.ts.
        media: {
            async getPrivate(id: any) {
                verifyPermission('media', 'private_read');
                // The lookup is the HOST's own read of core tables (posts/post_meta), not the plugin's:
                // run it outside the plugin context so it is not judged against the plugin's db grants.
                const { runAsHost } = require('./plugin-context');
                return runAsHost(() => require('./private-media').describePrivateMedia(id));
            },
        },

        // Host-mediated DNS record lookups (gated on the `network` grant). The RAW c-ares resolver
        // surface (dns.resolve*/Resolver/setServers) is DENIED inside the isolate by the egress-guard
        // because it bypasses egress filtering and enables internal DNS recon — but getaddrinfo
        // (dns.lookup, the only resolver left) can ONLY do A/AAAA, so a real MTA cannot resolve MX (for
        // direct-to-MX delivery) or TXT (for SPF/DKIM/DMARC verification). The HOST performs those
        // queries with the system resolver and returns ONLY the records, STRIPPING any A/AAAA answer
        // that points at a private/internal/special IP — so this can't be used to discover or reach an
        // internal host (and the actual SMTP connection still goes through the egress-guarded net/tls).
        // resolve4/resolve6 therefore return PUBLIC addresses only; a domain whose MX resolves solely to
        // internal IPs comes back empty (delivery is correctly skipped). Consistent with the same
        // network grant that opens the socket modules — no separate scope.
        dns: (() => {
            const realDns = require('dns').promises;
            // Reuse the egress-guard's blocked-IP policy VERBATIM — the single source of truth the
            // connect/lookup/dgram guards already enforce — instead of a hand-rolled copy that drifted.
            // isBlockedIp classifies by NUMERIC bytes, so it catches EVERY spelling of loopback/metadata
            // (the hex-form IPv4-mapped '::ffff:a9fe:a9fe' and expanded '0:0:0:0:0:0:0:1' that a textual
            // prefix-match misses), plus NAT64 (64:ff9b::/96) and 6to4 (2002::/16) wrapping a private v4,
            // fec0::/10 site-local, and IPv4/IPv6 multicast+reserved. Fail-closed: an unparseable answer
            // is treated as blocked and dropped.
            const { isBlockedIp } = require('./egress-guard');
            const requireNetwork = () => {
                let granted: boolean;
                try { granted = require('./plugin-permissions').isNetworkGranted(slug); } catch { granted = false; }
                if (!granted) throw new Error(`🛡️ Security Block: plugin '${slug}' needs the 'network' grant for DNS lookups.`);
            };
            const { hostMatchesAllowlist } = require('./egress-guard');
            const clean = (s: any) => String(s == null ? '' : s).slice(0, 253);
            // EVERY lookup is governed by the plugin's EGRESS ALLOWLIST, applied to the NAME being
            // resolved — the same policy (and the same fail-closed rule) its sockets obey in the child.
            // Filtering the ANSWERS is not enough: MX/TXT records carry no IP to filter, and a lookup
            // is itself egress — a query for `<secret>.attacker.example` reaches the attacker's
            // authoritative server through the host resolver, so a plugin confined to `api.vendor.com`
            // could still exfiltrate by name. Empty allowlist = allow-all-public (unchanged); policy not
            // loaded = deny every name, exactly as the spawn path ships `egressDenyAll`.
            // A control character never belongs in a DNS name, and the resolver does not query the string
            // it is handed: c-ares takes a C string and stops at the first NUL, so the name it would send is
            // not the name judged here (`<data>.attacker.example\u0000.vendor.example` is queried as
            // `<data>.attacker.example`). Refused in every policy state, before the allowlist is consulted;
            // for an allowlisted plugin hostMatchesAllowlist also refuses anything outside the hostname
            // alphabet.
            const governed = (name: any): string => {
                requireNetwork();
                const host = clean(name);
                // eslint-disable-next-line no-control-regex
                if (/[\u0000-\u001f\u007f-\u009f]/.test(host)) {
                    throw new Error(`🛡️ Security Block: plugin '${slug}' may not resolve a name containing control characters.`);
                }
                const perms = require('./plugin-permissions');
                let loaded: boolean;
                let list: string[] = [];
                try { loaded = perms.isEgressPolicyLoaded() === true; list = perms.getEgressAllowlist(slug) || []; } catch { loaded = false; }
                if (!loaded || (list.length > 0 && !hostMatchesAllowlist(host, list))) {
                    throw new Error(`🛡️ Security Block: plugin '${slug}' may not resolve '${host || '(empty)'}' — not in its egress allowlist.`);
                }
                return host;
            };
            return {
                async resolveMx(domain: string) { return realDns.resolveMx(governed(domain)); },
                async resolveTxt(name: string) { return realDns.resolveTxt(governed(name)); },
                async resolve4(host: string) { const a = await realDns.resolve4(governed(host)); return (a || []).filter((ip: string) => !isBlockedIp(ip)); },
                async resolve6(host: string) { const a = await realDns.resolve6(governed(host)); return (a || []).filter((ip: string) => !isBlockedIp(ip)); },
                // dns.promises.resolve() with no rrtype defaults to A records (string IPs) — mirror that.
                async resolve(host: string) { const a = await realDns.resolve4(governed(host)); return (a || []).filter((ip: string) => !isBlockedIp(ip)); },
            };
        })(),

        http: {
            // Register an Express route. Handlers run anchored in the plugin context (appRegistry
            // wraps the Router/app methods). Path is ALWAYS namespaced under the plugin (no absolute bypass).
            route(method: string, routePath: string, ...handlers: any[]) {
                const { getApp } = require('./appRegistry');
                const app = getApp();
                if (!app) throw new Error('App not available');
                const m = String(method).toLowerCase();
                if (!['get', 'post', 'put', 'patch', 'delete', 'use'].includes(m)) throw new Error(`Bad method ${method}`);
                const full = `/api/v1/plugin/${slug.replace('theme:', 'theme-')}${routePath}`;
                return app[m](full, ...handlers);
            }
        },

        fs: {
            async read(relPath: string, encoding: BufferEncoding = 'utf8') {
                verifyPermission('filesystem', 'read');
                // Every plugin reads only inside its OWN dir — never the shared uploads dir (no trusted
                // bypass). Raw fs to a SAFE zone is governed separately by io-guard.
                const src = resolvePluginPath(slug, relPath, true, false);
                // (#3) …and the SAME io-guard policy applies to the bridge. resolvePluginPath only
                // proves "inside the plugin dir"; the file-name blocks (manifest/DB/secret-named) live
                // in isPathSafe, and this bridge must not be the one door that skips them.
                assertIoGuard(slug, src, false);
                // Through a descriptor that refuses a link: the path was judged a moment ago, and this runs in the host.
                const ownDir = pluginBaseDir(slug) + path.sep, ownData = require('./sandbox-paths').ownDataDir(ROOT_DIR, slug) + path.sep;
                const readable = path.resolve(src);
                if (!readable.startsWith(readable.startsWith(ownData) ? ownData : ownDir)) throw new Error(`🛡️ Plugin path denied: '${relPath}'.`);
                const reader = await fs.promises.open(readable, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
                try { return await reader.readFile(encoding); } finally { await reader.close(); }
            },
            async write(relPath: string, data: any) {
                verifyPermission('filesystem', 'write');
                // Every plugin writes only inside its OWN dir — never the shared public uploads dir
                // (where an .html/.svg could be served to other users). No trusted bypass.
                const target = resolvePluginPath(slug, relPath, false, false);
                if (path.basename(target).toLowerCase() === 'manifest.json') throw new Error('🛡️ manifest.json is immutable.');
                const ownDir = pluginBaseDir(slug) + path.sep, ownData = require('./sandbox-paths').ownDataDir(ROOT_DIR, slug) + path.sep;
                const writable = path.resolve(target);
                if (!writable.startsWith(writable.startsWith(ownData) ? ownData : ownDir)) throw new Error(`🛡️ Plugin path denied: '${relPath}'.`);
                // (#3) THE BRIDGE MUST NOT HAVE ITS OWN NOTION OF CONTAINMENT. resolvePluginPath only
                // proves "inside the plugin dir" — it knows nothing about the PUBLISHED surface, about
                // executable extensions, or about secret-named files. This call used to end in
                // fs.promises.writeFile, which io-guard did not patch, so `public/x.js` (served, and
                // enqueueable as a <script src> on every public page) was writable through here while
                // the identical raw-fs write was denied. fs.promises is patched now; asserting the
                // policy HERE too means the bridge is checked on the very path it passes to the sink.
                assertIoGuard(slug, target, true);
                // (#6) Bound disk use so a write-permitted plugin can't fill the host disk: reject an
                // oversized single write, and keep the plugin's OWN-dir footprint under a quota so repeated
                // small writes can't either. (Trusted writes to shared uploads keep only the per-write cap.)
                const SINGLE_WRITE_MAX = 16 * 1024 * 1024, PLUGIN_DISK_QUOTA = 100 * 1024 * 1024;
                let writeBytes: number;
                try { writeBytes = Buffer.byteLength(data); } catch { writeBytes = Buffer.byteLength(String(data ?? '')); }
                if (writeBytes > SINGLE_WRITE_MAX) throw new Error(`🛡️ write too large (${writeBytes} > ${SINGLE_WRITE_MAX} bytes).`);
                const baseDir = resolvePluginPath(slug, '.', false, false);
                if (target === baseDir || target.startsWith(baseDir + path.sep)) {
                    const du = async (dir: string, cap: number): Promise<number> => {
                        let total = 0; let entries: any[];
                        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return 0; }
                        for (const e of entries) {
                            const p = path.join(dir, e.name);
                            try { total += e.isDirectory() ? await du(p, cap - total) : (await fs.promises.stat(p)).size; } catch { /* skip */ }
                            if (total >= cap) break; // early-exit once over budget
                        }
                        return total;
                    };
                    let existing = 0; try { existing = (await fs.promises.stat(writable)).size; } catch { /* new file */ }
                    const used = await du(baseDir, PLUGIN_DISK_QUOTA + writeBytes);
                    if (used - existing + writeBytes > PLUGIN_DISK_QUOTA) throw new Error(`🛡️ plugin disk quota exceeded (${PLUGIN_DISK_QUOTA} bytes).`);
                }
                await fs.promises.mkdir(path.dirname(writable), { recursive: true });
                const writer = await fs.promises.open(writable, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o644);
                try { return await writer.writeFile(data); } finally { await writer.close(); }
            }
        },

        async mail(msg: any) {
            verifyPermission('email', 'admin');
            const send = require('./mail-provider').sendMailFn();
            if (typeof send !== 'function') throw new Error('Mail server not available');
            // `priority` is the core's mark for account mail (core/account-mail), which a pacing provider
            // sends ahead of its queue: a plugin's own mail never carries it.
            if (msg && typeof msg === 'object' && 'priority' in msg) {
                const { priority: _dropped, ...rest } = msg;
                return send(rest);
            }
            return send(msg);
        },

        // A mail-PROVIDER plugin (e.g. mail-server) registers the host-wide send function that
        // backs wordjs.mail / global.wordjs_send_mail. In-process this sets the global directly;
        // for isolated providers the worker bridge wires a shim that RPCs the provider's worker.
        provideMail(handler: (msg: any) => any) {
            // Becoming the host-wide mail sender intercepts ALL outbound mail, so it requires the
            // explicit `email:provider` grant (admin-approved, with a loud UI warning). No trusted
            // bypass — re-checked here AND at the register-mail-provider IPC handler.
            verifyPermission('email', 'provider');
            if (typeof handler !== 'function') throw new Error('provideMail requires a function');
            require('./mail-provider').setMailProvider(handler, slug);
        },

        // The site's AI provider (core/ai-provider), gated on ai:use. The plugin sends text and gets text
        // back; the key, the provider settings and the raw response never cross the bridge.
        ai: {
            async complete(req: any) {
                verifyPermission('ai', 'use');
                const { runAsHost } = require('./plugin-context');
                return runAsHost(() => require('./ai-provider').completeForPlugin(slug, req));
            },
        },

        async notify(n: any) {
            verifyPermission('notifications', 'send');
            const notificationService = require('./notifications');
            return notificationService.send(n);
        },

        shortcodes: {
            // Register a shortcode. Handler may be async (rendered via doShortcodeAsync). In-process
            // here; for isolated plugins the worker bridge forwards it over RPC (see plugin-isolate).
            add(tag: string, handler: (attrs: any, content: string, tag: string) => any) {
                const { addShortcode } = require('./shortcodes');
                return addShortcode(tag, handler);
            }
        },

        // Structured frontend assets: load a <script>/<style> from a path INSIDE the plugin's own dir
        // onto public pages. NOT raw HTML (those hooks are hard-denied as a stored-XSS primitive) — the
        // host validates the file exists + can't escape the plugin dir and emits sanitized tags.
        assets: {
            async enqueueScript(spec: any) {
                verifyPermission('assets', 'write');
                return require('./plugin-assets').enqueue(slug, 'script', spec);
            },
            async enqueueStyle(spec: any) {
                verifyPermission('assets', 'write');
                return require('./plugin-assets').enqueue(slug, 'style', spec);
            }
        },

        adminMenu: {
            add(item: any) {
                // admin_menu:register is an admin-grantable, must-be-explicit verb (isGranted does not imply
                // it from admin). Every sibling bridge method gates on verifyPermission; this one did not, so
                // any plugin injected admin-sidebar items regardless of grant/revoke. Gate it like the rest.
                verifyPermission('admin_menu', 'register');
                const { registerAdminMenu } = require('./adminMenu');
                return registerAdminMenu(slug, item);
            }
        },

        cron: {
            schedule(timestamp: number, recurrence: string | false, hook: string, args: any[] = []) {
                const cron = require('./cron');
                return recurrence
                    ? cron.scheduleEvent(timestamp, recurrence, hook, args)
                    : cron.scheduleSingleEvent(timestamp, hook, args);
            }
        }
    };
}

// projectUser / projectUserFor are exported for TESTS only: projectUserFor is one of the two wires carrying
// an account's grants to a plugin, and asserting the real function is what makes that wire load-bearing
// (a suite that hand-builds the projection stays green when the field is deleted).
module.exports = { createPluginApi, isProtectedOption, PROTECTED_OPTION_NAMES, projectUser, projectUserFor, assertSqlAllowed, assertCreateTableAllowed, isTableOwnedBy };
