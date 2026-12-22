/**
 * The site's own clock (Settings → General → Time zone, `timezone_string`).
 *
 * Every row with a date keeps two columns, WordPress-style: the moment in UTC (`*_gmt`) and the same moment
 * as the site's wall clock (`post_date`, `comment_date`, `post_modified`). The local column used to be built
 * from the SERVER's clock (`new Date().getHours()` …), so a site set to UTC on a host at UTC-5 stored a
 * comment written at 03:42 UTC on the 23rd as «22:42 on the 22nd», and the page showed the comment a day
 * before the post it answers (FALLOS 135). These helpers build it from the site time zone instead, on any host.
 */

/** `YYYY-MM-DD HH:MM:SS` of a moment in UTC. */
function gmtDateTime(date: Date): string {
    return date.toISOString().slice(0, 19).replace('T', ' ');
}

/** One formatter per zone: building an Intl.DateTimeFormat costs far more than using it, on every write. */
const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
    if (!formatters.has(timeZone)) {
        let fmt: Intl.DateTimeFormat | null = null;
        try {
            fmt = new Intl.DateTimeFormat('en-CA', {
                timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
            });
        } catch { /* not an IANA zone */ }
        formatters.set(timeZone, fmt);
    }
    return formatters.get(timeZone) ?? null;
}

/** `YYYY-MM-DD HH:MM:SS` of a moment on the wall clock of IANA zone `timeZone` (UTC when it is not one). */
function localDateTimeIn(date: Date, timeZone: string): string {
    const fmt = formatterFor(timeZone);
    if (!fmt) return gmtDateTime(date);
    const parts = fmt.formatToParts(date);
    const get = (type: string) => (parts.find((p) => p.type === type) || { value: '00' }).value;
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

/** The site time zone, or UTC when none (or an unusable one) is set. */
async function siteTimeZone(): Promise<string> {
    const raw = String((await require('./options').getOption('timezone_string', 'UTC')) || '').trim();
    return raw && formatterFor(raw) ? raw : 'UTC';
}

/** A moment as the site's wall clock. */
async function siteLocalDateTime(date: Date = new Date()): Promise<string> {
    return localDateTimeIn(date, await siteTimeZone());
}

/** The pair a row stores for a moment: the site's wall clock and UTC. */
async function siteDatePair(date: Date = new Date()): Promise<{ local: string; gmt: string }> {
    return { local: await siteLocalDateTime(date), gmt: gmtDateTime(date) };
}

/** `YYYY-MM-DD`, optionally followed by ` HH:MM[:SS[.fff]]` (or `T…`), with NO zone designator. */
const ZONELESS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/;

/** The UTC moment at which the wall clock of `timeZone` reads the given fields (DST-aware). */
function instantOfWallClock(fields: number[], timeZone: string): Date {
    const [y, mo, d, h, mi, sec] = fields;
    const wall = Date.UTC(y, mo - 1, d, h, mi, sec);
    // Two passes: the zone offset at the first guess, then at the corrected moment (DST edges).
    let guess = wall;
    for (let i = 0; i < 2; i++) {
        const shown = localDateTimeIn(new Date(guess), timeZone);
        const m = ZONELESS_RE.exec(shown);
        if (!m) break;
        const shownMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
        guess += wall - shownMs;
    }
    return new Date(guess);
}

/**
 * Read a date a client sent. A value WITH a zone (`…Z`, `…+02:00`, a timestamp) is that moment. A value
 * WITHOUT one is the site's wall clock — the same reading the API's `date` field is written in, so a
 * GET → PUT round trip keeps the date where it was (it used to be read in the SERVER's zone, and moved by
 * the difference on every save). Null when it is not a date.
 */
async function parseSiteDate(value: unknown): Promise<Date | null> {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'string') {
        const m = ZONELESS_RE.exec(value.trim());
        if (m) {
            const fields = [+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)];
            const d = instantOfWallClock(fields, await siteTimeZone());
            return Number.isNaN(d.getTime()) ? null : d;
        }
    }
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** A `date_gmt` value as an explicit UTC instant string (`…Z`), so parseSiteDate reads it as UTC. */
function gmtInput(value: unknown): string | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    const v = value.trim();
    return ZONELESS_RE.test(v) ? `${v.replace(' ', 'T')}${v.length === 10 ? 'T00:00:00' : ''}Z` : v;
}

module.exports = { gmtDateTime, localDateTimeIn, siteTimeZone, siteLocalDateTime, siteDatePair, parseSiteDate, gmtInput };
