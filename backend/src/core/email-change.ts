/**
 * WordJS — confirming a change of one's own email address by mail (QA M2-42).
 *
 * The primary address is what password recovery writes to. Changed in one step from "My account", a typo
 * locked the owner out of recovery for good, and a borrowed or hijacked session (with the password) moved
 * recovery to the intruder's mailbox. So when the site can deliver account mail, the self-service change
 * no longer writes the address: it leaves it PENDING and sends a single-use link to the new address. The
 * address changes only when that link is followed, i.e. once someone who reads the new mailbox confirms
 * it. The current address keeps working meanwhile, and is told that a change was asked for.
 *
 * Without deliverable account mail nothing could be confirmed, so the change applies at once, as before
 * (core/account-mail accountMailReady decides). Administrators editing another account (PUT /users/:id)
 * are not affected: this is the self-service path only.
 *
 * STORAGE: three user_meta keys under the `email_verification_` prefix, which User.update() refuses to
 * write from any request body (PROTECTED_META_PREFIXES); only the SHA-256 of the token is kept, never the
 * token. A new request replaces the previous one, so only the newest link works. The link carries the
 * user id (like the password-reset link) and the token is consumed with a compare-and-set, so two clicks
 * cannot both apply it.
 */

const crypto = require('crypto');

const HASH_KEY = 'email_verification_change_hash';
const EMAIL_KEY = 'email_verification_change_email';
const EXPIRES_KEY = 'email_verification_change_expires';
/** How long the link in the message works. */
const EMAIL_CHANGE_TTL_MS = 24 * 60 * 60 * 1000;
const RAW_TOKEN_RE = /^[a-f0-9]{64}$/;

function User() { return require('../models/User'); }

function sha256(raw: string): string {
    return crypto.createHash('sha256').update(raw).digest('hex');
}

/** Should a self-service change of the primary address wait for the link? Only if account mail can go out. */
async function emailChangeNeedsConfirmation(): Promise<boolean> {
    try { return await require('./account-mail').accountMailReady(); } catch { return false; }
}

/** The change waiting for its link, or null (none, or expired). */
async function pendingEmailChange(userId: number): Promise<{ email: string; expires: number } | null> {
    const U = User();
    const email = String((await U.getMeta(userId, EMAIL_KEY)) || '');
    const expires = parseInt(String((await U.getMeta(userId, EXPIRES_KEY)) || '0'), 10) || 0;
    const hash = String((await U.getMeta(userId, HASH_KEY)) || '');
    if (!email || !hash || !(Date.now() <= expires)) return null;
    return { email, expires };
}

/** Forget the pending change: its link stops working. */
async function cancelEmailChange(userId: number): Promise<void> {
    const U = User();
    await U.updateMeta(userId, HASH_KEY, '');
    await U.updateMeta(userId, EMAIL_KEY, '');
    await U.updateMeta(userId, EXPIRES_KEY, '0');
}

/**
 * Leave `newEmail` pending for `user` and send the confirmation link to it (and a notice to the current
 * address). The caller has already validated the address, proved the password and checked that no other
 * account holds it. Returns when the link expires.
 */
async function requestEmailChange(user: any, newEmail: string, lang: string | null): Promise<{ email: string; expires: number }> {
    const U = User();
    const email = String(newEmail).trim().toLowerCase();
    const raw = crypto.randomBytes(32).toString('hex');
    const expires = Date.now() + EMAIL_CHANGE_TTL_MS;
    await U.updateMeta(user.id, HASH_KEY, sha256(raw));
    await U.updateMeta(user.id, EMAIL_KEY, email);
    await U.updateMeta(user.id, EXPIRES_KEY, String(expires));

    const emailTemplates = require('./email-templates');
    // The site's link base (core/site-address), never the request's Host: the caller must not choose which
    // host receives the token.
    const link = `${await require('./site-address').linkBase()}/verify-email?change=email&uid=${encodeURIComponent(String(user.id))}&token=${raw}`;
    const userName = String(user.userLogin || user.username || '');
    await emailTemplates.sendTemplated('account.email_change', email, {
        lang,
        values: { user_name: userName, new_email: email, expires: emailTemplates.durationText(EMAIL_CHANGE_TTL_MS, lang) },
        actionUrl: link,
    });
    const current = String(user.userEmail || user.email || '').trim().toLowerCase();
    if (current && current !== email) {
        await emailTemplates.sendTemplated('account.email_change_notice', current, {
            lang,
            values: { user_name: userName, new_email: email },
        });
    }
    return { email, expires };
}

type ConfirmResult = { ok: true; userId: number; email: string } | { ok: false; reason: 'invalid' | 'unavailable' };

/**
 * Follow a confirmation link: the token is checked in constant time, consumed (compare-and-set), and the
 * address is written if it is still free and still allowed for this account.
 */
async function confirmEmailChange(uidRaw: unknown, tokenRaw: unknown): Promise<ConfirmResult> {
    const U = User();
    const uid = parseInt(String(uidRaw ?? ''), 10);
    const token = String(tokenRaw ?? '');
    if (!Number.isSafeInteger(uid) || uid <= 0 || !RAW_TOKEN_RE.test(token)) return { ok: false, reason: 'invalid' };
    let user: any;
    try { user = await U.findById(uid); } catch { user = null; }
    if (!user) return { ok: false, reason: 'invalid' };

    const storedHash = String((await U.getMeta(uid, HASH_KEY)) || '');
    const email = String((await U.getMeta(uid, EMAIL_KEY)) || '');
    const expires = parseInt(String((await U.getMeta(uid, EXPIRES_KEY)) || '0'), 10) || 0;
    if (!storedHash || !email || !(Date.now() <= expires)) return { ok: false, reason: 'invalid' };
    const a = Buffer.from(sha256(token), 'hex');
    const b = Buffer.from(storedHash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'invalid' };
    // Single use: only the request whose clear wins goes on.
    if (!(await U.compareAndSetMeta(uid, HASH_KEY, storedHash, ''))) return { ok: false, reason: 'invalid' };
    await U.updateMeta(uid, EMAIL_KEY, '');
    await U.updateMeta(uid, EXPIRES_KEY, '0');

    // The world may have moved in the meantime: another account took the address, or the self-service
    // rule (organisation addresses, capability bindings) now refuses it.
    if (await U.identifierInUse(email, uid)) return { ok: false, reason: 'unavailable' };
    const refusal = await require('./email-address').refuseSelfServiceEmailChange(user, email);
    if (refusal) return { ok: false, reason: 'unavailable' };

    await U.update(uid, { email });
    // The recovery address changed: a reset link already sent to the old one must not work any more.
    try {
        await U.updateMeta(uid, 'password_reset_hash', '');
        await U.updateMeta(uid, 'password_reset_expires', '0');
    } catch { /* best effort */ }
    return { ok: true, userId: uid, email };
}

module.exports = {
    emailChangeNeedsConfirmation,
    requestEmailChange,
    confirmEmailChange,
    pendingEmailChange,
    cancelEmailChange,
    EMAIL_CHANGE_TTL_MS,
};
