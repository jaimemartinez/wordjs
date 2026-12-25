/**
 * WordJS — Schema migration runner (versioned, cross-driver).
 *
 * The base schema is created idempotently by `initializeSchema` (CREATE TABLE/INDEX IF NOT EXISTS).
 * That cannot EVOLVE a live schema (add/alter columns, backfill data) without dropping data. This
 * runner layers ordered, recorded migrations on top: each runs once, in order, and is recorded in a
 * `schema_migrations` table, so upgrades to an existing install apply only the pending changes.
 *
 * Works across all drivers (sqlite-native / sqlite-legacy / postgres): migrations receive a ctx with
 * `exec/run/get/all` (the driver methods — `?` placeholders are normalized by the Postgres driver) and
 * an `isPostgres` flag for the few dialect-specific cases. A failing migration aborts boot (we never
 * run on a half-migrated schema).
 *
 * To add a migration: append `{ id, up }` to MIGRATIONS below. `id` must be unique and stable (it is
 * the recorded key); prefix with a zero-padded ordinal, e.g. '0001_add_posts_author_index'.
 */

const log = require('./module-logger').moduleLogger('core/schema-migrations');

type MigrationCtx = {
    exec: (sql: string) => Promise<any>;
    run: (sql: string, params?: any[]) => Promise<any>;
    get: (sql: string, params?: any[]) => Promise<any>;
    all: (sql: string, params?: any[]) => Promise<any>;
    isPostgres: boolean;
    /** Raw driver name, so a migration can target one engine (e.g. SQLite-only FTS5). */
    driverName: string;
};

/**
 * What `up` may answer. Nothing (or undefined) = applied, recorded. `{ deferred }` = the migration could not
 * finish for a reason the DATA holds (rows that break a unique rule): it is NOT recorded, the boot goes on,
 * and the next boot runs it again. A thrown error still aborts the boot.
 */
type MigrationResult = void | { deferred: string };
type Migration = { id: string; up: (ctx: MigrationCtx) => Promise<MigrationResult> };

/** `{ deferred }` while any of `rules` is not enforced by its unique index yet (see core/unique-integrity). */
function deferUntilEnforced(tag: string, rules: string[], result: { enforced: string[]; missing: string[] }): MigrationResult {
    const missing = rules.filter((r) => !result.enforced.includes(r));
    if (!missing.length) return;
    return { deferred: `[migration ${tag}] unique rule(s) ${missing.join(', ')} not enforced yet; resolve the duplicates in Admin → Site Health` };
}

