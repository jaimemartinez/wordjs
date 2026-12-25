/**
 * Upload limits that every path applies (QA S2-15).
 *
 * The plugin package ceiling was 10 MB in four places — the upload route, the marketplace installer, the
 * packer and the catalog verifier — while the conference manager already ships at about 9 MB: one more
 * release and nobody could install it. It is one constant now (core/zip-guard), 50 MB, with the expansion
 * still bounded at 200 MB unpacked. And the MCP upload_media tool applies the site's upload limit
 * (Settings → Media) below what one MCP request can carry, naming whichever limit refused the file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

const { PLUGIN_PACKAGE_MAX_BYTES } = require('../core/zip-guard');
const read = (...p: string[]) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8');

test('one plugin package ceiling, 50 MB, for the upload, the marketplace, the packer and the verifier', () => {
    assert.equal(PLUGIN_PACKAGE_MAX_BYTES, 50 * 1024 * 1024);
    assert.match(read('src', 'routes', 'plugins.ts'), /fileSize: require\('\.\.\/core\/zip-guard'\)\.PLUGIN_PACKAGE_MAX_BYTES/);
    assert.match(read('src', 'routes', 'marketplace.ts'), /const MAX_ZIP_BYTES = require\('\.\.\/core\/zip-guard'\)\.PLUGIN_PACKAGE_MAX_BYTES/);
    assert.match(read('scripts', 'pack-plugin.js'), /loadCore\('zip-guard'\)\.PLUGIN_PACKAGE_MAX_BYTES/);
    const m = read('scripts', 'verify-marketplace.js').match(/const MAX_ZIP_BYTES = (\d+) \* 1024 \* 1024;/);
    assert.ok(m, 'verify-marketplace.js');
    assert.equal(Number(m![1]) * 1024 * 1024, PLUGIN_PACKAGE_MAX_BYTES, 'verify-marketplace.js');
});

test('MCP upload_media applies the site limit below what one request carries', () => {
    const src = read('src', 'core', 'mcp-server.ts');
    assert.match(src, /const siteLimit = await uploadLimit\.maxUploadBytes\(\);\s*const limit = Math\.min\(siteLimit, MAX_UPLOAD_BYTES\);/);
    assert.match(src, /this site's upload limit/);
    assert.match(src, /const MAX_UPLOAD_BYTES = Math\.floor\(\(10 \* 1024 \* 1024 - 64 \* 1024\) \* 3 \/ 4\);/);
    // And that carrying ceiling matches the API's JSON body limit.
    assert.match(read('src', 'index.ts'), /app\.use\(express\.json\(\{ limit: '10mb'/);
});
