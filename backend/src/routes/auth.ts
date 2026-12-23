/**
 * WordJS - Auth Routes
 * /api/v1/auth/*
 */

import type { Request, Response, CookieOptions } from 'express';
const express = require('express');
const log = require('../core/module-logger').moduleLogger('routes/auth');
const router = express.Router();
const User = require('../models/User');
// issueSessionCookie is the ONE door that mints the interactive session cookie: it refuses a request
// that arrived on a `wjt_` API token, so a leaked headless token can never be traded for a 7-day session
// (see middleware/auth.ts). sessionOnly lives there too, next to the headless mark it reads.
// sessionCookieOptions/clearSessionCookies live there too: the session cookie and its `wjs_csrf`
// double-submit partner must agree on secure/sameSite/path, so ONE module owns both halves.
// refuseInsecureSignIn/signInRefusal are the sign-in rule behind that door (which address and which
// transport may mint a session), exposed so login and register can refuse BEFORE a password is evaluated;
// refuseRetiringSignIn likewise for an address retired a few seconds ago (503 rest_address_retiring).
// sessionBoundToSecondaryAddress keeps an address-bound session from minting an unbound API token, and
// unboundSessionOnly from changing which accounts need a second factor (PUT /mfa/policy).
const { authenticate, generateToken, verifyToken, issueSessionCookie, sessionOnly, sessionCookie, sessionCookieOptions, sessionRemembered, clearSessionCookies, refuseInsecureSignIn, refuseRetiringSignIn, signInRefusal, sessionBoundToSecondaryAddress, unboundSessionOnly, sessionAddressStillAccepted, sessionMfaVerified, sessionHandoff, trustedHost, isQueryTicketPath, issueQueryTicket, QUERY_TICKET_TTL_SECONDS, bearerToken } = require('../middleware/auth');
const networkHandoff = require('../core/network-handoff');
const { refuseHandoffSession } = networkHandoff;
const { isAdmin, can } = require('../middleware/permissions');
const { asyncHandler } = require('../middleware/errorHandler');
// THE ROUTE-ID CONTRACT — see core/query-params: one definition of "a route id" for the whole tree.
const { routeIdOrNull } = require('../core/query-params');
const { getOption } = require('../core/options');
// The one base for links sent by email (reset, verification) and the site's own domain — never the
// request's Host (core/site-address linkBase).
const { linkBase, linkHostname } = require('../core/site-address');
const config = require('../config/app');
const crypto = require('crypto');
const mfa = require('../core/mfa');
// Escalating per-(IP + account) login lockout — so one user's failures never lock out others behind
// the same public IP. Runs ALONGSIDE the account-wide lockout below (which is the AUTH-A3 backstop
// against distributed attacks on a single account); a login is refused if either trips.
const loginThrottle = require('../core/login-throttle');
const { clientIp, clientIpBucket } = require('../core/client-ip');
// The ONE self-service email-write rule (shared with routes/users.ts) — see core/email-address.ts.
const { refuseSelfServiceEmailChange, isValidAddress } = require('../core/email-address');
// Append-only audit trail. Every call here is best-effort by construction (recordAudit swallows its
// own errors) — an unwritable audit row must never turn a successful login into a 500.
const { recordAudit } = require('../core/audit');
// The one HTML escaper for every transactional mail body this router builds.
// Self-registrations that wait for their address to be confirmed before any account exists.
const { createPendingRegistration, consumePendingRegistration } = require('../core/pending-registrations');

/**
 * A caller-supplied string, bounded, for an audit `detail`.
 *
 * The attempted username on a FAILED login is attacker-controlled and unauthenticated: storing it raw
 * would let anyone who can reach /auth/login write megabytes per attempt into the one table that is
 * supposed to survive an incident. 64 characters is longer than any real login.
 */
function auditText(v: any, max = 64): string {
    return String(v == null ? '' : v).slice(0, max);
}

/**
 * A stable, non-reversible marker for an attempted identifier that names NO account.
 *
 * The audit trail records the attempted username on a failed login because half of "wrong password"
 * is knowing WHICH account is being guessed. But the single most common way a credential leaks into a
 * log is a password typed into the username box, and that string is exactly what an unknown-account
 * failure would otherwise persist in clear — in `detail` AND in `target_id`, readable by every
 * administrator through GET /audit, for the 365 days the retention window keeps.
 *
 * So an unknown identifier is recorded as a digest instead: an operator can still see that the SAME
 * unknown string is being tried a thousand times (which is the enumeration signal the row exists for)
 * without the string itself being in the table. KEYED with the server's own secret rather than a bare
 * sha256: a plain hash of a weak password is a dictionary attack away from the password, and the
 * reader we are protecting the user from here is an administrator who already has the log. The key
 * changes when the JWT secret is rotated, so digests correlate within a deployment's key lifetime,
 * which is far longer than any incident.
 *
 * The key is DERIVED from that secret for this one use (HKDF-SHA256 with its own label) rather than the
 * session-signing secret itself: an HMAC under the signing key over a caller-chosen string is the same
 * primitive that signs sessions, and nothing outside the signer should ever compute one.
 */
const ATTEMPT_DIGEST_LABEL = 'wordjs:audit:attempt-digest:v1';
function attemptDigestKey(): Buffer {
    return Buffer.from(crypto.hkdfSync('sha256', String(config.jwt.secret || ''), Buffer.alloc(0), ATTEMPT_DIGEST_LABEL, 32));
}
function attemptDigest(value: any): string {
    return crypto.createHmac('sha256', attemptDigestKey())
        .update(String(value == null ? '' : value))
        .digest('hex')
        .slice(0, 16);
}

// Per-account login lockout: the per-IP rate limiter is defeated by a botnet/proxy pool targeting a
// single account, and there was no account-level throttle. Lock an account for a cooldown after N
// consecutive failures.
//
// Multi-node (AUTH-A3): an in-process-only counter weakens to N× on a multi-replica deployment (an
// attacker spreading attempts across R replicas gets R×10 attempts) and is wiped by a node restart.
// So when Redis is configured we back the counter with the SHARED rate-limit client (the same
// cache.getClient() the IP limiters use), keyed by the normalized username, with the lock TTL in
// Redis. The in-memory Map remains the single-node path and the always-on fallback: any Redis error
// (or no client configured) degrades to in-process exactly as before — a Redis outage NEVER blocks
// login. Mirrors limiterStore()'s passOnStoreError philosophy.
const { siteKeyPrefix } = require('../core/site-context');
// The site segment lockBucket() puts in front of a key (core/site-context siteKeyPrefix).
const SITE_KEY_PREFIX = /^s[0-9]+:/;
const LOGIN_MAX_FAILS = 10;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const _loginFails = new Map(); // key -> { count, firstFailAt, lockedUntil }
const _loginKey = (u: any) => String(u || '').trim().toLowerCase();

// SECURITY (audit MEDIUM — AUTH-A3 lockout bypass by concurrency): the account lock is armed by
// recordLoginFail only AFTER count>=LOGIN_MAX_FAILS, and isLoginLocked reads that armed flag, but the
// bcrypt compare between the two yields the event loop — so K near-simultaneous guesses for one account
// all pass isLoginLocked before any of them arms the lock, evaluating far more than 10 guesses per
// window (the per-(IP+account) throttle doesn't help against the distributed-IP threat this backstop
// exists for). Fix: cap the number of CONCURRENT in-flight authentications per account. This is additive
// (the failure counter/lock semantics are unchanged); it just bounds how many guesses can straddle the
// check→arm window to a small constant, so the lock still fires after ~LOGIN_MAX_FAILS + this cap.
const MAX_LOGIN_INFLIGHT = 3;
const _inflightMem = new Map(); // key -> { n, ts }
const _inflightRedisKey = (key: string) => `wjlock:inflight:${key}`;

// Resolve a submitted identifier (username OR email) to the account's canonical user_login, so the
// per-account lockout counter can't be DOUBLED by alternating the two forms — both authenticate the same
// account yet keyed two distinct buckets before (audit LOW). Falls back to the raw identifier when no
// account matches (a nonexistent-user probe is still rate-limited under its own key).
// ─── ONE STORE, PURPOSE-OWNED SUB-NAMESPACES ──────────────────────────────────────────────────────
/**
 * A PREFIX INSIDE A STRING IS NOT A NAMESPACE. Every throttle bucket in this store used to be spelled
 * `'<purpose>:' + identifier`, and exactly one of them — the interactive-login bucket — takes its subject
 * from the request body: `resolveLockIdentifier` hands the SUBMITTED identifier back verbatim when it
 * matches no account (deliberately, so a nonexistent-user probe is still counted). That one fail-open
 * subject made the WHOLE store writable from an anonymous POST /auth/login: twelve attempts with
 * `{username: 'mfa:owner'}`, spread over enough source addresses to outlast loginThrottle, armed the very
 * bucket that /auth/mfa/{enable,disable,backup-codes} read, and the owner — correct password, correct
 * TOTP — was answered 429 on all three. Locking someone out of their own 2FA without being able to log in.
 *
 * The fix is not a cleverer prefix. It is that the login bucket is now ONE PURPOSE AMONG SEVERAL rather
 * than the whole key space: every key is `<purpose>:<subject>` where the purpose is a literal from
 * LOCK_PURPOSES chosen by the CALL SITE and never by the caller. An attacker still chooses the subject of
 * the login bucket (pre-authentication, a submitted username is all there is), but no subject can move
 * the key out of `login:`, so no other purpose is reachable from it — by construction, for purposes that
 * do not exist yet.
 *
 * Adding a door, in order of preference:
 *   1. Do NOT use this store. Give the purpose its own key space keyed by the authenticated numeric id
 *      (routes/users.ts's `wjsudo:*` is the model, and it is the only shape that is safe by default).
 *   2. If it must share the store, add a purpose to LOCK_PURPOSES and go through lockBucket().
 * backend/src/tests/anonymous-entry-channels.test.ts derives the call sites from this file's SOURCE and
 * fails on a key that was not built by lockBucket().
 *
 * ─── A PURPOSE IS ALSO A READ/WRITE CONTRACT, NOT ONLY A KEY SPACE ────────────────────────────────
 * The first version of this namespacing separated the SUBJECTS and stopped there, and that was only half
 * the job. `mfa:<id>` stayed ONE purpose shared by four doors: the second factor of the interactive login
 * (which CHECKS the lock and refuses) and the three enrolment/management doors (which had their lock
 * check replaced by a bounded wait — but kept ARMING it). One reader, four writers, and three of those
 * writers needed nothing but the session cookie. Twelve wrong codes at POST /auth/mfa/disable therefore
 * locked the owner out of POST /auth/mfa — renewably, and with no recovery path (backup codes are checked
 * INSIDE verifyLoginCode, i.e. after the lock; reset-password clears no mfa_* key). A redesign that moves
 * the READ off a bucket and leaves the WRITE on it does not remove the weapon, it hands it to whoever can
 * reach the remaining writer.
 *
 * So each purpose now declares which half of the pair it supports:
 *   · LOCKING purposes are checked with isLoginLocked and refuse (429). Every door that can ARM one is a
 *     door that is itself refused by it — arming is self-inflicted, never inflicted on a neighbour.
 *   · every other purpose is COUNT-ONLY: recordLoginFail increments its counter and NEVER arms a lock,
 *     and isLoginLocked over it is false by construction. Its failures buy an escalating, bounded WAIT
 *     (payFailureDelay) — the shape routes/users.ts's sudo gate states, which can never take a hostage.
 * `CHANNEL 3 — every locking purpose is armed only by the doors it refuses` derives both sides of that
 * pair from the source and fails when a writer appears outside the reader's own handler.
 */
// 'migrate' has no door any more (POST /setup/migrate answers 410 and evaluates no credential). It stays
// in the closed set, count-only and inert, so the namespace it occupied cannot be re-used by a new
// purpose while counters written under it may still sit in a shared store.
const LOCK_PURPOSES = ['login', 'mfa', 'mfa_manage', 'migrate'] as const;
type LockPurpose = (typeof LOCK_PURPOSES)[number];
/**
 * The purposes whose buckets a door READS with isLoginLocked in order to refuse. Everything not listed
 * here is count-only. Kept as data (and exported) so the gate can compare it against the readers it finds
 * in the source instead of restating it.
 */
const LOCKING_PURPOSES: readonly LockPurpose[] = ['login', 'mfa'];
function lockBucket(purpose: LockPurpose, subject: string | number): string {
    // Multisite: account names repeat across sites, so each site has its own buckets — failing logins
    // for 'admin' on one site must never lock 'admin' out of another. Site 1's keys are unchanged.
    return `${siteKeyPrefix()}${purpose}:${subject}`;
}
/** The purpose a key was built under, or '' for a key that did not come from lockBucket(). */
function purposeOf(key: string): string {
    const k = String(key).replace(SITE_KEY_PREFIX, '');
    const i = k.indexOf(':');
    return i < 0 ? '' : k.slice(0, i);
}
const isLockingKey = (key: string) => (LOCKING_PURPOSES as readonly string[]).includes(purposeOf(_loginKey(key)));

/**
 * The IN-FLIGHT cap and the FAILURE COUNTER are deliberately different keys on the doors that pay a wait.
 *
 * The counter must stay per-ACCOUNT — that is the throttle, and a distributed attacker must not get a
 * fresh ladder per source address. The concurrency slot must NOT, because the wait is now paid inside it
 * (see payFailureDelay): an account-wide slot held for seconds is a refusal anyone who can reach the door
 * can inflict on the owner, which is the hostage in a different costume. routes/users.ts's sudo gate keys
 * its slot `${userId}|${ip}` for exactly this reason; this mirrors it, through lockBucket so the key stays
 * inside its purpose.
 */
function inflightBucket(purpose: LockPurpose, subject: string | number, req: Request): string {
    return lockBucket(purpose, `${subject}|${clientIpBucket(req)}`);
}

/**
 * The account a submitted identifier names, or null when it names none.
 *
 * Split out of resolveLockIdentifier because two call sites need the ANSWER, not just the bucket
 * subject: the throttle (which must count a probe for a nonexistent account too) and the failure
 * audit (which must not persist an identifier that matched nothing — see attemptDigest). Resolving
 * once and passing the account along keeps the pre-authentication database work an anonymous caller
 * can drive at exactly what it was.
 */
async function findAccountByIdentifier(identifier: any) {
    try {
        const User = require('../models/User');
        // The same resolution as User.authenticate: an '@' identifier is an email first, so a legacy
        // login shaped like an address can never shadow (and lock out) the account that owns it.
        return (await User.findByIdentifier(identifier)) || null;
    } catch { return null; }
}

async function resolveLockIdentifier(identifier: any) {
    const u = await findAccountByIdentifier(identifier);
    return u ? u.userLogin : identifier;
}

// Lazily-resolved shared store client (null on single-node or if Redis isn't configured).
function _lockStore() {
    try {
        const cache = require('../core/cache');
        return cache.getClient() || null;
    } catch {
        return null;
    }
}
const _failsRedisKey = (key: string) => `wjlock:fails:${key}`;
const _lockedRedisKey = (key: string) => `wjlock:locked:${key}`;

function _isLoginLockedMem(key: string) {
    const e = _loginFails.get(key);
    return !!(e && e.lockedUntil && e.lockedUntil > Date.now());
}

async function isLoginLocked(u: any) {
    const key = _loginKey(u);
    // A count-only purpose HAS no lock: nothing arms one (see recordLoginFail), so reading one here would
    // be a reader pointing at nothing. Answering false rather than throwing keeps a mistaken call site
    // fail-OPEN — the direction that can only lose throttling, never take a hostage — and the derived gate
    // in anonymous-entry-channels.test.ts is what turns such a call site red instead.
    if (!isLockingKey(key)) return false;
    const client = _lockStore();
    if (client) {
        try {
            const locked = await client.get(_lockedRedisKey(key));
            return !!locked;
        } catch {
            // Redis hiccup → fall through to the in-memory view (fail-safe: still throttles single node).
        }
    }
    return _isLoginLockedMem(key);
}

