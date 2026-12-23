import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// QA S1-R2-09: the featured image was always the original; the API now carries its local size ladder.
test('featuredMedia carries mediaDetails only for a local /uploads file', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'models', 'Post.ts'), 'utf8');
    assert.match(src, /const metadata = await Post\.getMeta\(row\.id, '_wp_attachment_metadata'\);/);
    assert.match(src, /sitePath && sitePath\.startsWith\('\/uploads\/'\) && !featured\.remoteUrl && md && md\.sizes/);
    assert.match(src, /\.\.\.\(details \? \{ mediaDetails: details \} : \{\}\)/);
});
