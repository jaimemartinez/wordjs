/**
 * QA M3-29: an idempotent ALTER TABLE … ADD COLUMN (the column is already there) is caught by its caller,
 * but the driver logged it as "❌ Exec Error" first. It is still thrown, and logged at debug level.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';

const { isExpectedDdlConflict, isUniqueViolation } = require('../drivers/ddl-conflict');

describe('a unique index refusing a duplicate (QA S3R-06)', () => {
    it('is recognised on every engine', () => {
        assert.strictEqual(isUniqueViolation({ errno: 1062, code: 'ER_DUP_ENTRY', message: "Duplicate entry 'x' for key 'uq_terms_slug'" }), true);
        assert.strictEqual(isUniqueViolation({ code: '23505' }), true);
        assert.strictEqual(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_UNIQUE' }), true);
    });
    it('other failures are not', () => {
        assert.strictEqual(isUniqueViolation({ errno: 1452, code: 'ER_NO_REFERENCED_ROW_2' }), false);
        assert.strictEqual(isUniqueViolation({ code: '23503' }), false);
        assert.strictEqual(isUniqueViolation(null), false);
    });
});

describe('expected DDL conflicts', () => {
    it('a duplicate column on ADD COLUMN, for every engine', () => {
        const sql = 'ALTER TABLE webhook_deliveries ADD COLUMN source_event_id TEXT';
        assert.strictEqual(isExpectedDdlConflict({ errno: 1060, code: 'ER_DUP_FIELDNAME' }, sql), true);
        assert.strictEqual(isExpectedDdlConflict({ code: '42701', message: 'column "source_event_id" of relation "x" already exists' }, sql), true);
        assert.strictEqual(isExpectedDdlConflict({ message: 'duplicate column name: source_event_id' }, sql), true);
        assert.strictEqual(isExpectedDdlConflict({ errno: 1060 }, 'ALTER TABLE  t\n ADD  c INT'), true);
    });

    it('an existing index on CREATE INDEX / ADD INDEX', () => {
        assert.strictEqual(isExpectedDdlConflict({ errno: 1061 }, 'ALTER TABLE posts ADD FULLTEXT INDEX ftidx (a)'), true);
        assert.strictEqual(isExpectedDdlConflict({ code: '42P07' }, 'CREATE INDEX idx_a ON t (a)'), true);
    });

    it('anything else is still an error', () => {
        assert.strictEqual(isExpectedDdlConflict({ errno: 1060 }, 'SELECT 1'), false);
        assert.strictEqual(isExpectedDdlConflict({ errno: 1146, code: 'ER_NO_SUCH_TABLE' }, 'ALTER TABLE t ADD COLUMN c INT'), false);
        assert.strictEqual(isExpectedDdlConflict({ code: '42701' }, 'ALTER TABLE t ADD CONSTRAINT c UNIQUE (a)'), false);
        assert.strictEqual(isExpectedDdlConflict({ code: '23505' }, 'CREATE UNIQUE INDEX u ON t (a)'), false);
        assert.strictEqual(isExpectedDdlConflict(null, 'ALTER TABLE t ADD COLUMN c INT'), false);
    });

    it('the MySQL and Postgres drivers log it at debug level and still throw', () => {
        for (const file of ['mysql.ts', 'postgres.ts']) {
            const src = fs.readFileSync(path.join(__dirname, '..', 'drivers', file), 'utf8');
            const guarded = src.match(/if \(isExpectedDdlConflict\(err, \w+\)\) log\.debug\([^\n]*\n\s*else if \(isUniqueViolation\(err\)\) log\.debug\([^\n]*\n\s*else log\.error\(\{ err, sql \}, '❌ \w+ (Exec Error|Query Error \(run\))'\);\n\s*throw err;/g) || [];
            assert.strictEqual(guarded.length, 2, `${file}: run and exec`);
        }
    });
});
