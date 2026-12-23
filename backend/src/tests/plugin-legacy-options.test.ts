/**
 * "DELETE ITS DATA" ALSO REMOVES THE OPTIONS A PLUGIN'S EARLIER VERSIONS WROTE (QA S4-R2-05).
 *
 * Before 2.8 a plugin could write options under a bare name (mail-server: mail_from_email, mail_server,
 * mail_helo_host…) and nothing recorded them, so "delete its data" left them and the next install read them
 * back and carried them over: the relay, the sender and the rest came back on their own. A manifest now lists
 * those names (`legacyOptions`); the core deletes only the ones in the plugin's family that are none of the
 * core's, and only when the administrator asked to delete the data.
 *
 * Real SQLite database and real option rows.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../config/app');
const TMP_DB = path.join(os.tmpdir(), `wjs-legacy-options-${process.pid}-${Date.now()}.db`);
config.dbPath = TMP_DB;
config.dbDriver = 'sqlite-native';
const database = require('../config/database');

before(async () => {
    await database.init({ driver: 'sqlite-native' });
    await database.initializeDatabase();
});
after(async () => {
    try { await database.closeDatabase(); } catch { /* */ }
    for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) { try { fs.unlinkSync(f); } catch { /* */ } }
});

test('only family names that are none of the core\'s are accepted', () => {
    const { legacyOptionsFor } = require('../core/plugin-owned-options');
    const got = legacyOptionsFor('mail-server', [
        'mail_from_email', 'mail_server', 'mail_helo_host',   // its own family → accepted
        'mail_domain', 'mail_delivery_ready',                 // read by the core from the provider → kept
        'blogname', 'siteurl', 'users_can_register',          // not its family → kept
        'mail_server_port',                                   // already its namespace: the ledger covers it
        'email_x', 'audit_x', 'MAIL_BAD', 'mail-from', '',    // core prefixes / not an option name
        'mail_jwt_secret', 'plugin_owned_options',            // protected, the ledger itself
        'mail_from_email',                                    // duplicate
    ]);
    assert.deepStrictEqual(got, ['mail_from_email', 'mail_server', 'mail_helo_host']);
    // A two-letter family is too broad to claim anything; garbage in, nothing out.
    assert.deepStrictEqual(legacyOptionsFor('ab-tools', ['ab_x']), []);
    assert.deepStrictEqual(legacyOptionsFor('mail-server', 'mail_x'), []);
});

test('a name another installed plugin also proposes, or inside its namespace, stays', () => {
    const { legacyOptionsFor } = require('../core/plugin-owned-options');
    const others = [{ id: 'mail-relay', legacyOptions: ['mail_from_name'] }, { id: 'mail-tools' }];
    assert.deepStrictEqual(
        legacyOptionsFor('mail-server', ['mail_from_name', 'mail_tools_x', 'mail_port'], others),
        ['mail_port'],
    );
});

test('deleting the data removes the legacy options that exist, and reports them', async () => {
    const { updateOption, readStoredOption } = require('../core/options');
    const { purgePluginOptions, legacyOptionsFor } = require('../core/plugin-owned-options');
    await updateOption('mail_from_email', 'old@example.test');
    await updateOption('mail_server', '192.0.2.1:25');
    await updateOption('mail_domain', 'example.test');
    await updateOption('blogname', 'My site');
    const removed = await purgePluginOptions('mail-server', legacyOptionsFor('mail-server',
        ['mail_from_email', 'mail_server', 'mail_helo_host', 'mail_domain', 'blogname']));
    assert.deepStrictEqual(removed.sort(), ['mail_from_email', 'mail_server']); // mail_helo_host never existed
    assert.strictEqual((await readStoredOption('mail_from_email')).raw, null);
    assert.strictEqual((await readStoredOption('mail_server')).raw, null);
    assert.notStrictEqual((await readStoredOption('mail_domain')).raw, null);
    assert.notStrictEqual((await readStoredOption('blogname')).raw, null);
});

test('the uninstall and the reinstall-without-data paths pass the manifest\'s list through', () => {
    const routes = fs.readFileSync(path.join(__dirname, '..', 'routes', 'plugins.ts'), 'utf8');
    assert.match(routes, /legacyOptions = m && m\.legacyOptions;/);
    assert.match(routes, /accountCapabilities: declaredCapabilities, legacyOptions \}\)/);
    assert.match(routes, /legacyOptions: oldManifest && oldManifest\.legacyOptions/);
    const core = fs.readFileSync(path.join(__dirname, '..', 'core', 'plugins.ts'), 'utf8');
    assert.match(core, /owned\.purgePluginOptions\(slug, owned\.legacyOptionsFor\(slug, legacyOptions, others\)\)/);
});