async function recordLoginFail(u: any) {
    const key = _loginKey(u);
    // ARMING IS THE HALF THAT WAS LEFT BEHIND. On a count-only purpose this records the failure (so
    // payFailureDelay keeps escalating) and stops there: no lockedUntil, no `wjlock:locked:` key. A door
    // that only ever waits therefore cannot manufacture a refusal for anybody — not for itself, and above
    // all not for a neighbouring door that still reads a lock.
    const arms = isLockingKey(key);
    const now = Date.now();
    const client = _lockStore();
    if (client) {
        try {
            const failKey = _failsRedisKey(key);
            const lockTtlSec = Math.ceil(LOGIN_LOCK_MS / 1000);
            const count = await client.incr(failKey);
            // (Re)set the sliding-window expiry on the counter each failure.
            await client.expire(failKey, lockTtlSec);
            if (arms && count >= LOGIN_MAX_FAILS) {
                await client.set(_lockedRedisKey(key), '1', 'PX', LOGIN_LOCK_MS);
            }
            return;
        } catch {
            // Redis hiccup → record in-memory instead so this node still throttles.
        }
    }
    let e = _loginFails.get(key);
    if (!e || (now - e.firstFailAt) > LOGIN_LOCK_MS) e = { count: 0, firstFailAt: now, lockedUntil: 0 };
    e.count++;
    if (arms && e.count >= LOGIN_MAX_FAILS) e.lockedUntil = now + LOGIN_LOCK_MS;
    _loginFails.set(key, e);
    _sweepLoginFails();
}

/**
 * Bound `_loginFails`. Its keys are chosen by an anonymous caller (the login bucket's subject is the
 * submitted identifier, on purpose), and nothing ever removed an entry that was never read again — so a
 * spray of never-repeated usernames grew the map monotonically for the life of the process. Sweep lazily
 * and only when the map is already large, so the common path stays O(1); entries are dropped by their OWN
 * window, exactly as _loginFailCountMem would have dropped them on a read that never comes.
 */
const LOGIN_FAILS_SOFT_CAP = 5000;
function _sweepLoginFails(): void {
    if (_loginFails.size <= LOGIN_FAILS_SOFT_CAP) return;
    const now = Date.now();
    for (const [k, e] of _loginFails) {
        if ((now - e.firstFailAt) > LOGIN_LOCK_MS && !(e.lockedUntil > now)) _loginFails.delete(k);
    }
}

function _loginFailCountMem(key: string): number {
    const e = _loginFails.get(key);
    if (!e) return 0;
    if ((Date.now() - e.firstFailAt) > LOGIN_LOCK_MS) { _loginFails.delete(key); return 0; }
    return e.count;
}

/** Failures recorded for a bucket inside its window. Read-only view; same store precedence as the rest. */
async function loginFailCount(u: any): Promise<number> {
    const key = _loginKey(u);
    const client = _lockStore();
    if (client) {
        try { return Number(await client.get(_failsRedisKey(key))) || 0; } catch { /* hiccup → mem view */ }
    }
    return _loginFailCountMem(key);
}

/**
 * Pay for the failures already on a bucket with a bounded, escalating WAIT instead of refusing.
 *
 * A LOCK on a door whose only key is a correct second factor is a hostage: the owner cannot clear it and
 * has no recovery path, so "too many attempts" answers the right code exactly as it answers the wrong
 * one. That is the class routes/users.ts's sudo gate exists to state, and these doors are its neighbours.
 * The ladder is `sudoDelayMs` ITSELF (required lazily, as requireSudoPassword already is) rather than a
 * second copy of the same constants, so the two cannot drift apart.
 *
 * CALL IT INSIDE THE SLOT, NEVER BEFORE IT. routes/users.ts:634 states the rule and obeys it; the first
 * copy of this helper did not, and the difference is the whole point of the primitive: paid outside the
 * slot, 24 concurrent guesses all sleep in PARALLEL and finish in one delay's time (measured: 8.1 s for a
 * ladder that should have cost 64 s), so the wait bounds latency instead of throughput and buys nothing.
 * Paid inside it, at most MAX_LOGIN_INFLIGHT guesses are asleep at once, which is also the only thing
 * that bounds how many sleeping requests can pile up holding a socket and a timer.
 */
