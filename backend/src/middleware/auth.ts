/**
 * WordJS - Authentication Middleware
 * JWT-based authentication
 */

import type { Request, Response, NextFunction, CookieOptions } from 'express';
import type { SiteHost, PolicyProvider } from '../core/host-policy';

/**
 * The marks this file stamps on the request — `user`, `apiToken`, `isHeadless` — are declared ONCE, in
 * src/types/globals.d.ts, so the handlers below take a plain `Request`. They used to be named again
 * here, and again in routes/webhooks.ts, and again (as `unknown`) in routes/collab.ts: one runtime
 * field, three parallel declarations that TypeScript never compares, because each is a fresh
 * intersection over Request rather than a redeclaration of one property.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { signForSite, verifyForSite } = require('../core/site-keys');
const siteContext = require('../core/site-context');
const config = require('../config/app');
const User = require('../models/User');
const ApiToken = require('../models/ApiToken');
const AgentConnection = require('../models/AgentConnection');
const { dispatchContextOf } = require('../core/rest-dispatch');
const mfa = require('../core/mfa');
const hostPolicy: typeof import('../core/host-policy') = require('../core/host-policy');
const { logSafe } = require('../core/log-safe');
const log = require('../core/module-logger').moduleLogger('middleware/auth');

/**
 * THE SITE'S ADDRESS POLICY — one memoised provider for the whole backend process.
 *
 * It lives here, not in index.ts, because every consumer of "which address was this request sent to"
 * already imports this module (the CSRF gate below, routes/collab.ts, routes/auth.ts, routes/setup.ts)
 * and index.ts cannot be imported by any of them without a cycle. index.ts mounts the host gate with
 * `siteHostPolicy.get` and publishes the same provider as `app.hostPolicy`, so the gate, the cookie
 * rules and the same-origin checks can never read two different policies.
 *
 * Both readers go through the live module objects on every call: configManager.getConfig returns the
 * same object until the file's mtime changes (that identity IS the memo key), and config.nodeEnv is
 * read live because the installer and the tests change it after this module is first required.
 *
 * `own` (hostPolicy.ipLiterals) means the addresses of the server browsers connect to: behind a gateway,
 * the ones the gateway reported (core/site-address publicOwnAddresses), so the gate, the session check
 * and the edge agree on which IPs are answered even when the gateway is another machine (lab finding
 * R2-NEW-1). Read on every call, so a new report applies without rebuilding the policy; required lazily
 * for the same reason as sessionAddressStillAccepted below.
 */
const siteHostPolicy: PolicyProvider = hostPolicy.createPolicyProvider({
    getConfig: () => withNetworkSites(require('../core/configManager').getConfig()),
    nodeEnv: () => config.nodeEnv,
    ownAddresses: () => require('../core/site-address').publicOwnAddresses(),
    logger: require('../core/module-logger').moduleLogger('core/host-policy'),
});


/**
 * Multisite: the config the policy is built from, plus the network's other sites (`networkSites`, from
 * the network store). The provider memoizes on the identity of what getConfig returns, so the derived
 * object is memoized on BOTH inputs: a new object only when the file or the registry changed. A single
 * site (multisite off) gets the file's own object, exactly as before.
 */
let networkConfigMemo: { file: any; sites: unknown; value: any } | null = null;
function withNetworkSites(file: any): any {
    if (!file || !siteContext.multisiteEnabled()) return file;
    let sites: unknown;
    try { sites = require('../core/network').policySites(); } catch (e: any) {
        log.error(`[multisite] the network store could not be read (${e && e.message}); other sites are not answered until it can.`);
        return file;
    }
    if (networkConfigMemo && networkConfigMemo.file === file && networkConfigMemo.sites === sites) return networkConfigMemo.value;
    const value = Object.assign({}, file, { networkSites: sites });
    networkConfigMemo = { file, sites, value };
    return value;
}

/**
 * What the host gate (core/host-policy hostGateFactory) attached to this request, or null when it did
 * not classify it: the gate is not mounted (a test harness, a plugin isolate), the request carried no
 * Host at all (HTTP/1.0), the site is not installed yet, or the config has no valid siteUrl. Every
 * reader treats null as "today's behaviour", never as a grant.
 */
function siteHostOf(req: Request): SiteHost | null {
    const value = (req as { siteHost?: SiteHost }).siteHost;
    return value && typeof value === 'object' ? value : null;
}

/**
 * Count this request towards the "address still in use" interlock of the site-address API. Only a
 * request that AUTHENTICATED counts: an anonymous client must not be able to keep an old address alive
 * just by requesting it (REDTEAM R7), and the tracker itself records declared addresses only.
 */
function noteAuthenticatedUse(req: Request): void {
    const siteHost = siteHostOf(req);
    if (siteHost) hostPolicy.noteAuthenticatedUse({ siteHost });
}

/**
 * The `mh` claim of the session JWT that authenticated this request (null for a session without one), set
 * by verifyAndAttachUser only — never by optionalAuth, so a fresh sign-in that happens to carry an old
 * cookie is bound by the address it signs in on. Kept in a WeakMap rather than on `req`, so nothing else
 * on the request (a route, a plugin, a body parser) can set or clear it.
 */
const SESSION_MINTED_ON = new WeakMap<object, string | null>();

/**
 * Whether the session JWT that authenticated this request was issued by a sign-in that completed a
 * second factor (`amr` contains 'mfa' — RFC 8176 authentication-method reference). Set by
 * verifyAndAttachUser only, same WeakMap discipline as SESSION_MINTED_ON. POST /auth/tokens reads it to
 * decide whether a user whose role requires 2FA may mint an API token without a fresh code (step-up).
 */
const SESSION_MFA = new WeakMap<object, boolean>();
const MFA_AMR = 'mfa';

/**
 * The `hof` claim of the session that authenticated this request: a network administrator's handoff
 * into this site (core/network-handoff) — who, from which address, until when. Set by verifyAndAttachUser
 * only, same WeakMap discipline as SESSION_MINTED_ON. A session minted FROM it (POST /auth/refresh) keeps
 * the claim and never outlives its end; GET /auth/me reports it so the admin shows the handoff banner.
 */
const SESSION_HANDOFF = new WeakMap<object, { uid: number; by: string; from: string; exp: number }>();
/**
 * The session id (`ses`, core/session-revocation) of the session that authenticated this request, so a
 * token refreshed FROM it keeps the same id and a logout of that browser ends exactly that session.
 */
const SESSION_ID = new WeakMap<object, string>();
/**
 * «Remember me»: a session signed in WITHOUT it carries `rem: false` and lives in a browser-session
 * cookie (no Max-Age), so closing the browser ends it; every refresh of it keeps that choice.
 */
const SESSION_NOT_REMEMBERED = new WeakSet<object>();
/**
 * The verified claims of the session JWT (or query ticket) that authenticated this request, set by
 * verifyAndAttachUser only. A long-lived stream re-checks THESE (streamRevalidator) for as long as it
 * stays open, and a query ticket copies the session's lifetime from them.
 */
const SESSION_CLAIMS = new WeakMap<object, any>();

/** Did the session on `req` sign in with «Remember me» (the default for sessions minted before it existed)? */
function sessionRemembered(req?: Request): boolean {
    return !(req && SESSION_NOT_REMEMBERED.has(req));
}

/** The session id (`ses`) of the session that authenticated this request, or null (API token, legacy session). */
function sessionIdOf(req: Request): string | null {
    return (req && SESSION_ID.get(req)) || null;
}

/** The handoff the presenting session belongs to, or null for any other session. */
function sessionHandoff(req: Request): { uid: number; by: string; from: string; exp: number } | null {
    return (req && SESSION_HANDOFF.get(req)) || null;
}

/** Was this request authenticated by a session that was signed in WITH a second factor? */
function sessionMfaVerified(req: Request): boolean {
    return SESSION_MFA.get(req) === true;
}

/**
 * THE ADDRESS A SESSION WAS MINTED ON (REDTEAM R2) — so that retiring an address retires its sessions.
 *
 * A session JWT is a 7-day bearer token that says nothing about where it came from. Minted on an alias, a
 * tunnel name, an IP or a development origin, it outlives the address: the alias is removed, the tunnel
 * name is handed to the next customer, DHCP gives the IP to another device — and the cookie a returning
 * browser still sends to that name, now someone else's, replays against the site with any Host. So a
 * session carries `mh` (the hostname it was minted on) and expires no later than the alias it was minted
 * on. The MAIN address is no exception: it is the address most often retired (a move to a new domain with
 * `oldAddress: 'drop'`), and a retired name can lapse into someone else's hands like any other. Its
 * sessions carry their hostname and no expiry cap; 'keep' and 'redirect' turn the old main address into an
 * alias, so they keep working there, while 'drop' ends them. Only loopback sessions carry nothing: a
 * loopback name always means this machine and can never be handed to anyone else.
 *
 * A credential minted FROM a session (POST /auth/refresh, or any later caller of generateToken on an
 * authenticated request) is never less bound than the session presented: the binding that session carried
 * is kept, whatever address the new request used. Otherwise whoever replays an alias-bound cookie on the
 * main address (or on loopback) would come away with an unbound, full-lifetime session that outlives the
 * alias (review finding #1).
 */
function sessionAddressClaims(req?: Request): { mh: string; notAfterSeconds: number | null } | null {
    const presented = req ? SESSION_MINTED_ON.get(req) : undefined;
    if (typeof presented === 'string') {
        const verdict = hostPolicy.classify(hostPolicy.parseHost(presented), siteHostPolicy.get());
        return { mh: presented, notAfterSeconds: expirySeconds(verdict.entry) };
    }
    const siteHost = req ? siteHostOf(req) : null;
    if (!siteHost || siteHost.cls === 'loopback') return null;
    return { mh: siteHost.hostname, notAfterSeconds: expirySeconds(siteHost.entry) };
}

/** A declared address's own end (an alias `expiresAt`) in JWT seconds, or null when it has none. */
function expirySeconds(entry: unknown): number | null {
    const expiresAt = entry && typeof entry === 'object' && 'expiresAt' in entry ? (entry as { expiresAt: unknown }).expiresAt : null;
    return typeof expiresAt === 'number' ? Math.floor(expiresAt / 1000) : null;
}

/**
 * Was this request authenticated by a session minted somewhere other than the main address or loopback?
 * POST /auth/tokens refuses those: an API token carries no binding, so minting one would let an alias
 * session (whose cookie the next holder of the name may receive) outlive the alias (review finding #1).
 * Judged against the CURRENT policy: a session from an old main address that was kept as an alias counts
 * as an alias session.
 */
function sessionBoundToSecondaryAddress(req: Request): boolean {
    const mintedOn = SESSION_MINTED_ON.get(req);
    if (typeof mintedOn !== 'string') return false;
    const cls = hostPolicy.classify(hostPolicy.parseHost(mintedOn), siteHostPolicy.get()).cls;
    return cls !== 'canonical' && cls !== 'loopback';
}

/**
 * WHAT A BOUND SESSION MAY NOT DO TO ACCOUNTS (REDTEAM R2; lab findings M-23 and N3).
 *
 * A session started at a secondary address ends when that address is retired, so nothing it does may
 * outlive the address in the form of an account or a credential. Besides minting an API token
 * (POST /auth/tokens, rest_token_bound_session) it may not:
 *   · create an account, or change, delete or re-credential SOMEONE ELSE'S: every write in routes/users.ts
 *     except on the caller's own account, and the imports that create accounts (POST /import with
 *     importUsers, POST /import/wordpress);
 *   · change what accounts may do or who gets one: role definitions (POST/DELETE /roles), the two-factor
 *     policy (PUT /auth/mfa/policy) and the registration settings (core/registration-settings) in
 *     PUT /settings and in the site import;
 *   · replace the accounts wholesale: a backup restore (POST /backups/:filename/restore) and a database
 *     engine migration (POST /db-migration/migrate, which runs the site on a server the request names).
 * Each would turn a revocable session into access the removal cannot reach: a fresh administrator, a
 * reset password, a stripped second factor, a role holding every capability, open registration into an
 * administrator role. Those need a session started at the main address or on loopback. It is not a
 * privilege boundary: everything else an administrator can do stays available on any accepted address.
 *
 * Returns true when it refused and already answered (the caller must return), false otherwise — the
 * "true means handled" convention of issueSessionCookie. `params` names the fields that were refused.
 *
 * Outside routes/users.ts (whose router applies it with its own-account exemption) the routes ask
 * refuseAccountAuthority below, which applies this refusal and the API-token refusal together.
 */
function refuseBoundSession(req: Request, res: Response, params?: string[]): boolean {
    if (!sessionBoundToSecondaryAddress(req)) return false;
    // Name the main address, so the screen can say where to sign in instead of "could not save" (QA S4-02).
    const canonical = siteHostPolicy.get().canonical;
    res.status(403).json({
        code: 'rest_account_bound_session',
        message: 'Accounts, roles, the two-factor policy, the registration settings and the cluster can only be changed from a session started at the main address.',
        data: { status: 403, ...(canonical ? { mainAddress: canonical.origin } : {}), ...(params && params.length ? { params } : {}) }
    });
    return true;
}

/** refuseBoundSession as route middleware, for a route a bound session may not use at all. */
function unboundSessionOnly(req: Request, res: Response, next: NextFunction) {
    if (refuseBoundSession(req, res)) return;
    next();
}

