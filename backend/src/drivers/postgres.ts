/**
 * WordJS - PostgreSQL Driver
 * Implements DatabaseDriverInterface using 'pg'
 */

const DatabaseDriverInterface = require('./interface');
const { Pool, escapeIdentifier, escapeLiteral } = require('pg');
const config = require('../config/app');
const { dbTlsOptions, isCertificateError, DB_TLS_VERIFY_HINT, DB_TLS_UNVERIFIED_WARNING } = require('./db-tls');
const log = require('../core/module-logger').moduleLogger('drivers/postgres');

/**
 * ── SQLite/generic DDL → Postgres translation ──────────────────────────────────────────────────
 * WordJS models, the core schema and plugins all speak ONE dialect: SQLite. Reads and writes only
 * need `?`→`$n` (see normalizeSql). DDL, however, is not all valid Postgres: SQLite's
 * `INTEGER PRIMARY KEY AUTOINCREMENT`, plus `DATETIME`/`BLOB`, are foreign to Postgres.
 *
 * Historically exec() ran DDL RAW, with two consequences:
 *   • the cross-driver migration (core/db-admin/migration.js) recreated a SQLite plugin table on a
 *     Postgres target from a normalized COLUMN LIST — data-complete, but WITHOUT its PRIMARY KEY /
 *     autoincrement (SERIAL), so the table lacked its PK until the plugin re-ran its own schema; and
 *   • initializeSchema() emits DDL in the SOURCE driver's dialect during a migration (its driverName
 *     is still the source), so a SQLite→Postgres migration sent `INTEGER PRIMARY KEY AUTOINCREMENT`
 *     core DDL to Postgres untranslated.
 *
 * This translation layer (mirroring drivers/mysql.ts) rewrites, at the driver boundary, the handful
 * of constructs that differ, so exec() can run the RAW SQLite CREATE with full PK/autoincrement
 * fidelity:
 *   - `INTEGER PRIMARY KEY AUTOINCREMENT`  → `SERIAL PRIMARY KEY`  (an int column backed by a sequence)
 *   - `DATETIME`                           → `TIMESTAMP`
 *   - `BLOB`                               → `BYTEA`
 *
 * Placeholders and quoting are already Postgres-compatible (WordJS single-quotes literals and
 * double-quotes identifiers), and Postgres natively supports `CREATE [UNIQUE] INDEX IF NOT EXISTS`,
 * functional (`LOWER(x)`) and partial (`WHERE …`) indexes — so only `CREATE TABLE` and the columns an
 * `ALTER TABLE … ADD` adds are rewritten;
 * every other statement passes through unchanged.
 */

// Strip `-- line` and `/* block */` comments (string-literal aware) so a comma inside a comment can't
// break the top-level column split. Mirrors the mysql driver.
function stripSqlComments(sql: string): string {
    let out = '', i = 0; const n = sql.length;
    while (i < n) {
        const c = sql[i];
        if (c === "'") {                                   // copy a string literal verbatim ('' = escape)
            out += c; i++;
            while (i < n) { out += sql[i]; if (sql[i] === "'") { if (sql[i + 1] === "'") { out += sql[i + 1]; i += 2; continue; } i++; break; } i++; }
            continue;
        }
        if (c === '-' && sql[i + 1] === '-') { while (i < n && sql[i] !== '\n' && sql[i] !== '\r') i++; continue; } // Postgres ends `--` at \n OR \r
        // Postgres block comments NEST (`/* a /* b */ c */` is ONE comment): count the depth instead of
        // closing at the first `*/`, which would hand ` c */` back as code.
        if (c === '/' && sql[i + 1] === '*') {
            let depth = 1; i += 2;
            while (i < n && depth > 0) {
                if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; continue; }
                if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; continue; }
                i++;
            }
            continue;
        }
        out += c; i++;
    }
    return out;
}

// Split a CREATE TABLE column list on top-level commas only (so `PRIMARY KEY (a, b)` stays intact).
function splitTopLevel(body: string): string[] {
    const parts: string[] = [];
    let depth = 0, cur = '';
    for (const ch of body) {
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; }
        else cur += ch;
    }
    if (cur.trim()) parts.push(cur);
    return parts;
}

/** The current UTC time as SQLite's CURRENT_TIMESTAMP writes it, for a TEXT column's DEFAULT. */
const PG_TEXT_NOW = `(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))`;

