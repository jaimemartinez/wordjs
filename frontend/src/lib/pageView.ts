/**
 * What the page-view beacon (components/AnalyticsTracker.tsx) reports for an address, or null for a screen
 * that is not a page of the site: the admin itself, an editor's preview, the installer, the account screens.
 *
 * Only the path and the campaign tags go out. The rest of a query string is not needed to count a visit and
 * can hold what must not be kept: a password-reset or confirmation token, an e-mail address, an advertising
 * click id that names one person.
 */
const NOT_THE_SITE = /^\/(?:admin|preview|install|migration|login|register|reset-password|verify-email)(?:\/|$)/;
const CAMPAIGN_TAGS = ["utm_source", "utm_medium", "utm_campaign"];

export function pageViewResource(pathname: string | null, query: { get(name: string): string | null }): string | null {
    if (!pathname || NOT_THE_SITE.test(pathname)) return null;
    const kept = new URLSearchParams();
    for (const tag of CAMPAIGN_TAGS) {
        const value = query.get(tag);
        if (value) kept.set(tag, value);
    }
    const search = kept.toString();
    return search ? `${pathname}?${search}` : pathname;
}
