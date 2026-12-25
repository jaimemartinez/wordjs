#!/usr/bin/env node
/**
 * Sign the checksum file of a release bundle with the project's Ed25519 release key.
 *
 *   node backend/scripts/sign-release-checksum.js [--required] <bundle.zip.sha256>
 *
 * Writes `<file>.sig`: the base64 Ed25519 signature over the file's exact bytes, the format
 * packages/create-wordjs verifies before it installs a release. The private key (PEM) is read from the
 * RELEASE_SIGNING_KEY environment variable and never printed.
 *
 * --required is how the project's own release runs: without the key, or with a key the published
 * create-wordjs does not embed (RELEASE_SIGNING_KEYS), it exits 1, because every site would refuse the
 * release. Without the flag (a fork building its own bundle) a missing key is a warning and exit 0, and
 * any key may sign.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { verifyChecksumSignature } = require('../../packages/create-wordjs/index.js');

const args = process.argv.slice(2);
const required = args.includes('--required');
const files = args.filter((a) => a !== '--required');

function stop(message, code = 1) {
    console.error(`::error::${message}`);
    process.exit(code);
}

if (files.length !== 1) stop('usage: sign-release-checksum.js [--required] <bundle.zip.sha256>', 2);
const [file] = files;

const pem = String(process.env.RELEASE_SIGNING_KEY || '');
if (!pem.trim()) {
    if (required) stop('RELEASE_SIGNING_KEY is not set: sites refuse a release without a checksum signature, so nothing is published.');
    console.log('::warning::RELEASE_SIGNING_KEY is not set: this bundle has no checksum signature.');
    process.exit(0);
}

let key;
// The parser's own message is left out: nothing about the key's content belongs in a log.
try { key = crypto.createPrivateKey(pem); } catch { stop('RELEASE_SIGNING_KEY could not be read as a private key (PEM).'); }
if (key.asymmetricKeyType !== 'ed25519') stop('RELEASE_SIGNING_KEY is not an Ed25519 key.');

const text = fs.readFileSync(file);
const signature = crypto.sign(null, text, key).toString('base64');
const ownPublic = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
if (!verifyChecksumSignature(text.toString('utf8'), signature, [ownPublic])) stop('The signature does not verify.');
if (required && !verifyChecksumSignature(text.toString('utf8'), signature)) {
    stop('RELEASE_SIGNING_KEY is not one of the release keys create-wordjs embeds (RELEASE_SIGNING_KEYS), so nothing is published.');
}
fs.writeFileSync(`${file}.sig`, `${signature}\n`);
console.log(`Signed ${file}`);
