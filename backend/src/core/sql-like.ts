/**
 * A substring search with LIKE that means the same on every engine.
 *
 * Two differences made the same search box answer differently per database:
 *   • the wildcards: a search for `%` or `_` matched EVERY row on MySQL and sqlite-legacy, because the
 *     term went into the pattern unescaped;
 *   • case: SQLite and MySQL (its `_ci` collations) compare LIKE case-insensitively, Postgres does not,
 *     so "jos" found "José" everywhere except on Postgres.
 * The term's `%`, `_` and the escape character itself are escaped, and both sides are lower-cased.
 * `!` is the escape character because it needs no escaping inside a string literal on any engine
 * (a backslash does on MySQL).
 */
const ESCAPE_CHAR = '!';

/** `%term%` with the term's own LIKE wildcards made literal. */
function containsPattern(term: string): string {
    // Lower-cased here; on SQLite the SQL folds accents on both sides too (wjs_fold), elsewhere the
    // term keeps them, so `árbol` still finds `árbol` on Postgres.
    const escaped = String(term).toLowerCase().replace(/[!%_]/g, (c) => ESCAPE_CHAR + c);
    return `%${escaped}%`;
}

/**
 * The SQL for "column contains ?" — pair it with containsPattern(term). On sqlite-native both sides
 * go through `wjs_fold` (Unicode lower-case without accents, core/sqlite-functions), because SQLite's
 * LOWER()/LIKE fold ASCII only; MySQL's collation already ignores case and accents. sqlite-legacy
 * (sql.js) has no user functions (they are not reliable across the handles it re-creates; it is the
 * fallback engine the panel offers to move off in one step): it folds accented Latin capitals in SQL.
 */
function containsSql(column: string, engine?: string): string {
    const driver = engine || currentDriver();
    if (driver === 'sqlite-native') return `wjs_fold(${column}) LIKE wjs_fold(?) ESCAPE '${ESCAPE_CHAR}'`;
    if (driver === 'sqlite-legacy') return `LOWER(${latinUpperFolded(column)}) LIKE ? ESCAPE '${ESCAPE_CHAR}'`;
    return `LOWER(${column}) LIKE ? ESCAPE '${ESCAPE_CHAR}'`;
}

function currentDriver(): string {
    try { return String(require('../config/database').getDbType().driver || ''); } catch { return ''; }
}

/**
 * sqlite-legacy has no user functions to lean on, and SQLite's LOWER() folds ASCII only: once the term was
 * lower-cased (so "jos" finds "José"), a title spelled "Ünïcödé" no longer matched "Ünïcödé" — its "Ü"
 * stayed upper-case in the column while the term carried "ü" (QA M3-25). The column's accented Latin
 * capitals (Latin-1 and the few Latin Extended-A ones Spanish, Portuguese and French use) are mapped to
 * their small letters in plain SQL first; the term is lower-cased in JS as before.
 */
const LATIN_UPPER = 'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞŒŠŽŸ';
function latinUpperFolded(column: string): string {
    let sql = column;
    for (const ch of LATIN_UPPER) sql = `REPLACE(${sql}, '${ch}', '${ch.toLowerCase()}')`;
    return sql;
}

/**
 * The words of a search box, for an engine that matches substrings (LIKE): each must appear, in any order,
 * as the full-text engines answer — "ipsum dolor" finds "dolor sit ipsum" (QA M3-25: sqlite-legacy looked
 * for the literal phrase). At most `max` words, so a pasted paragraph stays a bounded query.
 */
function searchWords(term: string, max = 8): string[] {
    const words = String(term).trim().split(/\s+/).filter(Boolean);
    return words.length ? words.slice(0, max) : [];
}

module.exports = { containsPattern, containsSql, searchWords };
