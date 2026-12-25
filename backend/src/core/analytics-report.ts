/**
 * WordJS: the traffic report (GET /analytics/report, Admin → Dashboard → Traffic report).
 *
 * It answers "which pages are read, which campaigns bring people, is it going up?" from what the page-view
 * beacon already stores, and stores nothing of its own. What a "visitor" is follows from that: the stored
 * code comes from the address and the UTC date, so it changes every day and the same person counts again the
 * next day. Nobody can be followed from one day to another, and the figures say "daily visitors".
 *
 * COST. The table is fed by an anonymous endpoint, so its size is not in our hands. Every statement covers a
 * few days of `created_at` (idx_analytics_date) and returns a bounded number of rows: SQLite runs statements on
 * the main thread, and one long one would hold up every visitor. The period is at most MAX_RANGE_DAYS; the page
 * and campaign lists stop at the most recent MAX_LIST_EVENTS views and say from which day they count
 * (`listsFrom`); and each report is kept for a minute per site, shared by simultaneous requests.
 */

const { dbAsync, getDbType } = require('../config/database');
const { siteTimeZone, siteLocalDateTime, parseSiteDate } = require('./site-time');
const { retentionDays } = require('./analytics-retention');
const { shiftDate, siteDate, databaseClockOffsetMs, columnTime, siteDays, aggregateByDay, breathe } = require('./analytics-days');
const { perSite } = require('./site-context');

const TABLE = 'wordjs_analytics';
const DAY_MS = 86400000;
const DEFAULT_DAYS = 30;
const MAX_RANGE_DAYS = 366;
const MAX_LIST_EVENTS = 200_000;
const TOP_PAGES = 20;
const TOP_CAMPAIGNS = 20;
/** A list statement covers whole days: up to a week, or fewer once they hold this many views. */
const LIST_STATEMENT_DAYS = 7;
const LIST_STATEMENT_VIEWS = 20_000;
/** Distinct paths, and distinct campaign addresses, read by one list statement (the most viewed first). */
const LIST_STATEMENT_ROWS = 5_000;
const CACHE_MS = 60_000;
const CACHE_ENTRIES = 20;

/** Views of public pages. Older installs also recorded the admin's own screens; those are not traffic. */
const PUBLIC_VIEW = "type = 'page_view' AND resource <> ? AND resource NOT LIKE ? AND resource NOT LIKE ?";
const PUBLIC_VIEW_VALUES = ['/admin', '/admin/%', '/admin?%'];

/**
 * Programs that say what they are: search engines, link previews, monitors, test browsers. Only a user agent
 * that names itself is matched (the phone brand CUBOT is not a bot), and it is read, never stored.
 */
const ROBOT_RE = /(?<!cu)bot\b|crawl|spider|slurp|facebookexternalhit|headlesschrome|lighthouse|pingdom|uptime|monitoring|phantomjs/i;
function isRobot(userAgent: unknown): boolean {
    return typeof userAgent === 'string' && ROBOT_RE.test(userAgent);
}

/** A period the report cannot answer, with the text the API sends back. */
class ReportRangeError extends Error {}

interface Period { from: string; to: string; days: number; today: string; oldestKept: string | null; keptDays: number }

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function readDate(value: unknown, name: string): string {
    const ms = typeof value === 'string' && DATE_RE.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
    // Date.parse accepts 2026-02-30 on some engines and rolls it over: a real date reads back the same.
    if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
        throw new ReportRangeError(`"${name}" must be a date like 2026-12-31.`);
    }
    return value as string;
}

const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;