/**
 * WHO MAY CHANGE WHO HAS AN ACCOUNT, AND WITH WHAT POWER — one gate for both credentials that may not.
 *
 * Two credentials must never decide what accounts exist or what they may do, for the same reason: what
 * they create outlives them. A session bound to a secondary address ends when the address is retired
 * (refuseBoundSession, above). An API token is revoked with one click, and the doctrine of routes/users.ts
 * is that even an administrator's `wjt_` token must never mint a brand-new administrator — an account with
 * a password and a reset link is an interactive session that revoking the token does not reach.
 *
 * THE CLASS. That doctrine was enforced on routes/users.ts only, while the writes it covers are the ones
 * refuseBoundSession lists: the site import with `importUsers` (creates administrators, and with
 * `updateExisting` moves an existing administrator's email to an address the caller reads, after which
 * forgot-password hands over the account), the WordPress import (an account per unmatched author), role
 * definitions (POST /roles can give `subscriber` every capability) and the registration settings
 * (`users_can_register` + `default_role: administrator` turn the next anonymous POST /auth/register into
 * an administrator with a session cookie). A token holding global `write` did all of that with a 200. So
 * both refusals are asked by ONE predicate, and each of those routes calls it: a route cannot refuse a
 * bound session and forget the token, or the other way round.
 *
 * The headless refusal answers like every other headless refusal (sessionOnly: 403
 * rest_token_management_forbidden), with `params` naming what was refused when the route judged fields.
 * Returns true when it refused and already answered (the caller must return), false otherwise.
 */
function refuseAccountAuthority(req: Request, res: Response, params?: string[]): boolean {
    if (isHeadless(req)) {
        res.status(403).json({
            code: 'rest_token_management_forbidden',
            message: 'API tokens cannot create accounts, change roles, or change who may register. Sign in interactively.',
            data: { status: 403, ...(params && params.length ? { params } : {}) }
        });
        return true;
    }
    return refuseBoundSession(req, res, params);
}

/** refuseAccountAuthority as route middleware, for a route neither credential may use at all. */
function accountAuthorityOnly(req: Request, res: Response, next: NextFunction) {
    if (refuseAccountAuthority(req, res)) return;
    next();
}

/**
 * AN API TOKEN NEVER GIVES A PLUGIN MORE THAN AN ADMINISTRATOR APPROVED.
 *
 * A plugin's grants (core/plugin-permissions) and its egress allowlist are the sandbox's whole answer to
 * "what may this code do": `database:write`, `email:provider`, `browser:script` (its code runs in the admin's
 * pages with the viewer's session), `network`. Like an account, a grant outlives the credential that wrote
 * it — revoking the token leaves the plugin holding it. So a token may TAKE capabilities away (revoke a
 * grant, narrow the egress allowlist, which is what an incident runbook needs from a headless client), but
 * every change that ADDS one is an interactive administrator's decision: widening the grants
 * (POST /plugins/:slug/permissions), widening or clearing the egress allowlist (an empty list means every
 * public host), and an activation that would seed the manifest's declared permissions — the grant-on-
 * activate that stands for "the administrator read the activation dialog" (POST /plugins/:slug/activate).
 *
 * Answered like every other headless refusal (403 rest_token_management_forbidden), `params` naming what
 * would have been added. Returns true when it refused and already answered (the caller must return).
 */
function refusePluginGrantByToken(req: Request, res: Response, params: string[]): boolean {
    if (!isHeadless(req)) return false;
    res.status(403).json({
        code: 'rest_token_management_forbidden',
        message: 'API tokens cannot give a plugin a permission or a network destination an administrator has not approved. Sign in interactively to approve it; a token may still revoke or narrow.',
        data: { status: 403, ...(params.length ? { params } : {}) }
    });
    return true;
}

/**
 * AN API TOKEN NEVER CARRIES AWAY WHAT AN INTERACTIVE LOGIN NEEDS.
 *
 * "A token never becomes a session" (issueSessionCookie) is enforced at the cookie door, but a copy of
 * the credentials at rest is the same door from the outside: the users' bcrypt password hashes (an
 * offline guess away from a password), the two-factor seeds `user_meta` keeps in clear (`mfa_totp_secret`,
 * from which every future code follows), the API token hashes, and the secrets plugins keep in their own
 * tables (a payment plugin's write-only Stripe key, a mail plugin's DKIM key together with the key file
 * that decrypts it). Whoever holds them signs in, or acts as the site elsewhere, after the token that
 * fetched them is revoked. So the routes that hand such a copy to the caller, or write one where the
 * caller chooses, are for an interactive session:
 *   · POST /backups and GET /backups/:filename/download — the archive holds the physical database
 *     snapshot (every table) and the plugins/ tree with its data directories. Scheduled backups are run by
 *     the server's own cron (core/cron `wordjs_scheduled_backup`), not through the API, so no documented
 *     workflow needs a token here;
 *   · GET /export — the JSON site archive carries every plugin's own tables verbatim: a payment plugin's
 *     write-only Stripe key, a video plugin's API key, which the plugins themselves never echo back (its
 *     account list carries no password hash). A token still has the content export, GET /export/wxr, which
 *     carries no plugin table.
 * (POST /db-migration/migrate, which copies every table to a database server the request names and then
 * runs the site on it, is refused through accountAuthorityOnly: it also replaces where the accounts live.)
 *
 * Answered like every other headless refusal (403 rest_token_management_forbidden). Returns true when it
 * refused and already answered (the caller must return), false otherwise.
 */
function refuseCredentialExportByToken(req: Request, res: Response, params?: string[]): boolean {
    if (!isHeadless(req)) return false;
    res.status(403).json({
        code: 'rest_token_management_forbidden',
        message: 'API tokens cannot copy the site\'s credentials (password hashes, two-factor secrets, API token hashes, plugin secrets). Sign in interactively.',
        data: { status: 403, ...(params && params.length ? { params } : {}) }
    });
    return true;
}

/** refuseCredentialExportByToken as route middleware, for a route a token may not use at all. */
function credentialExportSessionOnly(req: Request, res: Response, next: NextFunction) {
    if (refuseCredentialExportByToken(req, res)) return;
    next();
}

/**
 * Is the address this session was minted on still one the site answers? Judged from the CLAIM against
 * the current policy, never from the request's own Host, so the SSR loopback hop and the gateway (which
 * reach the API on other addresses with the browser's cookie) are unaffected. A session without `mh`
 * (loopback, or minted before this existed) is never refused here. Once the alias is removed or expires,
 * the main address is dropped, the WORDJS_ALLOWED_HOSTS entry is gone, the IP policy no longer accepts
 * that IP, or the development origin is not honoured (production), every session minted there stops
 * authenticating.
 *
 * While the config has no valid main address the host gate answers every address (and raises the
 * missing-canonical error); the sessions follow it instead of all being revoked at once — a broken or
 * half-edited siteUrl must not sign out every main-address session on the site.
 *
 * Retirement is not undone by accepting the address again (lab finding S6.6): a change that stopped
 * answering it, through the admin screen or the CLI, recorded when (core/site-address sessionRetired),
 * and every session issued until then stays refused — the cookies whoever held the name in between may
 * have collected included. That record is checked first, so it holds even while the main address is
 * broken. Required lazily, as the provider above requires configManager: core/site-address loads
 * configManager, whose file path is fixed by the cwd at its first load, and loading this module must
 * not be what fixes it.
 */
function sessionAddressStillAccepted(decoded: any): boolean {
    if (!decoded || decoded.mh === undefined) return true;
    if (typeof decoded.mh !== 'string') return false;
    if (require('../core/site-address').sessionRetired(decoded.mh, decoded.iat)) return false;
    const policy = siteHostPolicy.get();
    if (!policy.canonical) return true;
    return hostPolicy.classify(hostPolicy.parseHost(decoded.mh), policy).cls !== 'unknown';
}

// Normalize the API prefix once (e.g. '/api/v1', no trailing slash) for resource extraction below.
const API_PREFIX = String(config.api?.prefix || '/api/v1').replace(/\/+$/, '');

/**
 * The "resource" a request targets, for per-resource API-token scope checks: the first path segment after
 * the API prefix. `/api/v1/posts/5` → 'posts', `/api/v1/media` → 'media'. Derived from req.originalUrl (the
 * full, un-rewritten URL, reliable regardless of how deeply the router is mounted). Returns '' when the
 * first segment isn't a clean lowercase slug — scopeAllows then treats it as unclassifiable and only global
 * scopes satisfy it (fail-closed for resource-scoped tokens). Only a clean `slug` immediately followed by
 * '/' or end matches, so `..`/encoded-path oddities never masquerade as a real resource.
 */
/**
 * The request path as EXPRESS SEES IT, lowercased, query stripped, repeated separators collapsed.
 *
 * The collapse is the load-bearing part. Express mounts this middleware with the regexp
 * `/^\/api\/v1\/?(?=\/|$)/i`, whose optional slash swallows a redundant separator: `POST /api/v1//setup/install`
 * is ROUTED to `/setup/install` (verified against the real router), while a naive `slice(prefix.length)`
 * derives `'//setup/install'` — so every guard built on it (the CSRF setup exemption, the MFA enrollment
 * allowlist, the API-token resource scope) compares a string the router never used. That is the exact
 * "the guard inspects a DIFFERENT value than the one that reaches the sink" shape this file already paid
 * for once. ONE normalizer, so the three call sites below cannot drift apart again.
 */
function normalizedRequestPath(req: Request): string {
    return String(req.originalUrl || req.url || '')
        .split('?')[0]
        .toLowerCase()
        .replace(/\/{2,}/g, '/');
}

function apiResourceOf(req: Request): string {
    // Lowercased so it matches Express's case-insensitive routing key (a `posts:write` token must work on
    // `/api/v1/Posts` exactly as on `/posts`). This never widens access: the extracted slug must still equal
    // the resource Express actually routes to, so it can't masquerade as a different resource's handler.
    const path = normalizedRequestPath(req);
    const prefix = API_PREFIX.toLowerCase();
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    const m = /^\/([a-z][a-z0-9-]*)(?:\/|$)/.exec(rest);
    return m ? m[1] : '';
}

// The request sub-path after the API prefix (lowercased, trailing slash trimmed) — e.g. '/auth/mfa/enable'.
function pathAfterApiPrefix(req: Request): string {
    const path = normalizedRequestPath(req);
    const prefix = API_PREFIX.toLowerCase();
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    return rest.replace(/\/+$/, '') || '/';
}

// Routes an MFA-enforced (past-grace, un-enrolled) user may STILL reach — the enrollment escape hatch plus
// session maintenance. Deliberately EXCLUDES /auth/mfa/policy (admin config: an enforced admin must enroll
// before reconfiguring, else compromising a 2FA-less admin password lets the attacker just disable the
// policy) and /auth/tokens (minting a headless token would sidestep the whole gate).
const MFA_ENFORCE_EXEMPT = new Set([
    '/auth/me', '/auth/logout', '/auth/refresh',
    '/auth/mfa/setup', '/auth/mfa/enable', '/auth/mfa/status', '/auth/mfa/backup-codes', '/auth/mfa/disable',
]);
function isMfaEnforceExempt(req: Request): boolean {
    return MFA_ENFORCE_EXEMPT.has(pathAfterApiPrefix(req));
}

// The ONLY state-changing endpoints that legitimately predate any origin, session or user: the wizard's
// pre-install doors. `isInstalled()` closes all three once the site exists, so this set is empty of
// authority on a live site. Deliberately NOT the whole '/setup/' subtree — see csrfProtection below.
const CSRF_EXEMPT_PATHS = new Set(['/setup/install', '/setup/test-db', '/setup/check-token']);

/**
 * Global gate for the admin-enforced MFA-by-role policy. Mounted at the API prefix, it runs BEFORE the
 * per-route auth and returns 403 `mfa_enrollment_required` for a COOKIE session whose user is past their
 * grace window without 2FA — except on the enrollment/session allowlist. It never authenticates a request
 * (the route's own `authenticate` still does the real auth below); it only adds a pre-filter.
 *
 * Cheap when the feature is off (empty requiredRoles → one cached getOption). Bearer/API-token clients are
 * exempt by DEFAULT (headless, can't enroll; a NEW token can't be minted because POST /auth/tokens is not
 * exempt) — the admin opt-in `policy.enforceForApiTokens` extends the gate to them too, see
 * enforceApiTokenMfa below. Fails OPEN on an internal error — enforcement is a policy layer on top of auth,
 * and breaking it must not take the whole site down; the underlying session auth is unaffected.
 */
