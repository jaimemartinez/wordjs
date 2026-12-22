/**
 * WordJS - "The schema object is already there" errors.
 *
 * Migrations and plugins add columns with a plain ALTER TABLE … ADD COLUMN and treat "duplicate column" as
 * done (no engine has a portable ADD COLUMN IF NOT EXISTS). The drivers logged every such failure as an
 * error first, so a healthy upgrade left "❌ Exec Error" lines in the log that an operator could only read
 * as a fault (QA M3-29). These are still thrown — the caller decides — but logged at debug level.
 */

/** Is `err` the engine saying the column / index / table this DDL adds already exists? */
function isExpectedDdlConflict(err: any, sql: string): boolean {
    if (!err || typeof sql !== 'string') return false;
    const text = sql.replace(/\s+/g, ' ').trim();
    const addsColumn = /^ALTER TABLE \S+ ADD (COLUMN )?/i.test(text) && !/ ADD (CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|INDEX|KEY|FULLTEXT)\b/i.test(text);
    const addsIndex = /^CREATE (UNIQUE )?INDEX\b/i.test(text) || /^ALTER TABLE \S+ ADD (UNIQUE |FULLTEXT )?(INDEX|KEY)\b/i.test(text);
    const code = String(err.code || '');
    const errno = Number(err.errno);
    const message = String(err.message || '');
    if (addsColumn) {
        return errno === 1060 || code === 'ER_DUP_FIELDNAME' // MySQL / MariaDB
            || code === '42701' // Postgres duplicate_column
            || /duplicate column name/i.test(message); // SQLite
    }
    if (addsIndex) {
        return errno === 1061 || code === 'ER_DUP_KEYNAME' || code === '42P07' || /index \S+ already exists/i.test(message);
    }
    return false;
}

module.exports = { isExpectedDdlConflict };
