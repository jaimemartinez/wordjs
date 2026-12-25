/**
 * WordJS: calendar days for the analytics queries.
 *
 * A chart's day is a day of the SITE (Settings → General → Time zone), and `wordjs_analytics.created_at` is
 * written by the DATABASE's clock. This module turns one into the other: the days of a period, each with the
 * two `created_at` values that bound it, so every count runs in SQL over the date index and no row is loaded
 * to find out which day it belongs to.
 */

const { siteLocalDateTime, parseSiteDate } = require('./site-time');
const { databaseNowMs, dbTimestamp } = require('./analytics-retention');

const DAY_MS = 86400000;
/** Days counted by one statement: few round trips on a network database, and short statements on SQLite,
 *  which runs them on the main thread. */
const DAYS_PER_STATEMENT = 7;

/** A day of the site: its date, and the half-open range of `created_at` values that belong to it. */
interface SiteDay { date: string; start: string; end: string }

/** `YYYY-MM-DD` moved by whole calendar days (no clock involved, so no DST either). */
function shiftDate(date: string, days: number): string {
    return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The site's date at an instant. */
async function siteDate(nowMs: number): Promise<string> {
    return (await siteLocalDateTime(new Date(nowMs))).slice(0, 10);
}

/**
 * How far the database's clock face is from UTC. `created_at` holds that clock face without a zone; it is
 * UTC on SQLite and MySQL, and the server's TimeZone setting on PostgreSQL. Rounded to a quarter of an hour
 * (every zone in use is a multiple of it), so a slow query or a few seconds of drift do not move a boundary.
 */
async function databaseClockOffsetMs(db?: any): Promise<number> {
    const quarter = 15 * 60000;
    const now = Date.now();
    return Math.round((await databaseNowMs(now, db) - now) / quarter) * quarter;
}

/** An instant as a `created_at` value. */
function columnTime(instantMs: number, offsetMs: number): string {
    return dbTimestamp(instantMs + offsetMs);
}

/** `count` consecutive days of the site starting at `from`. Each ends where the next one starts. */
async function siteDays(from: string, count: number, offsetMs: number): Promise<SiteDay[]> {
    const edges: string[] = [];
    for (let i = 0; i <= count; i++) {
        edges.push(columnTime((await parseSiteDate(shiftDate(from, i))).getTime(), offsetMs));
    }
    return edges.slice(0, count).map((start, i) => ({ date: shiftDate(from, i), start, end: edges[i + 1] }));
}

/** Let waiting requests run between two statements: SQLite's are synchronous, and awaiting one does not yield. */
const breathe = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/**
 * One row of aggregates per day, in the order of `days`: `select` is the aggregate list, `where` an extra
 * condition with its values. Days without events come back as zeros.
 */
async function aggregateByDay(db: any, table: string, days: SiteDay[], select: string, where = '', values: any[] = []): Promise<any[]> {
    const out: any[] = [];
    for (let at = 0; at < days.length; at += DAYS_PER_STATEMENT) {
        const chunk = days.slice(at, at + DAYS_PER_STATEMENT);
        const sql = chunk
            .map((_, i) => `SELECT ${i} AS day_no, ${select} FROM ${table} WHERE created_at >= ? AND created_at < ?${where ? ` AND ${where}` : ''}`)
            .join(' UNION ALL ');
        const rows = await db.all(sql, chunk.flatMap((d) => [d.start, d.end, ...values]));
        const byDay = new Map(rows.map((r: any) => [Number(r.day_no), r]));
        chunk.forEach((_, i) => out.push(byDay.get(i) || {}));
        await breathe();
    }
    return out;
}

module.exports = { shiftDate, siteDate, databaseClockOffsetMs, columnTime, siteDays, aggregateByDay, breathe };