async function mfaComplianceGate(req: Request, res: Response, next: NextFunction) {
    // Reading the policy is site-wide; if it can't be read we can't enforce anything, so fail OPEN here
    // (blocking everyone on a transient option-store blip would be worse than skipping enforcement once).
    let policy: any;
    try { policy = await mfa.getPolicy(); }
    catch (e: any) { log.warn({ err: e }, '[mfa] gate: policy read failed, skipping'); return next(); }
    if (!policy.requiredRoles.length) return next();

    // Resolve the interactive session token from EITHER transport, mirroring authenticate()'s priority
    // (Authorization header first, then cookie). A genuine `wjt_` API token is headless and takes the
    // opt-in path below (exempt unless the admin enabled `enforceForApiTokens`); but a
    // raw SESSION JWT presented as `Authorization: Bearer <jwt>` authenticates a full session and MUST be
    // enforced — exempting all Bearer requests let an un-enrolled admin replay their own session JWT as a
    // header to skip the gate entirely (and then mint a wjt_ token). Only the wjt_ prefix is exempt.
    // The header is read through bearerToken, the reader every authenticator uses, so the gate and the
    // route's auth always judge the same string.
    let token: string | null = null;
    const bearer = bearerToken(req);
    if (bearer) {
        // Headless API token: exempt unless the admin opted in with `enforceForApiTokens` (see the helper).
        if (bearer.startsWith(ApiToken.PREFIX)) {
            return policy.enforceForApiTokens ? enforceApiTokenMfa(bearer, req, res, next) : next();
        }
        // An AI agent connection is the same kind of credential — headless, unable to answer a challenge,
        // acting as its owner — so it follows the same opt-in rule as a `wjt_` token.
        if (bearer.startsWith(AgentConnection.PREFIX)) {
            return policy.enforceForApiTokens ? enforceApiTokenMfa(bearer, req, res, next) : next();
        }
        token = bearer; // a session JWT over the Bearer transport — subject to enforcement
    }
    if (!token) token = sessionCookie(req);
    // Also cover the `?token=` transport that authenticateAllowQuery honors (e.g. the plugin-bundle download),
    // so an enforced user can't slip a session JWT past the gate via the query string. A wjt_ token there is
    // exempt exactly like on the Bearer path.
    // Only a query ticket authenticates from there now (authenticateAllowQuery); it is judged exactly like
    // the session it was issued from.
    const qToken = token ? null : queryToken(req);
    if (qToken) token = qToken;
    if (!token) return next(); // no session — nothing to enforce (the route's own auth still applies)

    if (isMfaEnforceExempt(req)) return next();

    let decoded: any;
    try { decoded = verifyForSite(token); }
    catch {
        // An ambient cookie or a query value that no longer verifies is the route's business (it reads
        // as a visitor or gets its own 401). A Bearer value is a deliberate claim, and one the gate cannot
        // recognise is refused HERE: passing it on in the belief that the route refuses it as well is how
        // any disagreement between two readers of the header became a skipped check.
        if (token === bearer) return refuseInvalidBearer(res);
        return next();
    }
    // Challenge/special-purpose tokens are not sessions — except a query ticket, which acts as one.
    if (!decoded || (decoded.purpose && !(qToken && decoded.purpose === QUERY_TICKET_PURPOSE))) return next();
    // A session minted on an address the site no longer answers is no session: the route's own
    // authenticate refuses it, and asking it to enrol in 2FA first would be the wrong answer.
    if (!sessionAddressStillAccepted(decoded)) return next();

    // A valid, non-exempt session is present — the only question left is compliance. If we can't determine
    // it, fail CLOSED for this one request (the enrollment/logout allowlist above stays reachable, so the
    // user is never bricked): silently skipping here would let an enforced user through on any hiccup.
    try {
        const user = await User.findById(decoded.userId);
        if (!user) return next();
        const status = await mfa.evaluate(user);
        if (status.enforced) {
            return res.status(403).json({
                code: 'mfa_enrollment_required',
                message: 'Two-factor authentication is required for your role. Enroll now to continue.',
                data: { status: 403, graceDeadline: status.graceDeadline }
            });
        }
        return next();
    } catch (e: any) {
        log.warn({ err: e }, '[mfa] gate: compliance check failed, failing closed');
        return res.status(503).json({
            code: 'mfa_check_failed',
            message: 'Could not verify two-factor compliance. Please try again.',
            data: { status: 503 }
        });
    }
}

/**
 * The `wjt_` half of the gate — reached only when the admin turned `enforceForApiTokens` ON.
 *
 * This closes the documented residual (adversarial review #2): a token minted BEFORE the policy took effect
 * used to keep working for a required-role user, so turning on "MFA required for administrators" left every
 * pre-existing admin token as an MFA-less door, and revoking each by hand was the only remedy.
 *
 * What it does NOT do: ask a machine client for a TOTP. A token can never answer a challenge, so the only
 * two states are "the owner is compliant" (pass — the token was minted from an MFA-protected session, and
 * POST /auth/tokens already refuses a policy-subject un-enrolled user) and "the owner is not" (refuse, with
 * the SAME `mfa_enrollment_required` 403 shape the cookie path uses; only the hint differs, because the
 * caller's remedy is the OWNER enrolling — or an admin revoking the token — not an interactive enrolment
 * screen this request could ever reach).
 *
 * Unknown/expired token → next(): identifying it is the route's own auth job, and answering "enrol MFA" to
 * a garbage credential would turn this gate into an oracle for which token strings are real.
 */
async function enforceApiTokenMfa(raw: string, req: Request, res: Response, next: NextFunction) {
    // Same enrolment escape hatch as a cookie session: the allowlist is applied identically, so a token
    // whose owner CAN drive /auth/mfa/{setup,enable} keeps that path (and /auth/tokens and /auth/mfa/policy
    // stay off it, exactly as for a session).
    if (isMfaEnforceExempt(req)) return next();
    try {
        // A second lookup on top of verifyApiTokenAndAttachUser's, and deliberately so: the gate runs BEFORE
        // any route's auth, so it has only the raw string. It costs one hash lookup and only on requests
        // that both present a wjt_ token AND run under an opted-in policy.
        const record = raw.startsWith(AgentConnection.PREFIX)
            ? await AgentConnection.findByRawToken(raw)
            : await ApiToken.findByRawToken(raw);
        if (!record) return next();
        const user = await User.findById(record.userId);
        if (!user) return next();
        const status = await mfa.evaluate(user);
        if (!status.enforced) return next();
        return refuseHeadlessMfa(res, status);
    } catch (e: any) {
        log.warn({ err: e }, '[mfa] gate: token compliance check failed, failing closed');
        return refuseMfaCheckFailed(res);
    }
}

function refuseHeadlessMfa(res: Response, status: { graceDeadline?: any }) {
    return res.status(403).json({
        code: 'mfa_enrollment_required',
        message: 'Two-factor authentication is required for this token owner\'s role. An API token cannot complete a 2FA challenge: the token\'s owner must enroll in two-factor authentication (or an administrator must revoke this token).',
        data: { status: 403, graceDeadline: status.graceDeadline }
    });
}

function refuseMfaCheckFailed(res: Response) {
    return res.status(503).json({
        code: 'mfa_check_failed',
        message: 'Could not verify two-factor compliance. Please try again.',
        data: { status: 503 }
    });
}

/**
 * The same `enforceForApiTokens` rule, applied INSIDE every authenticator that accepts a headless
 * credential (verifyApiTokenAndAttachUser, optionalAuth, the MCP endpoint's agentAuth) once it has
 * resolved the token's owner. The global gate above stays as the early filter; this is the check that
 * cannot be routed around, because it runs on the very credential that authenticated the request.
 *
 * Resolves true when it has already answered (403 or 503) and the caller must stop. The policy read
 * fails OPEN like the gate's (a policy layer must not take the API down); the compliance check, once
 * the policy applies, fails CLOSED.
 */
async function headlessMfaRefused(user: any, req: Request, res: Response): Promise<boolean> {
    let policy: any;
    try { policy = await mfa.getPolicy(); }
    catch (e: any) { log.warn({ err: e }, '[mfa] token auth: policy read failed, skipping'); return false; }
    if (!policy.requiredRoles.length || !policy.enforceForApiTokens) return false;
    if (isMfaEnforceExempt(req)) return false;
    try {
        const status = await mfa.evaluate(user);
        if (!status.enforced) return false;
        refuseHeadlessMfa(res, status);
    } catch (e: any) {
        log.warn({ err: e }, '[mfa] token auth: compliance check failed, failing closed');
        refuseMfaCheckFailed(res);
    }
    return true;
}

/**
 * Authenticate request with JWT token (Strict: Headers Only)
 */
// Helper to avoid duplication
async function verifyAndAttachUser(token: string, req: Request, res: Response, next: NextFunction, ticketPath?: string) {
    try {
        const decoded = verifyForSite(token);

        // A session token (generateToken) carries NO `purpose`. Special-purpose tokens signed with the
        // same secret — notably the MFA `mfa_challenge` token — must NEVER authenticate a request, or the
        // second factor could be skipped by presenting the challenge token as a session credential.
        // The one exception is a query ticket (issueQueryTicket), and only from the query string of the
        // one route it was issued for (`ticketPath`, from authenticateAllowQuery); from the query string
        // NOTHING else is accepted — a session JWT there would leak through logs, Referer and history.
        if (ticketPath !== undefined) {
            if (decoded.purpose !== QUERY_TICKET_PURPOSE || typeof decoded.path !== 'string'
                || normalizedTicketPath(decoded.path) !== normalizedTicketPath(ticketPath)) {
                return res.status(401).json({ code: 'rest_token_invalid', message: 'Invalid token.', data: { status: 401 } });
            }
        } else if (decoded.purpose) {
            return res.status(401).json({ code: 'rest_token_invalid', message: 'Invalid token.', data: { status: 401 } });
        }

        // REDTEAM R2: a session minted on an address the site has stopped answering is retired with it.
        if (!sessionAddressStillAccepted(decoded)) {
            return res.status(401).json({
                code: 'rest_token_revoked',
                message: 'This session was started at an address this site has stopped answering. Please log in again.',
                data: { status: 401 }
            });
        }

        const user = await User.findById(decoded.userId);

        if (!user) {
            return res.status(401).json({
                code: 'rest_user_invalid',
                message: 'User not found.',
                data: { status: 401 }
            });
        }

        // MULTISITE: a network administrator's handoff account is reached only through a live handoff,
        // and a handoff session ends with its handoff (core/network-handoff).
        if (require('../core/network-handoff').handoffSessionRefusal(decoded, user)) {
            return res.status(401).json({
                code: 'rest_token_revoked',
                message: 'This handoff session has ended. Open the site again from the network screen.',
                data: { status: 401 }
            });
        }

        // Stateless-JWT revocation: reject any token issued before the user's security epoch, which is
        // stamped on logout and password change (User meta `token_valid_after`). Without this, a stolen
        // token stays valid until expiry even after logout/password reset.
        // Use <= (not <): JWT iat is whole seconds and validAfter is stamped as Math.floor(now/1000),
        // so a token minted in the SAME wall-clock second as the logout/password-change must also be
        // revoked — otherwise iat === validAfter slips through.
        // Plus the per-session list: a logout ends ITS session only (core/session-revocation).
        if (require('../core/session-revocation').isSessionRevoked(user, decoded)) {
            return res.status(401).json({
                code: 'rest_token_revoked',
                message: 'Session has been revoked. Please log in again.',
                data: { status: 401 }
            });
        }

        // Remember which address this session is bound to, so a credential minted from it (refresh) keeps
        // the binding and POST /auth/tokens can refuse a session from a secondary address.
        SESSION_MINTED_ON.set(req, typeof decoded.mh === 'string' ? decoded.mh : null);
        // ...and whether it was signed in with a second factor, so a refresh keeps that assurance and
        // POST /auth/tokens can tell an MFA-verified session from one that never answered a code.
        SESSION_MFA.set(req, Array.isArray(decoded.amr) && decoded.amr.includes(MFA_AMR));
        if (decoded.hof) SESSION_HANDOFF.set(req, decoded.hof);
        if (typeof decoded.ses === 'string' && decoded.ses) SESSION_ID.set(req, decoded.ses);
        if (decoded.rem === false) SESSION_NOT_REMEMBERED.add(req);
        SESSION_CLAIMS.set(req, decoded);
        req.user = user;
        noteAuthenticatedUse(req);
        next();
    } catch (error) {
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({
                code: 'rest_token_expired',
                message: 'Token has expired.',
                data: { status: 401 }
            });
        }

        return res.status(401).json({
            code: 'rest_token_invalid',
            message: 'Invalid token.',
            data: { status: 401 }
        });
    }
}

/**
 * Authenticate a request bearing a scoped API token (`Authorization: Bearer wjt_...`). Mirrors
 * verifyAndAttachUser's contract: calls next() on success, sends a 401/403 on failure.
 *
 * The token acts AS its issuing user, so req.user is the real user object and EVERY downstream capability
 * check (req.user.can / isAdmin) still applies — a token can never exceed the user's own permissions. On
 * top of that we enforce the token's read/write scope here (a read token cannot drive a mutating method).
 */
async function verifyApiTokenAndAttachUser(token: string, req: Request, res: Response, next: NextFunction) {
    try {
        const record = await ApiToken.findByRawToken(token);
        if (!record) {
            return res.status(401).json({
                code: 'rest_token_invalid',
                message: 'Invalid or expired API token.',
                data: { status: 401 }
            });
        }
        const user = await User.findById(record.userId);
        if (!user) {
            return res.status(401).json({
                code: 'rest_user_invalid',
                message: 'User not found.',
                data: { status: 401 }
            });
        }
        const resource = apiResourceOf(req);
        if (!ApiToken.scopeAllows(record.scopes, req.method, resource)) {
            const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method).toUpperCase());
            return res.status(403).json({
                code: 'rest_token_scope_insufficient',
                message: isWrite
                    ? `This API token cannot ${req.method}${resource ? ` the "${resource}" resource` : ''}. Its scope does not grant write access here.`
                    : `This API token's scope does not grant read access${resource ? ` to the "${resource}" resource` : ''}.`,
                data: { status: 403 }
            });
        }
        if (await headlessMfaRefused(user, req, res)) return;
        req.user = user;
        markHeadless(req, record);
        ApiToken.touch(record.id);
        noteAuthenticatedUse(req);
        next();
    } catch (error) {
        return res.status(401).json({
            code: 'rest_token_invalid',
            message: 'Invalid API token.',
            data: { status: 401 }
        });
    }
}

// ─── Headless (API-token) requests: the one mark, and the two gates that read it ───────────────────