/** The period asked for, cut to what can exist: not after today, not before the data that is kept. */
async function resolvePeriod(input: { from?: unknown; to?: unknown }, now: number): Promise<Period> {
    const today = await siteDate(now);
    const keptDays = await retentionDays();
    const oldestKept = keptDays > 0 ? shiftDate(today, 1 - keptDays) : null;

    let to = input.to === undefined || input.to === '' ? today : readDate(input.to, 'to');
    if (to > today) to = today;
    let from = input.from === undefined || input.from === '' ? shiftDate(to, 1 - DEFAULT_DAYS) : readDate(input.from, 'from');
    if (from > to) throw new ReportRangeError('"from" must not be after "to" or after today.');
    if (daysBetween(from, to) > MAX_RANGE_DAYS) throw new ReportRangeError(`The period can be at most ${MAX_RANGE_DAYS} days.`);
    if (oldestKept && to < oldestKept) throw new ReportRangeError(`Visits are kept for ${keptDays} days; that period is older.`);
    if (oldestKept && from < oldestKept) from = oldestKept;
    return { from, to, days: daysBetween(from, to), today, oldestKept, keptDays };
}

/** The two values of a stored address the campaign list is built from, or null without them. */
function campaignOf(resource: string): { source: string; campaign: string } | null {
    const query = String(resource).split('?').slice(1).join('?');
    const params = new URLSearchParams(query);
    const read = (name: string) => (params.get(name) || '').trim().slice(0, 100);
    const source = read('utm_source');
    const campaign = read('utm_campaign');
    return source || campaign ? { source, campaign } : null;
}

const DAILY = 'COUNT(*) AS views, COUNT(DISTINCT visitor_ip) AS visitors';
const sum = (rows: any[], key: string) => rows.reduce((n, r) => n + (Number(r[key]) || 0), 0);   // counts are strings on PostgreSQL
/** Views, and the sum of each day's visitors (see the module comment: there is no other kind). */
const totalsOf = (rows: any[]) => ({ views: sum(rows, 'views'), visitors: sum(rows, 'visitors') });

interface ListPart { start: string; end: string }

/** The parts of the period the lists read, newest first, and the first day they reach. */
function listParts(days: any[], series: { date: string; views: number }[], maxEvents: number): { parts: ListPart[]; from: string } {
    const parts: ListPart[] = [];
    let part: { start: string; end: string; days: number; views: number } | null = null;
    let read = 0;
    let from = days[days.length - 1].date;
    for (let i = days.length - 1; i >= 0; i--) {
        const views = series[i].views;
        if (read > 0 && read + views > maxEvents) break;
        read += views;
        from = days[i].date;
        if (!views) continue;
        if (part && part.start === days[i].end && part.days < LIST_STATEMENT_DAYS && part.views + views <= LIST_STATEMENT_VIEWS) {
            part.start = days[i].start; part.days++; part.views += views;
        } else {
            part = { start: days[i].start, end: days[i].end, days: 1, views };
            parts.push(part);
        }
    }
    return { parts, from };
}

/**
 * Build a report. Production goes through `trafficReport`; `db`, `postgres` and `maxListEvents` are
 * parameters so the same code is tested on every engine.
 */
