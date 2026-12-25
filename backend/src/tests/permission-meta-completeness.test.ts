/**
 * The grant screen must have platform-authored copy for every permission a plugin can request.
 *
 * `frontend/src/lib/permissionMeta.ts` says, above its table, "Every KNOWN_PERMISSIONS token" — and
 * nothing checked. It was missing `assets:write`. `permMeta()` falls back to
 * `{ label: token, risk: 'med' }`, so the omission did not crash anything: it rendered the raw string
 * "assets:write", with no explanation, behind a MEDIUM badge. `assets:write` lets a plugin enqueue a
 * script onto public pages — code that runs in every visitor's browser. An admin weighing that request
 * was shown the understated end of the scale and no words at all.
 *
 * That is the failure mode worth gating: a missing entry does not look like a bug, it looks like a
 * low-stakes permission.
 */

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';

const REPO = path.resolve(__dirname, '..', '..', '..');
const PLUGINS_TS = path.join(REPO, 'backend', 'src', 'core', 'plugins.ts');
const META_TS = path.join(REPO, 'frontend', 'src', 'lib', 'permissionMeta.ts');
const ISOLATE_TS = path.join(REPO, 'backend', 'src', 'core', 'plugin-isolate.ts');
const REFERENCE_MD = path.join(REPO, 'documentation', 'plugins-reference.md');

/** The canonical tokens, read from the KNOWN_PERMISSIONS literal itself. */
function canonicalTokens(): string[] {
    const src = fs.readFileSync(PLUGINS_TS, 'utf8');
    const m = src.match(/const KNOWN_PERMISSIONS:\s*Record<string,\s*string\[\]>\s*=\s*\{([\s\S]*?)\n\};/);
    assert.ok(m, 'could not locate the KNOWN_PERMISSIONS literal in core/plugins.ts');

    const tokens: string[] = [];
    for (const line of m![1].split('\n')) {
        const entry = line.match(/^\s*([A-Za-z_][\w]*)\s*:\s*\[([^\]]*)\]/);
        if (!entry) continue;
        const scope = entry[1];
        const accesses = entry[2].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
        // A scope with no accesses is scope-only and is requested by its bare name (network).
        if (accesses.length === 0) tokens.push(scope);
        else for (const a of accesses) tokens.push(`${scope}:${a}`);
    }
    assert.ok(tokens.length >= 10, `parsed only ${tokens.length} tokens — the literal's shape changed`);
    return tokens;
}

/** The tokens the grant screen has copy for, read from the PERMISSION_META literal itself. */
function documentedTokens(): string[] {
    const src = fs.readFileSync(META_TS, 'utf8');
    const m = src.match(/export const PERMISSION_META:\s*Record<string,\s*PermissionMeta>\s*=\s*\{([\s\S]*?)\n\};/);
    assert.ok(m, 'could not locate the PERMISSION_META literal in frontend/src/lib/permissionMeta.ts');
    // Top-level keys only: nested `label:` / `risk:` lines are indented further.
    const tokens = [...m![1].matchAll(/^ {4}'([^']+)':\s*\{/gm)].map((x) => x[1]);
    // WITHOUT THIS, THE SECOND TEST PASSES BY ANSWERING NOTHING. That test asks "is anything here
    // absent from KNOWN_PERMISSIONS?" — and an empty list satisfies it. The key regex depends on the
    // file's four-space indentation, so a reformat would silently empty this and leave a green gate
    // over an unread table. The population is asserted, not assumed.
    assert.ok(tokens.length >= 10,
        `parsed only ${tokens.length} entries from PERMISSION_META — the literal's shape changed and this file is no longer being read`);
    return tokens;
}

test('every requestable permission has platform-authored copy', () => {
    const canonical = canonicalTokens();
    const documented = new Set(documentedTokens());
    const missing = canonical.filter((t) => !documented.has(t));
    assert.deepStrictEqual(missing, [],
        `permissionMeta.ts is missing copy for: ${missing.join(', ')}. `
        + 'Without it the grant screen shows the raw token behind a default MEDIUM badge.');
});

test('the grant screen documents nothing a plugin cannot request', () => {
    // The other direction: a token removed from KNOWN_PERMISSIONS but left here advertises a
    // capability that no longer exists, and a typo'd key here is silently inert.
    const canonical = new Set(canonicalTokens());
    const stale = documentedTokens().filter((t) => !canonical.has(t));
    assert.deepStrictEqual(stale, [],
        `permissionMeta.ts documents tokens that are not in KNOWN_PERMISSIONS: ${stale.join(', ')}.`);
});