/**
 * Stamp a request as HEADLESS — authenticated by a `wjt_` machine token rather than by an interactive
 * login. Called from EVERY place that resolves such a token (the strict path above and optionalAuth
 * below) so the mark can never be set on one surface and forgotten on the other. `req.apiToken` carries
 * the token's identity/scopes; `req.isHeadless` is the boolean the gates below assert on, so those read
 * as the invariant they enforce instead of as an incidental field check.
 */
function markHeadless(req: Request, record: { id: number; scopes: string[]; name: string }): void {
    req.apiToken = { id: record.id, scopes: record.scopes, name: record.name };
    req.isHeadless = true;
}

function isHeadless(req: Request): boolean {
    return !!(req && (req.isHeadless || req.apiToken));
}

/**
 * An AI agent's call, dispatched in-process by core/rest-dispatch on behalf of the MCP server. Such a
 * request carries NO credential: its identity is the WeakMap entry rest-dispatch wrote for that exact
 * request object, which no client can forge. When present it is the ONLY identity the request may have:
 * the narrowed user (grant ∩ the bound user's capabilities), stamped headless — so every session-only gate
 * refuses it, exactly like an API token — and held to the grant's coarse REST scopes as a second fence.
 *
 * Returns true when it fully handled the request (attached + next(), or answered 403).
 */
function handleDispatchedAgent(req: Request, res: Response, next: NextFunction): boolean {
    const ctx = dispatchContextOf(req);
    if (!ctx) return false;
    const resource = apiResourceOf(req);
    if (!ApiToken.scopeAllows(ctx.scopes, req.method, resource)) {
        res.status(403).json({
            code: 'rest_agent_scope_insufficient',
            message: `This agent's grant does not cover ${req.method} on the "${resource || 'unknown'}" resource.`,
            data: { status: 403 }
        });
        return true;
    }
    req.user = ctx.user;
    markHeadless(req, { id: ctx.agent.id, scopes: ctx.scopes, name: ctx.agent.name });
    next();
    return true;
}

const SESSION_COOKIE = 'wordjs_token';

// ─── COOKIES ARE AN UNTRUSTED CHANNEL THAT ALSO HAS A TYPE ────────────────────────────────────────
/**
 * `cookieParser()` applies JSONCookies UNCONDITIONALLY (cookie-parser/index.js: every value that starts
 * with `j:` is JSON.parse'd), so a cookie is NOT necessarily a string once it reaches a route:
 * `Cookie: wordjs_token=j:[1]` lands in `req.cookies.wordjs_token` as an ARRAY. Every reader below then
 * ran `token.startsWith(...)` on it. Because `authenticate`/`optionalAuth`/`authenticateAllowQuery` are
 * async and Express 4 does not await a middleware's promise, the TypeError never reaches the error
 * handler: no next(), no response, the socket simply hangs until the client gives up. Anonymous, free,
 * remote, and it applies to EVERY route carrying one of these middlewares.
 *
 * Two changes, because they close different halves and neither subsumes the other:
 *
 *  1. `sanitizeCookies` (mounted in index.ts immediately after cookieParser) — the CHOKEPOINT. RFC 6265
 *     defines a cookie as a name→string pair, so anything cookie-parser turned into a non-string is not
 *     a cookie value and is dropped before any router, guard or plugin can read it. This is what makes
 *     the class closed rather than the five call sites: a reader that does not exist yet, in a file
 *     nobody has written, cannot receive a non-string cookie.
 *  2. `sessionCookie` — ONE reader for the session cookie, used by all four readers in this file and by
 *     routes/auth.ts, so the guarantee does not silently depend on mount order. Test harnesses and
 *     core/plugin-isolate mount routers WITHOUT index.ts's middleware chain; a value-level check that
 *     travels with the reader still holds there.
 */
function sanitizeCookies(req: Request, _res: Response, next: NextFunction): void {
    for (const bag of [req.cookies, req.signedCookies]) {
        if (!bag || typeof bag !== 'object') continue;
        for (const name of Object.keys(bag)) {
            if (typeof bag[name] !== 'string') delete bag[name];
        }
    }
    next();
}

/**
 * The session cookie as a STRING, or null. The only place this file reads `req.cookies`.
 *
 * A machine credential (`wjt_` API token, `wja_` agent connection) is NEVER a session cookie: those are
 * Bearer-only. Accepting one here made it ambient — the browser re-attaches it on every request — while
 * every control built for machine credentials keys on the Bearer header (the opt-in MFA gate for API
 * tokens, the CSRF token gate's Bearer exemption). Treating it as "no cookie" means every reader in this
 * file and in routes/auth.ts sees an anonymous request, by construction.
 */
function sessionCookie(req: Request): string | null {
    const v = req && req.cookies ? req.cookies[SESSION_COOKIE] : undefined;
    if (typeof v !== 'string' || !v) return null;
    if (v.startsWith(ApiToken.PREFIX) || v.startsWith(AgentConnection.PREFIX)) return null;
    return v;
}

/**
 * The `?token=` transport, same treatment: `?token[]=x` makes `req.query.token` an Array and the same
 * `.startsWith` blows up in authenticateAllowQuery. Express's query parser is the other producer of
 * non-string request values, so it needs the same boundary check as the cookie bag.
 */
function queryToken(req: Request): string | null {
    const v = req && req.query ? req.query.token : undefined;
    return typeof v === 'string' && v ? v : null;
}

// ─── DOUBLE-SUBMIT CSRF TOKEN ─────────────────────────────────────────────────────────────────────
/**
 * The SECOND half of the CSRF defence, on top of the origin check below (which stays exactly as it
 * was — this adds, it does not replace).
 *
 * WHY a second half at all. The origin check is a *negative* signal: it rejects a request whose
 * Origin/Referer says "somewhere else". It therefore depends entirely on the attacker's browser
 * telling the truth about where the request came from, and on our being able to enumerate our own
 * origins. Every historical CSRF bypass of that shape — a browser that omits Origin on a form POST, a
 * plugin/extension surface that rewrites it, a sibling origin the allow-list was configured to trust,
 * a `<link rel=prefetch>`/redirect chain that launders the referrer — walks straight past it. The
 * double-submit token is a *positive* signal instead: the request must prove it could READ a value
 * that only a same-origin script can read. The same-origin policy, not a header's honesty, is what
 * enforces that.
 *
 * The scheme:
 *   • `wjs_csrf` — 32 random bytes, base64url, set alongside EVERY session cookie (issueSessionCookie
 *     is the one door, so login/register/refresh/MFA-completion all get it by construction), NOT
 *     httpOnly because same-origin JS has to read it and echo it back.
 *   • `X-CSRF-Token` — the header the client echoes on every mutating request. A cross-origin page can
 *     make the browser SEND the cookie, but it cannot READ it, so it cannot produce the header. (A
 *     custom header also forces a CORS preflight, which our CORS policy answers only for allowed
 *     origins — a third, independent reason the forged request never arrives.)
 *
 * The cookie is per-browser, not per-user-session-secret-derived: its whole job is to be a value the
 * attacker's page cannot read. It carries no authority on its own — presenting it without the session
 * cookie authenticates nothing.
 */
const CSRF_COOKIE = 'wjs_csrf';
const CSRF_HEADER = 'X-CSRF-Token';

/** 32 random bytes, base64url — URL/cookie-safe, no padding, nothing to escape. */
function newCsrfToken(): string {
    return crypto.randomBytes(32).toString('base64url');
}

/** The CSRF cookie as a STRING, or null — same value-level boundary as sessionCookie above. */
function csrfCookie(req: Request): string | null {
    const v = req && req.cookies ? req.cookies[CSRF_COOKIE] : undefined;
    return typeof v === 'string' && v ? v : null;
}

/**
 * THE session cookie's transport options. Lives here, next to the two cookies that must agree, rather
 * than in routes/auth.ts where it used to be: the CSRF cookie has to travel with EXACTLY the same
 * `secure`/`sameSite`/`path`/`maxAge` as the session cookie, and the only way that cannot drift is for
 * the CSRF options to be DERIVED from the session options rather than written out a second time. A
 * function, not a const, because the tests (and the installer) mutate `config` after this module is
 * first required — a load-time snapshot would freeze `secure:false` on a site that later gets HTTPS.
 *
 * Pass the request whenever there is one: `secure` depends on WHICH ADDRESS the cookie is being set
 * for (see sessionCookieSecure). Without a request it answers the site-wide rule, which is also what
 * the path used by clearSessionCookies needs.
 */
function sessionCookieOptions(req?: Request, remember = true): CookieOptions {
    const options: CookieOptions = {
        httpOnly: true,
        secure: sessionCookieSecure(req),
        sameSite: 'lax', // Protect against CSRF while allowing normal navigation
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        path: '/'
    };
    // Without «Remember me» the cookie ends with the browser session (no Max-Age / Expires).
    if (!remember) delete options.maxAge;
    return options;
}

/**
 * Should the session cookie for THIS request carry `Secure`?
 *
 * Cookies are host-only (no Domain attribute anywhere), so each accepted address holds its own
 * session and the answer is per address:
 *
 *   · the main address and loopback keep the site-wide rule exactly as it always was: Secure when the
 *     site URL is https or the listener serves TLS. Nothing changes for an existing install there;
 *   · any other accepted address (an alias, a WORDJS_ALLOWED_HOSTS entry, an IP literal, a development
 *     origin) gets Secure when it was DECLARED https or when this request really arrived over TLS. The
 *     site-wide rule cannot be reused for them: an https site reached at http://192.168.1.50:3000
 *     would hand the browser a Secure cookie over plain http, which the browser drops — the login
 *     "succeeds" and the next request is anonymous — while the token still crossed the wire in clear.
 *     Whether a session may be minted there AT ALL is a separate question, answered by
 *     signInRefusal below; this only decides the attribute of a cookie that is allowed.
 *
 * `undefined` from the legacy expression is kept as-is (falsy), so the options object an existing
 * caller receives for the main address is byte-for-byte what it was.
 */
function sessionCookieSecure(req?: Request): boolean | undefined {
    const legacy = config.siteUrl?.startsWith('https://') || config.ssl?.enabled;
    const siteHost = req ? siteHostOf(req) : null;
    // Multisite: another site's main address is canonical for THAT site, whose own scheme decides.
    if (siteHost && siteHost.cls === 'canonical' && typeof siteHost.siteId === 'number' && siteHost.siteId > 1) {
        return (!!siteHost.entry && siteHost.entry.scheme === 'https') || siteHost.scheme === 'https';
    }
    if (!siteHost || siteHost.cls === 'canonical' || siteHost.cls === 'loopback') return legacy;
    const declaredHttps = !!siteHost.entry && siteHost.entry.scheme === 'https';
    return declaredHttps || siteHost.scheme === 'https';
}

/**
 * The CSRF cookie's options, DERIVED from whatever options the session cookie is being set with — so
 * "secure when the session cookie is secure, same sameSite, same path" is true by construction and not
 * by a second copy of the derivation. The ONE difference is `httpOnly:false`: the whole mechanism
 * depends on same-origin JS being able to read this value back out.
 */
function csrfCookieOptions(sessionOptions?: CookieOptions): CookieOptions {
    return { ...(sessionOptions || sessionCookieOptions()), httpOnly: false };
}

/**
 * Mint the CSRF cookie for a request that already has a session cookie but no CSRF cookie yet.
 *
 * WHY this exists: the gate below is fail-closed — a cookie-authenticated mutating request with no
 * `wjs_csrf` cookie is refused. Without a backfill, a LIVE session issued BEFORE this feature shipped
 * could neither mutate nor log out — both are cookie-carrying mutations, and its cookie VERIFIES, so
 * the gate holds them — leaving "throw the session away and sign in again" as the only way forward.
 * Minting on a SAFE request closes that: the app's first `GET /auth/me` heals the session before any
 * mutation is attempted. It is called BEFORE the token is verified, so an EXPIRED session is healed
 * on that same request too, and comes away with a token it can use from then on.
 *
 * It cannot be used to bypass anything. The value is server-generated randomness the attacker's page
 * still cannot read (a cross-origin response's Set-Cookie is as invisible to it as the cookie itself),
 * and it is only ever minted where the browser ALREADY sends a session cookie. It is deliberately not
 * called from `optionalAuth`, which runs on public, cacheable routes where a shared cache could store
 * the Set-Cookie and hand one visitor's token to another.
 */
function ensureCsrfCookie(req: Request, res: Response): void {
    if (!sessionCookie(req)) return; // no ambient cookie authority → nothing to protect
    if (csrfCookie(req)) return;     // already has one — never rotate outside issueSessionCookie
    // The request's own session options: the partner of a cookie set for an alias must carry the
    // alias's Secure attribute, not the main address's.
    res.cookie(CSRF_COOKIE, newCsrfToken(), csrfCookieOptions(sessionCookieOptions(req)));
}

/**
 * Constant-time string compare. Length is checked FIRST because `crypto.timingSafeEqual` throws on
 * differing lengths (it is not a compare that returns false — it is a RangeError), and a throw inside
 * an Express 4 async middleware is the hang documented above sanitizeCookies. The length itself is not
 * a secret: every token we mint is the same length, so a length mismatch is always simply "wrong".
 */