async function buildReport(period: Period, now: number, opts: { db?: any; postgres?: boolean; maxListEvents?: number } = {}): Promise<any> {
    const db = opts.db || dbAsync;
    const postgres = opts.postgres ?? getDbType().isPostgres;
    const offset = await databaseClockOffsetMs(db);

    const days = await siteDays(period.from, period.days, offset);
    const perDay = await aggregateByDay(db, TABLE, days, DAILY, PUBLIC_VIEW, PUBLIC_VIEW_VALUES);
    const series = days.map((d: any, i: number) => ({ date: d.date, views: Number(perDay[i].views) || 0, visitors: Number(perDay[i].visitors) || 0 }));

    // The period before, of the same length, or null when part of it is already deleted: a comparison with a
    // half-pruned period would always look like growth. While today is still running, the earlier period
    // stops at the same time of day, so a morning is not compared with a whole day.
    const previousFrom = shiftDate(period.from, -period.days);
    let previous: any = null;
    if (!period.oldestKept || previousFrom >= period.oldestKept) {
        const before = await siteDays(previousFrom, period.days, offset);
        if (period.to === period.today) {
            const local = await siteLocalDateTime(new Date(now));
            const last = before[before.length - 1];
            last.end = columnTime((await parseSiteDate(`${last.date} ${local.slice(11)}`)).getTime(), offset);
        }
        previous = { from: previousFrom, to: shiftDate(period.from, -1), ...totalsOf(await aggregateByDay(db, TABLE, before, DAILY, PUBLIC_VIEW, PUBLIC_VIEW_VALUES)) };
    }

    // The address without its query string. SQLite and MySQL call the function INSTR, PostgreSQL STRPOS,
    // with the arguments in the same order; the `?` is bound because the drivers read one in the SQL as a
    // placeholder.
    const at = postgres ? 'STRPOS(resource, ?)' : 'INSTR(resource, ?)';
    const { parts, from: listsFrom } = listParts(days, series, opts.maxListEvents || MAX_LIST_EVENTS);
    const pages = new Map<string, { path: string; views: number; visitors: number }>();
    const campaigns = new Map<string, { source: string; campaign: string; views: number }>();
    for (const part of parts) {
        const viewed = await db.all(
            `SELECT path, ${DAILY} FROM (
                SELECT CASE WHEN ${at} > 0 THEN SUBSTR(resource, 1, ${at} - 1) ELSE resource END AS path, visitor_ip
                FROM ${TABLE} WHERE created_at >= ? AND created_at < ? AND ${PUBLIC_VIEW}
            ) AS viewed GROUP BY path ORDER BY views DESC, path ASC LIMIT ${LIST_STATEMENT_ROWS}`,
            ['?', '?', part.start, part.end, ...PUBLIC_VIEW_VALUES]);
        for (const row of viewed) {
            const path = String(row.path || '/');
            const entry = pages.get(path) || { path, views: 0, visitors: 0 };
            entry.views += Number(row.views) || 0;
            entry.visitors += Number(row.visitors) || 0;
            pages.set(path, entry);
        }
        await breathe();
        const tagged = await db.all(
            `SELECT resource, COUNT(*) AS views FROM ${TABLE} WHERE created_at >= ? AND created_at < ? AND ${PUBLIC_VIEW} AND resource LIKE ?
             GROUP BY resource ORDER BY views DESC, resource ASC LIMIT ${LIST_STATEMENT_ROWS}`,
            [part.start, part.end, ...PUBLIC_VIEW_VALUES, '%?%utm_%']);
        for (const row of tagged) {
            const found = campaignOf(row.resource);
            if (!found) continue;
            const key = JSON.stringify([found.source, found.campaign]);
            const entry = campaigns.get(key) || { ...found, views: 0 };
            entry.views += Number(row.views) || 0;
            campaigns.set(key, entry);
        }
        await breathe();
    }
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

    return {
        from: period.from,
        to: period.to,
        days: period.days,
        timeZone: await siteTimeZone(),
        retentionDays: period.keptDays,
        totals: totalsOf(series),
        previous,
        series,
        pages: [...pages.values()].sort((a, b) => b.views - a.views || order(a.path, b.path)).slice(0, TOP_PAGES),
        campaigns: [...campaigns.values()].sort((a, b) => b.views - a.views || order(a.source + a.campaign, b.source + b.campaign)).slice(0, TOP_CAMPAIGNS),
        listsFrom,
    };
}

const cache = perSite(() => new Map<string, { at: number; report: Promise<any> }>());

/** The report for a period (`from`/`to`, inclusive site dates; the last 30 days without them). */
async function trafficReport(input: { from?: unknown; to?: unknown } = {}, now: number = Date.now()): Promise<any> {
    const period = await resolvePeriod(input, now);
    const entries = cache.get();
    const key = [period.from, period.to, period.today, period.keptDays, await siteTimeZone()].join('|');
    const hit = entries.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.report;

    const report = buildReport(period, now);
    entries.delete(key);
    entries.set(key, { at: Date.now(), report });
    if (entries.size > CACHE_ENTRIES) entries.delete(entries.keys().next().value as string);
    report.catch(() => { if (entries.get(key)?.report === report) entries.delete(key); });   // a failure is not kept
    return report;
}

module.exports = {
    trafficReport, buildReport, isRobot, resolvePeriod, campaignOf, ReportRangeError, clearReportCache: () => cache.reset(),
    PUBLIC_VIEW, PUBLIC_VIEW_VALUES, MAX_RANGE_DAYS,
};