// Ordered list of schema migrations. Empty = base schema only (the framework is wired and will apply
// the first real migration the moment one is added here). KEEP IN ORDER; never edit an applied id.
const MIGRATIONS: Migration[] = [
    {
        // Add UNIQUE constraints that were missing (TOCTOU: concurrent check-then-insert could create
        // duplicate logins/emails/slugs). Fresh installs get these in initializeSchema; this brings
        // EXISTING databases up to the same shape.
        //
        // Existing data may already contain duplicates, which make CREATE UNIQUE INDEX fail. That must not
        // abort boot, and it must not be FORGOTTEN either: the migration then answers `deferred`, so it is
        // not recorded and runs again at the next boot, and the duplicates are listed in Admin → Site
        // Health → Duplicate records, where an administrator resolves them (core/unique-integrity). MySQL
        // builds only the login index here; its email and slug keys are migration 0020's.
        id: '0001_unique_constraints_users_posts',
        up: async (ctx: MigrationCtx) => {
            const ui = require('./unique-integrity');
            const engine = ui.engineOf(ctx.driverName);
            const rules = engine === 'mysql' ? ['users.login'] : ['users.login', 'users.email', 'posts.slug'];
            return deferUntilEnforced('0001', rules, await ui.ensureUniqueIndexes(ctx, engine));
        }
    },
    {
        // Scoped, revocable API tokens for headless/machine clients (roadmap: open the platform).
        // A token authenticates AS a user via `Authorization: Bearer wjt_...` (the CSRF-exempt Bearer
        // path) and is bounded by BOTH the user's role capabilities AND the token's read/write scope.
        // We store only a sha256 of the token — the plaintext is shown once at creation and never again.
        // Timestamps that drive logic (expiry, last-used) are epoch SECONDS (INTEGER) to sidestep the
        // SQLite CURRENT_TIMESTAMP-is-UTC-text-vs-JS-local-parse ambiguity; created_at is display-only.
        id: '0002_create_api_tokens',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            const TS = ctx.isPostgres ? 'TIMESTAMP' : 'DATETIME';
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS api_tokens (` +
                `id ${INT_PK}, ` +
                `user_id INTEGER NOT NULL, ` +
                `name TEXT NOT NULL DEFAULT '', ` +
                `token_hash TEXT NOT NULL, ` +
                `token_prefix TEXT NOT NULL DEFAULT '', ` +
                `scopes TEXT NOT NULL DEFAULT 'read', ` +
                `last_used_at INTEGER, ` +
                `expires_at INTEGER, ` +
                `revoked INTEGER NOT NULL DEFAULT 0, ` +
                `created_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );
            // The hash is the lookup key on every authenticated API request — unique + indexed.
            await ctx.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens (token_hash)');
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens (user_id)');
        }
    },
    {
        // Outgoing webhook SUBSCRIPTIONS (roadmap: open the platform — the other half of headless).
        // Each row is an endpoint the operator registers; when a content event fires, a signed POST is
        // delivered to `url`. The HMAC signing secret is stored ENCRYPTED (secret_enc, AES-256-GCM keyed
        // off the app secret) because — unlike an API token — it must be re-read as plaintext to sign
        // every delivery, so a one-way hash won't do. `events` is a comma list of subscribed event names
        // or '*'. `failure_count` auto-pauses a chronically-failing endpoint.
        id: '0003_create_webhooks',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            const TS = ctx.isPostgres ? 'TIMESTAMP' : 'DATETIME';
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS webhooks (` +
                `id ${INT_PK}, ` +
                `user_id INTEGER NOT NULL, ` +
                `name TEXT NOT NULL DEFAULT '', ` +
                `url TEXT NOT NULL, ` +
                `events TEXT NOT NULL DEFAULT '*', ` +
                `secret_enc TEXT NOT NULL, ` +
                `secret_prefix TEXT NOT NULL DEFAULT '', ` +
                `active INTEGER NOT NULL DEFAULT 1, ` +
                `failure_count INTEGER NOT NULL DEFAULT 0, ` +
                `last_delivery_at INTEGER, ` +
                `created_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_webhooks_active ON webhooks (active)');
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_webhooks_user ON webhooks (user_id)');
        }
    },
    {
        // Outgoing webhook DELIVERY queue + audit log. This table IS the durable retry queue (survives a
        // restart): one row per (webhook, event) delivery attempt-set. A single-statement atomic CLAIM
        // (see WebhookDelivery.claim) makes dispatch safe across nodes WITHOUT a distributed lock — the
        // claiming UPDATE moves next_attempt_at into the future so a racing node's guarded UPDATE matches
        // 0 rows. next_attempt_at/delivered_at are epoch SECONDS (INTEGER) so backoff math never hits the
        // SQLite UTC-text-vs-JS-local ambiguity.
        id: '0004_create_webhook_deliveries',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            const TS = ctx.isPostgres ? 'TIMESTAMP' : 'DATETIME';
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS webhook_deliveries (` +
                `id ${INT_PK}, ` +
                `webhook_id INTEGER NOT NULL, ` +
                `event TEXT NOT NULL, ` +
                `payload TEXT NOT NULL, ` +
                `status TEXT NOT NULL DEFAULT 'pending', ` +
                `attempts INTEGER NOT NULL DEFAULT 0, ` +
                `next_attempt_at INTEGER NOT NULL DEFAULT 0, ` +
                `response_status INTEGER, ` +
                `error TEXT, ` +
                `delivered_at INTEGER, ` +
                `created_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );
            // The dispatcher scans by (status, next_attempt_at); the admin log lists by webhook.
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_wh_deliveries_due ON webhook_deliveries (status, next_attempt_at)');
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_wh_deliveries_webhook ON webhook_deliveries (webhook_id, id)');
        }
    },
    {
        // The webhook signing secret is now stored in PLAINTEXT (see models/Webhook.ts + core/crypto-utils.ts):
        // encrypting it with a key derived from a rotatable app secret (jwt.secret) silently dead-lettered
        // EVERY delivery whenever that secret changed (rotation / a boot-time config regeneration), across
        // all deploy modes. Rename the column from the misleading `secret_enc` to `secret`. Tolerant: on a
        // DB that already has `secret` (or where RENAME is unsupported) it is a non-fatal no-op. Any secret
        // value that was previously AES-encrypted is now treated as the literal secret — operators must
        // rotate those endpoints' secrets (the feature is unreleased, so no production endpoints exist).
        id: '0005_webhook_secret_plaintext',
        up: async (ctx: MigrationCtx) => {
            try {
                await ctx.exec('ALTER TABLE webhooks RENAME COLUMN secret_enc TO secret');
            } catch (e: any) {
                log.warn({ err: e }, '   [migration 0005] webhooks.secret_enc→secret rename skipped (non-fatal)');
            }
        }
    },
    {
        // ACTIVE CORPORATE MAILBOX becomes an EXPLICIT, ADMIN-OWNED grant (user_meta.professional_mailbox)
        // instead of being derived from the account's own email domain. See core/email-address.ts for why the
        // derivation was not an authorization fact (PUT /users/me and POST /auth/register both write
        // user_email, so the grant was self-issuable, anonymously in the registration case).
        //
        // THE UPGRADE TRADE-OFF, stated plainly. On an existing install every account whose email is on
        // the mail domain has a working mailbox today, and we cannot tell from the data whether that
        // address was PROVISIONED BY AN ADMIN or SELF-ASSIGNED through the hole. Two bad options:
        //   (a) grant to everyone on-domain — preserves every working mailbox, but also PERSISTS the
        //       grant for anyone who exploited the hole, converting a live bug into stored permission;
        //   (b) grant to nobody — closes it completely, and revokes every legitimate employee mailbox.
        // We take the SAFE MIDDLE: grant only to accounts for which the hole conferred nothing, i.e.
        // accounts that could already set the flag themselves — administrators and holders of
        // `edit_users`. Every OTHER on-domain account is left DISABLED and reported.
        //
        // CONSEQUENCE FOR A LEGITIMATE USER (deliberate, not a bug): an editor at alice@acme.com loses
        // webmail access at upgrade and must be re-enabled by an admin in Users → edit user →
        // Professional Mail Account. Until then her inbound mail is NOT lost, but it is NOT hers either:
        // it falls to the catch-all admin inbox when catch-all is enabled, and is rejected at SMTP
        // (a normal 5xx to the sender, so nothing disappears silently) when it is not. The migration
        // therefore names every affected account in the boot log AND stores the list in the
        // `professional_mailbox_migration_pending` option, so the operator has the exact worklist.
        //
        // NEVER THROWS: the un-granted state is the DENY direction, so a partial run is safe; aborting
        // boot over a data derivation would be worse. Recorded as applied either way (like 0001).
        id: '0006_professional_mailbox_flag',
        up: async (ctx: MigrationCtx) => {
            const { domainOfAddress } = require('./email-address');
            const MAILBOX_META_KEY = 'professional_mailbox';
            try {
                // 1. The mail domain, read straight from the options table (the option store's own
                //    accessor is not guaranteed to be wired this early in boot). SAME precedence as
                //    core/email-address.getReservedEmailDomain: the published mail domain wins over the site hostname.
                const optionOf = async (name: string): Promise<string> => {
                    const row = await ctx.get('SELECT option_value FROM options WHERE option_name = ?', [name]);
                    return row ? String(row.option_value ?? '') : '';
                };
                let mailDomain = String(await optionOf('mail_domain')).trim().toLowerCase().replace(/\.$/, '');
                if (!mailDomain) {
                    const siteUrl = (await optionOf('siteurl')) || (await optionOf('home'));
                    try { mailDomain = new URL(siteUrl).hostname.toLowerCase(); } catch { mailDomain = ''; }
                }
                if (!mailDomain) {
                    log.info('   [migration 0006] no site/mail domain configured — no professional mailboxes to derive.');
                    return;
                }

                // 2. Which roles could ALREADY set this flag for themselves, i.e. gain nothing from the
                //    old hole? Administrators always; plus any custom role carrying '*' or `edit_users`.
                const privilegedRoles = new Set<string>(['administrator']);
                try {
                    const raw = await optionOf('wordjs_user_roles');
                    const roles = raw ? JSON.parse(raw) : {};
                    for (const [name, def] of Object.entries<any>(roles || {})) {
                        const caps: string[] = (def && def.capabilities) || [];
                        if (caps.includes('*') || caps.includes('edit_users')) privilegedRoles.add(name);
                    }
                } catch (e: any) {
                    log.warn({ err: e }, `   [migration 0006] could not read the roles map (${e && e.message}); treating only 'administrator' as privileged.`);
                }

                // 3. Derive. A user with no role meta is a subscriber (User.getRole's default).
                const rows = (await ctx.all(
                    'SELECT u.id AS id, u.user_email AS user_email, m.meta_value AS role ' +
                    'FROM users u LEFT JOIN user_meta m ON m.user_id = u.id AND m.meta_key = ?', ['role']
                )) || [];
                const granted: string[] = [];
                const pending: string[] = [];
                for (const r of rows) {
                    if (domainOfAddress(r.user_email) !== mailDomain) continue;
                    const role = String(r.role || 'subscriber');
                    const existing = await ctx.get(
                        'SELECT meta_value FROM user_meta WHERE user_id = ? AND meta_key = ?', [r.id, MAILBOX_META_KEY]);
                    if (existing) continue; // already decided (re-run / restored backup) — never overwrite
                    if (privilegedRoles.has(role)) {
                        await ctx.run('INSERT INTO user_meta (user_id, meta_key, meta_value) VALUES (?, ?, ?)',
                            [r.id, MAILBOX_META_KEY, '1']);
                        granted.push(String(r.user_email));
                    } else {
                        pending.push(`${r.user_email} (${role})`);
                    }
                }

                if (granted.length) {
                    log.info(`   ✓ [migration 0006] professional mailbox kept for ${granted.length} privileged account(s): ${granted.join(', ')}`);
                }
                if (pending.length) {
                    log.warn({ mailDomain }, `⚠️  [migration 0006] ${pending.length} account(s) hold an address on the mail domain '${mailDomain}' but are NOT administrators/user managers, so their professional mailbox was NOT auto-enabled (it could have been self-assigned before this release). Re-enable the legitimate ones in Users → edit user → Professional Mail Account:`);
                    for (const p of pending.slice(0, 50)) log.warn({ p }, `      - ${p}`);
                    if (pending.length > 50) log.warn(`      ...and ${pending.length - 50} more`);
                    try {
                        await ctx.run('DELETE FROM options WHERE option_name = ?', ['professional_mailbox_migration_pending']);
                        await ctx.run("INSERT INTO options (option_name, option_value, autoload) VALUES (?, ?, 'no')",
                            ['professional_mailbox_migration_pending', JSON.stringify(pending)]);
                    } catch (e: any) {
                        log.warn({ err: e }, '   [migration 0006] could not record the pending list as an option (the log above is the worklist)');
                    }
                }
            } catch (e: any) {
                log.warn({ err: e }, '⚠️  [migration 0006] professional-mailbox derivation skipped (non-fatal — accounts stay DISABLED until an admin enables them)');
            }
        }
    },
    {
        // FORM SUBMISSIONS (Webflow "Forms" parity): a public form block on a page POSTs to
        // /api/v1/forms/submit and each entry lands here; the admin lists/deletes them. `fields` is the
        // submitted key→value map as JSON (bounded at the route: ≤30 fields, ≤64KB total — on MySQL the
        // driver maps this column to LONGTEXT via LONG_TEXT_COLUMNS so the payload is never truncated
        // at VARCHAR(255)). `page_id` is a soft reference to the posts row the form lives on (nullable —
        // a form can exist outside any page, and a deleted page must not take its submissions with it).
        // created_at follows the existing display-only convention (0002-0004).
        id: '0007_create_form_submissions',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            const TS = ctx.isPostgres ? 'TIMESTAMP' : 'DATETIME';
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS form_submissions (` +
                `id ${INT_PK}, ` +
                `form_name TEXT NOT NULL DEFAULT '', ` +
                `page_id INTEGER, ` +
                `fields TEXT NOT NULL, ` +
                `ip TEXT NOT NULL DEFAULT '', ` +
                `user_agent TEXT NOT NULL DEFAULT '', ` +
                `created_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );
            // The admin viewer lists one form's submissions newest-first: (form_name, id) serves both
            // the filter and the ORDER BY id DESC walk.
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_form_submissions_name ON form_submissions (form_name, id)');
        }
    },
    {
        id: '0008_posts_fts5',
        up: async (ctx: MigrationCtx) => {
            // FULL-TEXT SEARCH for the default (SQLite) install.
            //
            // Search was `post_title LIKE '%q%' OR post_content LIKE '%q%'` — a full table scan that
            // reads every post's body, run twice per request (rows + COUNT). This builds an FTS5
            // index over title+content instead.
            //
            // EXTERNAL-CONTENT table (content='posts'): the index stores only the inverted terms and
            // reads the columns back from `posts`, so the post bodies are NOT duplicated on disk.
            // Triggers keep it in sync; the search path is skipped entirely when this table is
            // absent, so an install where FTS5 is compiled out (or a Postgres/MySQL install) keeps
            // the LIKE behaviour with no error.
            if (ctx.isPostgres) return;              // tsvector is its own migration, not this one
            if (ctx.driverName === 'mysql') return;  // FULLTEXT likewise

            // FTS5 may be missing from a custom SQLite build: probe, and leave the DB untouched if so.
            try {
                await ctx.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
                    post_title, post_content, content='posts', content_rowid='id', tokenize='unicode61'
                )`);
            } catch (e: any) {
                // Strict driver mode (dbStrictDriver / WORDJS_DB_STRICT) refuses this degradation the same
                // way config/database.ts refuses the 'sqlite-legacy' fallback: a native SQLite build without
                // FTS5 is a boot error, not a quiet switch to LIKE. An EXPLICITLY configured 'sqlite-legacy'
                // is exempt — no FTS5 is a documented property of the driver the operator chose, not a
                // degradation of it (and a fallback to it never gets this far in strict mode).
                if (ctx.driverName !== 'sqlite-legacy' && require('../config/app').dbStrictDriver === true) {
                    throw new Error(
                        `Strict database driver mode is on (WORDJS_DB_STRICT / "dbStrictDriver"), and this ` +
                        `SQLite build has no FTS5 (${e && e.message}), so ranked full-text search cannot be ` +
                        `enabled. To fix it, use a SQLite build with FTS5 (the better-sqlite3 prebuilt binaries ` +
                        `include it: run \`npm rebuild better-sqlite3\` in backend/ without a custom ` +
                        `SQLite), then restart. To accept LIKE search instead, unset WORDJS_DB_STRICT and ` +
                        `remove "dbStrictDriver" from backend/wordjs-config.json.`,
                        { cause: e }
                    );
                }
                log.warn({ err: e }, `   [migration 0008] FTS5 unavailable (${e && e.message}) — search keeps using LIKE.`);
                return;
            }

            // Sync triggers. `delete` rows carry the OLD values, which is how an external-content
            // FTS5 index is told to retract a document.
            await ctx.exec(`CREATE TRIGGER IF NOT EXISTS posts_fts_ai AFTER INSERT ON posts BEGIN
                INSERT INTO posts_fts(rowid, post_title, post_content) VALUES (new.id, new.post_title, new.post_content);
            END`);
            await ctx.exec(`CREATE TRIGGER IF NOT EXISTS posts_fts_ad AFTER DELETE ON posts BEGIN
                INSERT INTO posts_fts(posts_fts, rowid, post_title, post_content) VALUES('delete', old.id, old.post_title, old.post_content);
            END`);
            await ctx.exec(`CREATE TRIGGER IF NOT EXISTS posts_fts_au AFTER UPDATE ON posts BEGIN
                INSERT INTO posts_fts(posts_fts, rowid, post_title, post_content) VALUES('delete', old.id, old.post_title, old.post_content);
                INSERT INTO posts_fts(rowid, post_title, post_content) VALUES (new.id, new.post_title, new.post_content);
            END`);

            // Backfill the posts that already exist (a no-op on a fresh install).
            await ctx.exec(`INSERT INTO posts_fts(posts_fts) VALUES('rebuild')`);
            log.info('   ✓ [migration 0008] full-text index built over posts(title, content)');
        }
    },
    {
        // APPEND-ONLY AUDIT LOG (FRENTE C-3): a durable record of who did what, for the security-relevant
        // mutations (user create/delete/role change, settings change, plugin activate/deactivate, theme
        // activate). One row per event; the app NEVER updates or deletes rows (there is no such API) — the
        // table is written by core/audit.recordAudit and read only by the admin GET /audit endpoint.
        //   - actor_id: the acting user's id (NULLABLE — a system/boot action has no actor).
        //   - target_id: TEXT, because a target is a numeric user id OR a slug (plugin/theme) OR an option
        //     key. One column, uniformly stringified, so every action keys the same way.
        //   - detail: a SMALL JSON blob (sanitized by recordAudit — never secrets/passwords/tokens).
        //     Registered in mysql.ts LONG_TEXT_COLUMNS so MySQL maps it to LONGTEXT, never a truncating
        //     VARCHAR(255). created_at follows the existing display-only convention (0002-0004, 0007).
        id: '0009_create_audit_log',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            const TS = ctx.isPostgres ? 'TIMESTAMP' : 'DATETIME';
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS audit_log (` +
                `id ${INT_PK}, ` +
                `actor_id INTEGER, ` +
                `action TEXT NOT NULL, ` +
                `target_type TEXT NOT NULL DEFAULT '', ` +
                `target_id TEXT NOT NULL DEFAULT '', ` +
                `detail TEXT NOT NULL DEFAULT '', ` +
                `created_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );
            // The admin log lists newest-first (ORDER BY id DESC) — the PK already serves that walk. A
            // second index lets "everything this actor did" stay cheap.
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log (actor_id, id)');
        }
    },
    {
        id: '0010_posts_fts_pg_mysql',
        up: async (ctx: MigrationCtx) => {
            // FULL-TEXT SEARCH for the two "serious" engines. Migration 0008 gave SQLite an FTS5 index;
            // Postgres and MySQL early-returned there with a "pending" note, which meant every large
            // deployment DEGRADED to a `LIKE '%q%'` table scan — backwards from what those engines need.
            // This adds a REAL inverted index on each, over the same title+content FTS5 covers PLUS the
            // excerpt, and Post's search path (models/Post.ts) queries it with a relevance rank.
            //
            // Idempotent on both a fresh and an existing database, and a no-op on SQLite (0008 owns it).

            if (ctx.isPostgres) {
                // A STORED generated column keeps the tsvector in lock-step with title/content/excerpt
                // with no trigger to maintain — Postgres recomputes it on every INSERT/UPDATE. The
                // regconfig is the LITERAL 'english' (not a column) so the expression is IMMUTABLE, which
                // a generated column requires. `ADD COLUMN IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS`
                // make the whole migration safe to re-run.
                await ctx.exec(
                    `ALTER TABLE posts ADD COLUMN IF NOT EXISTS search_vector tsvector ` +
                    `GENERATED ALWAYS AS (` +
                    `to_tsvector('english', ` +
                    `coalesce(post_title, '') || ' ' || coalesce(post_content, '') || ' ' || coalesce(post_excerpt, ''))` +
                    `) STORED`
                );
                // GIN is the index type for @@ containment queries over a tsvector.
                await ctx.exec(
                    `CREATE INDEX IF NOT EXISTS idx_posts_search_vector ON posts USING GIN (search_vector)`
                );
                log.info('   ✓ [migration 0010] Postgres tsvector column + GIN index built over posts(title, content, excerpt)');
                return;
            }

            if (ctx.driverName === 'mysql') {
                // MySQL 8 / InnoDB supports FULLTEXT natively. There is no `ADD FULLTEXT ... IF NOT
                // EXISTS`, so probe information_schema first and skip if the index already exists — that
                // is what makes a re-run (or a boot after a partial failure) a clean no-op.
                const existing = await ctx.get(
                    `SELECT 1 AS ok FROM information_schema.statistics ` +
                    `WHERE table_schema = DATABASE() AND table_name = 'posts' AND index_name = 'ftidx_posts_search' LIMIT 1`
                );
                if (!existing) {
                    await ctx.exec(
                        `ALTER TABLE posts ADD FULLTEXT INDEX ftidx_posts_search (post_title, post_content, post_excerpt)`
                    );
                    log.info('   ✓ [migration 0010] MySQL FULLTEXT index built over posts(title, content, excerpt)');
                } else {
                    log.info('   • [migration 0010] MySQL FULLTEXT index already present — skipped');
                }
                return;
            }

            // SQLite (native or legacy): full-text is already handled by 0008 (native FTS5) or is
            // best-effort LIKE (legacy sql.js, which has no FTS5). Nothing to do here.
        }
    },
    {
        // MULTILINGUAL CONTENT (FRENTE E-2), opt-in and non-breaking. Two NULLABLE columns on posts:
        //   post_language     — the post's own content language as a canonical BCP-47 tag ('en', 'pt-BR').
        //   translation_group — a uuid shared by a post and its translations in OTHER languages. Two posts
        //                       are translations of one another iff they carry the same non-NULL group;
        //                       linking is therefore symmetric and idempotent by construction (assign the
        //                       same group), and "translations of X" is a lookup by that group.
        // Fresh installs get these in initializeSchema; this brings EXISTING databases to the same shape.
        // Every existing row keeps NULL/NULL — a monolingual site is byte-for-byte unchanged.
        //
        // CROSS-DRIVER NOTES. The MySQL driver gives an ALTER TABLE ADD COLUMN the CREATE TABLE column rule,
        // which turns a bare TEXT into LONGTEXT — and LONGTEXT cannot be indexed without a key length, so
        // the column TYPE is chosen per-engine here: VARCHAR(255) on MySQL, TEXT elsewhere. `ADD COLUMN IF NOT EXISTS`
        // is Postgres-only, so idempotency comes from an explicit column-existence probe (+ a swallow of
        // the duplicate-column error as a belt-and-braces fallback). The index uses CREATE INDEX IF NOT
        // EXISTS, which every driver honours (the MySQL driver strips it and swallows the re-run dup).
        id: '0011_posts_multilingual',
        up: async (ctx: MigrationCtx) => {
            const table = 'posts';
            const columnExists = async (column: string): Promise<boolean> => {
                try {
                    if (ctx.isPostgres) {
                        const r = await ctx.get(
                            `SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = ? LIMIT 1`,
                            [table, column]
                        );
                        return !!r;
                    }
                    if (ctx.driverName === 'mysql') {
                        const r = await ctx.get(
                            `SELECT 1 AS ok FROM information_schema.columns ` +
                            `WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1`,
                            [table, column]
                        );
                        return !!r;
                    }
                    // SQLite (native or legacy). PRAGMA takes no bound params; `table` is a fixed literal.
                    const rows = (await ctx.all(`PRAGMA table_info(${table})`)) || [];
                    return rows.some((r: any) => r && r.name === column);
                } catch {
                    // Uncertain probe → treat as absent; the guarded ADD below stays idempotent anyway.
                    return false;
                }
            };

            const TEXT_TYPE = ctx.driverName === 'mysql' ? 'VARCHAR(255)' : 'TEXT';
            for (const column of ['post_language', 'translation_group']) {
                if (await columnExists(column)) continue;
                try {
                    await ctx.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${TEXT_TYPE}`);
                } catch (e: any) {
                    // Idempotent only for "the column is already there" (a racing/duplicate run); any other
                    // failure must abort boot (fail-closed) rather than leave a half-applied schema.
                    const msg = String((e && e.message) || '').toLowerCase();
                    if (!/duplicate column|already exists/.test(msg)) throw e;
                }
            }

            // Resolve "translations of X" by exact translation_group. A translation set is tiny, so a
            // plain single-column index is all it needs.
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_posts_translation_group ON posts (translation_group)');
            log.info('   ✓ [migration 0011] posts.post_language + posts.translation_group ready');
        }
    },
    {
        // COLABORACIÓN EN TIEMPO REAL (Verso F8) — estado de SESIÓN, no contenido.
        //
        // Tabla DEDICADA a propósito, no `post_meta` (D18): el estado de una sala cambia decenas de
        // veces por segundo y meterlo por la ruta de meta invalidaría la caché de contenido público
        // y generaría revisiones basura. Además `post_meta` pasa por sanitize-meta y por el merge
        // por clave del backend — semántica que aquí no queremos.
        //
        // El contenido CANÓNICO sigue siendo `meta._puck_data`, escrito por `PUT /posts/:id`. Estas
        // dos tablas solo permiten que un cliente que llega tarde o que reconecta reconstruya la
        // sesión: `base_doc` (el snapshot del epoch) + las ops posteriores.
        //
        // `base_doc` y `payload` se registran en LONG_TEXT_COLUMNS de drivers/mysql.ts para que
        // MySQL los mapee a LONGTEXT y no a un VARCHAR(255) que truncaría el árbol de la página.
        id: '0012_create_collab',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            const TS = ctx.isPostgres ? 'TIMESTAMP' : 'DATETIME';

            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS collab_docs (` +
                `post_id INTEGER PRIMARY KEY, ` +
                `epoch INTEGER NOT NULL DEFAULT 1, ` +
                `base_doc TEXT NOT NULL, ` +
                `ops_count INTEGER NOT NULL DEFAULT 0, ` +
                `updated_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );

            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS collab_ops (` +
                `id ${INT_PK}, ` +
                `post_id INTEGER NOT NULL, ` +
                `epoch INTEGER NOT NULL, ` +
                `site_id TEXT NOT NULL, ` +
                `counter INTEGER NOT NULL, ` +
                `kind TEXT NOT NULL, ` +
                `payload TEXT NOT NULL, ` +
                `user_id INTEGER, ` +
                `created_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );

            // El UNIQUE hace de la IDEMPOTENCIA un invariante de la BD y no del proceso: reenviar una
            // op tras una reconexión choca aquí y se descarta, sin que nadie tenga que recordar nada.
            // (En MySQL `site_id` es VARCHAR(255), indexable; en el resto TEXT.)
            await ctx.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_collab_ops_dot ON collab_ops (post_id, site_id, counter)');
            // La lectura caliente es "dame el log de esta sala en orden": (post_id, epoch, id).
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_collab_ops_room ON collab_ops (post_id, epoch, id)');
            log.info('   ✓ [migration 0012] collab_docs + collab_ops ready');
        }
    },
    {
        // COLABORACIÓN F8 — remate del ciclo de vida de la sala (revisión adversarial del transporte).
        //
        // Cuatro cosas, todas de ESTADO DE SESIÓN (esta migración no toca contenido):
        //
        //  1. `collab_docs.truncated` — bandera PEGAJOSA. El tope de ops por epoch se comprobaba
        //     contando filas, y un frame que no cabe deja el contador POR DEBAJO del tope: la señal
        //     derivada de `COUNT(*)` no volvía a dispararse nunca y al que entraba se le decía que el
        //     log estaba completo mientras faltaban ediciones. Con la bandera, "el log dejó de ser
        //     reanudable" es un hecho registrado, no una inferencia.
        //  2. `collab_docs.base_hash` — huella del `_puck_data` del que se derivó el snapshot. Permite
        //     detectar que el contenido canónico cambió por FUERA (restaurar una revisión, importar,
        //     el editor clásico) y re-sembrar con un epoch nuevo en vez de servir un snapshot rancio.
        //  3. `collab_docs.updated_ms` — el mismo instante que `updated_at`, pero en MILISEGUNDOS
        //     ENTEROS. `updated_at` es 'YYYY-MM-DD HH:MM:SS' en UTC SIN marca de zona, y `Date.parse`
        //     lo lee como hora LOCAL: al este de UTC una fila recién escrita se leía como pasada y el
        //     barrido la retiraba; al oeste no se retiraba nunca. Un entero no tiene zona horaria.
        //     Se rellenan las filas existentes con el instante de la migración para que el primer
        //     barrido tras actualizar no las tome por antiquísimas.
        //  4. `collab_members` — LIVENESS VISIBLE EN EL CLÚSTER. Antes la única prueba de "esta sala
        //     está viva" era un Map en memoria de UN proceso, así que el nodo que barre borraba el
        //     estado de salas que otro nodo estaba sirviendo. Una fila por conexión, con latido, es
        //     la señal que cualquier nodo puede leer.
        //
        // El UNIQUE de dots pasa a llevar el `epoch`: al subir de generación se purgan las ops, pero
        // si por lo que fuera sobreviviera una, un dot de la generación anterior no debe poder
        // eclipsar al de la nueva. Se crea con NOMBRE NUEVO y el viejo se retira aparte.
        //
        // Y AQUÍ NO HAY «CONSERVADOR» QUE VALGA, aunque una versión anterior de este comentario lo
        // dijera: el índice VIEJO `(post_id, site_id, counter)` es el MÁS restrictivo de los dos —le
        // falta el epoch, así que rechaza dots que el nuevo aceptaría. Si sobreviviera y sobreviviera
        // también una op de la generación anterior, el INSERT chocaría, `isDuplicateKeyError` lo
        // llamaría duplicado, el re-SELECT (que filtra por el epoch vivo) no encontraría fila y
        // `pushOps` respondería 503 en BUCLE. Por eso el DROP se bifurca bien por motor —incluido
        // `mariadb`, que exige `ON <tabla>`— en vez de confiar en que da igual que falle.
        id: '0013_collab_epoch_and_liveness',
        up: async (ctx: MigrationCtx) => {
            // `mariadb` es un valor de driver soportado (`config/database.ts`) y habla el MISMO
            // dialecto: dejándolo fuera, esta migración tomaba la rama SQLite contra MariaDB y el
            // `DROP INDEX ... ` sin `ON tbl` era error de sintaxis, así que el índice laxo
            // `(post_id, site_id, counter)` SOBREVIVÍA. Con él vivo, el reenvío de un dot de una
            // generación anterior choca con el UNIQUE viejo, el re-SELECT por `(post_id, epoch,
            // site_id, counter)` no encuentra fila y se responde 503 en bucle.
            const isMysql = ctx.driverName === 'mysql' || ctx.driverName === 'mariadb';
            const TEXT_TYPE = isMysql ? 'VARCHAR(255)' : 'TEXT';

            const columnExists = async (table: string, column: string): Promise<boolean> => {
                try {
                    if (ctx.isPostgres) {
                        return !!(await ctx.get(
                            `SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = ? LIMIT 1`,
                            [table, column]
                        ));
                    }
                    if (isMysql) {
                        return !!(await ctx.get(
                            `SELECT 1 AS ok FROM information_schema.columns ` +
                            `WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1`,
                            [table, column]
                        ));
                    }
                    const rows = (await ctx.all(`PRAGMA table_info(${table})`)) || [];
                    return rows.some((r: any) => r && r.name === column);
                } catch {
                    return false; // sonda dudosa ⇒ el ADD de abajo sigue siendo idempotente
                }
            };

            // BIGINT en los tres motores: `updated_ms` guarda milisegundos desde epoch (~1.7e12), que
            // NO cabe en el INTEGER de 32 bits de Postgres. En SQLite BIGINT tiene afinidad INTEGER.
            const columns: [string, string][] = [
                ['truncated', 'INTEGER NOT NULL DEFAULT 0'],
                ['base_hash', TEXT_TYPE],
                ['updated_ms', 'BIGINT NOT NULL DEFAULT 0'],
            ];
            for (const [column, type] of columns) {
                if (await columnExists('collab_docs', column)) continue;
                try {
                    await ctx.exec(`ALTER TABLE collab_docs ADD COLUMN ${column} ${type}`);
                } catch (e: any) {
                    const msg = String((e && e.message) || '').toLowerCase();
                    if (!/duplicate column|already exists/.test(msg)) throw e;
                }
            }

            // Relleno: sin esto toda fila preexistente valdría 0 y el primer barrido la creería vieja.
            await ctx.run('UPDATE collab_docs SET updated_ms = ? WHERE updated_ms = 0', [Date.now()]);

            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS collab_members (` +
                `conn_id TEXT PRIMARY KEY, ` +
                `post_id INTEGER NOT NULL, ` +
                `site_id TEXT NOT NULL, ` +
                `user_id INTEGER NOT NULL, ` +
                `node_id TEXT NOT NULL, ` +
                `seen_at BIGINT NOT NULL DEFAULT 0)`
            );
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_collab_members_room ON collab_members (post_id, seen_at)');

            await ctx.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_collab_ops_dot_epoch ON collab_ops (post_id, epoch, site_id, counter)');
            try {
                if (isMysql) await ctx.exec('DROP INDEX idx_collab_ops_dot ON collab_ops');
                else await ctx.exec('DROP INDEX IF EXISTS idx_collab_ops_dot');
            } catch (e: any) {
                // No poder retirar el índice viejo NO es motivo para abortar el arranque: el nuevo ya
                // está y es más estricto. Se deja dicho en el log y se sigue.
                log.warn({ err: e }, '   ⚠️  [migration 0013] no se pudo retirar idx_collab_ops_dot');
            }
            log.info('   ✓ [migration 0013] collab: epoch en el UNIQUE, truncated/base_hash/updated_ms y collab_members');
        }
    },
    {
        // F3 transactional content outbox. The semantic event is inserted in the SAME pinned
        // transaction as posts/meta/terms/revisions. Delivery is leased and retryable across nodes;
        // an expired `processing` row is reclaimable after a worker crash.
        id: '0014_create_content_outbox',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            const TS = ctx.isPostgres ? 'TIMESTAMP' : 'DATETIME';
            const isMysql = ctx.driverName === 'mysql' || ctx.driverName === 'mariadb';
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS content_outbox (` +
                `id ${INT_PK}, ` +
                `event_id TEXT NOT NULL UNIQUE, ` +
                `event_type TEXT NOT NULL, ` +
                `aggregate_id INTEGER NOT NULL, ` +
                `payload TEXT NOT NULL, ` +
                `status TEXT NOT NULL DEFAULT 'pending', ` +
                `attempts INTEGER NOT NULL DEFAULT 0, ` +
                `available_at INTEGER NOT NULL DEFAULT 0, ` +
                `claim_token TEXT, ` +
                `claimed_until INTEGER, ` +
                `processed_at INTEGER, ` +
                `last_error TEXT, ` +
                `created_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_content_outbox_due ON content_outbox (status, available_at, claimed_until, id)');
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_content_outbox_aggregate ON content_outbox (aggregate_id, id)');
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_content_outbox_retention ON content_outbox (status, processed_at, id)');

            // Propagate the immutable source event into webhook fan-out. If a plugin later in the
            // hook chain fails and the outbox retries, the same webhook delivery is not enqueued a
            // second time. NULL preserves legacy/comment hook behavior outside the content outbox.
            try {
                await ctx.exec(`ALTER TABLE webhook_deliveries ADD COLUMN source_event_id ${isMysql ? 'VARCHAR(255)' : 'TEXT'}`);
            } catch (error: any) {
                if (!/duplicate column|already exists/i.test(String(error?.message || ''))) throw error;
            }
            await ctx.exec(
                'CREATE UNIQUE INDEX IF NOT EXISTS idx_wh_delivery_source_event ' +
                'ON webhook_deliveries (webhook_id, source_event_id, event)'
            );
            log.info('   ✓ [migration 0014] durable transactional content outbox ready');
        }
    },
    {
        // THE PUBLIC AUTHOR SLUG, for the accounts that predate it.
        //
        // `user_nicename` has been NOT NULL DEFAULT '' since the base schema and nothing ever wrote
        // it, so every public author surface fell back to `user_login` — publishing the value the
        // login form takes, on every byline, feed and JSON-LD fragment, for every account that has
        // ever posted. The fallback is gone (models/Post.ts) and User.create now derives the column
        // (models/User.ts); this fills it in for rows created before either, so an upgraded install
        // gets real author slugs instead of the bare-id fallback those readers degrade to.
        //
        // The RULE is the one User.generateUniqueNicename applies: core/formatting.sanitizeTitle of
        // the display name, an all-digit result prefixed with `user-`, de-duplicated with -2/-3. It is
        // expressed against ctx SQL here rather than by calling the model, because requiring
        // models/User from a migration would re-enter config/database while it is still initializing.
        // sanitizeTitle is the shared half, so the two writers cannot disagree about what a given
        // display name slugifies to; the all-digit guard is DUPLICATED below (it cannot be imported
        // from the model for the same reason), and models/User.ts NUMERIC_NICENAME_PREFIX is its twin.
        // Change both or neither: an upgraded install and a new signup must derive the same slug from
        // the same display name.
        //
        // DETERMINISTIC and RE-RUNNABLE: rows are taken in id order and the taken-set is seeded with
        // every nicename already present, so the same users produce the same slugs on every install,
        // and a row that already has one is never rewritten (a restored backup keeps its URLs).
        // NEVER FATAL: an author slug is a display identity — the readers fall back to the user id,
        // which `?author=` and `/author/<id>` already resolve — so a failure here must not stop boot.
        id: '0015_backfill_user_nicename',
        up: async (ctx: MigrationCtx) => {
            try {
                const { sanitizeTitle } = require('./formatting');
                const rows = (await ctx.all('SELECT id, display_name, user_nicename FROM users ORDER BY id')) || [];
                const nicenameOf = (v: any): string => (v == null ? '' : String(v).trim());

                const taken = new Set<string>();
                for (const row of rows) {
                    const existing = nicenameOf(row.user_nicename);
                    if (existing) taken.add(existing);
                }

                let filled = 0;
                let unnameable = 0;
                for (const row of rows) {
                    if (nicenameOf(row.user_nicename)) continue;
                    const base = sanitizeTitle(String(row.display_name == null ? '' : row.display_name));
                    if (!base) { unnameable++; continue; }
                    // TWIN of models/User.ts NUMERIC_NICENAME_PREFIX — see the note above. An
                    // all-digit slug is read as a users.id by every consumer of this column, so a
                    // display name like "1984" or "2024" would publish a byline that resolves to a
                    // different account or to none. Everything below is built from `seed`, so the
                    // -2/-3 variants stay non-numeric too.
                    const seed = /^[0-9]+$/.test(base) ? `user-${base}` : base;
                    let candidate = seed;
                    let counter = 1;
                    while (taken.has(candidate)) {
                        counter++;
                        candidate = `${seed}-${counter}`;
                    }
                    await ctx.run('UPDATE users SET user_nicename = ? WHERE id = ?', [candidate, row.id]);
                    taken.add(candidate);
                    filled++;
                }

                if (filled > 0) {
                    log.info({ filled }, `   ✓ [migration 0015] public author slug derived for ${filled} account(s)`);
                }
                if (unnameable > 0) {
                    log.warn({ unnameable }, `   [migration 0015] ${unnameable} account(s) have a display name that slugifies to nothing; they stay addressable by user id until one is given a name.`);
                }
            } catch (e: any) {
                log.warn({ err: e }, '⚠️  [migration 0015] author-slug backfill skipped (non-fatal — authors stay addressable by user id)');
            }
        }
    },
    {
        // AI AGENT CONNECTIONS (the MCP server, core/mcp-server). An agent connection is a dedicated `wja_` token
        // bound to ONE user, carrying TWO capability sets: what the connection REQUESTED and what an administrator
        // GRANTED (always a subset of the requested set — the same "the manifest requests, the admin grants" model
        // plugins follow). The effective authority of every call is grants ∩ the bound user's live capabilities,
        // resolved at request time (core/agent-capabilities), so nothing stored here can widen a user.
        //   - token_hash: sha256 of the token, exactly like api_tokens — the plaintext is shown once, never stored.
        //   - requested_caps / granted_caps: comma lists of the agent vocabulary (content:read, content:draft, …).
        //   - status: 'pending' (nothing granted yet) | 'active' | 'revoked'. Revocation is a terminal state.
        //   - expires_at / last_used_at / granted_at: epoch SECONDS, same convention as api_tokens (0002).
        // Registered by name in the CORE table lists (import-export, mysql) so an export never dumps the hashes.
        id: '0016_create_agent_connections',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            const TS = ctx.isPostgres ? 'TIMESTAMP' : 'DATETIME';
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS agent_connections (` +
                `id ${INT_PK}, ` +
                `user_id INTEGER NOT NULL, ` +
                `name TEXT NOT NULL DEFAULT '', ` +
                `token_hash TEXT NOT NULL, ` +
                `token_prefix TEXT NOT NULL DEFAULT '', ` +
                `requested_caps TEXT NOT NULL DEFAULT '', ` +
                `granted_caps TEXT NOT NULL DEFAULT '', ` +
                `status TEXT NOT NULL DEFAULT 'pending', ` +
                `created_by INTEGER, ` +
                `granted_by INTEGER, ` +
                `granted_at INTEGER, ` +
                `last_used_at INTEGER, ` +
                `expires_at INTEGER, ` +
                `created_at ${TS} DEFAULT CURRENT_TIMESTAMP)`
            );
            await ctx.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_connections_hash ON agent_connections (token_hash)');
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_agent_connections_user ON agent_connections (user_id)');
        }
    },
    {
        // THE PUBLIC IDENTITY IS NOT THE LOGIN — for the accounts created while it was.
        //
        // `display_name` defaulted to the login (User.create, self-registration, a WordPress export's
        // own default) and migration 0015 then derived `user_nicename` from that display name, so on an
        // upgraded install most bylines, author slugs, author feeds and signed-in commenters' names were
        // the sign-in name of the account. User.create no longer writes one (core/public-identity is the
        // rule); this repairs the rows written before:
        //   - a display name that is empty or IS the login (case-insensitive) becomes the placeholder
        //     `User <id>`, and the comments that account left under its login are renamed with it;
        //   - a nicename that is the login, or what the login slugifies to, is re-derived from the
        //     (now public) display name — the placeholder's `user-<id>` when that would be the login
        //     again — with 0015's all-digit guard and -2/-3 de-duplication.
        // AN AUTHOR'S OLD ARCHIVE URL CAN KEEP WORKING: for an account that has published, the slug it is
        // moved off is kept as `previous_nicename` user meta (a protected key), which the author lookups
        // (Post._authorCondition, the author feed) resolve — to the same posts, under the new canonical
        // slug — ONLY when an administrator opts in (core/author-aliases): that slug was derived from the
        // login. An account that never published has no public URL to keep, so none is kept.
        //
        // RE-RUNNABLE and NEVER FATAL, like 0015: a repaired row no longer matches, and the read-side
        // guard in Post.getAuthorsForIds already keeps a login-equal display name off the byline if this
        // is skipped.
        id: '0017_public_identity_not_login',
        up: async (ctx: MigrationCtx) => {
            try {
                const { sanitizeTitle } = require('./formatting');
                const { isLoginDerivedName, isLoginDerivedSlug, placeholderDisplayName } = require('./public-identity');
                const PREVIOUS = 'previous_nicename';
                const rows = (await ctx.all('SELECT id, user_login, display_name, user_nicename FROM users ORDER BY id')) || [];
                const trimmed = (v: any): string => (v == null ? '' : String(v).trim());

                const taken = new Set<string>();
                for (const row of rows) {
                    const existing = trimmed(row.user_nicename);
                    if (existing) taken.add(existing);
                }
                for (const m of (await ctx.all('SELECT meta_value FROM user_meta WHERE meta_key = ?', [PREVIOUS])) || []) {
                    if (trimmed(m.meta_value)) taken.add(trimmed(m.meta_value));
                }
                const published = new Set<string>(
                    ((await ctx.all("SELECT DISTINCT author_id FROM posts WHERE post_status = 'publish'")) || [])
                        .map((r: any) => String(r.author_id)),
                );

                let renamed = 0;
                let reslugged = 0;
                for (const row of rows) {
                    const login = row.user_login;
                    const display = trimmed(row.display_name);
                    let publicName = display;
                    if (!display || isLoginDerivedName(display, login)) {
                        publicName = placeholderDisplayName(row.id);
                        await ctx.run('UPDATE users SET display_name = ? WHERE id = ?', [publicName, row.id]);
                        await ctx.run(
                            'UPDATE comments SET comment_author = ? WHERE user_id = ? AND LOWER(TRIM(comment_author)) = LOWER(?)',
                            [publicName, row.id, String(login == null ? '' : login).trim()],
                        );
                        renamed++;
                    }

                    const nicename = trimmed(row.user_nicename);
                    const loginSlug = nicename !== '' && isLoginDerivedSlug(nicename, login);
                    // An EMPTY slug is only filled when the display name was just replaced — an empty one
                    // next to a real (non-latin) name is 0015's deliberate "addressed by id".
                    if (!loginSlug && !(nicename === '' && publicName !== display)) continue;

                    let base = sanitizeTitle(publicName);
                    if (!base || isLoginDerivedSlug(base, login)) base = sanitizeTitle(placeholderDisplayName(row.id));
                    // TWIN of models/User.ts NUMERIC_NICENAME_PREFIX (see migration 0015).
                    const seed = /^[0-9]+$/.test(base) ? `user-${base}` : base;
                    let candidate = seed;
                    let counter = 1;
                    while (taken.has(candidate)) {
                        counter++;
                        candidate = `${seed}-${counter}`;
                    }
                    await ctx.run('UPDATE users SET user_nicename = ? WHERE id = ?', [candidate, row.id]);
                    taken.add(candidate);
                    if (loginSlug && published.has(String(row.id))) {
                        const kept = await ctx.get('SELECT user_id FROM user_meta WHERE user_id = ? AND meta_key = ? AND meta_value = ?', [row.id, PREVIOUS, nicename]);
                        if (!kept) {
                            await ctx.run('INSERT INTO user_meta (user_id, meta_key, meta_value) VALUES (?, ?, ?)', [row.id, PREVIOUS, nicename]);
                        }
                    }
                    reslugged++;
                }

                if (renamed > 0 || reslugged > 0) {
                    log.info({ renamed, reslugged }, `   ✓ [migration 0017] public identity separated from the login for ${renamed} display name(s) and ${reslugged} author slug(s)`);
                }
            } catch (e: any) {
                log.warn({ err: e }, '⚠️  [migration 0017] public-identity repair skipped (non-fatal — bylines still never print a login-equal display name)');
            }
        }
    },
    {
        // ACCOUNT MAIL NO LONGER GOES TO A MAIL PROVIDER PLUGIN BY DEFAULT (core/account-mail): password-
        // reset and verification links use the built-in SMTP transport, or a provider plugin an
        // administrator allowed BY NAME. A site that is upgraded was sending those links through whichever
        // plugin holds `email:provider`; switching that off silently would stop password recovery on the
        // next boot. So the plugins that hold the grant when this runs are recorded as allowed — an
        // explicit, visible entry Settings → Account email shows (with the warning) and the administrator can
        // withdraw. A new site has no grants here, so it gets the default: the built-in transport only.
        // Never fatal; re-runnable (it only ever adds the holders it finds, and only when nothing is set).
        id: '0018_account_mail_provider_allowance',
        up: async (ctx: MigrationCtx) => {
            try {
                const existing = await ctx.get('SELECT option_value FROM options WHERE option_name = ?', ['account_mail_provider_allowed']);
                if (existing) return;
                const row = await ctx.get('SELECT option_value FROM options WHERE option_name = ?', ['plugin_grants']);
                let grants: any = null;
                try { grants = row && row.option_value ? JSON.parse(row.option_value) : null; } catch { grants = null; }
                if (!grants || typeof grants !== 'object' || Array.isArray(grants)) return;
                const holders = Object.keys(grants)
                    .filter((slug) => /^[a-zA-Z0-9_-]{1,100}$/.test(slug) && Object.prototype.hasOwnProperty.call(grants, slug))
                    .filter((slug) => Array.isArray(grants[slug]) && grants[slug].some((t: unknown) => String(t).toLowerCase().trim() === 'email:provider'))
                    .sort();
                if (!holders.length) return;
                await ctx.run("INSERT INTO options (option_name, option_value, autoload) VALUES (?, ?, 'yes')",
                    ['account_mail_provider_allowed', JSON.stringify(holders)]);
                log.warn({ holders }, `⚠️  [migration 0018] password-reset and verification email keeps going through ${holders.join(', ')} (it held email:provider before this upgrade). Review it in Settings → Account email: the built-in SMTP transport keeps those links away from plugins.`);
            } catch (e: any) {
                log.warn({ err: e }, '⚠️  [migration 0018] could not record the current mail provider for account email (non-fatal — account email then needs the built-in transport or an explicit allowance)');
            }
        }
    },
    {
        // THE MAILBOX GRANT LEAVES THE CORE. 0006 stored it as the core's own user_meta `professional_mailbox`;
        // it is now a plugin-declared account capability (core/account-capabilities.ts), stored generically
        // as `account_capability:<slug>`. Every legacy value is copied unchanged before any route serves, the
        // legacy rows are kept and mirrored, and a legacy "not granted" vetoes the copy — so no grant is lost
        // or widened, on this node or on one still running the previous release (core/legacy-account-flags.ts).
        // A failure aborts boot like any other migration: serving with grants half-copied would lose some.
        id: '0019_account_capabilities_from_mailbox_flag',
        up: async (ctx: MigrationCtx) => {
            const copied = await require('./legacy-account-flags').migrateLegacyFlags(ctx);
            if (copied) log.info(`   ✓ [migration 0019] ${copied} legacy per-account grant(s) moved to account capabilities`);
        }
    },
    {
        // MySQL/MariaDB: the email and slug uniqueness that 0001 could not express there (no expression
        // or partial indexes) — generated key columns + UNIQUE, see core/mysql-unique-keys.ts. Never throws.
        id: '0020_mysql_unique_email_slug',
        up: async (ctx: MigrationCtx) => {
            if (ctx.driverName !== 'mysql' && ctx.driverName !== 'mariadb') return;
            const ui = require('./unique-integrity');
            return deferUntilEnforced('0020', ['users.email', 'posts.slug'], await ui.ensureUniqueIndexes(ctx, 'mysql'));
        }
    },
    {
        // Postgres SEARCH, language-neutral. 0010 indexed posts with the 'english' configuration: English
        // stemming and stopwords for every site ("About" found nothing, Spanish words were cut by English
        // rules) and no accent folding ("cancion" never found "canción"), while SQLite's FTS5 (unicode61)
        // and MySQL fold accents and keep every word. This rebuilds search_vector with an own configuration,
        // `wordjs_search` = `simple` (no stemming, no stopwords) + `unaccent`, the same behaviour as FTS5.
        // Each step degrades instead of failing the boot: without the unaccent extension (it needs the
        // CREATE privilege on the database) the configuration is plain `simple`; without the right to
        // create a configuration in the schema, search_vector uses the built-in `simple` itself.
        id: '0021_pg_search_unaccent_simple',
        up: async (ctx: MigrationCtx) => {
            if (!ctx.isPostgres) return;
            const config = await ensurePgSearchConfig(ctx);
            const col = await ctx.get(
                `SELECT generation_expression AS g FROM information_schema.columns ` +
                `WHERE table_schema = current_schema() AND table_name = 'posts' AND column_name = 'search_vector'`
            );
            if (col && String(col.g || '').includes(`'${config}'`)) return;
            await ctx.exec('DROP INDEX IF EXISTS idx_posts_search_vector');
            await ctx.exec('ALTER TABLE posts DROP COLUMN IF EXISTS search_vector');
            await ctx.exec(
                `ALTER TABLE posts ADD COLUMN search_vector tsvector GENERATED ALWAYS AS (` +
                `to_tsvector('${config}', coalesce(post_title, '') || ' ' || coalesce(post_content, '') || ' ' || coalesce(post_excerpt, ''))` +
                `) STORED`
            );
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_posts_search_vector ON posts USING GIN (search_vector)');
            log.info(`   ✓ [migration 0021] Postgres search rebuilt with the '${config}' text search configuration`);
        }
    },
    {
        // Postgres: TEXT date columns that default to CURRENT_TIMESTAMP stored Postgres's own text form,
        // `2026-10-21 11:19:18.683525+00` (the installer's sample content, menu items…), next to the
        // `YYYY-MM-DD HH:MM:SS` UTC every other row and engine has. New tables get the UTC default from the
        // driver (drivers/postgres.ts PG_TEXT_NOW); this moves the existing defaults and rewrites the
        // rows already written in the other form to the same UTC value.
        id: '0022_pg_text_timestamp_format',
        up: async (ctx: MigrationCtx) => {
            if (!ctx.isPostgres) return;
            const { PG_TEXT_NOW } = require('../drivers/postgres');
            const cols = (await ctx.all(
                `SELECT table_name AS t, column_name AS c FROM information_schema.columns ` +
                `WHERE table_schema = current_schema() AND data_type IN ('text', 'character varying') ` +
                `AND column_default ILIKE '%current_timestamp%'`
            )) || [];
            const ident = /^[a-z_][a-z0-9_]*$/;
            let fixed = 0;
            for (const { t, c } of cols) {
                if (!ident.test(String(t)) || !ident.test(String(c))) continue;
                await ctx.exec(`ALTER TABLE "${t}" ALTER COLUMN "${c}" SET DEFAULT ${PG_TEXT_NOW}`);
                // No question mark in this SQL: the drivers turn every `?` into a placeholder.
                const r = await ctx.run(
                    `UPDATE "${t}" SET "${c}" = to_char(("${c}")::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') ` +
                    `WHERE "${c}" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+){0,1}[+-][0-9]{2}(:{0,1}[0-9]{2}){0,1}$'`
                );
                fixed += (r && r.changes) || 0;
            }
            if (cols.length) log.info(`   ✓ [migration 0022] ${cols.length} Postgres date column default(s) set to UTC 'YYYY-MM-DD HH:MM:SS'; ${fixed} row value(s) rewritten`);
        }
    },
    {
        // A term's slug is unique site-wide by the application's rule (models/Term.generateUniqueSlug);
        // the database now holds it too, so two requests creating the same tag at once leave ONE tag on
        // every engine (QA S3-12: Postgres and MySQL kept all of them). MySQL gets it as a generated key
        // column (core/mysql-unique-keys). Duplicates already stored are listed and the index waits.
        id: '0023_terms_unique_slug',
        up: async (ctx: MigrationCtx) => {
            const ui = require('./unique-integrity');
            return deferUntilEnforced('0023', ['terms.slug'], await ui.ensureUniqueIndexes(ctx, ui.engineOf(ctx.driverName)));
        }
    },
    {
        // 0001, 0020 and 0023 used to be RECORDED even when duplicates kept their unique index from being
        // built, so an install that hit that case never tried again. This one checks every rule and stays
        // pending (deferred, retried at each boot) until all of them are enforced.
        id: '0024_unique_rules_recheck',
        up: async (ctx: MigrationCtx) => {
            const ui = require('./unique-integrity');
            return deferUntilEnforced('0024', ui.RULE_IDS, await ui.ensureUniqueIndexes(ctx, ui.engineOf(ctx.driverName)));
        }
    },
    {
        // Tamper evidence for the audit log (core/audit-chain): each row, once sealed, carries its place in
        // the chain (chain_seq), the hash of the row before it (prev_hash) and its own hash (row_hash).
        // Rows written before this migration are sealed by the first seal pass, in id order. chain_seq is
        // UNIQUE so two nodes sealing at once cannot give two rows the same place.
        id: '0025_audit_log_hash_chain',
        up: async (ctx: MigrationCtx) => {
            const isMysql = ctx.driverName === 'mysql' || ctx.driverName === 'mariadb';
            const HASH = isMysql ? 'VARCHAR(64)' : 'TEXT';
            const has = async (column: string): Promise<boolean> => {
                try {
                    if (ctx.isPostgres) {
                        return !!(await ctx.get(`SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'audit_log' AND column_name = ? LIMIT 1`, [column]));
                    }
                    if (isMysql) {
                        return !!(await ctx.get(`SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'audit_log' AND column_name = ? LIMIT 1`, [column]));
                    }
                    const rows = (await ctx.all('PRAGMA table_info(audit_log)')) || [];
                    return rows.some((r: any) => r && r.name === column);
                } catch {
                    return false;
                }
            };
            for (const [column, type] of [['chain_seq', 'BIGINT'], ['prev_hash', HASH], ['row_hash', HASH]]) {
                if (await has(column)) continue;
                try {
                    await ctx.exec(`ALTER TABLE audit_log ADD COLUMN ${column} ${type}`);
                } catch (e: any) {
                    if (!/duplicate column|already exists/i.test(String((e && e.message) || ''))) throw e;
                }
            }
            await ctx.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_log_chain_seq ON audit_log (chain_seq)');
        }
    },
    {
        // AN ACCOUNT MAY HAVE NO EMAIL. An administrator creates accounts without a professional mailbox, and
        // their personal address lives in meta (personal_email), never in users.user_email — which is then ''.
        // The email rule held '' like any address, so a second such account was refused. The rule now leaves
        // '' out, as the slug rules do: SQLite/Postgres rebuild idx_users_email as a partial index, MySQL
        // rebuilds its generated key column so '' maps to NULL (NULLs never collide).
        id: '0026_users_email_optional',
        up: async (ctx: MigrationCtx) => {
            const ui = require('./unique-integrity');
            const engine = ui.engineOf(ctx.driverName);
            if (engine === 'mysql') {
                const col = await ctx.get(
                    "SELECT generation_expression AS g FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'user_email_key' LIMIT 1"
                );
                const expr = String((col && (col.g ?? col.GENERATION_EXPRESSION)) || '');
                if (col && !/\bif\s*\(/i.test(expr)) {
                    const idx = await ctx.get(
                        "SELECT 1 AS ok FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'users' AND index_name = 'uq_users_email' LIMIT 1"
                    );
                    if (idx) await ctx.exec('ALTER TABLE users DROP INDEX uq_users_email');
                    await ctx.exec('ALTER TABLE users DROP COLUMN user_email_key');
                }
            } else {
                await ctx.exec('DROP INDEX IF EXISTS idx_users_email');
            }
            return deferUntilEnforced('0026', ['users.email'], await ui.ensureUniqueIndexes(ctx, engine));
        }
    },
    {
        // Redirects and missing pages (core/redirects). Both are looked up by the sha256 of the lower-cased
        // path, which fits a unique index on every engine whatever the path's length. An automatic rule
        // names its entry (post_id) and has no stored target. Times are epoch SECONDS, as in 0002 and 0016.
        id: '0027_create_redirects',
        up: async (ctx: MigrationCtx) => {
            const INT_PK = ctx.isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS redirects (` +
                `id ${INT_PK}, ` +
                `source_path TEXT NOT NULL, ` +
                `source_hash TEXT NOT NULL UNIQUE, ` +
                `match_kind TEXT NOT NULL DEFAULT 'exact', ` +
                `target TEXT NOT NULL DEFAULT '', ` +
                `status INTEGER NOT NULL DEFAULT 301, ` +
                `origin TEXT NOT NULL DEFAULT 'manual', ` +
                `post_id INTEGER, ` +
                `enabled INTEGER NOT NULL DEFAULT 1, ` +
                `created_at INTEGER NOT NULL DEFAULT 0, ` +
                `updated_at INTEGER NOT NULL DEFAULT 0)`
            );
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_redirects_post ON redirects (post_id)');
            await ctx.exec(
                `CREATE TABLE IF NOT EXISTS missing_pages (` +
                `path_hash TEXT PRIMARY KEY, ` +
                `path TEXT NOT NULL, ` +
                `hits INTEGER NOT NULL DEFAULT 1, ` +
                `first_seen INTEGER NOT NULL DEFAULT 0, ` +
                `last_seen INTEGER NOT NULL DEFAULT 0)`
            );
            await ctx.exec('CREATE INDEX IF NOT EXISTS idx_missing_pages_hits ON missing_pages (hits, last_seen)');
        }
    }
];

/**
 * The text search configuration Postgres search uses (migration 0021): `wordjs_search` in this schema —
 * `simple` plus the `unaccent` dictionary when the extension can be had — or the built-in `simple`.
 */
async function ensurePgSearchConfig(ctx: MigrationCtx): Promise<string> {
    let unaccentSchema: string | null = null;
    try {
        // In `public`, never in the schema of the pool running this (a site of a network): deleting that
        // site drops its schema with CASCADE, which would take the extension — and every other site's
        // search configuration built on it — along.
        await ctx.exec('CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public');
    } catch (e: any) {
        log.warn(`   ⚠️  [migration 0021] the unaccent extension could not be enabled (${e && e.message}); search will not fold accents`);
    }
    try {
        const ext = await ctx.get(
            `SELECT n.nspname AS s FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'unaccent'`
        );
        if (ext && /^[a-z_][a-z0-9_]*$/.test(String(ext.s))) unaccentSchema = String(ext.s);
    } catch { /* no catalog access: no unaccent */ }
    try {
        const existing = await ctx.get(
            `SELECT 1 AS ok FROM pg_ts_config WHERE cfgname = 'wordjs_search' AND cfgnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())`
        );
        if (!existing) await ctx.exec('CREATE TEXT SEARCH CONFIGURATION wordjs_search (COPY = pg_catalog.simple)');
        if (unaccentSchema) {
            await ctx.exec(
                `ALTER TEXT SEARCH CONFIGURATION wordjs_search ALTER MAPPING FOR asciiword, asciihword, hword_asciipart, word, hword, hword_part ` +
                `WITH "${unaccentSchema}".unaccent, pg_catalog.simple`
            );
        }
        return 'wordjs_search';
    } catch (e: any) {
        log.warn(`   ⚠️  [migration 0021] could not create the wordjs_search configuration (${e && e.message}); using 'simple'`);
        return 'simple';
    }
}

/**
 * Migrations that build a structure of ONE engine (search index, unique indexes). An engine switch
 * (core/db-admin/migration) copies the source's `schema_migrations` rows, which only say they ran on the
 * SOURCE engine, so it clears these ids on the target and runs them again with the target's driver.
 */
const ENGINE_SPECIFIC_MIGRATIONS = [
    '0001_unique_constraints_users_posts',
    '0008_posts_fts5',
    '0010_posts_fts_pg_mysql',
    '0020_mysql_unique_email_slug',
    '0021_pg_search_unaccent_simple',
    '0022_pg_text_timestamp_format',
    '0023_terms_unique_slug',
    '0024_unique_rules_recheck',
];

async function runSchemaMigrations(db: any, isAsync: boolean, driverName: string, migrations: Migration[] = MIGRATIONS): Promise<void> {
    const isPostgres = driverName === 'postgres';
    // The async drivers return promises; the legacy sync driver returns values that `await` resolves
    // through — so a single awaited path works for both.
    const exec = async (sql: string) => (isAsync ? db.exec(sql) : db.exec(sql));
    const run = async (sql: string, params: any[] = []) => (isAsync ? db.run(sql, params) : db.run(sql, params));
    const get = async (sql: string, params: any[] = []) => (isAsync ? db.get(sql, params) : db.get(sql, params));
    const all = async (sql: string, params: any[] = []) => (isAsync ? db.all(sql, params) : db.all(sql, params));

    await exec(
        `CREATE TABLE IF NOT EXISTS schema_migrations (` +
        `id TEXT PRIMARY KEY, ` +
        `applied_at ${isPostgres ? 'TIMESTAMP' : 'DATETIME'} DEFAULT CURRENT_TIMESTAMP)`
    );

    const appliedRows = (await all('SELECT id FROM schema_migrations')) || [];
    const applied = new Set(appliedRows.map((r: any) => r.id));
    const pending = migrations.filter((m) => !applied.has(m.id));

    if (pending.length === 0) return;

    log.info(`🧬 Schema migrations: applying ${pending.length} pending...`);
    const ctx: MigrationCtx = { exec, run, get, all, isPostgres, driverName };
    for (const m of pending) {
        let result: MigrationResult;
        try {
            result = await m.up(ctx);
        } catch (e: any) {
            // Fail closed: do NOT continue on a half-migrated schema.
            log.error({ id: m.id, err: e }, `   ✗ schema migration ${m.id} FAILED`);
            throw e;
        }
        if (result && typeof result === 'object' && result.deferred) {
            // Not recorded: the next boot tries again. Later migrations do not depend on a unique index.
            log.warn({ id: m.id }, `   ⏸ schema migration ${m.id} deferred: ${result.deferred}`);
            continue;
        }
        try {
            // Idempotent recording: under the multi-node boot lock only one node applies migrations,
            // but make the INSERT conflict-safe too so a duplicate id can never crash a boot.
            await run(
                isPostgres
                    ? 'INSERT INTO schema_migrations (id) VALUES (?) ON CONFLICT (id) DO NOTHING'
                    : 'INSERT OR IGNORE INTO schema_migrations (id) VALUES (?)',
                [m.id]
            );
            log.info({ id: m.id }, `   ✓ applied schema migration ${m.id}`);
        } catch (e: any) {
            log.error({ id: m.id, err: e }, `   ✗ schema migration ${m.id} could not be recorded`);
            throw e;
        }
    }
}

// MIGRATIONS is exported so a suite can drive a SINGLE migration against a throwaway database (and so
// the runner contract test can keep using its own synthetic list). Never mutate it.
module.exports = { runSchemaMigrations, MIGRATIONS, ENGINE_SPECIFIC_MIGRATIONS };