function timingSafeStringEqual(a: string, b: string): boolean {
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

/**
 * Does this request carry a real `Authorization: Bearer` credential? ONE definition, because the
 * header-less branch of csrfProtection and the double-submit gate must agree on what "a Bearer caller"
 * is — two copies of this predicate is exactly how one surface ends up exempting a caller the other
 * one blocks. The 'Bearer null'/'Bearer undefined' literals are what a browser client sends when it
 * stringifies a missing token; they are not credentials.
 */
function hasBearerCredential(req: Request): boolean {
    return bearerToken(req) !== null;
}

/**
 * THE Bearer credential of a request — ONE reader for every consumer (the authenticators, the MFA
 * compliance gate, the CSRF gates, the MCP endpoint, its rate-limit bucket, logout, the live streams).
 * Each used to slice the header its own way: some trimmed the value and some did not, so the same header
 * could read as an agent token to one layer and as an unknown string to the next, and a check that keyed
 * on the prefix was simply skipped. With one reader, every layer judges the very same string.
 *
 * Returns the trimmed value after `Bearer `, or null when the request carries no Bearer credential: no
 * header, another scheme, an empty value, or the 'null'/'undefined' literals a browser client sends when
 * it stringifies a missing token.
 */
function authorizationHeader(req: Request): unknown {
    if (!req) return undefined;
    if (typeof req.get === 'function') return req.get('Authorization');
    return req.headers ? req.headers.authorization : undefined;
}
function bearerToken(req: Request): string | null {
    const raw = authorizationHeader(req);
    if (typeof raw !== 'string' || !raw.startsWith('Bearer ')) return null;
    const value = raw.slice(7).trim();
    if (!value || value === 'null' || value === 'undefined') return null;
    return value;
}

/** Did the caller send an `Authorization: Bearer …` header at all (even one that carries nothing usable)? */
function sentBearerHeader(req: Request): boolean {
    const raw = authorizationHeader(req);
    return typeof raw === 'string' && raw.startsWith('Bearer ');
}

// THE TWO STEPS OF SIGN-IN — the mutating routes a session cookie does not authenticate. Step one carries
// its own credentials in the body; step two carries the short-lived challenge `/auth/login` signed and
// handed back (`mfa.verifyChallenge`), and issues no cookie of its own until it succeeds. Neither has any
// use for a token the caller may not yet possess. ENUMERATED and exact, exactly like CSRF_EXEMPT_PATHS
// above — see csrfTokenGate for why this must never become an '/auth/' or '/auth/mfa/' subtree.
// POST /auth/handoff is a third door of the same kind: it is authenticated by the one-time handoff token in
// its body (core/network-handoff), which only a network administrator can obtain.
const CSRF_TOKEN_EXEMPT_PATHS = new Set(['/auth/login', '/auth/mfa', '/auth/handoff']);

/**
 * THE DOUBLE-SUBMIT GATE. Runs only for mutating methods, only after the origin check has already
 * accepted the request (see csrfProtection) — the two are AND-ed, never alternatives.
 *
 * Exempt, and why:
 *   • Bearer callers. A `wjt_` API token (or a session JWT sent as a header) is not ambient: no
 *     browser attaches it automatically, so there is nothing for a hostile page to ride. Requiring a
 *     cookie-derived token from a headless client that has no cookie jar would just break every
 *     machine integration for no gain. This is the same boundary `isHeadless` already draws.
 *   • Requests with no session cookie — and requests whose session cookie does not VERIFY. Nothing to
 *     abuse in either case: an anonymous POST (a public form, the analytics beacon) carries no authority,
 *     and neither does a cookie `authenticate` is about to throw away. Note the check keys on the COOKIE,
 *     not on the request having been authenticated: this middleware runs globally, BEFORE any route's
 *     `authenticate`, and a gate that waited to learn the answer would have to be re-mounted on every
 *     router — including ones that do not exist yet. A verifiable cookie is the fail-closed proxy, and it
 *     deliberately covers a logged-in user's POST to a *public* route too, because that request does
 *     carry their ambient session.
 *   • GET/HEAD/OPTIONS never reach here at all (csrfProtection returns first).
 *   • The two steps of sign-in, POST /auth/login and POST /auth/mfa — see below.
 */
function csrfTokenGate(req: Request, res: Response, next: NextFunction) {
    if (hasBearerCredential(req)) return next();
    const session = sessionCookie(req);
    if (!session) return next();

    // THE RULE: the token gate protects requests the SESSION COOKIE authenticates. A cookie that does not
    // verify authenticates nothing — `authenticate` will answer 401 whatever this gate decides — so there
    // is no ambient authority for a hostile page to ride and nothing for the token to protect. Gating it
    // anyway would answer 403 where 401 is the honest answer, and it would refuse the client whose FIRST
    // request is a mutation: the back-fill runs from `authenticate` BEFORE verification, so a browser that
    // loads the app is healed on a safe request even when its session has EXPIRED — but an API script, a
    // cookie jar or a stale tab that POSTs straight away with a pre-release session cookie never passes
    // through it and has no token it could send. Letting an unverifiable cookie through keeps every
    // recovery route (sign in, finish 2FA, request a password reset, verify an email, log out) reachable
    // with a dead cookie attached, and keeps the gate's meaning honest: the token protects what the cookie
    // AUTHENTICATES.
    //
    // THE INVARIANT: this gate never skips a cookie that `authenticate` would accept. It holds because the
    // check below is the SAME verification, verbatim — `verifyToken`, the one `authenticate` calls — with
    // no clock tolerance and no leniency of its own, and because `authenticate` only ever rejects MORE on
    // top of it (revocation, a deleted user, the MFA policy gate), never less. So the two can only disagree
    // in the fail-closed direction: a revoked-but-unexpired cookie still verifies here and stays gated.
    try { verifyToken(session); }
    catch { return next(); }

    // The VALID-cookie half of the same rule, which the verification above cannot reach: sign-in is
    // authenticated by the credentials in the body (and its second step by the signed challenge), so a
    // caller who already holds a live session must still be able to sign in as somebody — or as themselves
    // again — without a token. That is the install-then-login case: POST /setup/install auto-issues a
    // session cookie, so a client reusing ONE cookie jar (frontend/e2e/global.setup.ts drives both through
    // a single Playwright APIRequestContext) sends a perfectly valid cookie on the very next
    // POST /auth/login, with no header it could possibly have.
    //
    // ENUMERATED and EXACT, not a subtree: POST /auth/refresh IS authenticated by the cookie and must stay
    // gated, and so must logout and the MFA *management* routes one segment further along (/mfa/setup,
    // /mfa/enable, /mfa/disable, /mfa/backup-codes, /mfa/policy) — their cookies were issued together with
    // wjs_csrf, so the frontend already sends the header. The Origin/Host allow-list in csrfProtection
    // still applies to both steps of sign-in and remains the control against login-CSRF.
    if (req.method === 'POST' && CSRF_TOKEN_EXEMPT_PATHS.has(pathAfterApiPrefix(req))) return next();

    const cookieToken = csrfCookie(req);
    const headerToken = req.get(CSRF_HEADER);
    if (!cookieToken || !headerToken || !timingSafeStringEqual(cookieToken, headerToken)) {
        log.warn({ method: logSafe(req.method), path: logSafe(req.path) }, `[CSRF] Missing or mismatched ${CSRF_HEADER} on ${logSafe(req.method)} ${logSafe(req.path)}`);
        return res.status(403).json({
            code: 'rest_csrf_token',
            message: 'Missing or invalid CSRF token. Reload the page and try again.',
            data: { status: 403 }
        });
    }
    next();
}

/**
 * THE ONE DOOR that mints the interactive session cookie.
 *
 * Before this, POST /auth/refresh carried only `authenticate`, which accepts a `wjt_` API token exactly
 * as happily as a session JWT, and then set a 7-day `wordjs_token` cookie. That traded a leaked headless
 * token for a full interactive session: the resulting cookie carries no `req.apiToken`, so `sessionOnly`
 * — the guard that keeps tokens away from /auth/tokens and /auth/mfa/* — no longer saw a token at all,
 * and revoking the leaked token did not cut the derived session off. Listing route-by-route what a token
 * may not touch is the wrong shape: the list is open-ended and a single omission is a full bypass. So the
 * rule is INVERTED here — a headless request may never cause a session cookie to be emitted, whatever
 * route asked for it, and a new cookie-issuing route inherits the refusal by construction.
 *
 * Returns true when it REFUSED and already sent the response (the caller must return immediately), false
 * when the cookie was set and the caller should continue — the same "true means handled" convention as
 * requireSelfPasswordReauth in routes/users.ts.
 *
 * It is also THE ONE DOOR for the matching CSRF cookie, for the same reason: every route that mints a
 * session (login, register, refresh, MFA completion) mints a fresh CSRF token with it, and a route
 * added later inherits both by construction instead of by someone remembering. Rotating on every
 * issuance — not just on login — means a session that survives a refresh never keeps a token minted
 * for a previous authentication.
 */
function issueSessionCookie(req: Request, res: Response, token: string, options: CookieOptions): boolean {
    if (isHeadless(req)) {
        res.status(403).json({
            code: 'rest_session_from_token_forbidden',
            message: 'An API token cannot be exchanged for an interactive session. Sign in with your credentials.',
            data: { status: 403 }
        });
        return true;
    }
    // The one door is also where the address rule lives, so login, register, refresh, MFA completion
    // and the installer's auto-login all obey it without each remembering to ask.
    if (refuseInsecureSignIn(req, res)) return true;
    // And it never hands out a cookie the session check already refuses: the token's own claims, judged
    // the way every later request will judge them.
    if (refuseRetiringSession(res, jwt.decode(token))) return true;
    res.cookie(SESSION_COOKIE, token, options);
    res.cookie(CSRF_COOKIE, newCsrfToken(), csrfCookieOptions(options));
    return false;
}

/**
 * Does the page that sent this request say it was loaded over plain http from this very address? Read from
 * Origin, which a browser sends with every POST and a page cannot set, or from Referer (GET /auth/me, which
 * tells the login screen whether to show the form, carries no Origin). False when neither names this
 * address: absence proves nothing.
 */
function pageLoadedOverHttp(req: Request): boolean {
    const page = req.get('Origin') || req.get('Referer');
    if (!page) return false;
    try {
        const { protocol, origin } = new URL(page);
        return protocol === 'http:' && originAuthority(origin) !== undefined && originAuthority(origin) === trustedHost(req);
    } catch {
        return false;
    }
}

/** Why a session may not be minted on this request: the connection, or the address itself. */
type SignInRefusal = 'transport' | 'address';

/**
 * THE SIGN-IN RULE — may a session be minted on the address this request was sent to?
 *
 * Before the site answered several addresses, no session ever existed anywhere but the main address and
 * loopback: every other host got 409. Accepting more addresses must not quietly turn each of them into
 * a place where a 7-day bearer cookie is handed out, so outside development (where everything is allowed,
 * which is what keeps "my phone on the LAN IP" working) the rule is:
 *
 *   · loopback: always allowed;
 *   · the main address: allowed, unless it is an https address and the page asking says it was itself
 *     loaded over plain http ('transport', see pageLoadedOverHttp) — a password typed there crosses the
 *     network in clear, and the Secure cookie it earns is dropped by the browser anyway. Judged by the
 *     page and not by the connection: behind a proxy that terminates TLS without a trusted
 *     X-Forwarded-Proto every request looks like plain http, and those sites must keep signing in;
 *   · the address must be ENABLED for sign-in ('address'). An alias or WORDJS_ALLOWED_HOSTS entry uses
 *     its declared `signIn` (core/host-policy computes the default). IP literals, tunnel names and .local
 *     names default to NO whatever their scheme (REDTEAM R2): the JWT outlives the name, and whoever is
 *     handed that IP by DHCP, that tunnel name by the service or that .local name over mDNS next
 *     receives a returning victim's cookie. An IP is enabled only by an explicit alias `signIn: true`
 *     or by the site-wide `hostPolicy.ipSignIn`;
 *   · on an https site, the connection must REALLY be https ('transport'), judged from the trusted
 *     transport (REDTEAM R9), not from the scheme the address was declared with: an https alias reached
 *     over plain http would otherwise send `Set-Cookie: wordjs_token=…` in clear text — the browser drops
 *     a Secure cookie, a sniffer does not. The single relaxation is an alias DECLARED as http with an
 *     explicit `signIn: true`: the operator wrote down that sessions travel in clear on that address.
 *
 * A request that names NO address at all (HTTP/1.0 without Host, or a trusted hop relaying a client
 * that sent none) is refused ('address'), on every site: there is nothing to bind the session to, so it
 * would be the one session no address's removal ever ends. Browsers always send Host. This is decided
 * here, where sessions are minted, and not only by the CSRF gate: a request with any
 * `Authorization: Bearer` header keeps the Bearer caller's CSRF rules there, and sign-in reads the body.
 *
 * Any other request the gate did not classify (no siteHost: gate not mounted, not installed, no valid
 * siteUrl) keeps today's behaviour. Nothing here is authorisation: it only decides whether a cookie is
 * minted, never what an existing session may do.
 */
function signInRefusal(req: Request): SignInRefusal | null {
    if (hostPolicy.requestAuthority(req, siteHostPolicy.get()).absent) return 'address';
    const siteHost = siteHostOf(req);
    if (!siteHost) return null;
    const policy = siteHostPolicy.get();
    if (policy.dev) return null;
    if (siteHost.cls === 'loopback') return null;
    if (siteHost.cls === 'canonical') {
        // Multisite: another site's main address is canonical for THAT site, whose own scheme decides
        // (as in sessionCookieSecure).
        const secondary = typeof siteHost.siteId === 'number' && siteHost.siteId > 1;
        const declared = secondary ? siteHost.entry?.scheme : policy.canonical?.scheme;
        return declared === 'https' && siteHost.scheme !== 'https' && pageLoadedOverHttp(req) ? 'transport' : null;
    }

    const insecure = siteHost.scheme !== 'https' && !!policy.canonical && policy.canonical.scheme === 'https';
    const entry = siteHost.entry && 'risk' in siteHost.entry ? siteHost.entry : null;
    let enabled = false;
    let declaredHttpSignIn = false;
    if (entry && (siteHost.cls === 'alias' || siteHost.cls === 'env')) {
        const explicit = 'signInExplicit' in entry && entry.signInExplicit === true;
        // An explicit per-address choice always wins; otherwise an IP-literal entry follows the
        // site-wide IP opt-in, and every other entry its computed default.
        enabled = (explicit || entry.risk !== 'ip') ? entry.signIn === true : policy.ipSignIn === true;
        declaredHttpSignIn = explicit && entry.signIn === true && entry.scheme === 'http';
    } else if (siteHost.cls === 'ip') {
        enabled = policy.ipSignIn === true;
    }
    // 'dev' only exists in development, which returned above; anything unforeseen fails closed.
    if (!enabled) return insecure ? 'transport' : 'address';
    if (insecure && !declaredHttpSignIn) return 'transport';
    return null;
}

/**
 * Answer 403 `rest_insecure_transport` when the sign-in rule refuses this request. Returns true when it
 * refused and already sent the response (the caller must return), false otherwise — the same "true
 * means handled" convention as issueSessionCookie. Used by issueSessionCookie itself and, ahead of any
 * credential check, by POST /auth/login and /auth/register (REDTEAM R13).
 */
function refuseInsecureSignIn(req: Request, res: Response): boolean {
    const reason = signInRefusal(req);
    if (!reason) return false;
    res.status(403).json({
        code: 'rest_insecure_transport',
        message: reason === 'transport'
            ? 'Signing in over an unencrypted connection is not allowed at this address. Open the site at its main address, over https, to sign in.'
            : 'Signing in is not enabled at this address. Open the site at its main address to sign in.',
        data: { status: 403, reason }
    });
    return true;
}

/**
 * A SESSION THAT WOULD BE DEAD ON ARRIVAL (lab finding R2V-M-NF1). Retiring an address ends every session
 * minted on it until a few seconds after the change (core/site-address RETIREMENT_GRACE_S: the other
 * processes pick the change up within that window), and that record outlives the address coming back.
 * So in those seconds after an alias is removed and added back, or the IP policy narrowed and widened
 * again, a sign-in on that address passed every check, got 200 and a cookie — and the cookie's first
 * request got 401 rest_token_revoked. Such a session is refused instead: 503 `rest_address_retiring` with
 * Retry-After, the seconds until a session started there is accepted. `claims` are the session's `mh` and
 * `iat` — the token about to be issued (issueSessionCookie), or the ones a sign-in on this request would
 * carry (refuseRetiringSignIn). Returns true when it refused and already answered.
 *
 * The record is read from the config file itself, not from the 2-second cache every other request uses
 * (core/site-address sessionRetiredUntil `fresh`): `npm run site` can remove an address and add it back
 * inside one cache window, and a session minted then was refused as soon as the cache caught up
 * (review R3S-2).
 */
function retiringUntil(claims: { mh?: unknown; iat?: unknown } | null | undefined): number | null {
    if (!claims || typeof claims.mh !== 'string') return null;
    return require('../core/site-address').sessionRetiredUntil(claims.mh, claims.iat, { fresh: true });
}

function refuseRetiringSession(res: Response, claims: { mh?: unknown; iat?: unknown } | null | undefined): boolean {
    const until = retiringUntil(claims);
    if (until === null) return false;
    const retryAfter = Math.max(1, until - Math.floor(Date.now() / 1000));
    res.set('Retry-After', String(retryAfter));
    res.status(503).json({
        code: 'rest_address_retiring',
        message: `This address stopped being answered a moment ago, and the sessions started on it are ending. Try signing in again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`,
        data: { status: 503, retryAfter }
    });
    return true;
}

/**
 * refuseRetiringSession for the session a sign-in on THIS request would start, before the credentials are
 * checked (POST /auth/login, /auth/register, /auth/mfa): nothing is counted or spent — a failed-login
 * count, a one-time backup code — for a session that could not be issued anyway. issueSessionCookie
 * checks the token itself again.
 */
function refuseRetiringSignIn(req: Request, res: Response): boolean {
    return refuseRetiringSession(res, signInClaims(req));
}

/** The `mh` and `iat` a session started on this request now would carry, or null (loopback: no binding). */
function signInClaims(req: Request): { mh: string; iat: number } | null {
    const claims = sessionAddressClaims(req);
    return claims ? { mh: claims.mh, iat: Math.floor(Date.now() / 1000) } : null;
}

/**
 * Would a session started on this request now be refused as retiring? For a caller that must not be
 * answered by issueSessionCookie's 503 — the installer's auto-login, which still has the install to finish
 * after it (routes/setup.ts) — and so asks first, as it asks signInRefusal.
 */
function signInRetiring(req: Request): boolean {
    return retiringUntil(signInClaims(req)) !== null;
}

/**
 * Clear BOTH cookies — the session and its CSRF partner. One helper so logout cannot clear one and
 * leave the other: a stranded `wjs_csrf` is harmless on its own, but it is also a lie about session
 * state, and the next login would silently keep the old token instead of rotating (issueSessionCookie
 * would overwrite it, but only if the login request gets that far).
 *
 * `path` must match what the cookies were SET with or the browser ignores the deletion — the session
 * options are the source of that truth here, exactly as they are for issuing.
 */
function clearSessionCookies(res: Response): void {
    const { path } = sessionCookieOptions();
    res.clearCookie(SESSION_COOKIE, { path });
    res.clearCookie(CSRF_COOKIE, { path });
}

/**
 * Route guard: this endpoint must be driven by an interactive session (JWT/cookie), never by an API
 * token. Token management must not self-perpetuate (a single leaked write token could otherwise mint
 * fresh tokens or revoke others), and the second factor must not be enrollable/disable-able by a
 * credential the account owner cannot see. Lives here — next to the headless mark it reads — so
 * routes/auth.ts, routes/users.ts and routes/webhooks.ts all consume ONE implementation.
 */
function sessionOnly(req: Request, res: Response, next: NextFunction) {
    if (isHeadless(req)) {
        return res.status(403).json({
            code: 'rest_token_management_forbidden',
            message: 'API tokens cannot manage tokens, two-factor enrollment, or account security. Sign in interactively.',
            data: { status: 403 }
        });
    }
    next();
}

/**
 * Authenticate request with JWT token (Strict: Headers Only, with Cookie fallback)
 */
async function authenticate(req: Request, res: Response, next: NextFunction) {
    if (handleDispatchedAgent(req, res, next)) return;
    // Priority 1: Authorization header (for API clients) — see bearerToken for what counts as one.
    let token = bearerToken(req);

    // Priority 2: HttpOnly cookie (for browser clients) — always a string or null, see sessionCookie.
    if (!token) {
        token = sessionCookie(req);
        // A cookie-carrying browser is exactly the client that needs a CSRF token, and this is the
        // first authenticated surface every session touches (the admin boots with GET /auth/me).
        // Deliberately BEFORE the token is verified: a browser holding an expired session must still
        // come away with a CSRF cookie, or its very next request — the login POST — would be refused
        // by the gate with no way to satisfy it. See ensureCsrfCookie.
        if (token) ensureCsrfCookie(req, res);
    }

    if (!token) {
        return res.status(401).json({
            code: 'rest_not_logged_in',
            message: 'You are not currently logged in.',
            data: { status: 401 }
        });
    }

    // Scoped API tokens (wjt_ prefix) take the machine-client path; everything else is a JWT session.
    if (token.startsWith(ApiToken.PREFIX)) {
        return await verifyApiTokenAndAttachUser(token, req, res, next);
    }
    await verifyAndAttachUser(token, req, res, next);
}

/**
 * QUERY TICKETS — the only credential the query string carries.
 *
 * A few GET routes are opened by direct browser navigation or EventSource, where a client that has
 * neither the session cookie nor a way to set a header has nothing else to send. They used to accept the
 * SESSION JWT itself in `?token=`, which leaks a long-lived credential through access logs, the Referer
 * header and browser history. Now such a client asks for a ticket first (POST /auth/query-ticket, with its
 * session): a JWT with purpose `query_ticket`, valid for QUERY_TICKET_TTL_SECONDS, naming the ONE path it
 * opens. It authenticates only that path, only from the query string, and every session check still
 * applies (the user exists, the account's sessions were not revoked after it was issued, the address
 * binding). Every other route refuses it like any other special-purpose token.
 */
const QUERY_TICKET_PURPOSE = 'query_ticket';
const QUERY_TICKET_TTL_SECONDS = 60;
/** The paths a ticket may be issued for (under the API prefix): exactly the routes mounted with authenticateAllowQuery. */
const QUERY_TICKET_ROUTES: readonly RegExp[] = [
    /^\/notifications\/stream$/,
    /^\/plugins\/[a-z0-9][a-z0-9_-]{0,63}\/download$/,
];

/** One spelling per path, as Express routes it: case-insensitive, with or without one trailing slash. */
function normalizedTicketPath(p: string): string {
    const s = String(p || '').toLowerCase();
    return s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s;
}

/** May a ticket be issued for this path (pathname only, no query)? */
function isQueryTicketPath(p: unknown): boolean {
    if (typeof p !== 'string' || p.length > 256 || /[?#%]/.test(p)) return false;
    const n = normalizedTicketPath(p);
    const prefix = normalizedTicketPath(String(config.api.prefix || ''));
    if (!prefix || !n.startsWith(prefix + '/')) return false;
    const rest = n.slice(prefix.length);
    return QUERY_TICKET_ROUTES.some((re) => re.test(rest));
}

/**
 * Sign a ticket for `path` on behalf of the session on `req` (callers check isQueryTicketPath and that
 * the request is a session, not an API token). The ticket keeps the session's address binding and its
 * second-factor marker, so it never opens more than the session would.
 */
function issueQueryTicket(req: Request, path: string): string {
    const claims: Record<string, unknown> = { userId: req.user.id, purpose: QUERY_TICKET_PURPOSE, path: normalizedTicketPath(path) };
    const mh = SESSION_MINTED_ON.get(req);
    if (typeof mh === 'string') claims.mh = mh;
    if (sessionMfaVerified(req)) claims.amr = [MFA_AMR];
    // The session's identity travels with the ticket, so that ending THAT session (a logout of this
    // browser, a handoff that closes) ends the ticket and anything it opened, and a stream opened with it
    // never outlives the session itself (`sxp`, the session's own expiry).
    const ses = SESSION_ID.get(req);
    if (ses) claims.ses = ses;
    const hof = SESSION_HANDOFF.get(req);
    if (hof) claims.hof = hof;
    const session = SESSION_CLAIMS.get(req);
    if (session && Number.isFinite(Number(session.exp))) claims.sxp = Number(session.exp);
    return signForSite(claims, { expiresIn: QUERY_TICKET_TTL_SECONDS });
}

/**
 * RE-AUTHORIZATION OF A LONG-LIVED STREAM (the notification SSE). Every check `authenticate` applies runs
 * per request, and a stream is ONE request that can stay open for hours: without this, signing out,
 * «sign out everywhere», a password change or reset, deleting the account, revoking the API token, an
 * expired session or a 2FA obligation taking effect left the stream delivering. Built at open time from
 * the credential that authenticated it (never re-read from the request), it answers false when that
 * credential would no longer be accepted, and THROWS when it cannot tell (the caller tolerates that for a
 * bounded time). The collaboration stream does the same with its own makeRevalidate.
 */
function streamRevalidator(req: Request): () => Promise<boolean> {
    const userId = Number(req.user && req.user.id);
    // Held in this closure only, for the stream's lifetime: the token that authenticated it, so a
    // revoked or expired token ends what it opened.
    const rawToken = isHeadless(req) ? bearerToken(req) : null;
    const claims = SESSION_CLAIMS.get(req) || null;
    const headless = isHeadless(req);
    return async (): Promise<boolean> => {
        const user = await User.findById(userId);
        if (!user) return false;
        if (headless) {
            if (!rawToken) return false;
            const record = await ApiToken.findByRawToken(rawToken);
            if (!record || Number(record.userId) !== userId) return false;
        } else {
            if (!claims) return false;
            const now = Math.floor(Date.now() / 1000);
            // A ticket lives a minute; what it opened lives as long as the session it was issued from.
            const ends = claims.purpose === QUERY_TICKET_PURPOSE ? Number(claims.sxp) : Number(claims.exp);
            if (!Number.isFinite(ends) || ends <= now) return false;
            if (!sessionAddressStillAccepted(claims)) return false;
            if (require('../core/network-handoff').handoffSessionRefusal(claims, user)) return false;
            if (require('../core/session-revocation').isSessionRevoked(user, claims)) return false;
        }
        // The question mfaComplianceGate asks of every request (and, for a token, only under the admin's
        // `enforceForApiTokens` opt-in). A read failure throws: inconclusive, not a pass.
        const policy = await mfa.getPolicy();
        if (policy && Array.isArray(policy.requiredRoles) && policy.requiredRoles.length
            && (!headless || policy.enforceForApiTokens)) {
            const status = await mfa.evaluate(user);
            if (status.enforced) return false;
        }
        return true;
    };
}

/**
 * Authenticate request (Loose: Headers OR Cookie OR a query ticket)
 * Use ONLY for read-only endpoints that require direct browser navigation where the client cannot set
 * an Authorization header (EventSource/SSE, <a href> downloads), and list the route in QUERY_TICKET_ROUTES.
 *
 * The header and the HttpOnly cookie come first, as everywhere. `?token=` is the last resort and takes
 * ONLY a query ticket for this very path: never a session JWT, never an API token. This route MUST stay
 * read-only — never authorize a state-changing request off the query string.
 */
async function authenticateAllowQuery(req: Request, res: Response, next: NextFunction) {
    if (handleDispatchedAgent(req, res, next)) return;
    let token;
    // Which transport carried the credential — decided by where it was found, never by its content.
    let fromQueryString = false;

    const bearer = bearerToken(req);
    if (bearer) {
        token = bearer;
    } else if (sessionCookie(req)) {
        token = sessionCookie(req);
        ensureCsrfCookie(req, res); // same backfill as authenticate() — see there
    } else if (queryToken(req)) {
        token = queryToken(req);
        fromQueryString = true;
    }

    if (!token) {
        return res.status(401).json({
            code: 'rest_not_logged_in',
            message: 'You are not currently logged in.',
            data: { status: 401 }
        });
    }

    // From the query string only a ticket for this very path is accepted (see verifyAndAttachUser).
    if (fromQueryString) return await verifyAndAttachUser(token, req, res, next, `${req.baseUrl || ''}${req.path || ''}`);
    if (token.startsWith(ApiToken.PREFIX)) {
        return await verifyApiTokenAndAttachUser(token, req, res, next);
    }
    await verifyAndAttachUser(token, req, res, next);
}

/**
 * A Bearer credential the caller SENT that resolves to nobody (unknown, expired, revoked, malformed).
 * RFC 6750 §3.1: 401 with `WWW-Authenticate: Bearer error="invalid_token"`.
 */
function refuseInvalidBearer(res: Response) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="wordjs", error="invalid_token"');
    return res.status(401).json({
        code: 'rest_token_invalid',
        message: 'The Authorization header carries a token that is invalid, expired or revoked. Send a valid token, or no Authorization header to read as a visitor.',
        data: { status: 401 },
    });
}

/**
 * Optional authentication: no credential at all reads as a visitor.
 *
 * WHO SENT IT DECIDES WHAT A DEAD CREDENTIAL MEANS. A session COOKIE is ambient — the browser attaches a
 * stale one by itself — so a cookie that no longer resolves still reads as a visitor. An
 * `Authorization: Bearer` header is a deliberate claim by a headless client (the panel and the public
 * site never send one), and answering it as anonymous let a client whose token had expired silently stop
 * seeing its drafts with a 200. That header now gets 401 rest_token_invalid when it resolves to nobody.
 * A VALID token whose read scope does not cover a write is still read as a visitor here (the route's own
 * capability check refuses the write).
 */
async function optionalAuth(req: Request, res: Response, next: NextFunction) {
    if (handleDispatchedAgent(req, res, next)) return;
    let token;
    const fromHeader = sentBearerHeader(req);

    if (fromHeader) {
        token = bearerToken(req);
        if (!token) return refuseInvalidBearer(res);
    } else {
        token = sessionCookie(req);
    }

    if (!token) {
        req.user = null;
        return next();
    }
    // A credential that resolves to nobody: a visitor when it came from the cookie, 401 from the header.
    const unresolved = () => {
        req.user = null;
        if (fromHeader) return refuseInvalidBearer(res);
        return next();
    };

    // Scoped API token. The read/write scope is still honored (a read token can't drive a mutating
    // request even on an optional-auth route).
    if (token.startsWith(ApiToken.PREFIX)) {
        const { record, user } = await (async () => {
            try {
                const found = await ApiToken.findByRawToken(token);
                return { record: found, user: found ? await User.findById(found.userId) : null };
            } catch {
                return { record: null, user: null };
            }
        })();
        if (!record || !user) return unresolved();
        if (await headlessMfaRefused(user, req, res)) return;
        if (ApiToken.scopeAllows(record.scopes, req.method, apiResourceOf(req))) {
            req.user = user;
            markHeadless(req, record);
            ApiToken.touch(record.id);
            noteAuthenticatedUse(req);
        } else {
            req.user = null;
        }
        return next();
    }

    try {
        const decoded = verifyForSite(token);
        // Special-purpose tokens (e.g. the MFA challenge) are never a session, and neither is a session
        // minted on an address the site no longer answers (see sessionAddressStillAccepted).
        if (decoded.purpose || !sessionAddressStillAccepted(decoded)) return unresolved();
        const user = await User.findById(decoded.userId);
        // Honor token revocation here too (see verifyAndAttachUser).
        if (!user
            || require('../core/session-revocation').isSessionRevoked(user, decoded)
            || require('../core/network-handoff').handoffSessionRefusal(decoded, user)) {
            return unresolved();
        }
        req.user = user;
        noteAuthenticatedUse(req);
    } catch (e) {
        return unresolved();
    }

    next();
}

/**
 * Generate the session JWT for user. Pass the request whenever the token is minted FOR one (every
 * cookie-issuing route does): a session minted on any address but loopback is bound to that address
 * (`mh`) and capped at that alias's expiry, and one minted from an authenticated session keeps that
 * session's binding — see sessionAddressClaims.
 */
/**
 * Sign a session JWT. `opts.mfa` marks a session issued by a sign-in that completed a second factor
 * (POST /auth/mfa); a session minted FROM an authenticated one (POST /auth/refresh) inherits the marker of
 * the session presented, so refreshing never upgrades — nor silently drops — that assurance.
 */
function generateToken(user: any, req?: Request, opts?: { mfa?: boolean; remember?: boolean; handoff?: { uid: number; by: string; from: string; exp: number } }) {
    const claims: Record<string, unknown> = { userId: user.id, username: user.userLogin };
    // One id per signed-in session, inherited by every refresh of it (core/session-revocation).
    // Only a token minted FOR the user who holds that session inherits its id.
    const inherited = req && req.user && Number(req.user.id) === Number(user.id) ? SESSION_ID.get(req) : undefined;
    claims.ses = inherited || require('../core/session-revocation').newSessionId();
    // «Remember me» is chosen at sign-in and inherited by every refresh of the same session.
    const remember = opts && typeof opts.remember === 'boolean' ? opts.remember : (inherited ? sessionRemembered(req) : true);
    if (!remember) claims.rem = false;
    if ((opts && opts.mfa === true) || (req && sessionMfaVerified(req))) claims.amr = [MFA_AMR];
    const address = sessionAddressClaims(req);
    if (address) claims.mh = address.mh;
    // A network administrator's handoff (core/network-handoff): the session says so, and ends with it —
    // also when it is minted FROM a handoff session (refresh).
    const handoff = (opts && opts.handoff) || (req ? sessionHandoff(req) : null);
    if (handoff) claims.hof = handoff;
    const ends = [address ? address.notAfterSeconds : null, handoff ? handoff.exp : null].filter((v): v is number => typeof v === 'number');
    const token = signForSite(claims, { expiresIn: config.jwt.expiresIn });
    if (!ends.length) return token;
    // The configured lifetime is a duration string the signer interprets; compare its result with the
    // alias's own end (and the handoff's) and re-sign with the earliest, so the session never outlives them.
    const notAfter = Math.min(...ends);
    const { exp } = jwt.decode(token) as { exp: number };
    return exp <= notAfter ? token : signForSite({ ...claims, exp: notAfter });
}

/**
 * Verify token and return decoded payload
 */
function verifyToken(token: string) {
    return verifyForSite(token);
}

/**
 * THE HOST THIS REQUEST WAS ACTUALLY SENT TO — one derivation, for every gate that asks.
 *
 * Delegated to core/host-policy requestAuthority, the same function the host gate, CORS and /setup use.
 * Behind the gateway (changeOrigin:true) `Host` is the INTERNAL upstream address (127.0.0.1:PORT), so
 * the browser's own Host arrives as X-Forwarded-Host — but that header is honoured ONLY from a trusted
 * hop (the mTLS gateway, a loopback peer that addressed a loopback authority, or the operator's
 * address-based trustProxy). It used to be honoured from anyone: a DNS-rebinding page reaching
 * 127.0.0.1:4000 sends `Host: rebind.attacker:4000` (Host is a forbidden header) but may add any
 * X-Forwarded-Host it likes, and was then judged as the site itself.
 *
 * Normalised `host[:port]` (lower-case, one trailing dot removed, IPv6 bracketed), or `undefined` when
 * there is no host or it is malformed — deliberately NOT ''. Callers compare it to an Origin's host,
 * and '' equals `new URL('file://').host`, which would be a different hole.
 */
function trustedHost(req: Request): string | undefined {
    return hostPolicy.requestHost(req, siteHostPolicy.get());
}

/**
 * The `host[:port]` an Origin (or a Referer's origin) names, through the SAME parser and serialiser as
 * the request side, so a page on `example.com.` or `EXAMPLE.com` keeps matching the host it was served
 * from. `undefined` for anything that is not a parseable http(s) authority — `null`, `file://`, a
 * userinfo trick — so it can never equal a real host.
 */
function originAuthority(origin: string): string | undefined {
    try {
        const parsed = hostPolicy.parseHost(new URL(origin).host);
        return parsed ? hostPolicy.serialize(parsed) : undefined;
    } catch {
        return undefined;
    }
}

/** The scheme the request was sent over: TLS on the socket, or X-Forwarded-Proto from a trusted hop only. */
function trustedScheme(req: Request): 'http' | 'https' {
    return hostPolicy.trustedScheme(req, siteHostPolicy.get());
}

/**
 * Does this Origin name the origin the request was sent to — host:port, and a scheme that may vouch for
 * it? Fails closed on an absent host. Same derivation (core/host-policy trustedScheme) as the CORS gate in
 * index.ts.
 *
 * The scheme is part of the origin, and the direction that matters is DOWNGRADE: a plain-http page —
 * which anyone on the network path can inject into — must never count as the own page of a request that
 * arrived over https. The other direction is accepted: an https page on this very host:port while the
 * request looks like plain http is the site's own page behind a TLS-terminating hop whose
 * X-Forwarded-Proto is not trusted (index.ts warns about such a proxy at boot). Refusing it would cut off
 * every write on such an install and protect nothing — that page is not one a network attacker controls.
 */
function originMatchesHost(origin: string, host: string | undefined, scheme: 'http' | 'https'): boolean {
    if (host === undefined || originAuthority(origin) !== host) return false;
    try { return originSchemeVouches(new URL(origin).protocol, scheme); } catch { return false; }
}

/** May a page served over `protocol` ('http:' / 'https:') vouch for a request whose trusted scheme is `scheme`? */
function originSchemeVouches(protocol: string, scheme: 'http' | 'https'): boolean {
    return protocol === 'https:' || (protocol === 'http:' && scheme === 'http');
}

/**
 * THE SAME-ORIGIN ALLOW-LIST — one implementation, because two copies of it is what the defect was.
 *
 * `csrfProtection` below (state-changing methods, mounted globally at the api prefix) and `sameOrigin()`
 * in routes/collab.ts (the SSE stream — a GET, which the global gate never runs on) answer the same
 * question: "is this Origin our own?". They were written twice, line for line. So when the previous round
 * closed the absent-Host hole here, the copy in collab.ts kept it, and the live-collaboration channel went
 * on treating a hostile page as same-origin. Sharing the builder is the fix that cannot drift: there is no
 * longer a second answer to give.
 *
 * FAIL CLOSED ON AN ABSENT HOST. `req.get('Host')` is `string | undefined`. Interpolated into the two
 * template literals below, an absent Host does not yield "no entry" — it yields the LITERAL origins
 * 'http://undefined' and 'https://undefined', putting them on the allow-list, so a page served from the
 * (perfectly legal) host label `undefined` was same-origin to this site. It is reachable: Node rejects an
 * HTTP/1.1 request with no Host at the parser (400), but HTTP/1.0 imposes no Host requirement and Node
 * delivers such a request with `req.headers.host === undefined` — proven end to end, against both gates,
 * by the raw-socket tests in tests/absent-host-origin-allowlist.test.ts. No Host means no derivable
 * same-origin, so it must contribute NO entry at all.
 */
function sameOriginAllowList(host: string | undefined, scheme: 'http' | 'https'): string[] {
    // Multisite: the configured public origins are the MAIN site's. On another site of the network they
    // vouch for nothing — a page on the main site's address is a different site's page there.
    const onSecondarySite = siteContext.multisiteEnabled() && siteContext.currentSiteId() !== siteContext.PRIMARY_SITE_ID;
    const configured = onSecondarySite ? [] : [config.site?.url, config.site?.frontendUrl];
    return [
        ...configured,
        // The request's own origin under a scheme that may vouch for it (see originMatchesHost): over https,
        // never the plain-http spelling. The configured public origins above carry their own scheme.
        ...(host ? [`http://${host}`, `https://${host}`] : []).filter((o: string) => originSchemeVouches(o.startsWith('https://') ? 'https:' : 'http:', scheme))
    ].filter(Boolean);
}

/**
 * NO HOST, NO SAME ORIGIN (lab finding N2, separate mode) — the other half of the rule above.
 *
 * Contributing no entry was not enough: the CONFIGURED public origins stayed on the list, so an HTTP/1.0
 * POST /auth/login with no Host but `Origin: https://<main address>` passed the check and reached the
 * credential test, where the documented behaviour is "no Host at all: passed; writes still fail the CSRF
 * check". Those origins vouch for requests sent TO those addresses, and a request without a host names
 * none. So a host-less request that is not a Bearer caller is refused by both same-origin gates
 * (csrfProtection, and sameOrigin() in routes/collab.ts), whatever its Origin or Referer say.
 *
 * Browsers always send Host, so no browser is affected. A Bearer caller (an API token or a session JWT in
 * the header) carries no ambient credential and keeps the rules it had; a health probe is a GET and never
 * reaches the write gate. `host` is trustedHost(req): undefined for an absent or malformed host.
 */
function hostlessAmbientRequest(req: Request, host: string | undefined): boolean {
    return host === undefined && !hasBearerCredential(req);
}

/**
 * CSRF Protection for state-changing requests — TWO independent checks, AND-ed.
 *
 *  1. ORIGIN PINNING (this function): Origin/Referer must be an exact match for one of our own
 *     origins, with trustedHost() (Host, or X-Forwarded-Host from a trusted hop) as the request's own
 *     host. Aliases are deliberately NOT on the allow-list: each address is its own origin and only
 *     ever vouches for itself. Fails closed when both
 *     headers are absent, unless the caller is a Bearer client.
 *  2. DOUBLE-SUBMIT TOKEN (`csrfTokenGate`, reached from every accepting branch below): a
 *     cookie-authenticated mutating request must echo the non-httpOnly `wjs_csrf` cookie back in
 *     `X-CSRF-Token`. See the block above csrfTokenGate for why the first check is not enough on its
 *     own.
 *
 * Defence in depth means BOTH must pass, so every `return next()` in the origin logic below hands off
 * to the token gate instead of admitting the request outright. The only paths that skip the gate are
 * the ones that skip this whole function: a safe method, and the two pre-install setup doors.
 */
function csrfProtection(req: Request, res: Response, next: NextFunction) {
    // Only check state-changing methods
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        return next();
    }

    // Skip the CSRF check for the setup endpoints (they run before any origin — or any user — exists).
    //
    // This used to compare `req.path` against the FULL '/api/v1/setup' prefix, which can NEVER match:
    // csrfProtection is mounted WITH the prefix (`app.use(config.api.prefix, csrfProtection)` in
    // index.ts), and Express strips the mount path from req.url before the middleware runs — inside here
    // req.path is '/setup/install', never '/api/v1/setup/install'. The declared, documented exemption was
    // dead code, and an installer following the docs got a misleading 403 on a site with no users. (The
    // install guard in index.ts uses the same idiom correctly only because it is mounted at the ROOT;
    // the two were copied without noticing that the mount differs.) Derive the sub-path from
    // req.originalUrl — the full, un-rewritten URL — exactly as apiResourceOf/pathAfterApiPrefix above
    // already do, so the exemption is correct at any mount point.
    //
    // ENUMERATED, not a subtree. Reviving the exemption as `startsWith('/setup/')` handed it to
    // POST /setup/migrate too — the ONE route of that subtree that stays alive AFTER installation
    // (routes/setup.ts early-returns 400 'Not installed' on the others). While the exemption was dead
    // code /migrate was de-facto same-origin protected; a subtree exemption silently removed that, so any
    // visitor's browser could be made to drive its (throttled, but real) admin-password oracle from the
    // VICTIM's IP, sidestepping the attacker-IP authLimiter. /migrate authenticates raw credentials in the
    // body and needs no ambient cookie, so it has no reason to skip the check. The endpoints that DO need
    // it are the pre-install ones, which run before any origin — or any user — exists.
    const subPath = pathAfterApiPrefix(req);
    if (CSRF_EXEMPT_PATHS.has(subPath)) {
        return next();
    }

    // THE MCP ENDPOINT READS NO AMBIENT CREDENTIAL. routes/mcp.ts authenticates only an
    // `Authorization: Bearer wja_…` header (a cookie or a wjt_ token is refused there), which a browser
    // cannot attach cross-site, so there is nothing for this gate to protect. Gating it anyway answered
    // a token-less MCP client 403 rest_csrf_invalid — misleading, and it hid the 401 + WWW-Authenticate
    // the MCP authorization flow is discovered from.
    if (subPath === '/mcp') {
        return next();
    }

    // A plugin WEBHOOK route (core/plugin-webhooks): a signed server-to-server POST that sends no Origin
    // or Referer. The exemption grants nothing — the host resolves no user and forwards no cookie to
    // such a route; the plugin authenticates the sender by the body's signature. The path alone decides
    // here, before routing, so the request is remembered: an ordinary plugin route that turns out to serve
    // it runs the skipped check first (csrfUnlessWebhookHandler).
    if (require('../core/plugin-webhooks').isWebhookRequest(req)) {
        webhookExempted.add(req);
        return next();
    }
    return csrfGate(req, res, next);
}

/** Requests csrfProtection let through because their path is a plugin webhook's. */
const webhookExempted: WeakSet<object> = new WeakSet();

/**
 * For every plugin route that is NOT a webhook on a fixed path (core/plugin-isolate mounts it): a request exempted for its
 * path, but served by this route because its pattern also matches and was registered first, gets the full
 * CSRF check after all. A no-op for every other request.
 */
function csrfUnlessWebhookHandler(req: Request, res: Response, next: NextFunction) {
    return webhookExempted.has(req) ? csrfGate(req, res, next) : next();
}

/** The two checks of csrfProtection, for a state-changing request no exemption covers. */
function csrfGate(req: Request, res: Response, next: NextFunction) {
    const origin = req.get('Origin');
    const referer = req.get('Referer');
    const host = trustedHost(req);

    // No host of its own (an HTTP/1.0 request without Host): fails whatever its Origin says — see
    // hostlessAmbientRequest. A Bearer caller keeps the rules below, unchanged.
    if (hostlessAmbientRequest(req, host)) {
        log.warn({ path: logSafe(req.path) }, `[CSRF] Blocked host-less request to ${logSafe(req.path)}`);
        return res.status(403).json({
            code: 'rest_csrf_invalid',
            message: 'Cross-site request blocked.',
            data: { status: 403 }
        });
    }

    // If no Origin header, check Referer (some browsers)
    // Annotated because the catch below assigns `null` (an unparseable Referer) while `req.get()` yields
    // `string | undefined`; the three states stay distinct exactly as the untyped code left them.
    let requestOrigin: string | null | undefined = origin;
    if (!requestOrigin && referer) {
        try {
            requestOrigin = new URL(referer).origin;
        } catch {
            requestOrigin = null;
        }
    }

    // Allow requests from same host (host:port, both sides normalised by the one parser).
    const scheme = trustedScheme(req);
    if (requestOrigin && originMatchesHost(requestOrigin, host, scheme)) {
        return csrfTokenGate(req, res, next);
    }

    // No Origin AND no Referer.
    // Previously this failed OPEN ('server-to-server, API clients must have valid JWT anyway'), but the
    // JWT also rides in the HttpOnly wordjs_token cookie the browser attaches automatically — so a
    // header-less request could drive a cookie-authenticated state change with no anti-CSRF signal
    // (AUTH-A2). Only the Authorization-header (Bearer) path is a genuine non-browser API caller that
    // cannot be CSRF'd via an ambient cookie. So: allow header-less requests ONLY when they carry a
    // Bearer token (not the cookie); otherwise require a positive same-origin signal and reject.
    if (!origin && !referer) {
        if (hasBearerCredential(req)) {
            // A Bearer caller is exempt from the token gate too (no ambient cookie), so this could call
            // next() directly — it goes through the gate anyway so there is ONE accepting path and a
            // future change to the gate's exemptions cannot silently miss this branch.
            return csrfTokenGate(req, res, next);
        }
        log.warn({ path: logSafe(req.path) }, `[CSRF] Blocked header-less cookie request to ${logSafe(req.path)}`);
        return res.status(403).json({
            code: 'rest_csrf_invalid',
            message: 'Cross-site request blocked.',
            data: { status: 403 }
        });
    }

    // The configured public origins plus this request's own — see sameOriginAllowList() above for why an
    // absent Host contributes NOTHING here rather than the word "undefined".
    const allowedOrigins = sameOriginAllowList(host, scheme);

    // EXACT origin match — never startsWith (a prefix match lets `https://victim.com.evil.com`
    // satisfy an allowed `https://victim.com`). Compare normalized origins via URL parsing.
    const originMatches = (allowed: string) => {
        try { return new URL(allowed).origin === requestOrigin; } catch { return false; }
    };
    if (requestOrigin && allowedOrigins.some(originMatches)) {
        return csrfTokenGate(req, res, next);
    }

    log.warn({ path: logSafe(req.path) }, `[CSRF] Blocked request from ${logSafe(requestOrigin || 'unknown')} to ${logSafe(req.path)}`);
    return res.status(403).json({
        code: 'rest_csrf_invalid',
        message: 'Cross-site request blocked.',
        data: { status: 403 }
    });
}

/**
 * Is this request same-origin, by the SAME rule csrfProtection applies to a write? For the long-lived GET
 * streams the global CSRF middleware does not cover (GET is a safe method): the collaboration stream
 * (routes/collab.ts) and the GraphQL subscription stream (routes/graphql.ts). A non-browser client that
 * sends neither Origin nor Referer is same-origin only with a Bearer credential — it has no ambient
 * credential a third party could make travel. No Host of its own fails closed (hostlessAmbientRequest).
 */
function sameOriginRequest(req: Request): boolean {
    const origin = req.get('Origin');
    const referer = req.get('Referer');
    let requestOrigin: string | null = origin || null;
    if (!requestOrigin && referer) {
        try { requestOrigin = new URL(referer).origin; } catch { requestOrigin = null; }
    }
    if (!origin && !referer) return hasBearerCredential(req);
    if (!requestOrigin) return false;
    const host = trustedHost(req);
    if (hostlessAmbientRequest(req, host)) return false;
    const scheme = trustedScheme(req);
    if (originMatchesHost(requestOrigin, host, scheme)) return true;
    const allowed: string[] = sameOriginAllowList(host, scheme);
    return allowed.some((x: string) => { try { return new URL(x).origin === requestOrigin; } catch { return false; } });
}

module.exports = {
    authenticate,
    authenticateAllowQuery,
    isQueryTicketPath,
    issueQueryTicket,
    QUERY_TICKET_TTL_SECONDS,
    optionalAuth,
    generateToken,
    verifyToken,
    csrfProtection,
    csrfUnlessWebhookHandler,
    // Same-origin boundary — ONE trusted-host derivation and ONE allow-list, consumed by every gate that
    // asks the question (csrfProtection here, sameOrigin() in routes/collab.ts). Exported so there is
    // nothing left to copy.
    trustedHost,
    trustedScheme,
    originMatchesHost,
    sameOriginAllowList,
    hostlessAmbientRequest,
    sameOriginRequest,
    mfaComplianceGate,
    // The site's address policy (one provider per process; index.ts mounts the host gate with it and
    // publishes it as app.hostPolicy) and what the gate attached to a request.
    siteHostPolicy,
    siteHostOf,
    // Headless (API-token) boundary — one mark, one cookie door, one session-only guard.
    isHeadless,
    issueSessionCookie,
    sessionOnly,
    SESSION_COOKIE,
    // The sign-in rule behind that door, exposed for the UX pre-checks (login/register refuse before a
    // password is evaluated; GET /auth/me tells the login screen not to render the form).
    signInRefusal,
    refuseInsecureSignIn,
    // ...and no session in the seconds after its address was retired (rest_address_retiring).
    refuseRetiringSignIn,
    signInRetiring,
    // Sessions bound to the address they were minted on (REDTEAM R2): the check every verifier of a
    // session JWT outside this file must also apply (routes/collab.ts re-verifies its live streams),
    // and the question POST /auth/tokens asks before minting an unbound credential from a session.
    sessionAddressStillAccepted,
    sessionBoundToSecondaryAddress,
    // Whether the presenting session signed in with a second factor (`amr`) — the step-up question
    // POST /auth/tokens asks of a user whose role requires 2FA.
    sessionMfaVerified,
    // Multisite: the network administrator's handoff the presenting session belongs to (`hof`), or null.
    sessionHandoff,
    // ...and what such a session may not do to accounts, roles and registration (rest_account_bound_session).
    refuseBoundSession,
    unboundSessionOnly,
    // ...and the same writes refused to an API token as well (rest_token_management_forbidden): one
    // predicate for both credentials that may not decide what accounts exist or what they may do.
    refuseAccountAuthority,
    accountAuthorityOnly,
    // ...and a plugin grant, egress host or activation seeding that an API token would ADD (it may still
    // revoke and narrow): what a plugin may do is an interactive administrator's decision.
    refusePluginGrantByToken,
    // ...and a copy of the credentials at rest (backup archive, JSON site archive) for an API token.
    refuseCredentialExportByToken,
    credentialExportSessionOnly,
    // Double-submit CSRF token — the cookie's name/options and the header the client must echo, so
    // routes/auth.ts (logout) and the tests consume the same definitions the gate enforces.
    CSRF_COOKIE,
    CSRF_HEADER,
    csrfCookie,
    sessionCookieOptions,
    sessionRemembered,
    csrfCookieOptions,
    clearSessionCookies,
    // Request-value boundary — cookies and query params are not necessarily strings.
    sanitizeCookies,
    sessionCookie,
    queryToken,
    // ONE reader of the Authorization header for every layer that needs the Bearer value.
    bearerToken,
    // The headless-credential MFA rule, for authenticators outside this file (routes/mcp.ts).
    headlessMfaRefused,
    // Re-authorization of a long-lived stream against the credential that opened it.
    streamRevalidator,
    sessionIdOf
};