function translateColumnDef(def: string): string {
    // Table-level constraints (composite PK, UNIQUE(...), etc.) pass through unchanged.
    if (/^\s*(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CONSTRAINT|CHECK|KEY|INDEX)\b/i.test(def)) return def;

    let d = def;
    // Auto-increment primary key: SQLite's `INTEGER PRIMARY KEY AUTOINCREMENT` → a real Postgres SERIAL
    // (int column + backing sequence). Do the full-phrase rewrite first, then strip any stray
    // AUTOINCREMENT keyword Postgres would reject.
    d = d.replace(/\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/i, 'SERIAL PRIMARY KEY');
    d = d.replace(/\s*\bAUTOINCREMENT\b/gi, '');
    // A TEXT date column defaulting to CURRENT_TIMESTAMP (posts.post_date, users.user_registered, …):
    // Postgres casts the timestamptz to text in its own format, `2026-10-21 11:19:18.683525+00`, so rows
    // that took the default answered the API in another format than every other row and every other
    // engine (`YYYY-MM-DD HH:MM:SS`, UTC — what SQLite's CURRENT_TIMESTAMP gives).
    if (/^\s*\S+\s+(TEXT|VARCHAR(\s*\(\s*\d+\s*\))?)\b/i.test(d)) {
        d = d.replace(/\bDEFAULT\s+CURRENT_TIMESTAMP\b/i, `DEFAULT ${PG_TEXT_NOW}`);
    }
    // Type keywords Postgres doesn't have — in the definition AFTER the column's name, so a column that
    // is itself called `blob` or `datetime` keeps its name.
    const named = /^(\s*(?:"[^"]*"|`[^`]*`|\S+))([\s\S]*)$/.exec(d);
    const head = named ? named[1] : '';
    // Outside string literals only: `DEFAULT 'DATETIME'` is a value, not a type.
    const rest = outsideLiterals(named ? named[2] : d, (code) => code.replace(/\bDATETIME\b/gi, 'TIMESTAMP').replace(/\bBLOB\b/gi, 'BYTEA'));
    return head + rest;
}

/** Apply `fn` to the parts of `sql` that are not inside a single-quoted literal (`''` is an escaped quote). */
function outsideLiterals(sql: string, fn: (code: string) => string): string {
    let out = '', code = '', i = 0;
    while (i < sql.length) {
        if (sql[i] !== "'") { code += sql[i++]; continue; }
        out += fn(code); code = '';
        let lit = sql[i++];
        while (i < sql.length) {
            lit += sql[i];
            if (sql[i] === "'") { if (sql[i + 1] === "'") { lit += sql[i + 1]; i += 2; continue; } i++; break; }
            i++;
        }
        out += lit;
    }
    return out + fn(code);
}

function translateCreateTable(sql: string): string {
    sql = stripSqlComments(sql);
    // Match a quoted/bracketed name (any chars, so a hyphenated `"wjp-orders"` isn't truncated) OR a
    // bare identifier; everything inside the outer parens is the column list. If it doesn't match this
    // shape, leave it alone.
    const m = sql.match(/^(\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]*"|`[^`]*`|\[[^\]]*\]|[A-Za-z0-9_]+)\s*)\(([\s\S]*)\)(\s*)$/i);
    if (!m) return sql;
    const cols = splitTopLevel(m[2]).map((c) => c.trim()).filter(Boolean).map(translateColumnDef);
    return `${m[1]}(\n  ${cols.join(',\n  ')}\n)${m[3] || ''}`;
}

/**
 * `ALTER TABLE t ADD [COLUMN] [IF NOT EXISTS] <column definition>` (one or several, comma-separated): the
 * same column-type translation as a CREATE TABLE column. A plugin that adds a `DATETIME` or `BLOB` column
 * to a table it already has used to fail here (`type "datetime" does not exist`), while the same column in
 * its CREATE TABLE worked. Any other ALTER is left as written.
 */
function translateAlterAddColumn(sql: string): string {
    const clean = stripSqlComments(sql);
    const m = clean.match(/^(\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"[^"]*"|`[^`]*`|[A-Za-z0-9_.]+)\s+)([\s\S]*?)(\s*;?\s*)$/i);
    if (!m) return sql;
    const clauses = splitTopLevel(m[2]);
    const out: string[] = [];
    for (const clause of clauses) {
        const add = /^(\s*ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?)([\s\S]+)$/i.exec(clause);
        // A table constraint or index (`ADD CONSTRAINT …`, `ADD PRIMARY KEY …`) is not a column: unchanged.
        // With an explicit COLUMN keyword the clause is a column whatever its name.
        const notColumn = !/\bCOLUMN\b/i.test(add ? add[1] : '')
            && /^\s*(?:FULLTEXT|SPATIAL|INDEX|KEY|UNIQUE|PRIMARY|CONSTRAINT|FOREIGN|CHECK)\b/i.test(add ? add[2] : '');
        if (!add || notColumn) { out.push(clause); continue; }
        out.push(add[1] + translateColumnDef(add[2]));
    }
    return m[1] + out.join(',') + m[3];
}

/** Rewrite one SQLite-dialect statement to Postgres: CREATE TABLE, and the columns an ALTER TABLE adds.
 *  Everything else is already Postgres-compatible and passes through untouched. */
function translateSql(sql: string): string {
    if (typeof sql !== 'string') return sql;
    if (/^\s*CREATE\s+TABLE\b/i.test(sql)) return translateCreateTable(sql);
    if (/^\s*ALTER\s+TABLE\b/i.test(sql) && /\bADD\b/i.test(sql)) return translateAlterAddColumn(sql);
    return sql;
}

/**
 * Derive lastID from an INSERT ... RETURNING * result set, but ONLY from a genuine `id`/`ID` column.
 * Tables without an `id` column (post_meta=meta_id, options=option_id, term_relationships=composite PK)
 * must NOT report their first arbitrary column (e.g. meta_id/option_id/object_id) as `lastID` — callers
 * that treat lastID as a logical posts/users id would otherwise get a wrong value. Mirrors
 * better-sqlite3's lastInsertRowid, which is only meaningful for rowid (id-bearing) inserts; returns 0
 * for composite/no-id inserts so callers must use `changes`/explicit RETURNING instead.
 */
/**
 * Give back a client that ran under a plugin role. RESET ROLE first; if that fails the session may still be
 * the plugin's role (or in an aborted state), so the client is DESTROYED (release(err)) rather than returned to
 * the pool, where the next caller would run with that role's — or worse, a stale — identity.
 */
async function releaseAfterRole(client: any): Promise<void> {
    let failure: Error | undefined;
    try { await client.query('RESET ROLE'); } catch (e: any) { failure = e instanceof Error ? e : new Error(String(e)); }
    client.release(failure);
}

function extractLastId(rows: any[]): any {
    if (rows && rows.length > 0) {
        const firstRow = rows[0];
        if (firstRow.id !== undefined && firstRow.id !== null) return firstRow.id;
        if (firstRow.ID !== undefined && firstRow.ID !== null) return firstRow.ID;
        // Single-column explicit RETURNING (e.g. `RETURNING comment_id` / `term_id`): that one column IS
        // the new key — use it. Restricted to EXACTLY one returned column so a multi-column `RETURNING *`
        // never fabricates lastID from an arbitrary first column (the original mis-attribution finding).
        const keys = Object.keys(firstRow);
        if (keys.length === 1 && firstRow[keys[0]] !== undefined && firstRow[keys[0]] !== null) return firstRow[keys[0]];
    }
    return 0;
}

// Role/table/sequence names for the per-plugin isolation DDL are always slug-derived ([a-z0-9_]) or read
// back from pg_catalog, but they're interpolated into `SET ROLE "…"` / GRANT statements (identifiers can't
// be parameterized). Validate AND RETURN the value from the regex match — so the string used downstream
// originates from the anchored allowlist regex (a barrier the SAST recognizes), never the tainted input.
function safeIdent(name: string): string {
    const m = /^[a-z_][a-z0-9_]*$/.exec(String(name));
    if (!m || String(name).length > 63) {
        throw new Error(`unsafe SQL identifier for plugin role isolation: ${JSON.stringify(name)}`);
    }
    return m[0];
}

/** A LIKE pattern for "starts with prefix": `_` and `%` are wildcards in LIKE, so the literal ones are escaped. */
function likePrefix(prefix: string): string {
    return String(prefix).replace(/[\\%_]/g, (m) => '\\' + m) + '%';
}

// SQLSTATEs / socket codes meaning "the server or the network closed this connection" — a database
// restart or failover (57P01-57P03), pgbouncer or a firewall recycling idle connections (08xxx,
// ECONNRESET), `pg_terminate_backend`, an `idle_session_timeout`.
const CONNECTION_LOST_CODES = new Set(['57P01', '57P02', '57P03', '08000', '08003', '08006', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT']);
function isConnectionLost(err: any): boolean {
    if (!err) return false;
    if (CONNECTION_LOST_CODES.has(String(err.code || ''))) return true;
    return /Connection terminated|Client has encountered a connection error|not queryable/i.test(String(err.message || ''));
}

/**
 * A pooled connection the server closes while it sits IDLE in the pool makes `pg` emit 'error' on the
 * pool, and a CHECKED-OUT connection with no query in flight emits it on the client. Node turns an
 * 'error' event nobody listens to into an uncaught exception — one database restart, failover or
 * pgbouncer recycle used to kill the whole WordJS process. pg-pool already drops the broken client;
 * here we only have to listen: the pool opens a fresh connection on the next query.
 */
function attachPoolErrorHandlers(pool: any) {
    pool.on('error', (err: any) => {
        log.warn({ code: err && err.code, message: err && err.message }, 'Postgres: the database closed an idle pooled connection; it was discarded and the pool reconnects on demand');
    });
    pool.on('connect', (client: any) => {
        client.on('error', (err: any) => {
            log.debug({ code: err && err.code }, 'Postgres: a pooled connection was closed by the database');
        });
    });
}

const { isExpectedDdlConflict, isUniqueViolation } = require('./ddl-conflict');

class PostgresDriver extends DatabaseDriverInterface {
    pool: any;
    config: any;

    constructor() {
        super();
        this.pool = null;
        this.config = null; // Dynamic config override
    }

    /**
     * Initialize with optional config (for migrations)
     */
    async init(options: any = {}) {
        if (options.dbConfig) {
            this.config = options.dbConfig;
        }
    }

    async connect() {
        const dbConfig = this.config || config.db;
        log.info(`🔌 Postgres: Connecting to ${dbConfig.host}:${dbConfig.port || 5432}/${dbConfig.name}...`);

        try {
            const num = (v: any, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d);
            const ssl = dbTlsOptions(dbConfig);
            if (ssl && !ssl.rejectUnauthorized) log.warn(DB_TLS_UNVERIFIED_WARNING);
            // MULTISITE (documentation/multisite-design.md, "Postgres: a schema per site"): the pool of a
            // site other than the main one, and the network store's, is pinned to its own schema with the
            // `search_path` STARTUP PARAMETER, so every connection the pool ever opens resolves the core's
            // unqualified table names (`posts`, `options`, a plugin's `wjp_<slug>_*`) in that schema and
            // nowhere else. A startup parameter cannot be lost by a pooled connection the way a `SET` issued
            // after checkout can. The main site's pool sets nothing: its schema stays the server default.
            const schema = dbConfig.schema ? safeIdent(String(dbConfig.schema)) : null;
            this.pool = new Pool({
                host: dbConfig.host,
                port: dbConfig.port || 5432,
                user: dbConfig.user,
                password: dbConfig.password,
                database: dbConfig.name,
                ssl: ssl || false,
                // Force UTF-8 encoding to prevent errors on Windows servers with WIN1252 defaults
                connectionString: undefined, // ensure pool uses individual params
                client_encoding: 'UTF8',
                ...(schema ? { options: `-c search_path=${schema}` } : {}),
                // Pool sizing + resilience — safe defaults (override per-field via the db config block).
                max: num(dbConfig.poolMax, 10) > 0 ? num(dbConfig.poolMax, 10) : 10,
                idleTimeoutMillis: num(dbConfig.poolIdleMs, 30000),          // reclaim idle clients
                connectionTimeoutMillis: num(dbConfig.poolConnectTimeoutMs, 10000), // fail fast on an unreachable DB instead of hanging forever
                // Evict a connection left IDLE inside a transaction (a leaked/hung txn that would pin a pool
                // slot) — NOT an actively-running long query, so this doesn't break legit long migrations/imports.
                idle_in_transaction_session_timeout: num(dbConfig.idleInTxnTimeoutMs, 30000),
                // statement_timeout is OFF by default on purpose: a blanket per-statement cap would kill legit
                // long operations (engine-switch migration, large WXR import, backup). Opt-in via db.statementTimeoutMs.
                ...(num(dbConfig.statementTimeoutMs, 0) > 0 ? { statement_timeout: num(dbConfig.statementTimeoutMs, 0) } : {})
            });

            attachPoolErrorHandlers(this.pool);

            // Verify connection
            const client = await this.pool.connect();
            const res = await client.query('SELECT NOW()');
            client.release();

            if (schema) {
                // The schema must already exist (created by config/database before the site's pool opens):
                // Postgres silently ignores a search_path entry that names no schema, and every unqualified
                // CREATE TABLE would then land in no schema at all and fail — or, with `public` appended by a
                // server default, in the MAIN site's. Refuse the pool instead of guessing.
                const cur = await this.pool.query('SELECT current_schema() AS s');
                if (!cur.rows[0] || cur.rows[0].s !== schema) {
                    throw new Error(`Postgres: the schema "${schema}" does not exist (or is not usable by this user).`);
                }
            }
            log.info({ serverTime: res.rows[0].now, schema: schema || undefined }, '✅ Postgres: Connected successfully');

        } catch (err) {
            log.error({ err }, '❌ Postgres: Connection failed');
            if (isCertificateError(err)) log.error(DB_TLS_VERIFY_HINT);
            throw err;
        }
    }

    /**
     * A read (get/all) that lost its connection — the database restarted, failed over, or a proxy closed
     * the connection between pool checkout and the query — is retried ONCE on a fresh connection: a
     * SELECT has no side effect to repeat. Writes are never retried here (the caller cannot know
     * whether the server applied them).
     */
    async readQuery(sql: string, params: any[]) {
        try {
            return await this.pool.query(sql, params);
        } catch (err) {
            if (!isConnectionLost(err) || !/^\s*(SELECT|WITH)\b/i.test(sql)) throw err;
            log.warn({ code: (err as any).code }, 'Postgres: connection lost during a read; retrying once on a fresh connection');
            return await this.pool.query(sql, params);
        }
    }

    /**
     * Normalize SQL queries from SQLite style (?) to Postgres style ($1, $2)
     */
    normalizeSql(sql: string) {
        let i = 1;
        // Replace ? with $1, $2, etc.
        return sql.replace(/\?/g, () => `$${i++}`);
    }

    async get(sql: string, params: any[] = []) {
        try {
            // Normalize SQL from SQLite style (?) to Postgres style ($1, $2)
            // This allows plugins to always write SQLite-style SQL
            const normalizedSql = this.normalizeSql(sql);
            const res = await this.readQuery(normalizedSql, params);
            return res.rows[0];
        } catch (err) {
            log.error({ err, sql }, '❌ Postgres Query Error (get)');
            throw err;
        }
    }

    /**
     * get() under a server-side statement timeout (`SET LOCAL statement_timeout`, scoped to one
     * transaction so the pooled connection keeps its own setting). Used by the readiness probe. A
     * connection whose query failed is discarded rather than returned to the pool mid-transaction.
     */
    async getWithTimeout(sql: string, params: any[] = [], timeoutMs: number = 3000) {
        const ms = Math.max(1, Math.floor(Number(timeoutMs) || 3000));
        const client = await this.pool.connect();
        let failed = false;
        try {
            await client.query(`BEGIN; SET LOCAL statement_timeout = ${ms}`);
            const res = await client.query(this.normalizeSql(sql), params);
            await client.query('COMMIT');
            return res.rows[0];
        } catch (err) {
            failed = true;
            log.warn({ err }, 'Postgres: timed query failed');
            throw err;
        } finally {
            client.release(failed ? true : undefined);
        }
    }

    async all(sql: string, params: any[] = []) {
        try {
            // Normalize SQL from SQLite style (?) to Postgres style ($1, $2)
            const normalizedSql = this.normalizeSql(sql);
            const res = await this.readQuery(normalizedSql, params);
            return res.rows;
        } catch (err) {
            log.error({ err, sql }, '❌ Postgres Query Error (all)');
            throw err;
        }
    }

    async run(sql: string, params: any[] = []) {
        try {
            // Normalize SQL from SQLite style (?) to Postgres style ($1, $2). A SQLite-dialect CREATE TABLE
            // sent through run() (a plugin's `db.run('CREATE TABLE …')`) is translated exactly as exec()
            // translates it — the MySQL driver already did; here it failed on AUTOINCREMENT.
            let normalizedSql = this.normalizeSql(translateSql(sql));

            // AUTO-INJECT 'RETURNING *' for INSERTs if missing so we can surface the generated id for
            // SQLite-style models. We keep RETURNING * (not RETURNING id) because not every table has
            // an `id` column (post_meta=meta_id, options=option_id, term_relationships=composite PK),
            // and RETURNING id would raise "column id does not exist" on those.
            if (/^\s*INSERT\s+/i.test(normalizedSql) && !/RETURNING\s+/i.test(normalizedSql)) {
                normalizedSql += ' RETURNING *';
            }

            const res = await this.pool.query(normalizedSql, params);

            return {
                // lastID is meaningful ONLY for inserts into an `id`/serial table (mirrors
                // better-sqlite3's lastInsertRowid semantics). Do NOT fabricate it from an arbitrary
                // first column — that mis-reported option_id/meta_id/object_id as a logical id for
                // composite/no-id tables. Leave it 0 when there is no real id column.
                lastID: extractLastId(res.rows),
                changes: res.rowCount
            };
        } catch (err: any) {
            if (isExpectedDdlConflict(err, sql)) log.debug({ code: err.code, sql }, 'Postgres: already in the schema (the caller decides)');
            else if (isUniqueViolation(err)) log.debug({ code: err.code, sql }, 'Postgres: a unique index refused a duplicate (the caller decides)');
            else log.error({ err, sql }, '❌ Postgres Query Error (run)');
            throw err;
        }
    }

    async exec(sql: string) {
        // Translate SQLite-dialect DDL (CREATE TABLE) to Postgres at the boundary — so a raw SQLite
        // CREATE from the cross-driver migration, or source-dialect DDL from initializeSchema(), runs
        // with full PK/autoincrement fidelity (INTEGER PRIMARY KEY AUTOINCREMENT → SERIAL PRIMARY KEY,
        // DATETIME → TIMESTAMP, BLOB → BYTEA). The columns an ALTER TABLE … ADD adds are translated the
        // same way; any other statement passes through unchanged.
        try {
            await this.pool.query(translateSql(sql));
        } catch (err: any) {
            if (isExpectedDdlConflict(err, sql)) log.debug({ code: err.code, sql }, 'Postgres: already in the schema (the caller decides)');
            else if (isUniqueViolation(err)) log.debug({ code: err.code, sql }, 'Postgres: a unique index refused a duplicate (the caller decides)');
            else log.error({ err, sql }, '❌ Postgres Exec Error');
            throw err;
        }
    }

    /**
     * Run a real, atomic transaction on a SINGLE pooled connection.
     *
     * The per-statement get/all/run/exec methods above each grab a DIFFERENT connection from the
     * pool, so issuing BEGIN/COMMIT as separate statements is NOT atomic (they can land on different
     * backends and interleave with other queries). This pins ONE client for the whole unit of work:
     * BEGIN → fn(tx) → COMMIT, with ROLLBACK on any throw, and the client always released.
     *
     * `tx` exposes get/all/run bound to that single client, using the SAME SQL normalization
     * (normalizeSql, RETURNING auto-injection, lastID/changes shape) as the top-level methods so
     * callers write identical SQLite-style SQL inside and outside a transaction.
     *
     * @param {(tx: {get,all,run,exec}) => Promise<any>} fn
     * @returns {Promise<any>} the value returned by fn
     */
    async transaction(fn: any) {
        // A deadlock victim (40P01) was rolled back whole by the server: run the unit of work again, as
        // the MySQL driver does for ER_LOCK_DEADLOCK, instead of failing the request.
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.transactionOnce(fn);
            } catch (err: any) {
                if (!(err && err.code === '40P01') || attempt >= 4) throw err;
                log.warn({ attempt }, 'Postgres: transaction chosen as a deadlock victim; running it again');
                await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 40 * attempt)));
            }
        }
    }

    async transactionOnce(fn: any) {
        const client = await this.pool.connect();

        const tx = {
            get: async (sql: string, params: any[] = []) => {
                const res = await client.query(this.normalizeSql(sql), params);
                return res.rows[0];
            },
            all: async (sql: string, params: any[] = []) => {
                const res = await client.query(this.normalizeSql(sql), params);
                return res.rows;
            },
            run: async (sql: string, params: any[] = []) => {
                let normalizedSql = this.normalizeSql(translateSql(sql));
                // Mirror run(): auto-inject RETURNING * for INSERTs lacking it, so lastID works.
                if (/^\s*INSERT\s+/i.test(normalizedSql) && !/RETURNING\s+/i.test(normalizedSql)) {
                    normalizedSql += ' RETURNING *';
                }
                const res = await client.query(normalizedSql, params);
                // Same id-only attribution as run() — never fabricate lastID from an arbitrary column.
                return { lastID: extractLastId(res.rows), changes: res.rowCount };
            },
            exec: async (sql: string) => {
                // Same DDL translation as the top-level exec(), on the pinned connection.
                await client.query(translateSql(sql));
            }
        };

        let broken = false;
        try {
            await client.query('BEGIN');
            const result = await fn(tx);
            await client.query('COMMIT');
            return result;
        } catch (err) {
            try {
                await client.query('ROLLBACK');
            } catch (rbErr: any) {
                // A connection the database closed cannot roll back (the server already did): discard it.
                broken = true;
                if (!isConnectionLost(rbErr)) log.error({ err: rbErr }, '❌ Postgres ROLLBACK failed');
            }
            throw err;
        } finally {
            client.release(broken ? true : undefined);
        }
    }

    // ─── Per-plugin role isolation (defense-in-depth BELOW the text-guard) ────────────────────────────
    // A plugin's queries run under its own low-privilege NOLOGIN role, GRANTed access ONLY to its own
    // wjp_<slug>_ tables — so the DATABASE denies any cross-plugin/core read even if the text-guard is
    // bypassed. Identifiers are always slug-derived ([a-z0-9_]) but we re-validate as defense in depth.
    /** SET ROLE + run one query on a PINNED client + RESET ROLE — the role's GRANTs enforce table access. */
    async runAsRole(role: string, method: 'all' | 'get' | 'run', sql: string, params: any[] = []) {
        const r = escapeIdentifier(safeIdent(role));
        const client = await this.pool.connect();
        try {
            await client.query(`SET ROLE ${r}`);
            let normalizedSql = this.normalizeSql(sql);
            if (method === 'run' && /^\s*INSERT\s+/i.test(normalizedSql) && !/RETURNING\s+/i.test(normalizedSql)) {
                normalizedSql += ' RETURNING *';
            }
            // EXTENDED protocol even without params: the simple protocol (pg's default for a query with no
            // values) runs several `;`-separated statements, extended runs exactly one.
            const res = await client.query({ text: normalizedSql, values: params, queryMode: 'extended' } as any);
            if (method === 'all') return res.rows;
            if (method === 'get') return res.rows[0];
            return { lastID: extractLastId(res.rows), changes: res.rowCount };
        } finally {
            await releaseAfterRole(client);
        }
    }
    /** Create the plugin's role (idempotent). Runs as the admin pool user (needs CREATEROLE). */
    async ensurePluginRole(role: string) {
        const rLit = escapeLiteral(safeIdent(role));   // string literal form for the pg_roles lookup
        const r = escapeIdentifier(safeIdent(role));   // quoted-identifier form for CREATE ROLE / GRANT
        await this.pool.query(`DO $do$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = ${rLit}) THEN CREATE ROLE ${r} NOLOGIN NOINHERIT; END IF; END $do$;`);
        // A fresh role can reach NOTHING until GRANTed; give it only USAGE on THIS pool's schema (tables are
        // granted per-prefix). On a network each site's pool is pinned to the site's schema, and each site's
        // worker of a plugin has its own role (`…__s<id>`), so a role never gets USAGE on another site's schema.
        await this.pool.query(`GRANT USAGE ON SCHEMA ${escapeIdentifier(await this.currentSchema())} TO ${r}`);
        // The pool user must be a MEMBER of the role to `SET ROLE` to it (unless it's a superuser). Granting
        // membership is harmless — the role holds strictly FEWER privileges than the admin pool user.
        await this.pool.query(`GRANT ${r} TO CURRENT_USER`);
    }
    /**
     * GRANT the role CRUD on every existing wjp_<prefix> table + USAGE on their serial sequences.
     * `owns(name)` says whether a table under the prefix really belongs to this plugin: one plugin's prefix
     * can be the start of another's (wjp_event_ ⊂ wjp_event_tickets_), and those tables are not its own.
     */
    async grantPluginPrefix(role: string, prefix: string, owns: (table: string) => boolean = () => true) {
        safeIdent(role);
        safeIdent(prefix); // a wjp_<slug>_ prefix is itself a valid identifier (trailing _ is fine) — validate it
        const tbls = await this.pool.query(`SELECT tablename FROM pg_tables WHERE schemaname=current_schema() AND tablename LIKE $1`, [likePrefix(prefix)]);
        for (const row of tbls.rows) {
            if (!owns(String(row.tablename))) continue;
            await this.grantPluginTable(role, String(row.tablename));
        }
    }
    /**
     * Let the role run its plugin's DDL itself (core/plugin-db-isolation runDdl): CREATE on the schema, and
     * OWNERSHIP of the plugin's existing tables and views (ALTER/DROP/CREATE INDEX need the owner). What the
     * role creates afterwards it owns from the start. The database then judges every DDL statement by the
     * role's own rights — a view or a CREATE TABLE … AS SELECT over a table the role cannot read fails.
     */
    async enablePluginDdl(role: string, prefix: string, owns: (table: string) => boolean = () => true) {
        const r = escapeIdentifier(safeIdent(role));
        safeIdent(prefix);
        await this.pool.query(`GRANT CREATE ON SCHEMA ${escapeIdentifier(await this.currentSchema())} TO ${r}`);
        const rels = await this.pool.query(
            `SELECT c.relname AS name, c.relkind AS kind FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                AND c.relname LIKE $1 AND pg_get_userbyid(c.relowner) <> $2`,
            [likePrefix(prefix), safeIdent(role)]);
        for (const row of rels.rows) {
            const name = String(row.name);
            if (!owns(name)) continue;
            const kw = row.kind === 'v' ? 'VIEW' : row.kind === 'm' ? 'MATERIALIZED VIEW' : row.kind === 'f' ? 'FOREIGN TABLE' : 'TABLE';
            await this.pool.query(`ALTER ${kw} ${escapeIdentifier(safeIdent(name))} OWNER TO ${r}`);
        }
    }
    /** Hand ONE table the plugin just created through the host (createTable) to its role. */
    async ownPluginTable(role: string, table: string) {
        await this.pool.query(`ALTER TABLE ${escapeIdentifier(safeIdent(table))} OWNER TO ${escapeIdentifier(safeIdent(role))}`);
    }
    /** Run one DDL statement AS the role (SET ROLE on a pinned client), translated like run() translates it. */
    async runDdlAsRole(role: string, sql: string, params: any[] = []) {
        const r = escapeIdentifier(safeIdent(role));
        const client = await this.pool.connect();
        try {
            await client.query(`SET ROLE ${r}`);
            const res = await client.query({ text: this.normalizeSql(translateSql(sql)), values: params, queryMode: 'extended' } as any);
            return { lastID: 0, changes: res.rowCount || 0 };
        } finally {
            await releaseAfterRole(client);
        }
    }
    /**
     * GRANT the role CRUD on ONE newly-created table (called right after createTable) AND USAGE on the
     * sequences that table owns. A SERIAL / BIGSERIAL / IDENTITY column draws its value from a sequence the
     * INSERT runs nextval() on, so without the sequence grant every INSERT of a table created after the
     * plugin was provisioned failed with "permission denied for sequence <table>_id_seq" — until a restart
     * re-ran grantPluginPrefix, which grants the prefix's sequences. The owned sequences are read from
     * pg_depend ('a' = serial, 'i' = identity), so a sequence named differently from <table>_<col>_seq counts.
     */
    async grantPluginTable(role: string, table: string) {
        const r = escapeIdentifier(safeIdent(role)); const tn = escapeIdentifier(safeIdent(table));
        await this.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tn} TO ${r}`);
        const seqs = await this.pool.query(
            `SELECT s.relname AS seq FROM pg_class s
               JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid
                               AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
               JOIN pg_class t ON t.oid = d.refobjid
               JOIN pg_namespace n ON n.oid = t.relnamespace
              WHERE s.relkind = 'S' AND t.relname = $1 AND n.nspname = current_schema()`,
            [safeIdent(table)]);
        for (const row of seqs.rows) {
            await this.pool.query(`GRANT USAGE, SELECT ON SEQUENCE ${escapeIdentifier(safeIdent(row.seq))} TO ${r}`);
        }
    }
    /** Drop the plugin's role on uninstall (best-effort; its tables are dropped separately). */
    async dropPluginRole(role: string) {
        const r = escapeIdentifier(safeIdent(role));
        // The role OWNS the plugin's tables (enablePluginDdl). Dropping the role must not take them with it —
        // whether they go is the uninstall's own choice, made before this — so hand them back first.
        try { await this.pool.query(`REASSIGN OWNED BY ${r} TO CURRENT_USER`); } catch { /* role may own nothing */ }
        try { await this.pool.query(`DROP OWNED BY ${r}`); } catch { /* role may own nothing */ }
        await this.pool.query(`DROP ROLE IF EXISTS ${r}`);
    }

    /** The schema this pool's unqualified names resolve in (`public` on the main site; a site's own schema). */
    async currentSchema(): Promise<string> {
        const res = await this.pool.query('SELECT current_schema() AS s');
        return safeIdent(String(res.rows[0] && res.rows[0].s));
    }

    async getTables() {
        try {
            const res = await this.pool.query(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()"
            );
            return res.rows.map((r: any) => r.table_name);
        } catch (err) {
            log.error({ err }, '❌ Postgres getTables Error');
            throw err;
        }
    }

    async getTableSchema(tableName: string) {
        try {
            const res = await this.pool.query(
                "SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position",
                [tableName]
            );

            // Map to generic format roughly compatible with createPluginTable
            const columns = res.rows.map((col: any) => {
                let type = col.data_type.toUpperCase();

                // Normalizations for Universal Compatibility
                if (type === 'CHARACTER VARYING') type = 'TEXT';
                if (type === 'BIGINT') type = 'BIGINT'; // epoch milliseconds (wordjs_locks, plugin timestamps) do not fit a 32-bit INTEGER
                else if (type.includes('INT')) type = 'INTEGER';
                if (type === 'BOOLEAN') type = 'INTEGER'; // WordJS usually uses 0/1 for bools in SQLite
                if (type.includes('TIMESTAMP')) type = 'DATETIME'; // Strip time zone info
                if (type.includes('JSON')) type = 'TEXT'; // SQLite stores JSON as TEXT
                if (type === 'USER-DEFINED') type = 'TEXT'; // Enums etc

                let def = `${col.column_name} ${type}`;

                if (col.is_nullable === 'NO') def += ' NOT NULL';
                if (col.column_default) {
                    // Clean default value (Postgres adds type casts like '::text')
                    let dflt = col.column_default.replace(/::[a-z0-9_ ]+/i, '');
                    // Clean 'now()' or similar functions if possible, but basic strip helps
                    if (dflt.includes('nextval')) {
                        // It's a sequence/serial. If it's a PK, we might want INT_PK?
                        // For now, let's just strip default for sequences to avoid restore errors
                        // provided the app logic handles ID gen or we enable AUTOINCREMENT logic.
                        // But createPluginTable uses INT_PK for autoincrement. 
                        // If we can't detect PK, skipping default is safer than syntax error.
                        dflt = null;
                    }
                    if (dflt) def += ` DEFAULT ${dflt}`;
                }

                // Note: PK detection needs another query or complex logic. 
                // For simplicity in this universal backup, data restoration is priority.
                // Assuming Schema is recreated by Plugin OR we rely on generic Create.

                return def;
            });

            return {
                sql: null, // Postgres doesn't give us easy SQL
                columns: columns
            };
        } catch (err) {
            log.error({ err }, '❌ Postgres getTableSchema Error');
            throw err;
        }
    }

    async close() {
        if (this.pool) {
            await this.pool.end();
            log.info('🔌 Postgres: Pool Closed.');
        }
    }
}

module.exports = new PostgresDriver();
// The class, for config/database to open one pool per site schema (multisite).
module.exports.PostgresDriver = PostgresDriver;
// Exported for unit tests of the dialect translation.
module.exports.translateSql = translateSql;
module.exports.translateCreateTable = translateCreateTable;
module.exports.stripSqlComments = stripSqlComments;
module.exports.isConnectionLost = isConnectionLost;
module.exports.PG_TEXT_NOW = PG_TEXT_NOW;
module.exports.attachPoolErrorHandlers = attachPoolErrorHandlers;