async function payFailureDelay(bucket: string): Promise<void> {
    const ms = require('./users').sudoDelayMs(await loginFailCount(bucket));
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

async function clearLoginFails(u: any) {
    const key = _loginKey(u);
    const client = _lockStore();
    if (client) {
        try {
            await client.del(_failsRedisKey(key), _lockedRedisKey(key));
        } catch {
            // ignore — clearing is best-effort; the TTL will expire the keys anyway.
        }
    }
    _loginFails.delete(key);
}

// Atomically reserve one in-flight authentication slot for this account BEFORE the bcrypt compare.
// Returns false when the account already has MAX_LOGIN_INFLIGHT authentications in flight — the caller
// must then reject WITHOUT running bcrypt. A short TTL (Redis) / timestamp (mem) is the safety net so a
// crashed request can't leak a slot permanently. Fail-open on a store hiccup (never hard-block login).
async function beginLoginAttempt(u: any): Promise<boolean> {
    const key = _loginKey(u);
    const client = _lockStore();
    if (client) {
        try {
            const k = _inflightRedisKey(key);
            const n = await client.incr(k);
            await client.expire(k, 30);
            if (n > MAX_LOGIN_INFLIGHT) { try { await client.decr(k); } catch { /* ignore */ } return false; }
            return true;
        } catch { /* Redis hiccup → mem */ }
    }
    const now = Date.now();
    let e = _inflightMem.get(key);
    if (!e || (now - e.ts) > 30000) e = { n: 0, ts: now }; // stale entry → reset (crash-leak safety)
    if (e.n >= MAX_LOGIN_INFLIGHT) { _inflightMem.set(key, e); return false; }
    e.n++; e.ts = now; _inflightMem.set(key, e);
    return true;
}

async function endLoginAttempt(u: any): Promise<void> {
    const key = _loginKey(u);
    const client = _lockStore();
    if (client) {
        try {
            const k = _inflightRedisKey(key);
            const n = await client.decr(k);
            if (n < 0) { try { await client.set(k, '0'); } catch { /* ignore */ } }
            return;
        } catch { /* Redis hiccup → mem */ }
    }
    const e = _inflightMem.get(key);
    if (!e) return;
    e.n = Math.max(0, e.n - 1);
    // DELETE at zero rather than rewrite (routes/users.ts's sudoEndAttempt is the model). Rewriting left
    // one entry per key ever seen, and these keys are attacker-chosen, so the map only ever grew.
    if (e.n === 0) _inflightMem.delete(key); else _inflightMem.set(key, e);
}

// Cookie configuration for secure HttpOnly tokens.
//
// The definition MOVED to middleware/auth.ts (sessionCookieOptions). It is not a style preference: the
// `wjs_csrf` double-submit cookie has to be set with exactly the same secure/sameSite/path as the
// session cookie, and the only way that cannot drift is for the CSRF options to be derived from the
// session options at the single door that issues both (issueSessionCookie). Keeping a second copy of
// the derivation here is what would let an operator's HTTPS site end up with a `secure` session cookie
// and a non-`secure` CSRF cookie. Called per request rather than snapshotted at module load, so a
// config change (installer, tests) is not frozen into the first require of this file — and WITH the
// request, because `secure` now depends on which of the site's addresses the cookie is set for.
const COOKIE_OPTIONS = (req: Request, remember = sessionRemembered(req)): CookieOptions => sessionCookieOptions(req, remember);

/**
 * «Remember me» on the sign-in form. Only an explicit "no" (false, "0", "false", "off") gives a
 * browser-session cookie; an absent field keeps the persistent one, so API clients and older forms
 * behave as before.
 */
function rememberChoice(body: any): boolean {
    const v = body ? body.remember : undefined;
    if (v === false || v === 0) return false;
    return !(typeof v === 'string' && ['0', 'false', 'off', 'no'].includes(v.trim().toLowerCase()));
}

/**
 * GET /auth/me is the first call the admin makes, and an anonymous caller gets 401 — which the login
 * screen reads as "show the form". On an address where the sign-in rule refuses (an https site reached
 * over plain http, an IP that is not enabled for sign-in), rendering the form means the visitor types a
 * password that crosses the wire before the 403 can say why (REDTEAM R13). So every 401 from this route
 * carries `data.signIn` (and `data.signInRefused` with the reason when it is false), and the client can
 * show "open the site at its main address" instead of a form. Only 401 bodies are decorated: a signed-in
 * caller's user object is returned exactly as before.
 */
function withSignInEligibility(req: Request, res: Response, next: () => void): void {
    const refused = signInRefusal(req);
    const json = res.json.bind(res);
    res.json = (body: any) => {
        if (res.statusCode === 401 && body && typeof body === 'object' && body.data && typeof body.data === 'object') {
            return json({ ...body, data: { ...body.data, signIn: refused === null, ...(refused ? { signInRefused: refused } : {}) } });
        }
        return json(body);
    };
    next();
}

/**
 * @swagger
 * tags:
 *   name: Auth
 *   description: User authentication and token management
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     RestError:
 *       type: object
 *       description: The uniform WordJS REST error envelope.
 *       properties:
 *         code:
 *           type: string
 *           description: Machine-readable error code, e.g. rest_invalid_param.
 *         message:
 *           type: string
 *         data:
 *           type: object
 *           properties:
 *             status:
 *               type: integer
 *     MfaStatus:
 *       type: object
 *       description: Compliance of one account against the admin-enforced MFA-by-role policy.
 *       properties:
 *         required:
 *           type: boolean
 *           description: The account's role is listed in the policy.
 *         enabled:
 *           type: boolean
 *           description: The account has TOTP enrolled.
 *         enforced:
 *           type: boolean
 *           description: Required, not enrolled and past the grace deadline — requests are refused with mfa_enrollment_required.
 *         withinGrace:
 *           type: boolean
 *         graceDeadline:
 *           type: integer
 *           nullable: true
 *           description: Epoch seconds, or null when the account is not subject to the policy.
 *     MfaPolicy:
 *       type: object
 *       properties:
 *         requiredRoles:
 *           type: array
 *           items:
 *             type: string
 *         graceDays:
 *           type: integer
 *         enforcedAt:
 *           type: integer
 *           nullable: true
 *           description: Epoch seconds at which enforcement started, or null while no role requires MFA.
 *         enforceForApiTokens:
 *           type: boolean
 *           description: >-
 *             Off by default. When off, a `wjt_` API token is exempt from the compliance gate even if its
 *             owner's role requires 2FA; when on, a token whose owner is past grace and not enrolled is
 *             refused with mfa_enrollment_required. Independently of this flag, POST /auth/tokens requires
 *             a required-role user to be enrolled AND to have signed in with the second factor (or send a
 *             fresh code) before a token can be minted.
 *     MfaTokenExposure:
 *       type: object
 *       description: >-
 *         Counts (never token data) of ACTIVE API tokens and live AI agent connections the policy
 *         reaches. All zero while no role requires MFA.
 *       properties:
 *         requiredRoleTokens:
 *           type: integer
 *           description: Active tokens and live agent connections owned by users whose role requires 2FA.
 *         unenrolledOwnerTokens:
 *           type: integer
 *           description: >-
 *             Of those, tokens whose owner has NOT enrolled in 2FA. With enforceForApiTokens off these keep
 *             working without a second factor ever being used.
 *         unenrolledOwners:
 *           type: integer
 *           description: How many distinct un-enrolled owners hold those tokens.
 *     ApiTokenSummary:
 *       type: object
 *       description: API token metadata. The secret itself is returned once, by POST /auth/tokens, and never again.
 *       properties:
 *         id:
 *           type: integer
 *         name:
 *           type: string
 *           nullable: true
 *         tokenPrefix:
 *           type: string
 *         scopes:
 *           type: array
 *           items:
 *             type: string
 *         lastUsedAt:
 *           type: integer
 *           nullable: true
 *         expiresAt:
 *           type: integer
 *           nullable: true
 *         revoked:
 *           type: boolean
 *         createdAt:
 *           type: string
 */
/**
 * @swagger
 * /auth/register:
 *   post:
 *     summary: Register a new user
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [username, email, password]
 *             properties:
 *               username:
 *                 type: string
 *               email:
 *                 type: string
 *               password:
 *                 type: string
 *                 minLength: 8
 *               displayName:
 *                 type: string
*     responses:
 *       201:
 *         description: >-
 *           Account created and a session cookie issued — unless email verification is required, in which
 *           case NOTHING is created yet: the registration waits until POST /auth/verify-email consumes the
 *           emailed token, which creates the account (no username is taken and no account can log in
 *           before that). With verification required the body is `{ verificationRequired, message }` (no
 *           `user`), and an email that already has an account gets that same answer and leaves the same
 *           state (its owner is notified instead).
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *                 verificationRequired:
 *                   type: boolean
 *                   description: Present and true only when the account must verify its email before logging in.
 *                 message:
 *                   type: string
 *       400:
 *         description: >-
 *           rest_missing_param (username/email/password absent), rest_invalid_param (a username, email,
 *           password or displayName that is not a string, bad email format, a username outside
 *           letters/digits/. _ - or longer than 60 characters, password shorter than 8 or longer than 72
 *           characters) or rest_user_exists (one generic message for a taken username or
 *           email; a taken email answers 201 instead when email verification is required).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           rest_cannot_register (self-registration is disabled site-wide),
 *           rest_reserved_mail_domain / rest_mailbox_address_locked when the requested address belongs to
 *           the site's own mail domain — those are provisioned by an administrator, never claimed here —
 *           or rest_insecure_transport when this address may not mint a session (data.reason is
 *           `transport` for plain http on an https site, `address` for an address not enabled for
 *           sign-in); it is answered before anything in the body is looked at.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: Rate limited by the strict per-IP auth limiter.
 *       503:
 *         description: >-
 *           rest_address_retiring — this address was retired a few seconds ago (removed and added back,
 *           or the IP policy narrowed and widened again), and a session started on it now would already
 *           be ended. Carries Retry-After (data.retryAfter, seconds); answered before the body is looked at.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *     security: []
 */
router.post('/register', asyncHandler(async (req: Request, res: Response) => {
    // The sign-in rule first (REDTEAM R13): on an address that may not mint a session, refuse before an
    // account is created and before the password is looked at — issueSessionCookie would refuse anyway,
    // but only after the account existed and the password had been processed. The same for an address
    // whose sessions are still being ended (rest_address_retiring).
    if (refuseInsecureSignIn(req, res)) return;
    if (refuseRetiringSignIn(req, res)) return;
    // One boolean reading (core/options toBooleanOption): 'off', 'false' and the like are OFF, and a value
    // it cannot read keeps registration closed.
    const registrationAllowed = require('../core/options').toBooleanOption(await getOption('users_can_register', 0), false);
    if (!registrationAllowed) {
        return res.status(403).json({
            code: 'rest_cannot_register',
            message: 'User registration is currently disabled.',
            data: { status: 403 }
        });
    }

    const { username, email, password, displayName } = req.body;

    if (!username || !email || !password) {
        return res.status(400).json({
            code: 'rest_missing_param',
            message: 'Username, email, and password are required.',
            data: { status: 400 }
        });
    }

    // THE TYPES, BEFORE ANY OF THEM IS READ. `{"password": true}` (or a number, or an 8-element array)
    // passed both length checks below — `true.length` is undefined, and `undefined < 8` and
    // `undefined > 72` are both false — and then split on the address: a taken one answered the
    // anti-enumeration 201 before anything was hashed, a free one reached bcrypt with a non-string and
    // answered 500 ("Illegal arguments"), creating nothing and using up nothing. One request, no side
    // effect, a yes/no on any address. Every field is a string here, or the request is a 400.
    if (typeof username !== 'string' || typeof email !== 'string' || typeof password !== 'string'
        || (displayName !== undefined && displayName !== null && typeof displayName !== 'string')) {
        return res.status(400).json({
            code: 'rest_invalid_param',
            message: 'Username, email, password and display name must be strings.',
            data: { status: 400 }
        });
    }
    // The display name every account write stores (routes/users.ts displayNameOrRefuse): no markup, trimmed, capped.
    const shownName = require('./users').displayNameOrRefuse(res, displayName);
    if (!shownName) return;

    // Validate email format — shared, length-capped validator (ReDoS-safe on unbounded input)
    if (!isValidAddress(email)) {
        return res.status(400).json({
            code: 'rest_invalid_param',
            message: 'Invalid email format.',
            data: { status: 400 }
        });
    }

    // SECURITY (anonymous claim of an organisation address). This handler is UNAUTHENTICATED, and when
    // the operator turns `users_can_register` on it took the address verbatim. An attacker could register
    // ceo@<site email domain> and become the account a plugin delivering the site's mail matches that
    // address's inbound mail against. Addresses on the site's own domain are assigned by an administrator,
    // never claimed at the door. Same helper as the two self-service PUT routes (`null` target: there is
    // no account yet).
    const emailRefusal = await refuseSelfServiceEmailChange(null, email);
    if (emailRefusal) return res.status(403).json(emailRefusal);

    // Validate password strength
    if (password.length < 8) {
        return res.status(400).json({
            code: 'rest_invalid_param',
            message: 'Password must be at least 8 characters.',
            data: { status: 400 }
        });
    }

    // bcrypt's limit is 72 BYTES (User.passwordTooLong), not 72 characters.
    if (User.passwordTooLong(password)) {
        return res.status(400).json({
            code: 'rest_password_too_long',
            message: User.PASSWORD_TOO_LONG_MESSAGE,
            data: { status: 400 }
        });
    }

    // The username rule (models/User.ts): no '@', no whitespace, at most 60 characters. Checked here only
    // to answer a 400 — User.create enforces it for every caller.
    const usernameProblem = User.usernameError(username);
    if (usernameProblem) {
        return res.status(400).json({ code: 'rest_invalid_param', message: usernameProblem, data: { status: 400 } });
    }

    // ACCOUNT ENUMERATION. This endpoint used to answer "Email already exists" / "Username already exists"
    // verbatim, a free oracle for whether an address has an account here — while login, forgot-password and
    // /users/me answer uniformly. Now:
    //   · with email verification ON, an address that already has an account gets the SAME 201 as a new one
    //     (no cookie either way, no `user` in either body), and its owner gets a short notice instead of a
    //     verification link — only the mailbox owner learns anything. The SAME STATE, too: see below;
    //   · otherwise, and for a taken USERNAME, one generic 400. A username's availability is inherently
    //     observable (it must be unique, and it is shown on public surfaces); an email's no longer is when
    //     verification is on. With verification off a fresh username + a taken email still fails — the
    //     residual, documented in documentation/security.md.
    const verificationRequired = await emailVerificationRequired();
    const VERIFY_MESSAGE = 'Check your email for a verification link before logging in.';
    const registrationFailed = () => res.status(400).json({
        code: 'rest_user_exists',
        message: 'Registration failed: that username or email address cannot be used.',
        data: { status: 400 }
    });

    if (verificationRequired) {
        // NOTHING IS CREATED UNTIL THE LINK IS FOLLOWED (core/pending-registrations). The two 201s used to
        // be identical while the state behind them was not: a free address got an unverified account named
        // after the submitted username, a taken one got nothing. So the NEXT request told them apart —
        // logging in as that username answered 403 rest_email_unverified (an account exists: the address was
        // free) or 401 (nothing was created: the address has an account), and registering the same username
        // again with a throwaway address answered 400 (taken) or 201 (free). Now neither branch creates a
        // users row or takes a username; the registration waits, keyed by its link's token, and
        // POST /auth/verify-email creates the account.
        let canonicalEmail = '';
        let emailTaken = false;
        try {
            canonicalEmail = await User.assertNewIdentity(username, email);
        } catch (error) {
            if (error && error.code === 'username_taken') {
                await User.hashPassword(password); // the same cost as every other answer
                return registrationFailed();
            }
            if (!(error && error.code === 'email_taken')) throw error;
            emailTaken = true;
        }

        // FROM HERE ON, THE TWO BRANCHES MUST BE INDISTINGUISHABLE TO THE CALLER: the same hashing cost,
        // the same 201, and nothing a later request can find. A failure past this point (storing the
        // registration, the mail system) is logged and answered with that same 201 — letting the fresh
        // path fail differently from the taken one is exactly the oracle the body equality was meant to
        // remove (the account owner can register again; the caller learns nothing either way).
        const passwordHash = await User.hashPassword(password);
        // The paced half: storing the registration and handing a message to the mail system (fresh) or
        // only the message (taken) — see settleAtUniformPace.
        await settleAtUniformPace(Date.now(), 'register', async () => {
            // Account mail (core/account-mail) through the editable templates (core/email-templates): the
            // built-in transport, or a provider plugin only if an administrator allowed it. The answer does not
            // wait on (or time) the relay — see settleAtUniformPace. Every value is escaped by the
            // renderer (the login is chosen by an anonymous caller), and the link is drawn by the layout:
            // no edit of the template can drop it or move the token into another field.
            const emailTemplates = require('../core/email-templates');
            const lang = emailTemplates.langFromRequest(req);
            if (emailTaken) {
                // assertNewIdentity checks the username first, so this username is free: the only thing that
                // collided is the address. Tell its owner, not the caller.
                await emailTemplates.sendTemplated('account.signup_attempt', String(email).trim().toLowerCase(), { lang });
            } else {
                const raw = await createPendingRegistration({
                    username,
                    email: canonicalEmail,
                    passwordHash,
                    displayName: shownName.value || username
                }, VERIFY_TTL_MS);
                // The site's link base (core/site-address) — never this request's Host: whoever calls this
                // endpoint must not be able to choose which host receives the verification token.
                const link = `${await linkBase()}/verify-email?token=${raw}`;
                await emailTemplates.sendTemplated('account.verify_email', String(email).trim().toLowerCase(), {
                    lang,
                    values: { user_name: username, expires: emailTemplates.durationText(VERIFY_TTL_MS, lang) },
                    actionUrl: link,
                });
            }
        });

        // No session cookie and no `user`: the body is the one an already-registered address gets.
        return res.status(201).json({ verificationRequired: true, message: VERIFY_MESSAGE });
    }

    // Verification OFF: the account is created, active, and signed in at once.
    let user: any;
    try {
        // Never a role that runs the site (core/registration-settings signupRole).
        const defaultRole = await require('../core/registration-settings').signupRole();
        user = await User.create({
            username,
            email,
            password,
            displayName: shownName.value || username,
            role: defaultRole
        });
    } catch (error) {
        if (!String(error && error.message).includes('already exists')) throw error;
        // A taken identity skips create()'s bcrypt hash; burn the same cost so the answer's timing does not
        // say which branch ran.
        await User.hashPassword(password);
        return registrationFailed();
    }
    // Self-service sign-up is an account creation like the admin path's `user.create` — same row, so
    // "who joined, and how" is one query (and outgoing webhooks see every new account, not just some).
    await recordAudit(user.id, 'user.create', 'user', user.id, { via: 'register' });

    const token = generateToken(user, req);
    if (issueSessionCookie(req, res, token, COOKIE_OPTIONS(req))) return;

    res.status(201).json({ user: user.toJSON() });
}));

/**
 * @swagger
 * /auth/login:
 *   post:
 *     summary: Login user
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [username, password]
 *             properties:
 *               username:
 *                 type: string
 *               password:
 *                 type: string
 *               remember:
 *                 type: boolean
 *                 default: true
 *                 description: >-
 *                   «Remember me». false issues a browser-session cookie (ended when the browser closes) and
 *                   every refresh of that session keeps it; true or absent keeps the 7-day cookie. With
 *                   two-factor authentication the choice is carried to POST /auth/mfa.
*     responses:
 *       200:
 *         description: >-
 *           Either the login COMPLETED (a session cookie was issued and the body carries the user), or a
 *           second factor is owed — in which case the body is only mfaRequired plus a short-lived
 *           mfaToken that must be exchanged at POST /auth/mfa. Both cases are 200.
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - type: object
 *                   title: Session issued
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     mfa:
 *                       $ref: '#/components/schemas/MfaStatus'
 *                 - type: object
 *                   title: Second factor required
 *                   required: [mfaRequired, mfaToken]
 *                   properties:
 *                     mfaRequired:
 *                       type: boolean
 *                     mfaToken:
 *                       type: string
 *                       description: Short-lived signed challenge proving the password step passed.
 *       400:
 *         description: "rest_missing_param — username or password absent."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       401:
 *         description: "rest_invalid_credentials — deliberately identical for an unknown user and a wrong password."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           rest_email_unverified — the password was correct but the account has not confirmed its email
 *           address yet. Or rest_insecure_transport — this address may not mint a session (data.reason
 *           is `transport` for plain http on an https site, `address` for an address not enabled for
 *           sign-in); answered before the credentials are evaluated.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: >-
 *           rest_login_throttled (escalating per-IP-and-account lockout, or too many simultaneous
 *           attempts for this account) or rest_account_locked (account-wide backstop). Carries Retry-After.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       503:
 *         description: >-
 *           rest_address_retiring — this address was retired a few seconds ago (removed and added back,
 *           or the IP policy narrowed and widened again), and a session started on it now would already
 *           be ended. Carries Retry-After (data.retryAfter, seconds); answered before the credentials are
 *           evaluated.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *     security: []
 */
router.post('/login', asyncHandler(async (req: Request, res: Response) => {
    // The sign-in rule BEFORE the credentials are evaluated (REDTEAM R13): on an address that may not
    // mint a session there is no point verifying a password, counting a failure against the account or
    // handing out an MFA challenge — the session could never be issued here. Nor on an address whose
    // sessions are still being ended (retired seconds ago): that session would be dead on arrival.
    if (refuseInsecureSignIn(req, res)) return;
    if (refuseRetiringSignIn(req, res)) return;
    const { username, password } = req.body;

    if (!username || !password) {
        return res.status(400).json({
            code: 'rest_missing_param',
            message: 'Username and password are required.',
            data: { status: 400 }
        });
    }

    // Resolved ONCE: the throttle bucket needs the account below, and so does the failure audit in the
    // catch — where whether the identifier named a real account decides whether it is safe to store.
    const account = await findAccountByIdentifier(username);
    // lockBucket, not the bare identifier: this is the ONE bucket whose subject the caller chooses, so it
    // must be confined to its own purpose or it IS the whole store (see the note above lockBucket).
    // The subject is resolveLockIdentifier's, unchanged: the account's canonical login when the
    // identifier names one, and the submitted string when it does not — deliberately, so a probe for a
    // nonexistent account is still counted.
    const lockId = lockBucket('login', account ? account.userLogin : username);
    // Honest client IP: the TCP peer unless a proxy is genuinely trusted (core/client-ip). Keying the
    // per-(IP+account) throttle on req.ip let a monolith client rotate X-Forwarded-For to mint a fresh
    // bucket every attempt and evade this lockout entirely (audit 2026-08-08 P1).
    const ip = clientIp(req);
    // ...and the throttle keys on that address's rate-limit identity (core/client-ip ipBucket): an IPv6
    // client is its /64, or every address it owns would be a fresh ladder. The audit lines keep `ip`.
    const throttleKey = clientIpBucket(req);

    // Per-(IP + account) escalating gate (5→10→30→60→60 min by default). Refuses THIS IP for THIS
    // account only, so other users on a shared IP are unaffected.
    const gate = await loginThrottle.check(throttleKey, lockId);
    if (gate.blocked) {
        const mins = Math.ceil(gate.retryAfterMs / 60000);
        res.set('Retry-After', String(Math.ceil(gate.retryAfterMs / 1000)));
        return res.status(429).json({
            code: 'rest_login_throttled',
            message: `Too many failed attempts for this account from your location. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
            data: { status: 429, retryAfterMs: gate.retryAfterMs }
        });
    }

    // Account-wide backstop (AUTH-A3: distributed attack on one account from many IPs).
    if (await isLoginLocked(lockId)) {
        return res.status(429).json({
            code: 'rest_account_locked',
            message: 'Account temporarily locked due to too many failed attempts. Try again later.',
            data: { status: 429 }
        });
    }

    // Concurrency backstop for the check→arm race above: cap simultaneous in-flight authentications for
    // this account so a burst of parallel guesses can't all clear isLoginLocked before the lock arms.
    if (!(await beginLoginAttempt(lockId))) {
        res.set('Retry-After', '1');
        return res.status(429).json({
            code: 'rest_login_throttled',
            message: 'Too many simultaneous login attempts for this account. Try again in a moment.',
            data: { status: 429 }
        });
    }

    try {
        const user = await User.authenticate(username, password);
        // A network administrator's handoff account never signs in by itself (core/network-handoff): it
        // answers exactly like a wrong password, and counts as one.
        if (networkHandoff.isHandoffAccount(user)) throw new Error('Invalid credentials');
        await clearLoginFails(lockId);
        // The owner proved the password: the account's code ceiling at the session doors starts over.
        await clearMfaCeiling(user.id);
        // Successful password → reset the escalation ladder for this IP+account.
        await loginThrottle.succeed(throttleKey, lockId);

        // EMAIL VERIFICATION gate: an account self-registered while verification was required, by a version
        // that created the account BEFORE the address was confirmed, carries `email_verification_pending='1'`
        // until it confirms its email. (Registrations no longer create an account until the link is
        // followed — core/pending-registrations — so no new account gets the flag.) The password is correct
        // (so this is NOT a brute-force attempt — the throttle was already cleared above), but the
        // account is not yet active. Refuse with a distinct code the login UI can act on. Admin-created
        // and pre-feature accounts never carry this flag, so they are unaffected.
        if (String(await User.getMeta(user.id, 'email_verification_pending')) === '1') {
            return res.status(403).json({
                code: 'rest_email_unverified',
                message: 'Please verify your email address before logging in. Check your inbox for the verification link.',
                data: { status: 403 }
            });
        }

        // Second factor: if the account has MFA enabled, do NOT issue the session yet. Return a short-lived
        // challenge token; the client must call POST /auth/mfa with a valid TOTP or backup code to finish.
        if (await mfa.isEnabled(user.id)) {
            return res.json({ mfaRequired: true, mfaToken: mfa.signChallenge(user.id, { remember: rememberChoice(req.body) }) });
        }

        // A COMPLETED login — recorded where the session is actually issued, never where the password
        // merely checked out. The MFA branch above returns a challenge, not a session; its success is
        // recorded by POST /auth/mfa, which is the handler that finishes that login.
        await recordAudit(user.id, 'auth.login.success', 'user', user.id, {
            username: auditText(user.userLogin), method: 'password', ip: auditText(ip, 45)
        });

        const remember = rememberChoice(req.body);
        const token = generateToken(user, req, { remember });
        if (issueSessionCookie(req, res, token, COOKIE_OPTIONS(req, remember))) return;
        res.json({ user: user.toJSON(), mfa: await mfa.evaluate(user) });
    } catch (error) {
        await recordLoginFail(lockId);
        // THE ATTEMPTED ACCOUNT, NEVER THE PASSWORD — the whole point of recording a failure is to see
        // WHICH account is being guessed, and half of "wrong password" reports is the account name. The
        // password is not passed to recordAudit at all (rather than relying on sanitizeDetail's
        // secret-key filter to catch it downstream), and the actor is null: nobody authenticated here.
        //
        // ...AND NOT A PASSWORD TYPED INTO THE USERNAME BOX. "Never the password" was true of the
        // `password` FIELD and false of the row: an identifier that matches no account is very often a
        // credential in the wrong box, and it used to be stored verbatim in `detail` and in `target_id`,
        // where every administrator can read it for the 365 days retention keeps. So the raw string is
        // recorded only when it resolves to a real account (in which case it is that account's own
        // login, which the log may name); anything else is recorded as a keyed digest, which still
        // answers "is the same unknown identifier being tried over and over?" — see attemptDigest.
        //
        // ONLY THE CREDENTIAL CHECK IS RECORDED, not the 429s above it. The throttle refusals are the
        // branch an attacker can drive at will; keeping them out means the audit write rate for a
        // brute-force run is bounded by the lockout ladder rather than by the attacker.
        const knownLogin = account ? auditText(account.userLogin) : null;
        const digest = knownLogin ? null : attemptDigest(username);
        await recordAudit(
            null, 'auth.login.failure', 'user',
            knownLogin || `hmac:${digest}`,
            knownLogin
                ? { username: knownLogin, ip: auditText(ip, 45) }
                // NOT `usernameHash`: sanitizeDetail drops any key matching /hash/ as secret-named, so
                // that spelling would silently store nothing at all.
                : { usernameDigest: digest, unknownAccount: true, ip: auditText(ip, 45) }
        );
        // Advance the per-(IP+account) escalation ladder; this attempt still answers 401 (a later
        // attempt gets the 429), matching the account-lockout flow above.
        await loginThrottle.fail(throttleKey, lockId);
        return res.status(401).json({
            code: 'rest_invalid_credentials',
            message: 'Invalid username or password.',
            data: { status: 401 }
        });
    } finally {
        // Release the in-flight slot whether we succeeded, failed, or threw — never leak a slot.
        await endLoginAttempt(lockId);
    }
}));

/**
 * GET /auth/me
 * Get current user
 */
/**
 * @swagger
 * /auth/me:
 *   get:
 *     summary: Get the authenticated user
 *     description: >-
 *       The user object is returned UNWRAPPED, with one extra top-level `mfa` key describing the
 *       account's two-factor status.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The current user plus two-factor status
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/User'
 *                 - type: object
 *                   properties:
 *                     mfa:
 *                       $ref: '#/components/schemas/MfaStatus'
 *                     roleName:
 *                       type: string
 *                       nullable: true
 *                       description: >-
 *                         The display name of the user's role in the roles registry (a custom role's or a
 *                         plugin role's own name), or null when the role is not in the registry.
 *       401:
 *         description: >-
 *           rest_not_logged_in (or another rest_token_* code) — no valid session cookie, session JWT or API
 *           token. Every 401 here also carries data.signIn: false means this address may not mint a
 *           session (data.signInRefused is `transport` or `address`), so a login screen should point to
 *           the site's main address instead of asking for a password.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.get('/me', withSignInEligibility, authenticate, asyncHandler(async (req: Request, res: Response) => {
    // mfa is an EXTRA top-level key (the client reads /auth/me as the user object directly — do not re-wrap).
    // roleName: the role's display name, so the admin's user chip can say «Equipo de conferencia» instead of
    // the raw slug (GET /roles, where the names live, is administrator-only).
    const role = require('../core/roles').getRole(req.user.role);
    const roleName = role && typeof role.name === 'string' && role.name.trim() ? role.name.trim() : null;
    // Multisite: which part of the network this session is in, so the admin shell offers only what this
    // site has (another site has no plugin or backup screens) and shows the network screen to network
    // administrators. Absent on a single site, so its payload is unchanged.
    const network = require('../core/site-context').multisiteEnabled()
        ? {
            mainSite: require('../core/site-context').currentSiteId() === 1,
            networkAdmin: require('../core/network-auth').isNetworkAdminRequest(req),
        }
        : undefined;
    // A network administrator's handoff session (core/network-handoff): the admin shows who, from where
    // and until when, for as long as it lasts.
    const hof = sessionHandoff(req);
    const handoff = hof ? { networkAdmin: hof.by, from: hof.from, expiresAt: new Date(hof.exp * 1000).toISOString() } : undefined;
    res.json({ ...req.user.toJSON(), mfa: await mfa.evaluate(req.user), roleName, ...(network ? { network } : {}), ...(handoff ? { handoff } : {}) });
}));

/**
 * @swagger
 * /auth/handoff:
 *   post:
 *     summary: Redeem a network administrator's handoff into this site (multisite)
 *     description: >-
 *       Starts a session on this site for the network administrator who opened it from Admin → Network
 *       (POST /network/sites/{id}/handoff on the main site). The one-time token must have been minted for
 *       this site and this address, within the last minute, and never redeemed before; the site must be
 *       active and the network administrator still listed. The session belongs to the site's handoff
 *       account for that network administrator (created on the first handoff, marked, unable to sign in
 *       by password), lasts 30 minutes, cannot be refreshed beyond that, and cannot mint API tokens or
 *       agent connections. Recorded in the site's audit log (auth.network_handoff) and in the network's
 *       (site.handoff.redeemed; a refused redemption as site.handoff.refused). Answers 404 on the main
 *       site and on a single-site install.
 *     tags: [Auth, Network]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token]
 *             properties:
 *               token:
 *                 type: string
 *                 description: The token from the fragment of the URL the network screen opened.
 *     responses:
 *       200:
 *         description: "{ user, handoff: { networkAdmin, from, expiresAt } }; sets the session cookie"
 *       401:
 *         description: >-
 *           network_handoff_invalid (not a handoff token of this site), network_handoff_expired,
 *           network_handoff_used (already redeemed - a replay), network_handoff_wrong_host (sent to another
 *           address of the site)
 *       403:
 *         description: network_handoff_not_admin (no longer a network administrator), or the sign-in rule of this address
 *       404:
 *         description: The main site, or multisite is off
 *       409:
 *         description: network_site_suspended
 *       503:
 *         description: The site is suspended (rest_site_suspended, from the site gate)
 */
router.post('/handoff', asyncHandler(async (req: Request, res: Response) => {
    if (refuseInsecureSignIn(req, res)) return;
    if (refuseRetiringSignIn(req, res)) return;
    const raw = trustedHost(req);
    const hostname = typeof raw === 'string' ? raw.replace(/:\d+$/, '').replace(/^\[|\]$/g, '') : null;
    const ip = clientIp(req);
    let result: any;
    try {
        result = await networkHandoff.redeemHandoff((req.body || {}).token, hostname, { ip: auditText(ip, 45) });
    } catch (e: any) {
        if (e && typeof e.status === 'number' && typeof e.code === 'string') {
            return res.status(e.status).json({ code: e.code, message: e.message, data: { status: e.status } });
        }
        throw e;
    }
    const { user, handoff, expiresAt } = result;
    await recordAudit(user.id, 'auth.network_handoff', 'user', user.id, {
        networkAdmin: auditText(handoff.by), networkAdminId: handoff.uid, from: auditText(handoff.from, 255), ip: auditText(ip, 45), expiresAt,
    });
    const token = generateToken(user, req, { mfa: result.mfa, handoff });
    if (issueSessionCookie(req, res, token, COOKIE_OPTIONS(req))) return;
    res.set('Cache-Control', 'no-store');
    res.json({ user: user.toJSON(), handoff: { networkAdmin: handoff.by, from: handoff.from, expiresAt } });
}));

/**
 * POST /auth/validate
 * Validate token
 */
/**
 * @swagger
 * /auth/validate:
 *   post:
 *     summary: Validate the caller's credentials
 *     description: Answers 200 when the presented session cookie, session JWT or API token still authenticates.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie; Bearer/API-token callers are exempt.
 *     responses:
 *       200:
 *         description: The credential is valid
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 valid:
 *                   type: boolean
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *       401:
 *         description: "rest_not_logged_in — the credential is missing, expired or revoked."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           rest_csrf_token / rest_csrf_invalid (double-submit token or same-origin check failed), or
 *           mfa_enrollment_required when the caller's role requires 2FA and the grace window has expired.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/validate', authenticate, (req: Request, res: Response) => {
    res.json({
        valid: true,
        user: req.user.toJSON()
    });
});

/**
 * POST /auth/refresh
 * Refresh token
 *
 * `authenticate` accepts a `wjt_` API token as readily as a session JWT, so this route used to convert a
 * leaked machine token into a 7-day interactive session cookie — a session that no longer carried
 * req.apiToken and therefore walked straight past `sessionOnly` on /auth/tokens and /auth/mfa/*, and that
 * revoking the token did not cut off. issueSessionCookie refuses the exchange (403) for any headless
 * request; a genuine cookie/JWT session refreshes exactly as before.
 */
/**
 * @swagger
 * /auth/refresh:
 *   post:
 *     summary: Refresh the interactive session
 *     description: >-
 *       Mints a fresh session JWT and re-issues the session cookie together with its `wjs_csrf` partner.
 *       A HEADLESS caller is refused — a leaked `wjt_` API token can never be traded for a 7-day
 *       interactive session.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie.
 *     responses:
 *       200:
 *         description: Session refreshed; a new session cookie is set
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           The caller is headless (an API token may not obtain a session cookie), rest_csrf_token /
 *           rest_csrf_invalid, or mfa_enrollment_required.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       503:
 *         description: >-
 *           rest_address_retiring — the address the session is bound to was retired a few seconds ago, so
 *           the refreshed session would already be ended; no cookie is set. Carries Retry-After.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/refresh', authenticate, (req: Request, res: Response) => {
    // `req` carries the presented session's address binding (set by authenticate), so the new token is
    // never less bound than the old one, whichever address this refresh arrives on (REDTEAM R2).
    const token = generateToken(req.user, req);

    // Update HttpOnly cookie
    if (issueSessionCookie(req, res, token, COOKIE_OPTIONS(req))) return;

    res.json({
        user: req.user.toJSON()
    });
});

/**
 * POST /auth/logout
 * Clear auth cookie
 */
/**
 * @swagger
 * /auth/logout:
 *   post:
 *     summary: Log out
 *     description: >-
 *       Clears the session cookie and its `wjs_csrf` partner, and — when a valid token was presented —
 *       stamps the account's security epoch so every previously issued session JWT stops authenticating.
 *       Succeeds even with no credential at all, in which case nothing is revoked.
 *     tags: [Auth]
 *     security: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when a
 *           VALID session cookie is attached; a request with no cookie (or an unverifiable one) is exempt.
 *     responses:
 *       200:
 *         description: Logged out
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       403:
 *         description: "rest_csrf_token / rest_csrf_invalid — the anti-CSRF checks refused the request."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/logout', asyncHandler(async (req: Request, res: Response) => {
    // Best-effort revocation of THIS session, so the just-cleared token (and any stolen copy of it) can no
    // longer authenticate. It used to stamp the account's security epoch, which ended every session the
    // user had — signing out of one browser signed them out of all of them. Ending all of them is the
    // explicit POST /users/me/sessions/revoke (core/session-revocation). Logout still succeeds without a
    // valid token.
    // Who logged out, when it is knowable. A logout with no valid token revokes nothing and is not an
    // event: recording an anonymous 'auth.logout' on every unauthenticated POST would hand an
    // unauthenticated caller a free row in the audit table.
    let actorId: any = null;
    let scope: 'session' | 'all' | null = null;
    try {
        // sessionCookie(), not req.cookies directly: cookie-parser JSON-decodes any `j:`-prefixed value,
        // so the raw bag can hand back an Array/Object and verifyToken would throw on it. No credential at
        // all verifies as nothing (verifyToken throws), which lands in the catch below like a dead one.
        const token = bearerToken(req) || sessionCookie(req) || '';
        const decoded = verifyToken(token);
        // Only a LIVE session ends its user's sessions — the same test authenticate applies. A token
        // that is already dead (minted on an address the site no longer answers, issued before an
        // earlier logout or password change, or not a session token at all) revokes nothing: whoever
        // holds a dead cookie — the next holder of a retired alias, say — could otherwise sign its owner
        // out everywhere, as often as they liked, while the JWT lived.
        if (decoded && decoded.userId && !decoded.purpose && sessionAddressStillAccepted(decoded)) {
            const user = await User.findById(decoded.userId);
            const revocation = require('../core/session-revocation');
            if (user && !revocation.isSessionRevoked(user, decoded)) {
                scope = await revocation.revokeSession(decoded.userId, decoded);
                actorId = decoded.userId;
            }
        }
    } catch { /* invalid/expired token — nothing to revoke */ }
    if (actorId !== null) {
        await recordAudit(actorId, 'auth.logout', 'user', actorId, { ip: auditText(clientIp(req), 45), scope });
    }
    // Clears BOTH the session cookie and its `wjs_csrf` double-submit partner — one helper, in the same
    // module that issues them, so a future third cookie cannot be left behind here.
    clearSessionCookies(res);
    res.json({ success: true, message: 'Logged out successfully' });
}));

// ---------------------------------------------------------------------------------------------------
// Password recovery ("olvidé mi contraseña")
//
// Self-service reset is offered ONLY when a mail provider is active AND declares itself able to deliver
// — an operator without working outbound mail can't deliver the link, so the flow would strand users.
// The reset link is delivered to the user's RECOVERY address: their personal_email, or their primary
// email when that is external (and therefore reachable). A professional @site-domain mailbox is NEVER
// used — a locked-out user can't read their own WordJS inbox. All responses are uniform (anti-enum).
// ---------------------------------------------------------------------------------------------------
const RESET_TTL_MS = 30 * 60 * 1000; // 30 minutes
// Email-verification links live longer than a reset link — a new user may not open their mail for a while.
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// ─── Single-use token machinery (SHARED by password reset AND email verification) ──────────────────
// One scheme, expressed once: mint a random token, persist only its SHA-256 hash + an expiry, and later
// validate by constant-time hash compare. Both flows store the hash/expiry in user_meta under their own
// keys and consume (blank) them on success, so a link is single-use and never replayable.
function mintSingleUseToken(): { raw: string; hash: string } {
    const raw = crypto.randomBytes(32).toString('hex');
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    return { raw, hash };
}
// True IFF `given` matches `storedHash` and has not expired. Constant-time over the hashes (no timing
// oracle on the token). An empty storedHash (already consumed) or a past expiry is always false.
function singleUseTokenValid(given: string, storedHash: string, expiresMs: number): boolean {
    if (!storedHash || !given || !(Date.now() <= expiresMs)) return false;
    const givenHash = crypto.createHash('sha256').update(String(given)).digest('hex');
    let a: Buffer, b: Buffer;
    try { a = Buffer.from(givenHash, 'hex'); b = Buffer.from(storedHash, 'hex'); } catch { return false; }
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Readiness is checked GENERICALLY — no mail plugin slug is hardcoded, so swapping mail-server for any
// other provider keeps recovery working without touching core. A plugin becomes the provider by calling
// wordjs.provideMail() (which sets global.wordjs_send_mail, and which the host DELETES when that plugin
// unloads — so this fails closed on deactivation), and declares itself configured to deliver externally
// by setting the shared `mail_delivery_ready` option to '1' (a self-hosted MTA sets it once its DNS
// verifies; an external SMTP/relay would set it once its credentials validate).
//
// ACCOUNT MAIL (reset and verification links) has its own rule now — core/account-mail: the built-in SMTP
// transport, or a provider plugin only when an administrator allowed that plugin by name. "Ready" is that
// rule's answer, so recovery and verification are offered only when such a message can actually go out.
async function mailReady(): Promise<boolean> {
    try {
        return await require('../core/account-mail').accountMailReady();
    } catch {
        return false;
    }
}


// EMAIL VERIFICATION on self-registration is OPT-IN and FAIL-CLOSED. It can only be *required* when a
// mail provider can actually deliver the link — exactly the same readiness the reset flow depends on.
// So `require_email_verification=1` resolves to ON only when mailReady(); with no provider it degrades
// to OFF (a newly registered user is created active, as before), because a verification we can never
// deliver would strand every new account. Mirrors password reset's degrade-to-unavailable posture.
async function emailVerificationRequired(): Promise<boolean> {
    try {
        if (!require('../core/options').toBooleanOption(await getOption('require_email_verification', '0'), false)) return false;
        return await mailReady();
    } catch {
        return false;
    }
}

async function siteDomainName(): Promise<string> {
    try { return (await linkHostname()).toLowerCase(); }
    catch { return ''; }
}

// The address we can actually reach for recovery, or '' if none (professional mailbox is unreachable
// while locked out, so it is never a target).
async function recoveryTarget(user: any): Promise<string> {
    const personal = String((await User.getMeta(user.id, 'personal_email')) || '').trim().toLowerCase();
    if (personal) return personal;
    const primary = String(user.userEmail || '').trim().toLowerCase();
    const dom = primary.split('@')[1] || '';
    const site = await siteDomainName();
    if (dom && dom !== site) return primary; // external primary address → reachable
    return '';
}

/**
 * GET /auth/password-reset-available
 * Public probe so the login page shows "Forgot password?" only when self-service reset can actually work.
 */
/**
 * @swagger
 * /auth/password-reset-available:
 *   get:
 *     summary: Can self-service password reset actually work?
 *     description: >-
 *       Public probe so the login page shows "Forgot password?" only when a mail provider is loaded AND
 *       declares itself able to deliver. Reveals nothing about any account.
 *     tags: [Auth]
 *     security: []
 *     responses:
 *       200:
 *         description: Availability of the self-service reset flow
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 available:
 *                   type: boolean
 */
router.get('/password-reset-available', asyncHandler(async (_req: Request, res: Response) => {
    res.json({ available: await mailReady() });
}));

/**
 * POST /auth/forgot-password
 * Body: { login } (username or account email). ALWAYS 200 — never reveals whether the account exists
 * or has a reachable recovery address (anti-enumeration). Rate-limited by authLimiter in index.ts.
 */
/**
 * @swagger
 * /auth/forgot-password:
 *   post:
 *     summary: Request a password-reset link
 *     description: >-
 *       ALWAYS answers 200 with the same body — whether the account exists, has a reachable recovery
 *       address, or mail is unavailable. That uniformity is the anti-enumeration control, so there is no
 *       failure status to document. The link is delivered to the account's personal_email, or to its
 *       primary address when that is external; a mailbox on the site's own domain is never used.
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [login]
 *             properties:
 *               login:
 *                 type: string
 *                 description: Username or account email address.
 *     responses:
 *       200:
 *         description: Uniform acknowledgement
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       403:
 *         description: "rest_csrf_invalid — the same-origin check refused the request."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: Rate limited by the strict per-IP auth limiter.
 */
router.post('/forgot-password', asyncHandler(async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const login = String((req.body && req.body.login) || '').trim();
    const ok = () => res.json({ ok: true, message: 'If an account with a recovery email exists, a reset link has been sent.' });
    if (!login) return ok();
    if (!(await mailReady())) return ok();

    // Everything that depends on whether the account exists runs inside settleAtUniformPace: the answer
    // leaves at the same moment whichever way it went (see there).
    await settleAtUniformPace(startedAt, 'forgot-password', () => sendPasswordReset(req, login));
    return ok();
}));

/** The account-dependent half of POST /auth/forgot-password: find the account, mint the link, send it. */
async function sendPasswordReset(req: Request, login: string): Promise<void> {
    // An '@' identifier is resolved as an EMAIL first (User.findByIdentifier): trying the login first let a
    // username equal to someone else's email receive that person's reset link.
    let user: any;
    try { user = await User.findByIdentifier(login); } catch { user = null; }
    if (!user) return;

    const to = await recoveryTarget(user);
    if (!to) return;

    // Mint a single-use token; persist only its SHA-256 hash + expiry (never the raw token).
    const { raw, hash } = mintSingleUseToken();
    await User.updateMeta(user.id, 'password_reset_hash', hash);
    await User.updateMeta(user.id, 'password_reset_expires', String(Date.now() + RESET_TTL_MS));

    // The site's link base (core/site-address), NEVER the request's Host: an anonymous caller of
    // forgot-password must not choose which of the site's addresses — or any host at all — receives the
    // victim's reset token. Aliases are answered, never used as a link base.
    const base = await linkBase();
    const link = `${base}/reset-password?uid=${user.id}&token=${raw}`;

    try {
        // A reset link is the account: it goes through account mail (core/account-mail), never to a plugin
        // provider an administrator did not allow by name. Detached, so the answer's timing is the same
        // whether or not an account matched. The editable template (core/email-templates) holds the words;
        // the link is the layout's button, outside anything an administrator can edit.
        const emailTemplates = require('../core/email-templates');
        const lang = emailTemplates.langFromRequest(req);
        await emailTemplates.sendTemplated('account.password_reset', to, {
            lang,
            values: { user_name: user.userLogin, expires: emailTemplates.durationText(RESET_TTL_MS, lang) },
            actionUrl: link,
        });
    } catch { /* swallow send errors — keep the response uniform, don't leak mail-infra state */ }
}

/**
 * THE ANSWER LEAVES AT A FIXED PACE. The anonymous account flows (forgot-password, sign-up with email
 * verification) answer the same body whether or not an account matched, but the work behind that body
 * differs — a lookup that finds nothing returns at once, a match writes a token and hands a message to
 * the mail system — and the time to answer told the two apart. Here the answer leaves UNIFORM_ANSWER_MS
 * after `startedAt` whichever branch ran: the work is sized to finish well inside that, so both answers
 * wait for the same floor. Should the work overrun it (a database under heavy load), the answer waits for
 * it, up to UNIFORM_ANSWER_CAP_MS, so a caller is never told "done" before the link exists; past the cap
 * it finishes on its own. Errors are logged, never answered.
 */
const UNIFORM_ANSWER_MS = 800;
const UNIFORM_ANSWER_CAP_MS = 10_000;
async function settleAtUniformPace(startedAt: number, what: string, work: () => Promise<unknown>): Promise<void> {
    const running = Promise.resolve().then(work).catch((e) => { log.warn({ err: e }, `[${what}] background step did not complete`); });
    await new Promise((r) => setTimeout(r, Math.max(0, UNIFORM_ANSWER_MS - (Date.now() - startedAt))));
    let cap: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([running, new Promise((r) => { cap = setTimeout(r, Math.max(0, UNIFORM_ANSWER_CAP_MS - (Date.now() - startedAt))); })]);
    clearTimeout(cap);
}

/**
 * POST /auth/reset-password
 * Body: { uid, token, password }. Consumes the single-use token and revokes all existing sessions.
 * Rate-limited by authLimiter in index.ts.
 */
/**
 * @swagger
 * /auth/reset-password:
 *   post:
 *     summary: Consume a reset link and set a new password
 *     description: >-
 *       The token is single-use and valid for 30 minutes. A successful reset revokes every existing
 *       session of the account.
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [uid, token, password]
 *             properties:
 *               uid:
 *                 type: integer
 *               token:
 *                 type: string
 *               password:
 *                 type: string
 *                 minLength: 8
 *                 maxLength: 72
 *     responses:
 *       200:
 *         description: Password reset
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       400:
 *         description: >-
 *           rest_invalid_reset (missing, unknown, expired or already-consumed link — one uniform answer,
 *           so a bad token never reveals whether the account exists), rest_weak_password (under 8
 *           characters) or rest_password_too_long (over 72 bytes).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: "rest_csrf_invalid — the same-origin check refused the request."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: Rate limited by the strict per-IP auth limiter.
 */
router.post('/reset-password', asyncHandler(async (req: Request, res: Response) => {
    const uid = parseInt((req.body && req.body.uid), 10);
    const token = String((req.body && req.body.token) || '');
    const password = String((req.body && req.body.password) || '');

    const bad = () => res.status(400).json({ code: 'rest_invalid_reset', message: 'This reset link is invalid or has expired. Please request a new one.', data: { status: 400 } });
    if (!uid || !token || !password) return bad();
    if (password.length < 8) return res.status(400).json({ code: 'rest_weak_password', message: 'Password must be at least 8 characters.', data: { status: 400 } });
    if (User.passwordTooLong(password)) return res.status(400).json({ code: 'rest_password_too_long', message: User.PASSWORD_TOO_LONG_MESSAGE, data: { status: 400 } });

    let user: any;
    try { user = await User.findById(uid); } catch { user = null; }
    if (!user) return bad();

    const storedHash = String((await User.getMeta(uid, 'password_reset_hash')) || '');
    const expires = parseInt(String((await User.getMeta(uid, 'password_reset_expires')) || '0'), 10) || 0;
    // Single-use token: constant-time hash compare + expiry (shared helper — same scheme as verify-email).
    if (!singleUseTokenValid(token, storedHash, expires)) return bad();

    // CONSUME the single-use token BEFORE anything is written, atomically: the stored hash is cleared with a
    // compare-and-set on the exact value just checked, and only the request whose clear wins goes on. Two
    // concurrent requests with the same link used to both pass the check and both set a password.
    if (!(await User.compareAndSetMeta(uid, 'password_reset_hash', storedHash, ''))) return bad();
    await User.updateMeta(uid, 'password_reset_expires', '0');
    // User.update() bcrypt-hashes the password AND stamps token_valid_after (revokes every session).
    await User.update(uid, { password });

    // A credential replaced through the anonymous recovery flow, and it revoked every session of that
    // account. The actor IS the account: possession of the emailed single-use token is the only proof
    // this route ever has. Never the password, nor the token — only that the reset happened.
    await recordAudit(uid, 'auth.password.reset', 'user', uid, {
        username: auditText(user.userLogin), via: 'recovery_link', ip: auditText(clientIp(req), 45)
    });
    // Every OTHER administrator hears about it in-app: a reset link reached whoever reads that mailbox (or
    // the transport that carried it), and an unexpected reset is the moment to look. Best-effort.
    require('../core/account-mail').notifyAdminsOfReset(user, clientIp(req)).catch(() => { /* never fails the reset */ });

    res.json({ ok: true, message: 'Your password has been reset. You can now log in with your new password.' });
}));

/**
 * POST /auth/confirm-email-change {uid, token} — follow the link sent to a new address (core/email-change).
 * Possession of the link is the proof: the new mailbox's reader confirms it, signed in or not.
 */
router.post('/confirm-email-change', asyncHandler(async (req: Request, res: Response) => {
    const result = await require('../core/email-change').confirmEmailChange(req.body && req.body.uid, req.body && req.body.token);
    if (!result.ok) {
        if (result.reason === 'unavailable') {
            return res.status(409).json({ code: 'rest_email_change_unavailable', message: "This email address can't be used any more. Ask for the change again with another address.", data: { status: 409 } });
        }
        return res.status(400).json({ code: 'rest_invalid_verification', message: 'This link is invalid or has expired.', data: { status: 400 } });
    }
    await recordAudit(result.userId, 'user.email_change.confirmed', 'user', result.userId, { via: 'email_link', ip: auditText(clientIp(req), 45) });
    res.json({ ok: true, email: result.email });
}));

/**
 * POST /auth/verify-email
 * Body: { token } (a registration made since accounts are created on confirmation) or { uid, token } (an
 * account created unverified before that). Consumes the single-use token and, for a registration, creates
 * the account; for a legacy account, clears `email_verification_pending`. Login works afterwards. Uniform
 * failure for a bad/expired/consumed token. Rate-limited by authLimiter in index.ts.
 */
/**
 * @swagger
 * /auth/verify-email:
 *   post:
 *     summary: Confirm an email address after registration
 *     description: >-
 *       Consumes the single-use token from the registration mail (valid for 24 hours). A link that carries
 *       only `token` belongs to a registration that has not created anything yet: confirming it creates the
 *       account, after which it can log in. A link that also carries `uid` belongs to an account created
 *       unverified by an earlier version; confirming it clears that account's pending flag.
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token]
 *             properties:
 *               uid:
 *                 type: integer
 *                 description: Only in links sent before accounts were created on confirmation.
 *               token:
 *                 type: string
 *     responses:
 *       200:
 *         description: Email verified (and, for a registration, the account created)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       400:
 *         description: >-
 *           rest_invalid_verification — missing, unknown, expired or already-consumed link. One uniform
 *           answer for every failure.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: "rest_csrf_invalid — the same-origin check refused the request."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       409:
 *         description: >-
 *           rest_registration_unavailable — the link was valid, but the username or the address it registers
 *           was taken by another account since (pending registrations reserve nothing). The link is used up;
 *           registering again is the way forward. Only the holder of the emailed token can get this answer.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: Rate limited by the strict per-IP auth limiter.
 */
router.post('/verify-email', asyncHandler(async (req: Request, res: Response) => {
    const token = String((req.body && req.body.token) || '');

    const bad = () => res.status(400).json({ code: 'rest_invalid_verification', message: 'This verification link is invalid or has expired. Please request a new one.', data: { status: 400 } });
    if (!token) return bad();

    // A REGISTRATION THAT IS NOT AN ACCOUNT YET (core/pending-registrations). It is consumed BEFORE the
    // account is created, so a link works once whatever happens next, and two clicks cannot both create.
    // The account is created with the role new accounts get NOW, exactly as if it registered today.
    const pending = await consumePendingRegistration(token);
    if (pending) {
        try {
            const created = await User.create({
                username: pending.username,
                email: pending.email,
                passwordHash: pending.passwordHash,
                displayName: pending.displayName,
                role: await require('../core/registration-settings').signupRole()
            });
            await recordAudit(created.id, 'user.create', 'user', created.id, { via: 'register' });
        } catch (error) {
            const taken = error && (error.code === 'username_taken' || error.code === 'email_taken'
                || String(error.message).includes('already exists'));
            if (!taken) throw error;
            // Nothing was reserved while the registration waited, so someone else may have taken the name or
            // the address since. Only the holder of this mailed token can see this answer.
            return res.status(409).json({
                code: 'rest_registration_unavailable',
                message: 'That username or email address has been taken since you registered. Please register again.',
                data: { status: 409 }
            });
        }
        return res.json({ ok: true, message: 'Your email has been verified. You can now log in.' });
    }

    // An account created UNVERIFIED by an earlier version (its link carries the user id): clear its flag.
    const uid = parseInt((req.body && req.body.uid), 10);
    if (!uid) return bad();

    let user: any;
    try { user = await User.findById(uid); } catch { user = null; }
    if (!user) return bad();

    const storedHash = String((await User.getMeta(uid, 'email_verification_hash')) || '');
    const expires = parseInt(String((await User.getMeta(uid, 'email_verification_expires')) || '0'), 10) || 0;
    if (!singleUseTokenValid(token, storedHash, expires)) return bad();

    // Flip to verified and consume the single-use token so the link cannot be replayed.
    await User.updateMeta(uid, 'email_verification_pending', '0');
    await User.updateMeta(uid, 'email_verification_hash', '');
    await User.updateMeta(uid, 'email_verification_expires', '0');

    res.json({ ok: true, message: 'Your email has been verified. You can now log in.' });
}));

// ─── Scoped API tokens (personal access tokens for headless/machine clients) ───────────────────────
// Self-service: a user manages their OWN tokens. Token management MUST be driven by an interactive
// session (JWT/cookie), never by an API token itself — otherwise a single leaked write-scoped token
// could mint fresh tokens (persistence) or revoke others. `sessionOnly` enforces that.
const ApiToken = require('../models/ApiToken');
const MAX_ACTIVE_TOKENS_PER_USER = 100;
// `sessionOnly` now comes from middleware/auth.ts (imported at the top of this file). It used to be a
// second, local copy of the same `req.apiToken` check — the very shape that let /auth/refresh drift away
// from the boundary it belongs to. One implementation, consumed by every surface that needs it.

/**
 * GET /auth/tokens
 * List the current user's API tokens (metadata only — the secret is never returned after creation).
 */
/**
 * @swagger
 * /auth/query-ticket:
 *   post:
 *     summary: Issue a short-lived ticket for one route opened from the query string
 *     description: >-
 *       For a client that must open an EventSource stream or a download by plain navigation and cannot
 *       send the session cookie or an Authorization header. The ticket goes in `?token=` of exactly the
 *       path it names, is valid for 60 seconds, and authenticates nothing else. Only these paths take one:
 *       `/api/v1/notifications/stream` and `/api/v1/plugins/{slug}/download`. A session JWT or an API
 *       token in `?token=` is refused. Session-only.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [path]
 *             properties:
 *               path:
 *                 type: string
 *                 example: /api/v1/notifications/stream
 *     responses:
 *       200:
 *         description: "{ ticket, path, expiresIn }"
 *       400:
 *         description: rest_invalid_param (no ticket is issued for that path)
 *       401:
 *         description: rest_not_logged_in
 *       403:
 *         description: An API token cannot request a ticket (rest_token_management_forbidden).
 */
router.post('/query-ticket', authenticate, sessionOnly, (req: Request, res: Response) => {
    const path = (req.body || {}).path;
    if (!isQueryTicketPath(path)) {
        return res.status(400).json({ code: 'rest_invalid_param', message: 'No ticket can be issued for that path.', data: { status: 400, params: ['path'] } });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ ticket: issueQueryTicket(req, path), path, expiresIn: QUERY_TICKET_TTL_SECONDS });
});

/**
 * @swagger
 * /auth/tokens:
 *   get:
 *     summary: List the caller's API tokens
 *     description: >-
 *       Metadata only — a token's secret is shown once, at creation, and is unrecoverable afterwards.
 *       Requires an INTERACTIVE session (cookie or session JWT) and the manage_api_tokens capability; a
 *       `wjt_` API token may not manage tokens.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The caller's tokens
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 tokens:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/ApiTokenSummary'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           The caller is headless (an API token may not manage tokens), rest_forbidden (the
 *           manage_api_tokens capability is missing), or mfa_enrollment_required.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.get('/tokens', authenticate, sessionOnly, can('manage_api_tokens'), asyncHandler(async (req: Request, res: Response) => {
    const tokens = await ApiToken.listForUser(req.user.id);
    res.json({ tokens });
}));

/**
 * POST /auth/tokens
 * Mint a new API token for the current user. The plaintext token is returned ONCE and is unrecoverable.
 * Body: { name?, scopes?, expiresInDays?: number }
 *   scopes: a global 'read'|'write'|'*' (all resources), and/or per-resource grants like
 *   'posts:write','media:read' (comma-string or array). write implies read; a token holding only
 *   resource scopes is confined to those resources. Unrecognized scopes are REJECTED (400).
 */
// ─── THE SECOND FACTOR AT THE DOORS A SESSION CAN REACH ──────────────────────────────────────────
/**
 * Past this many wrong codes on one ACCOUNT inside the failure window, a code alone no longer opens the
 * code-checking account doors (POST /mfa/disable, POST /mfa/backup-codes, and the `mfaCode` step-up when
 * minting a machine credential): the request must also carry the account password (`currentPassword`).
 *
 * WHY a ceiling on top of the wait. payFailureDelay is a per-request wait, and the in-flight slot is per
 * (account, address) on purpose — an account-wide slot is a refusal anyone could inflict on the owner.
 * Together they leave throughput proportional to the number of source addresses. The failure COUNTER is
 * account-wide, so it is the one thing more addresses cannot multiply, and asking for the password once
 * it passes the ceiling stops the guessing without taking a hostage: the owner knows the password and
 * keeps every door, while a session alone stops at the ceiling. The password check is routes/users.ts's
 * sudo gate itself (its own ladder, its own account-wide counter). The 'mfa_manage' bucket stays
 * count-only: sign-in (POST /auth/mfa) never reads it.
 */
const MFA_MANAGE_PASSWORD_AFTER = 10;

/**
 * THE CEILING HAS ITS OWN, LONG-LIVED COUNTER. The 'mfa_manage' failure counter is the WAIT's: it forgets
 * after LOGIN_LOCK_MS of quiet, so a ceiling read from it reopened every quarter of an hour (ten more
 * guesses per idle window, around the clock). This one lasts MFA_CEILING_WINDOW_MS from the last wrong
 * code and is cleared only by a correct code at these doors or by a password sign-in (clearMfaCeiling).
 *
 * It is CHARGED BEFORE the code is checked (chargeMfaCeiling returns the attempt's own number), so
 * concurrent requests from many addresses cannot all read "9" and all get through: each attempt gets a
 * distinct count from one atomic increment (Redis INCR, or one synchronous step in memory), and only the
 * first MFA_MANAGE_PASSWORD_AFTER ever run without the password. Same store precedence as the rest:
 * Redis when configured, this process's map otherwise (and on a Redis hiccup).
 */
const MFA_CEILING_WINDOW_MS = 24 * 60 * 60 * 1000;
const _mfaCeilingMem = new Map<string, { count: number; lastAt: number }>();
const _mfaCeilingRedisKey = (userId: unknown) => `wjlock:mfaceil:${lockBucket('mfa_manage', String(userId))}`;
const _mfaCeilingMemKey = (userId: unknown) => lockBucket('mfa_manage', String(userId));

function _chargeMfaCeilingMem(key: string): number {
    const now = Date.now();
    let e = _mfaCeilingMem.get(key);
    if (!e || now - e.lastAt > MFA_CEILING_WINDOW_MS) e = { count: 0, lastAt: now };
    e.count++;
    e.lastAt = now;
    _mfaCeilingMem.set(key, e);
    if (_mfaCeilingMem.size > LOGIN_FAILS_SOFT_CAP) {
        for (const [k, v] of _mfaCeilingMem) if (now - v.lastAt > MFA_CEILING_WINDOW_MS) _mfaCeilingMem.delete(k);
    }
    return e.count;
}

/** Count this attempt against the account's ceiling and return its number (1 = the first since the last clear). */
async function chargeMfaCeiling(userId: unknown): Promise<number> {
    const client = _lockStore();
    if (client) {
        try {
            const key = _mfaCeilingRedisKey(userId);
            const n = Number(await client.incr(key));
            await client.expire(key, Math.ceil(MFA_CEILING_WINDOW_MS / 1000));
            return n;
        } catch {
            // Redis hiccup → this node's own count, so it still holds a ceiling.
        }
    }
    return _chargeMfaCeilingMem(_mfaCeilingMemKey(userId));
}

/** A correct code at these doors, or a password sign-in, ends the ceiling. */
async function clearMfaCeiling(userId: unknown): Promise<void> {
    const client = _lockStore();
    if (client) {
        try { await client.del(_mfaCeilingRedisKey(userId)); } catch { /* best-effort; the TTL ends it anyway */ }
    }
    _mfaCeilingMem.delete(_mfaCeilingMemKey(userId));
}

/**
 * Check a TOTP/backup code on one of the session-reachable account doors: the in-flight slot, the
 * account-wide password ceiling above, the bounded wait, the check, and the failure count — in that
 * order, the ONE implementation all of them share. Returns true when the code is good; otherwise it has
 * answered the request (429 / 403 / 400) and returns false. `onFail` runs on a wrong code, before the 400.
 *
 * 'mfa_manage' (count-only), never 'mfa': these doors need `authenticate` + `sessionOnly`, and while they
 * wrote the 'mfa' bucket, wrong codes here answered the owner's CORRECT code at POST /auth/mfa with 429.
 */
async function verifyManagedMfaCode(req: Request, res: Response, code: unknown, onFail?: () => Promise<void>): Promise<boolean> {
    const lk = lockBucket('mfa_manage', req.user.id);
    const slot = inflightBucket('mfa_manage', req.user.id, req);
    if (!(await beginLoginAttempt(slot))) {
        res.status(429).json({ code: 'rest_login_throttled', message: 'Too many simultaneous attempts. Try again in a moment.', data: { status: 429 } });
        return false;
    }
    try {
        if ((await chargeMfaCeiling(req.user.id)) > MFA_MANAGE_PASSWORD_AFTER) {
            const pw = (req.body || {}).currentPassword;
            if (typeof pw !== 'string' || !pw) {
                res.status(403).json({
                    code: 'rest_mfa_password_required',
                    message: 'Too many invalid authentication codes for this account. Enter your current password together with the code.',
                    data: { status: 403 }
                });
                return false;
            }
            if (await require('./users').requireSudoPassword(req, res, pw)) return false;
        }
        await payFailureDelay(lk); // bounded wait INSIDE the slot, never a refusal — see payFailureDelay
        if (!(await mfa.verifyLoginCode(req.user.id, code))) {
            await recordLoginFail(lk);
            if (onFail) await onFail();
            res.status(400).json({ code: 'rest_mfa_invalid', message: 'Invalid authentication code.', data: { status: 400 } });
            return false;
        }
        await clearLoginFails(lk);
        await clearMfaCeiling(req.user.id);
        return true;
    } finally {
        await endLoginAttempt(slot);
    }
}

type MfaAssurance = 'not_required' | 'session' | 'step_up';
interface MachineCredentialKind {
    /** "…Enable 2FA on your account before <before>." */
    before: string;
    /** "…Enter a current authentication code to <action>." */
    action: string;
    /** Extra detail on the 'auth.token.create_refused' row written when the step-up code is wrong. */
    auditDetail?: Record<string, string>;
}
const MFA_CREDENTIAL_API_TOKEN: MachineCredentialKind = { before: 'creating API tokens', action: 'create an API token' };

/**
 * The MFA-by-role rule for anything that hands out a HEADLESS credential — an API token (POST /tokens), an
 * AI agent connection (POST /agents) or authority for one (PUT /agents/:id/grant). Such credentials are
 * exempt from the compliance gate unless the admin opted in, and they outlive the session that made them,
 * so for a role the policy covers:
 *   · ENROLLMENT, even during the grace window — otherwise a required-role user mints the credential while
 *     still in grace and keeps using it forever, permanently sidestepping the policy;
 *   · STEP-UP — being enrolled is not having USED the second factor. A session signed in before the
 *     account enrolled (or before its role came under the policy) never answered a code, so the request
 *     must come from a session that signed in WITH the second factor (`amr`), or carry a fresh TOTP/backup
 *     code in `mfaCode` (checked through verifyManagedMfaCode, with its throttle and ceiling).
 * Users outside the policy are unchanged. Returns how the second factor was proven, or null when it has
 * already answered the request.
 */
async function requireMfaForMachineCredential(req: Request, res: Response, kind: MachineCredentialKind): Promise<MfaAssurance | null> {
    const mfaStatus = await mfa.evaluate(req.user);
    if (!mfaStatus.required) return 'not_required';
    if (!mfaStatus.enabled) {
        res.status(403).json({
            code: 'rest_mfa_required_for_tokens',
            message: `Your role requires two-factor authentication. Enable 2FA on your account before ${kind.before}.`,
            data: { status: 403 }
        });
        return null;
    }
    if (sessionMfaVerified(req)) return 'session';
    const mfaCode = req.body && req.body.mfaCode;
    if (typeof mfaCode !== 'string' || !mfaCode.trim()) {
        res.status(403).json({
            code: 'rest_mfa_step_up_required',
            message: `Your role requires two-factor authentication. Enter a current authentication code to ${kind.action}.`,
            data: { status: 403 }
        });
        return null;
    }
    const ok = await verifyManagedMfaCode(req, res, mfaCode, () =>
        recordAudit(req.user.id, 'auth.token.create_refused', 'user', req.user.id, { reason: 'mfa_step_up_failed', ...(kind.auditDetail || {}) }));
    return ok ? 'step_up' : null;
}

/**
 * @swagger
 * /auth/tokens:
 *   post:
 *     summary: Mint an API token
 *     description: >-
 *       The plaintext token is returned ONCE and can never be shown again. Requires an interactive
 *       session and the manage_api_tokens capability. At most 100 active tokens per user.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 description: Human label for the token.
 *               scopes:
 *                 description: >-
 *                   A comma-separated string or an array. A global "read", "write" or "*", and/or
 *                   per-resource grants such as "posts:write" / "media:read". write implies read. An
 *                   unrecognized scope is rejected rather than silently dropped.
 *                 oneOf:
 *                   - type: string
 *                   - type: array
 *                     items:
 *                       type: string
 *               expiresInDays:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 3650
 *                 description: Whole number of days until expiry (1 to 3650); omit for a token that never expires.
 *               mfaCode:
 *                 type: string
 *                 description: >-
 *                   Step-up code (current TOTP or an unused backup code). Only consulted when the caller's
 *                   role requires 2FA under the MFA policy AND the session was not signed in with the second
 *                   factor; a session signed in through POST /auth/mfa does not need it. The outcome is
 *                   recorded on the `auth.token.create` audit row as `mfa` (session, step_up or
 *                   not_required).
 *               currentPassword:
 *                 type: string
 *                 description: >-
 *                   The account password. Required, together with the code, once the account has collected
 *                   too many invalid codes across the code-checking account doors (answered 403 rest_mfa_password_required).
 *     responses:
 *       201:
 *         description: Token created — this is the only time the secret is disclosed
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/ApiTokenSummary'
 *                 - type: object
 *                   properties:
 *                     token:
 *                       type: string
 *                       description: The plaintext secret. Save it now.
 *                     message:
 *                       type: string
 *       400:
 *         description: >-
 *           rest_token_limit (100 active tokens already), rest_invalid_param (expiresInDays is not a
 *           whole number from 1 to 3650), rest_invalid_scope, or rest_mfa_invalid (the step-up `mfaCode` was wrong;
 *           recorded as an `auth.token.create_refused` audit row).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           The caller is headless, rest_forbidden (no manage_api_tokens), rest_csrf_token /
 *           rest_csrf_invalid, mfa_enrollment_required, or rest_mfa_required_for_tokens — the account's
 *           role requires 2FA and it has not enrolled, so it may not mint a token even during grace —
 *           rest_mfa_step_up_required: the role requires 2FA, the account is enrolled, but this session was
 *           not signed in with the second factor and no `mfaCode` was sent — or rest_token_bound_session:
 *           the session was started at an address other than the main one (an alias, an IP, a tunnel
 *           name); API tokens can only be created from a main-address session. Also
 *           rest_mfa_password_required / rest_bad_current_password when the account is past its
 *           invalid-code ceiling (send `currentPassword` with `mfaCode`).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: "rest_login_throttled — too many simultaneous step-up code attempts."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/tokens', authenticate, sessionOnly, refuseHandoffSession, can('manage_api_tokens'), asyncHandler(async (req: Request, res: Response) => {
    // An API token carries no address binding and can live forever. Minted from a session bound to a
    // secondary address — whose cookie the next holder of that name may receive (REDTEAM R2) — it would
    // outlive the address and survive its removal. Such a session may not create one; the main address
    // (or loopback) can.
    if (sessionBoundToSecondaryAddress(req)) {
        return res.status(403).json({
            code: 'rest_token_bound_session',
            message: 'API tokens can only be created from a session started at the main address.',
            data: { status: 403 }
        });
    }
    const { name, scopes, expiresInDays } = req.body || {};

    // Soft cap on active (non-revoked, unexpired) tokens to bound abuse / accidental runaway creation.
    const existing = await ApiToken.listForUser(req.user.id);
    const activeCount = existing.filter((t: any) => !t.revoked && (t.expiresAt == null || t.expiresAt * 1000 > Date.now())).length;
    if (activeCount >= MAX_ACTIVE_TOKENS_PER_USER) {
        return res.status(400).json({
            code: 'rest_token_limit',
            message: `You have reached the maximum of ${MAX_ACTIVE_TOKENS_PER_USER} active API tokens. Revoke one first.`,
            data: { status: 400 }
        });
    }

    const expiryProblem = ApiToken.expiryDaysProblem(expiresInDays);
    if (expiryProblem) {
        return res.status(400).json({
            code: 'rest_invalid_param',
            message: expiryProblem,
            data: { status: 400 }
        });
    }

    // Reject unrecognized scopes rather than silently dropping them: a dropped scope either empties the set
    // (which must NOT become a global-read token) or narrows the grant below what the caller asked for — a
    // typo like `posts:*` should fail loudly, not mint a surprising token.
    const badScopes = ApiToken.invalidScopes(scopes);
    if (badScopes.length) {
        return res.status(400).json({
            code: 'rest_invalid_scope',
            message: `Unrecognized token scope(s): ${badScopes.join(', ')}. Use "read", "write", "*", or "<resource>:read" / "<resource>:write" (e.g. posts:write).`,
            data: { status: 400 }
        });
    }

    // Enrollment + step-up for a role the MFA policy covers — see requireMfaForMachineCredential.
    const mfaAssurance = await requireMfaForMachineCredential(req, res, MFA_CREDENTIAL_API_TOKEN);
    if (!mfaAssurance) return;

    const created = await ApiToken.generate({
        userId: req.user.id,
        name,
        scopes,
        expiresInDays: expiresInDays != null ? Number(expiresInDays) : null
    });

    // A new long-lived credential exists. The plaintext and the `tokenPrefix` are deliberately NOT in
    // the detail — what an investigator needs is WHICH token id, minted by whom, with what reach.
    await recordAudit(req.user.id, 'auth.token.create', 'api_token', created.id, {
        label: auditText(created.name), scopes: created.scopes, expiresAt: created.expiresAt,
        // How the creator proved the second factor: 'session' (signed in with it), 'step_up' (a fresh
        // code on this request) or 'not_required' (the role is outside the MFA policy).
        mfa: mfaAssurance
    });

    // `token` is the plaintext — surface it now; it can never be shown again.
    res.status(201).json({
        id: created.id,
        token: created.token,
        tokenPrefix: created.tokenPrefix,
        name: created.name,
        scopes: created.scopes,
        expiresAt: created.expiresAt,
        message: 'Save this token now — it will not be shown again.'
    });
}));

/**
 * DELETE /auth/tokens/:id
 * Revoke one of the current user's tokens. Idempotent-ish: 404 if it isn't the caller's or is already gone.
 */
/**
 * @swagger
 * /auth/tokens/{id}:
 *   delete:
 *     summary: Revoke one of the caller's API tokens
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie.
 *     responses:
 *       200:
 *         description: Token revoked
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 revoked:
 *                   type: boolean
 *                 id:
 *                   type: integer
 *       400:
 *         description: "rest_invalid_param — the id is not a well-formed route id."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           The caller is headless, rest_forbidden (no manage_api_tokens), rest_csrf_token /
 *           rest_csrf_invalid, or mfa_enrollment_required.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       404:
 *         description: "rest_token_not_found — not the caller's token, or already revoked."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.delete('/tokens/:id', authenticate, sessionOnly, can('manage_api_tokens'), asyncHandler(async (req: Request, res: Response) => {
    // THE ROUTE-ID CONTRACT — see core/query-params. The 400 and its body are this route's published
    // answer and are unchanged; the PREDICATE is now the single shared one. The local test was
    // `parseInt` + `Number.isInteger(id) && id > 0`: integrality and positivity, no upper bound and no
    // shape check, so `/auth/tokens/9999999999` reached `ApiToken.revoke` and became
    // `22003 value out of range for type integer` — a 500 — on Postgres, and `/auth/tokens/12abc`
    // revoked token 12.
    const id = routeIdOrNull(req.params.id);
    if (id === null) {
        return res.status(400).json({ code: 'rest_invalid_param', message: 'Invalid token id.', data: { status: 400 } });
    }
    const ok = await ApiToken.revoke(id, req.user.id);
    if (!ok) {
        return res.status(404).json({
            code: 'rest_token_not_found',
            message: 'Token not found or already revoked.',
            data: { status: 404 }
        });
    }
    await recordAudit(req.user.id, 'auth.token.revoke', 'api_token', id, {});
    res.json({ revoked: true, id });
}));

// ─── Multi-factor auth (TOTP) ──────────────────────────────────────────────────────────────────────
// The login step (POST /mfa) is public — it's the 2nd half of authentication, gated by the short-lived
// challenge token that /auth/login issues only after the password check. Management routes are session-
// only (an API token, even one leaked, must never be able to enroll/disable MFA or mint backup codes).

/**
 * POST /auth/mfa — complete a login that requires a second factor. Body: { mfaToken, code }.
 * The challenge token proves the password step passed; verify a TOTP/backup code, then issue the session.
 */
/**
 * @swagger
 * /auth/mfa:
 *   post:
 *     summary: Complete a login that requires a second factor
 *     description: >-
 *       Public by design — this is the second half of authentication, gated by the short-lived challenge
 *       token POST /auth/login issues only after the password check. Accepts a TOTP code or a backup
 *       code; on success the session cookie is issued.
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [mfaToken, code]
 *             properties:
 *               mfaToken:
 *                 type: string
 *                 description: The challenge token returned by POST /auth/login.
 *               code:
 *                 type: string
 *                 description: A current TOTP code, or one of the account's backup codes.
 *     responses:
 *       200:
 *         description: Login complete; a session cookie is set
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 user:
 *                   $ref: '#/components/schemas/User'
 *                 mfa:
 *                   $ref: '#/components/schemas/MfaStatus'
 *       401:
 *         description: >-
 *           rest_mfa_challenge_invalid (the challenge is missing, malformed or expired),
 *           rest_user_invalid (the account behind the challenge no longer exists) or rest_mfa_invalid
 *           (wrong code).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: "rest_csrf_invalid — the same-origin check refused the request."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: >-
 *           rest_account_locked (too many wrong codes for this account) or rest_login_throttled (too many
 *           simultaneous attempts; carries Retry-After).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       503:
 *         description: >-
 *           rest_address_retiring — this address was retired a few seconds ago, and a session started on
 *           it now would already be ended. Carries Retry-After; answered before the code is checked, so no
 *           backup code is used up and the same challenge can be sent again.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/mfa', asyncHandler(async (req: Request, res: Response) => {
    const { mfaToken, code } = req.body || {};
    const challenge = mfa.verifyChallenge(mfaToken);
    if (!challenge) {
        return res.status(401).json({ code: 'rest_mfa_challenge_invalid', message: 'Your login session expired. Please sign in again.', data: { status: 401 } });
    }
    const user = await User.findById(challenge.userId);
    if (!user) return res.status(401).json({ code: 'rest_user_invalid', message: 'User not found.', data: { status: 401 } });
    // A challenge is good for ONE session (core/mfa). Asked before the code is looked at, so a replayed
    // challenge never spends a backup code.
    if (await mfa.challengeUsed(user.id, challenge)) {
        return res.status(401).json({ code: 'rest_mfa_challenge_invalid', message: 'Your login session expired. Please sign in again.', data: { status: 401 } });
    }
    // Before the code is looked at: a backup code spent on a session that could not be issued is lost.
    if (refuseRetiringSignIn(req, res)) return;

    // Throttle code guesses under a SEPARATE 'mfa:' lockout bucket. Crucially this is NOT the password
    // bucket (user.userLogin) that /login clears on a correct password — otherwise an attacker who knows
    // the password could reset the throttle and brute-force the 6-digit code.
    // Keyed by the numeric id resolved from the SIGNED challenge, in the 'mfa' purpose. `'mfa:' + login`
    // put this bucket in the login store's flat space, where an anonymous /auth/login could arm it.
    // This door KEEPS its lock, unlike the three enrolment doors below: it is pre-authentication and the
    // thing it throttles is a 6-digit code, so a hard stop is the point. Arming it still requires a valid
    // challenge — i.e. the password — which is the same bar as the login lock it sits beside.
    // AND IT IS THE ONLY WRITER. That is the half the first redesign lost: the three doors below moved to
    // 'mfa_manage' precisely so that no door a mere session cookie can reach is able to arm the bucket
    // this one refuses on. Reader and writer of `mfa:<id>` are both this handler; the gate derives that
    // pair from the source rather than trusting this comment.
    const lockKey = lockBucket('mfa', user.id);
    if (await isLoginLocked(lockKey)) {
        return res.status(429).json({ code: 'rest_account_locked', message: 'Account temporarily locked due to too many failed attempts. Try again later.', data: { status: 429 } });
    }
    // Same concurrency backstop as /login (audit AUTH-A3): isLoginLocked is check-then-arm and
    // mfa.verifyLoginCode yields the event loop (DB reads), so a burst of parallel guesses for one account
    // would all clear the lock before recordLoginFail arms it — brute-forcing the 6-digit TOTP and
    // defeating 2FA. Cap concurrent in-flight verifications for this 'mfa:' bucket; release in finally.
    if (!(await beginLoginAttempt(lockKey))) {
        res.set('Retry-After', '1');
        return res.status(429).json({ code: 'rest_login_throttled', message: 'Too many simultaneous attempts for this account. Try again in a moment.', data: { status: 429 } });
    }
    try {
        if (!(await mfa.verifyLoginCode(user.id, code))) {
            await recordLoginFail(lockKey);
            return res.status(401).json({ code: 'rest_mfa_invalid', message: 'Invalid authentication code.', data: { status: 401 } });
        }
        await clearLoginFails(lockKey);
        // ONE session per challenge, decided atomically: a concurrent request that also presented a valid
        // code for the same challenge loses here (core/mfa claimChallenge).
        if (!(await mfa.claimChallenge(user.id, challenge))) {
            return res.status(401).json({ code: 'rest_mfa_challenge_invalid', message: 'Your login session expired. Please sign in again.', data: { status: 401 } });
        }
        // The second half of a 2FA login: THIS is where the session is issued, so this is where the
        // completed login is recorded (POST /auth/login only handed out a challenge).
        await recordAudit(user.id, 'auth.login.success', 'user', user.id, {
            username: auditText(user.userLogin), method: 'mfa', ip: auditText(clientIp(req), 45)
        });
        // `mfa: true` stamps the session as second-factor verified (`amr`), which is what lets a user whose
        // role requires 2FA mint an API token from it without typing a fresh code (POST /auth/tokens).
        // The «Remember me» choice made on the password step rides in the signed challenge.
        const remember = challenge.remember !== false;
        const token = generateToken(user, req, { mfa: true, remember });
        if (issueSessionCookie(req, res, token, COOKIE_OPTIONS(req, remember))) return;
        res.json({ user: user.toJSON(), mfa: await mfa.evaluate(user) });
    } finally {
        await endLoginAttempt(lockKey);
    }
}));

/** GET /auth/mfa/status — is MFA on for the current user + how many backup codes remain. */
/**
 * @swagger
 * /auth/mfa/status:
 *   get:
 *     summary: Two-factor status for the caller
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Whether TOTP is on, and how many backup codes remain
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 enabled:
 *                   type: boolean
 *                 backupCodesRemaining:
 *                   type: integer
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.get('/mfa/status', authenticate, asyncHandler(async (req: Request, res: Response) => {
    res.json({ enabled: await mfa.isEnabled(req.user.id), backupCodesRemaining: await mfa.backupCount(req.user.id) });
}));

// SUDO RE-AUTH for enrollment. The MFA routes were asymmetric: turning 2FA OFF, regenerating backup
// codes and changing the password all demand extra proof, while turning it ON demanded nothing beyond
// the ambient cookie. A hijacked session (same-origin XSS calling fetch with credentials — the cookie is
// httpOnly, it is never "stolen" — or an unlocked laptop) could therefore enroll the ATTACKER's
// authenticator and lock the owner out for good: forgot-password/reset-password change the password but
// clear no mfa_* key, so the victim can never pass the second factor again. The throttle did not help
// either — the attacker gets the code right first time, because /mfa/setup handed them the secret.
// The invariant this encodes: no operation that depends on a cookie alone may produce a state its owner
// cannot undo. Same helper as the two self-service password doors in routes/users.ts, so the sudo rule
// (per-account lockout bucket + in-flight cap) cannot drift between them. Required lazily, mirroring how
// routes/users.ts requires this module, so the two routers never form a load-time cycle.
function requireSudoPassword(req: Request, res: Response): Promise<boolean> {
    return require('./users').requireSudoPassword(req, res, (req.body || {}).currentPassword);
}

/** POST /auth/mfa/setup — begin enrollment: returns a new secret + otpauth URI (for the QR). */
/**
 * @swagger
 * /auth/mfa/setup:
 *   post:
 *     summary: Begin two-factor enrollment
 *     description: >-
 *       Mints a pending TOTP secret and returns it with an otpauth URI for the QR code. Because this is
 *       the door that DISCLOSES the secret, it demands the account password again (sudo re-auth) — an
 *       ambient session cookie alone must never be able to enroll an attacker's authenticator. Requires
 *       an interactive session; an API token is refused.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currentPassword]
 *             properties:
 *               currentPassword:
 *                 type: string
 *     responses:
 *       200:
 *         description: Pending secret issued
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 secret:
 *                   type: string
 *                 otpauthUri:
 *                   type: string
 *       400:
 *         description: "rest_mfa_already_enabled — disable the existing second factor before re-enrolling."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           rest_bad_current_password (the sudo re-auth failed), the caller is headless, or
 *           rest_csrf_token / rest_csrf_invalid.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: "rest_login_throttled — too many simultaneous sudo attempts from this address."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/mfa/setup', authenticate, sessionOnly, refuseHandoffSession, asyncHandler(async (req: Request, res: Response) => {
    // Before the pending secret is minted or disclosed: /mfa/setup is what hands the caller the TOTP
    // secret, so it is the first door that must prove the password, not just the second one.
    if (await requireSudoPassword(req, res)) return;
    if (await mfa.isEnabled(req.user.id)) {
        return res.status(400).json({ code: 'rest_mfa_already_enabled', message: 'MFA is already enabled. Disable it first to re-enroll.', data: { status: 400 } });
    }
    const { secret, otpauthUri } = await mfa.beginEnroll(req.user.id, req.user.userEmail || req.user.userLogin);
    res.json({ secret, otpauthUri });
}));

/** POST /auth/mfa/enable — verify a code against the pending secret, activate, return backup codes once. */
/**
 * @swagger
 * /auth/mfa/enable:
 *   post:
 *     summary: Activate two-factor authentication
 *     description: >-
 *       Verifies a code against the pending secret from POST /auth/mfa/setup, turns 2FA on and returns
 *       the backup codes ONCE. Also demands the account password (sudo re-auth), because activating is
 *       the step that actually locks the account. Requires an interactive session.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currentPassword, code]
 *             properties:
 *               currentPassword:
 *                 type: string
 *               code:
 *                 type: string
 *                 description: A TOTP code generated from the pending secret.
 *     responses:
 *       200:
 *         description: Two-factor enabled; backup codes are shown once
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 enabled:
 *                   type: boolean
 *                 backupCodes:
 *                   type: array
 *                   items:
 *                     type: string
 *                 message:
 *                   type: string
 *       400:
 *         description: "rest_mfa_invalid — the code did not verify against the pending secret."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           rest_bad_current_password (the sudo re-auth failed), the caller is headless, or
 *           rest_csrf_token / rest_csrf_invalid.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: "rest_login_throttled — too many simultaneous attempts from this address."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/mfa/enable', authenticate, sessionOnly, refuseHandoffSession, asyncHandler(async (req: Request, res: Response) => {
    // Both halves of enrollment are gated, not just /setup: a pending secret may already exist (minted
    // before this guard shipped, or by the legitimate owner who then walked away), and activating it is
    // the step that actually locks the account. Checked BEFORE the 'mfa:' bucket is entered so a wrong
    // password never holds one of its in-flight slots.
    if (await requireSudoPassword(req, res)) return;
    // 'mfa_manage', NOT 'mfa'. The three enrolment/management doors had their lock CHECK replaced by a
    // wait but kept writing the 'mfa' bucket — the one POST /auth/mfa still reads and refuses on. A door
    // that needs only the session cookie could therefore lock the owner out of their own second factor,
    // permanently. This purpose is count-only (see LOCKING_PURPOSES): its failures buy the wait below and
    // arm nothing, here or anywhere else.
    const lk = lockBucket('mfa_manage', req.user.id);
    const slot = inflightBucket('mfa_manage', req.user.id, req);
    // Concurrency backstop (AUTH-A3 class): completeEnroll yields the event loop, so cap parallel guesses.
    // TAKE THE SLOT FIRST, then pay inside it — outside, the waits run in parallel and bound latency
    // instead of throughput (see payFailureDelay).
    if (!(await beginLoginAttempt(slot))) return res.status(429).json({ code: 'rest_login_throttled', message: 'Too many simultaneous attempts. Try again in a moment.', data: { status: 429 } });
    try {
        await payFailureDelay(lk);
        const result = await mfa.completeEnroll(req.user.id, (req.body || {}).code);
        if (!result.ok) {
            await recordLoginFail(lk);
            return res.status(400).json({ code: 'rest_mfa_invalid', message: 'Invalid code. Check your device clock and try again.', data: { status: 400 } });
        }
        await clearLoginFails(lk);
        // The backup codes themselves are in `result` and go nowhere near the log.
        await recordAudit(req.user.id, 'auth.mfa.enable', 'user', req.user.id, {});
        res.json({ enabled: true, backupCodes: result.backupCodes, message: 'Save these backup codes now — they will not be shown again.' });
    } finally {
        await endLoginAttempt(slot);
    }
}));

/** POST /auth/mfa/disable — turn MFA off (requires a current TOTP or backup code). */
/**
 * @swagger
 * /auth/mfa/disable:
 *   post:
 *     summary: Turn two-factor authentication off
 *     description: >-
 *       Requires a current TOTP or backup code. Idempotent — 200 with disabled=true when 2FA was already
 *       off. Repeated wrong codes buy an escalating bounded WAIT, never a lockout, so this door can never
 *       be used to lock the owner out of their own second factor. Requires an interactive session.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code]
 *             properties:
 *               code:
 *                 type: string
 *                 description: A current TOTP code, or one of the account's backup codes.
 *               currentPassword:
 *                 type: string
 *                 description: >-
 *                   The account password. Required, together with the code, once the account has collected
 *                   too many invalid codes across these doors (answered 403 rest_mfa_password_required).
 *     responses:
 *       200:
 *         description: Two-factor disabled
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 disabled:
 *                   type: boolean
 *       400:
 *         description: "rest_mfa_invalid — wrong authentication code."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: "The caller is headless, rest_csrf_token / rest_csrf_invalid, rest_mfa_password_required (too many invalid codes on this account: send currentPassword too), or rest_bad_current_password."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: "rest_login_throttled — too many simultaneous attempts from this address."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/mfa/disable', authenticate, sessionOnly, asyncHandler(async (req: Request, res: Response) => {
    if (!(await mfa.isEnabled(req.user.id))) return res.json({ disabled: true });
    // 'mfa_manage' (count-only), never 'mfa'. This door needs `authenticate` + `sessionOnly` and NOT the
    // sudo password, so it is the cheapest door in the file to reach with a hijacked session — and while
    // it wrote the 'mfa' bucket, twelve wrong codes here answered the owner's CORRECT code at POST
    // /auth/mfa with 429, renewably and with no recovery path.
    // Concurrency backstop (AUTH-A3 class), bounded wait and account-wide ceiling: a hijacked session must
    // not brute-force the code to turn MFA OFF — see verifyManagedMfaCode.
    if (!(await verifyManagedMfaCode(req, res, (req.body || {}).code))) return;
    await mfa.disable(req.user.id);
    // Turning the second factor OFF is the direction that weakens the account — and this is the
    // cheapest door in the file to reach with a hijacked session (no sudo password). It leaves a row.
    await recordAudit(req.user.id, 'auth.mfa.disable', 'user', req.user.id, {});
    res.json({ disabled: true });
}));

/** POST /auth/mfa/backup-codes — regenerate backup codes (requires a current code); returns them once. */
/**
 * @swagger
 * /auth/mfa/backup-codes:
 *   post:
 *     summary: Regenerate the backup codes
 *     description: >-
 *       Requires a current TOTP or backup code. The new set REPLACES the previous one and is returned
 *       once. Requires an interactive session.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code]
 *             properties:
 *               code:
 *                 type: string
 *               currentPassword:
 *                 type: string
 *                 description: >-
 *                   The account password. Required, together with the code, once the account has collected
 *                   too many invalid codes across these doors (answered 403 rest_mfa_password_required).
 *     responses:
 *       200:
 *         description: A fresh set of backup codes, shown once
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 backupCodes:
 *                   type: array
 *                   items:
 *                     type: string
 *                 message:
 *                   type: string
 *       400:
 *         description: "rest_mfa_not_enabled (2FA is off) or rest_mfa_invalid (wrong code)."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: "The caller is headless, rest_csrf_token / rest_csrf_invalid, rest_mfa_password_required (too many invalid codes on this account: send currentPassword too), or rest_bad_current_password."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       429:
 *         description: "rest_login_throttled — too many simultaneous attempts from this address."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.post('/mfa/backup-codes', authenticate, sessionOnly, refuseHandoffSession, asyncHandler(async (req: Request, res: Response) => {
    if (!(await mfa.isEnabled(req.user.id))) {
        return res.status(400).json({ code: 'rest_mfa_not_enabled', message: 'MFA is not enabled.', data: { status: 400 } });
    }
    // 'mfa_manage' (count-only), never 'mfa' — see POST /auth/mfa/disable above. A hijacked session must
    // not brute-force the code to regenerate backup codes (which would grant persistent 2FA access).
    if (!(await verifyManagedMfaCode(req, res, (req.body || {}).code))) return;
    const backupCodes = await mfa.regenerateBackupCodes(req.user.id);
    // Regenerating backup codes grants a fresh set of second factors — persistence, in an attacker's
    // hands. The codes are never passed to the log; only the fact and the count.
    await recordAudit(req.user.id, 'auth.mfa.backup_codes', 'user', req.user.id, {
        count: Array.isArray(backupCodes) ? backupCodes.length : 0
    });
    res.json({ backupCodes, message: 'Save these backup codes now — they replace your previous set.' });
}));

// ─── Admin-enforced MFA-by-role policy ─────────────────────────────────────────────────────────────
// sessionOnly (not just isAdmin): the policy governs interactive-login security, so a headless API token
// — even an admin's — must never reconfigure it. NOT on the mfaComplianceGate exempt list, so an enforced
// (un-enrolled, past-grace) admin must enroll before they can change the policy, closing the "disable the
// requirement instead of enrolling" bypass.

/** GET /auth/mfa/policy — read the enforcement policy (admin only). */
/**
 * @swagger
 * /auth/mfa/policy:
 *   get:
 *     summary: Read the MFA-by-role enforcement policy
 *     description: >-
 *       Administrator only, and interactive-session only — a headless API token, even an administrator's,
 *       may not read or change interactive-login security. This route is NOT on the enrollment allowlist,
 *       so an enforced administrator must enroll before reaching it.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The current policy
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 policy:
 *                   $ref: '#/components/schemas/MfaPolicy'
 *                 tokenExposure:
 *                   $ref: '#/components/schemas/MfaTokenExposure'
 *                 enforceForApiTokensDefault:
 *                   type: boolean
 *                   description: >-
 *                     True only on a site created by the install wizard whose policy has not yet required
 *                     any role: the first PUT that requires a role then turns enforceForApiTokens ON unless
 *                     the body says false explicitly. Always false on a site upgraded from an earlier
 *                     version. The admin screen pre-checks the switch when this is true.
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           rest_forbidden (not an administrator), the caller is headless, or mfa_enrollment_required.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.get('/mfa/policy', authenticate, sessionOnly, isAdmin, asyncHandler(async (_req: Request, res: Response) => {
    // The exposure counts let the policy screen say how many existing tokens the policy does NOT reach
    // while API tokens are exempt — the trade-off the admin is choosing when they leave the flag off.
    res.json({ policy: await mfa.getPolicy(), tokenExposure: await mfa.tokenExposure(), enforceForApiTokensDefault: await mfa.tokenEnforcementDefault() });
}));

/**
 * PUT /auth/mfa/policy — set which roles require MFA + the grace period (admin only).
 * Body: { requiredRoles, graceDays, enforceForApiTokens }.
 */
/**
 * @swagger
 * /auth/mfa/policy:
 *   put:
 *     summary: Set the MFA-by-role enforcement policy
 *     description: >-
 *       FULL REPLACE — an omitted field means "off", not "unchanged". One exception: on a site created
 *       by the install wizard, the FIRST save that requires a role treats an omitted enforceForApiTokens
 *       as true (see enforceForApiTokensDefault on GET); an explicit false is stored as false, and that
 *       first save spends the default either way. A site upgraded from an earlier version never gets it.
 *       Role slugs are validated against the live role map and unknown ones are dropped. Administrator only, interactive-session only, and
 *       not on the enrollment allowlist.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: X-CSRF-Token
 *         schema:
 *           type: string
 *         description: >-
 *           Double-submit CSRF token — the value of the non-HttpOnly `wjs_csrf` cookie. Required when the
 *           request is authenticated by the session cookie.
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               requiredRoles:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Role slugs that must have 2FA. An empty list turns enforcement off.
 *               graceDays:
 *                 type: number
 *                 minimum: 0
 *               enforceForApiTokens:
 *                 type: boolean
 *                 description: >-
 *                   Must be a real boolean — "false", 0 and "on" are REJECTED rather than coerced,
 *                   because this flag can start refusing existing headless clients. Omitted means false,
 *                   except on a fresh install's first policy that requires a role (true).
 *     responses:
 *       200:
 *         description: The stored policy
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 policy:
 *                   $ref: '#/components/schemas/MfaPolicy'
 *                 tokenExposure:
 *                   $ref: '#/components/schemas/MfaTokenExposure'
 *                 enforceForApiTokensDefault:
 *                   type: boolean
 *                   description: >-
 *                     Same as on GET — false once a policy requiring a role has been saved.
 *       400:
 *         description: >-
 *           rest_invalid_param — requiredRoles is not an array, graceDays is negative or not a number, or
 *           enforceForApiTokens is not a boolean.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       401:
 *         description: "rest_not_logged_in — no valid credential."
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 *       403:
 *         description: >-
 *           rest_forbidden (not an administrator), the caller is headless, rest_account_bound_session
 *           (a session started at an address other than the main one may not change which accounts need
 *           a second factor), rest_csrf_token / rest_csrf_invalid, or mfa_enrollment_required.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RestError'
 */
router.put('/mfa/policy', authenticate, sessionOnly, isAdmin, unboundSessionOnly, asyncHandler(async (req: Request, res: Response) => {
    const { requiredRoles, graceDays, enforceForApiTokens } = req.body || {};
    if (requiredRoles != null && !Array.isArray(requiredRoles)) {
        return res.status(400).json({ code: 'rest_invalid_param', message: 'requiredRoles must be an array of role slugs.', data: { status: 400 } });
    }
    if (graceDays != null && (!Number.isFinite(Number(graceDays)) || Number(graceDays) < 0)) {
        return res.status(400).json({ code: 'rest_invalid_param', message: 'graceDays must be a non-negative number.', data: { status: 400 } });
    }
    // Rejected rather than coerced: this flag can start REFUSING existing headless clients, so a caller that
    // sends "false"/0/"on" must be told it was mis-typed instead of having a truthiness rule guessed for it.
    if (enforceForApiTokens != null && typeof enforceForApiTokens !== 'boolean') {
        return res.status(400).json({ code: 'rest_invalid_param', message: 'enforceForApiTokens must be a boolean.', data: { status: 400 } });
    }
    // Loosening the rule is what the second factor protects, so it takes the second factor. Tightening does not.
    const before = await mfa.getPolicy();
    const nextRoles = Array.isArray(requiredRoles) ? requiredRoles.map(String) : [];
    const loosens = before.requiredRoles.some((r: string) => !nextRoles.includes(r))
        || (before.enforceForApiTokens && enforceForApiTokens !== true)
        || Number(graceDays || 0) > before.graceDays;
    if (loosens && await require('./users').requireAccountStepUp(req, res)) return;
    // setPolicy validates role slugs against the live role map + manages enforcedAt.
    const policy = await mfa.setPolicy({ requiredRoles, graceDays, enforceForApiTokens });
    // Who changed which roles need a second factor, and whether API tokens were brought under it, is a
    // security-policy decision an investigator needs to see.
    // (`apiClientsEnforced`, not the field's own name: a detail key containing "token" is dropped whole
    // by the audit sanitizer as a would-be secret.)
    await recordAudit(req.user.id, 'auth.mfa.policy_update', 'settings', '', {
        requiredRoles: policy.requiredRoles, graceDays: policy.graceDays, apiClientsEnforced: policy.enforceForApiTokens
    });
    res.json({ policy, tokenExposure: await mfa.tokenExposure(), enforceForApiTokensDefault: await mfa.tokenEnforcementDefault() });
}));

module.exports = router;
// The audit digest of an identifier that names no account (tests compare it to the stored rows).
module.exports.attemptDigest = attemptDigest;
// Exposed so any other credential-checking endpoint shares the SAME per-account lockout — otherwise it
// becomes an unthrottled password oracle that bypasses this one (audit MEDIUM).
module.exports.isLoginLocked = isLoginLocked;
module.exports.recordLoginFail = recordLoginFail;
module.exports.clearLoginFails = clearLoginFails;
module.exports.resolveLockIdentifier = resolveLockIdentifier;
// Shared so every OTHER credential/second-factor endpoint that check-then-arms the same per-account
// lockout (POST /auth/mfa, DELETE /plugins/:slug) gets the SAME concurrency backstop
// — otherwise a burst of parallel guesses clears the lock check before it arms, bypassing the per-account
// cap on that endpoint exactly as it did on /login before MAX_LOGIN_INFLIGHT (audit AUTH-A3, class fix).
module.exports.beginLoginAttempt = beginLoginAttempt;
module.exports.endLoginAttempt = endLoginAttempt;
// The cap itself, so the gate that proves the wait bounds THROUGHPUT (and not merely latency) derives the
// number it asserts instead of restating it.
module.exports.MAX_LOGIN_INFLIGHT = MAX_LOGIN_INFLIGHT;
// The namespacing primitive and its closed purpose set — exported so a door in another module can join
// the store correctly instead of inventing a prefix, and so the gate test can derive the purpose set
// (rather than restate it) when it proves no purpose is reachable from another's subject.
module.exports.lockBucket = lockBucket;
module.exports.LOCK_PURPOSES = LOCK_PURPOSES;
// Which purposes have a lock at all. Exported so the gate can compare this declaration against the
// isLoginLocked readers it finds in the source, instead of restating either half.
module.exports.LOCKING_PURPOSES = LOCKING_PURPOSES;
module.exports.loginFailCount = loginFailCount;
// The code ceiling's own counter (see MFA_CEILING_WINDOW_MS), so a gate can put an account past the ceiling
// without spending real wrong codes through the bounded waits.
module.exports.chargeMfaCeiling = chargeMfaCeiling;
module.exports.clearMfaCeiling = clearMfaCeiling;
// The bounded wait itself, so a credential door in another module throttles with the SAME primitive
// instead of the check-then-refuse that makes a door a hostage. See payFailureDelay.
module.exports.payFailureDelay = payFailureDelay;
// The MFA rule for minting a headless credential, shared with routes/agents.ts so an agent connection
// cannot be created or granted under a looser rule than an API token. See requireMfaForMachineCredential.
module.exports.requireMfaForMachineCredential = requireMfaForMachineCredential;
// The code check of the session-reachable account doors (its throttle and ceiling), shared with the
// network switch (routes/network.ts), which asks for a fresh code on top of the password.
module.exports.verifyManagedMfaCode = verifyManagedMfaCode;
module.exports.MFA_MANAGE_PASSWORD_AFTER = MFA_MANAGE_PASSWORD_AFTER;
