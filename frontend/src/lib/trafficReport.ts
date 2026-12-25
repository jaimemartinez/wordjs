/** The traffic report's shape (backend core/analytics-report) and the pure rules its screen uses. */

export interface TrafficDay { date: string; views: number; visitors: number }
export interface TrafficReport {
    from: string;
    to: string;
    days: number;
    timeZone: string;
    /** Days visits are kept; 0 = not deleted. */
    retentionDays: number;
    totals: { views: number; visitors: number };
    /** null: part of the earlier period is no longer kept. */
    previous: { from: string; to: string; views: number; visitors: number } | null;
    series: TrafficDay[];
    pages: { path: string; views: number; visitors: number }[];
    campaigns: { source: string; campaign: string; views: number }[];
    /** First day the two lists cover; later than `from` on a very busy site. */
    listsFrom: string;
}

export type TrafficPeriod = "7" | "30" | "90";

/** A `YYYY-MM-DD` moved by whole days. */
export function shiftDate(date: string, days: number): string {
    return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/**
 * The request for a period. "Today" is the SITE's, which the browser does not know: the first request names no
 * dates (the server answers its last 30 days) and later ones count back from the day that answer ended on.
 */
export function reportPath(period: TrafficPeriod, siteToday: string | null): string {
    if (period === "30" || !siteToday) return "/analytics/report";
    return `/analytics/report?from=${shiftDate(siteToday, 1 - Number(period))}`;
}

/** Whole-percent change, or null when there is nothing to compare with (a jump from zero has no percentage). */
export function percentChange(now: number, before: number | null | undefined): number | null {
    if (!before) return null;
    return Math.round(((now - before) / before) * 100);
}

/** A site day in the reader's language. It is a date, not a moment: no time zone may move it. */
export function formatDay(date: string, language: string, options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" }): string {
    const at = new Date(`${date}T00:00:00Z`);
    return Number.isNaN(at.getTime()) ? date : new Intl.DateTimeFormat(language, { ...options, timeZone: "UTC" }).format(at);
}

/**
 * One CSV field. Paths and campaign names come from anonymous visitors, and a spreadsheet runs a cell that
 * starts like a formula: those get a leading apostrophe, which makes them text.
 */
function csvField(value: string | number): string {
    let text = String(value);
    if (typeof value === "string" && /^\s*[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The whole report as one table: a row per day, page and campaign. `headers` are the four column names. */
export function reportCsv(report: TrafficReport, headers: string[], kinds: { day: string; page: string; campaign: string }): string {
    const rows: (string | number)[][] = [
        headers,
        ...report.series.map((d) => [kinds.day, d.date, d.views, d.visitors]),
        ...report.pages.map((p) => [kinds.page, p.path, p.views, p.visitors]),
        ...report.campaigns.map((c) => [kinds.campaign, [c.source, c.campaign].filter(Boolean).join(" / "), c.views, ""]),
    ];
    return rows.map((row) => row.map(csvField).join(",")).join("\r\n") + "\r\n";
}
