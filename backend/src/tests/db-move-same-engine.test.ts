/**
 * A PostgreSQL (or MySQL) site can move to another database of the same engine from the panel (QA M3-24).
 *
 * Site Health tells a site on a SQL_ASCII PostgreSQL database to create a UTF8 one and move to it with
 * Database migration, but the panel offered only the other engines. The backend already took a same-engine
 * move (source snapshotted before the target connects); the panel now offers it to a single site, and the
 * move is refused onto the database the site runs on.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

const { _isSameServerDatabase } = require('../core/db-admin/migration');

test('the database the site runs on is recognised, however its address is written', () => {
    const cur = { host: 'localhost', port: 5432, name: 'wordjs' };
    assert.equal(_isSameServerDatabase(cur, { host: '127.0.0.1', port: '5432', name: 'wordjs' }, 'postgres'), true);
    assert.equal(_isSameServerDatabase(cur, { host: 'LOCALHOST', port: undefined, name: 'wordjs' }, 'postgres'), true);
    assert.equal(_isSameServerDatabase(cur, { host: 'localhost', port: 5432, name: 'wordjs_utf8' }, 'postgres'), false);
    assert.equal(_isSameServerDatabase(cur, { host: 'db2', port: 5432, name: 'wordjs' }, 'postgres'), false);
    // config.db fills a missing port with 5432 for every engine: on MySQL that means 3306.
    assert.equal(_isSameServerDatabase(cur, { host: 'localhost', port: 3306, name: 'wordjs' }, 'mysql'), true);
});

test('the route refuses it, the status offers the move to a single site, and the panel shows it', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'db-admin', 'migration.js'), 'utf8');
    assert.match(src, /targetDriver === currentDriver && isSameServerDatabase\(config\.db \|\| \{\}, \{ host: dbHost, port: dbPort, name: dbName \}, targetDriver\)\)[\s\S]{0,80}status\(409\)/);
    assert.match(src, /sameEngineMove: \(currentDriver === 'postgres' \|\| currentDriver === 'mysql'\) && !require\('\.\.\/site-context'\)\.multisiteEnabled\(\)/);
    const page = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'frontend', 'src', 'app', 'admin', 'db-migration', 'page.tsx'), 'utf8');
    assert.match(page, /\(status\.currentDriver !== 'postgres' \|\| status\.sameEngineMove\)/);
    assert.match(page, /\(status\.currentDriver !== 'mysql' \|\| status\.sameEngineMove\)/);
});