test('every write-ish permission is rated high', () => {
    // The file's own guidance: "any write / network / filesystem write / email:provider /
    // database:write is HIGH". A high-risk grant carrying a low badge is worse than no badge.
    const src = fs.readFileSync(META_TS, 'utf8');
    const body = src.match(/export const PERMISSION_META[\s\S]*?\n\};/)![0];
    const entries = [...body.matchAll(/^ {4}'([^']+)':\s*\{([\s\S]*?)^ {4}\},/gm)];
    assert.ok(entries.length >= 10, `parsed only ${entries.length} entries`);

    const understated = entries
        .filter(([, token]) => /:write$/.test(token) || token === 'network' || token === 'email:provider')
        .filter(([, , block]) => !/risk:\s*'high'/.test(block))
        .map(([, token]) => token);

    assert.deepStrictEqual(understated, [],
        `these grants let a plugin change things but are not rated high: ${understated.join(', ')}`);
});

// ── The capability table of documentation/plugins-reference.md ───────────────────────────────────────
//
// Plugin authors choose what to ask for from that table, so it is held to the code: every token a manifest
// may declare, with the risk the grant screen shows, and every bridge method somewhere on the page.

type CapabilityRow = { token: string; grants: string; risk: string; example: string };

/** The rows of "Capabilities a plugin can ask for". A cell never holds an unescaped pipe. */
function capabilityTable(): CapabilityRow[] {
    const doc = fs.readFileSync(REFERENCE_MD, 'utf8').replace(/\r\n/g, '\n');
    const start = doc.indexOf('### Capabilities a plugin can ask for\n');
    assert.ok(start >= 0, 'plugins-reference.md lost its "Capabilities a plugin can ask for" section');
    const end = doc.indexOf('\n### ', start);
    const body = doc.slice(start, end < 0 ? undefined : end);
    const rows = [...body.matchAll(/^\| `([^`]+)` \| (.+?) \| (.+?) \| (.+) \|$/gm)]
        .map(([, token, grants, risk, example]) => ({ token, grants, risk, example }));
    assert.ok(rows.length >= 10, `read only ${rows.length} capability rows — the table's shape changed`);
    return rows;
}

/** The risk the grant screen shows for each token, in the words the table uses. */
function screenRisks(): Map<string, string> {
    const words: Record<string, string> = { low: 'Low', med: 'Medium', high: 'High' };
    const src = fs.readFileSync(META_TS, 'utf8').replace(/\r\n/g, '\n');
    const body = src.match(/export const PERMISSION_META[\s\S]*?\n\};/)![0];
    const entries = [...body.matchAll(/^ {4}'([^']+)':\s*\{([\s\S]*?)^ {4}\},/gm)];
    return new Map(entries.map(([, token, block]) => [token, words[(block.match(/risk:\s*'(\w+)'/) || [])[1]]]));
}

test('the documented capability table lists exactly the requestable permissions', () => {
    const documented = capabilityTable().map((r) => r.token);
    assert.deepStrictEqual([...documented].sort(), [...canonicalTokens()].sort(),
        'documentation/plugins-reference.md and KNOWN_PERMISSIONS disagree: add, remove or rename the row.');
});

test('each documented capability shows the risk of the grant screen and an example', () => {
    const risks = screenRisks();
    for (const row of capabilityTable()) {
        assert.strictEqual(row.risk, risks.get(row.token), `${row.token}: the documented risk is not the one in permissionMeta.ts`);
        assert.ok(row.grants.trim().length > 10, `${row.token}: say what it grants`);
        assert.match(row.example, /^`.+`$/, `${row.token}: the example is one line of code`);
    }
});

test('every bridge method is in the plugin reference', () => {
    const src = fs.readFileSync(ISOLATE_TS, 'utf8');
    const literal = src.match(/const ALLOWED_BRIDGE_METHODS = new Set\(\[([\s\S]*?)\n\]\);/);
    assert.ok(literal, 'could not locate ALLOWED_BRIDGE_METHODS in core/plugin-isolate.ts');
    const code = literal![1].replace(/\/\/.*$/gm, '');
    const methods = [...code.matchAll(/'([\w.]+)'/g)].map((x) => x[1]);
    assert.ok(methods.length >= 20, `parsed only ${methods.length} bridge methods`);

    // The table groups siblings in one row (`users.findByEmail / findByLogin / …`): the row must name the
    // namespace and the method.
    const rows = fs.readFileSync(REFERENCE_MD, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('| `'))
        .map((l) => l.split(' | ')[0]);
    const missing = methods.filter((m) => {
        const [ns, name] = m.includes('.') ? m.split('.') : [null, m];
        return !rows.some((cell) => (!ns || cell.includes(`${ns}.`)) && new RegExp(`\\b${name}\\b`).test(cell));
    });
    assert.deepStrictEqual(missing, [], `plugins-reference.md does not document: ${missing.join(', ')}`);
});
