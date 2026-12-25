import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pageViewResource } from "../pageView";
import { formatDay, percentChange, reportCsv, reportPath, type TrafficReport } from "../trafficReport";
import { t as translate } from "../i18n";

/**
 * The traffic report's front half: what the page-view beacon sends, the rules of the screen, and that every
 * figure of the chart is also there as text.
 */

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: 1, role: "administrator" } }) }));
vi.mock("@/contexts/I18nContext", () => ({ useI18n: () => ({ t: (k: string) => translate(k, "en"), language: "en", setLanguage: () => undefined }) }));
vi.mock("@/lib/api", () => ({ apiGet: async () => ({}) }));
vi.mock("recharts", () => {
    const Box = ({ children }: { children?: React.ReactNode }) => React.createElement("div", null, children);
    return { AreaChart: Box, Area: () => null, XAxis: () => null, YAxis: () => null, CartesianGrid: () => null, Tooltip: () => null, ResponsiveContainer: Box };
});

import { TrafficReportView } from "@/app/admin/analytics/page";

const REPORT: TrafficReport = {
    from: "2026-12-22", to: "2026-12-23", days: 2, timeZone: "America/Bogota", retentionDays: 90,
    totals: { views: 1500, visitors: 40 },
    previous: { from: "2026-12-20", to: "2026-12-21", views: 1000, visitors: 50 },
    series: [{ date: "2026-12-22", views: 1400, visitors: 30 }, { date: "2026-12-23", views: 100, visitors: 10 }],
    pages: [{ path: "/blog", views: 1490, visitors: 38 }, { path: "//evil.example/<b>x</b>", views: 10, visitors: 2 }],
    campaigns: [{ source: "news", campaign: "winter", views: 7 }],
    listsFrom: "2026-12-22",
};
const html = (over: Partial<TrafficReport> = {}) => renderToStaticMarkup(<TrafficReportView report={{ ...REPORT, ...over }} />);

describe("the page-view beacon", () => {
    const view = (url: string) => { const u = new URL(url, "https://site.example"); return pageViewResource(u.pathname, u.searchParams); };

    it("sends the path and the campaign tags, and nothing else of the address", () => {
        expect(view("/blog")).toBe("/blog");
        expect(view("/blog?fbclid=IwAR2abc&utm_source=news&email=ana%40example.com&utm_campaign=winter%20sale")).toBe("/blog?utm_source=news&utm_campaign=winter+sale");
        expect(view("/blog?uid=4&token=0123abcd")).toBe("/blog");
    });

    it("leaves out the admin, an editor's preview, the installer and the account screens, but not pages whose address only starts like them", () => {
        for (const url of ["/admin", "/admin/posts/4", "/preview/draft", "/install", "/migration", "/login", "/register", "/reset-password?uid=4&token=0123abcd", "/verify-email"]) expect(view(url)).toBeNull();
        for (const url of ["/administration", "/previews", "/login-help", "/"]) expect(view(url)).toBe(url);
        expect(pageViewResource(null, new URLSearchParams())).toBeNull();
    });
});

describe("the report's rules", () => {
    it("asks for the default period without dates, and counts the others back from the site's own today", () => {
        expect(reportPath("30", "2026-12-23")).toBe("/analytics/report");
        expect(reportPath("7", null)).toBe("/analytics/report");
        expect(reportPath("7", "2026-12-23")).toBe("/analytics/report?from=2026-12-17");
        expect(reportPath("90", "2026-03-01")).toBe("/analytics/report?from=2025-12-02");
    });

    it("has no percentage when the earlier period is zero or missing", () => {
        expect(percentChange(5, 0)).toBeNull();
        expect(percentChange(5, undefined)).toBeNull();
        expect(percentChange(15, 10)).toBe(50);
        expect(percentChange(0, 10)).toBe(-100);
    });

    it("shows a site day as that day in any browser time zone, in the reader's language", () => {
        expect(formatDay("2026-12-23", "en")).toBe("Dec 23");
        expect(formatDay("2026-12-23", "es")).toBe("23 dic");
    });

    it("writes a CSV a spreadsheet cannot run", () => {
        const csv = reportCsv({ ...REPORT, pages: [{ path: '=HYPERLINK("http://evil","x")', views: 1, visitors: 1 }] }, ["Type", "Name", "Views", "Visitors"], { day: "Day", page: "Page", campaign: "Campaign" });
        expect(csv.split("\r\n")).toEqual([
            "Type,Name,Views,Visitors", "Day,2026-12-22,1400,30", "Day,2026-12-23,100,10",
            `Page,"'=HYPERLINK(""http://evil"",""x"")",1,1`, "Campaign,news / winter,7,", "",
        ]);
    });
});

describe("the report on screen", () => {
    it("gives the chart as text too: a summary, and every day in a table", () => {
        const out = html();
        expect(out).toMatch(/role="img"[^>]*aria-label="Chart of visits by day, Dec 22 to Dec 23: 1,500 page views and 40 daily visitors in total\. The day with most page views was Dec 22, with 1,400\."/);
        const days = out.slice(out.indexOf('data-testid="traffic-days"'), out.indexOf("</details>"));
        for (const text of ["Dec 22", "1,400", "Dec 23", "100"]) expect(days).toContain(text);
    });

    it("shows the change, says what it is compared with, and says when there is nothing to compare", () => {
        expect(html()).toMatch(/\+(<!-- -->)?50(<!-- -->)?%/);
        expect(html()).toContain("Dec 20 – Dec 21");
        const none = html({ previous: null });
        expect(none).toContain("already been deleted");
        expect(none).not.toMatch(/\d(<!-- -->)?%/);
    });

    it("prints visitors' addresses as text, never as links or markup", () => {
        const out = html();
        expect(out).toContain("//evil.example/&lt;b&gt;x&lt;/b&gt;");
        expect(out).not.toContain("<a ");
    });

    it("says what is kept and for how long, when the lists are partial, and when there is nothing yet", () => {
        expect(html()).toContain("It is deleted after 90 days.");
        expect(html({ retentionDays: 0 })).toContain("not deleted automatically");
        expect(html()).not.toContain('data-testid="traffic-partial"');
        expect(html({ listsFrom: "2026-12-23" })).toContain("only count from Wed, Dec 23, 2026");
        const empty = html({ totals: { views: 0, visitors: 0 }, pages: [], campaigns: [] });
        expect(empty).toContain("No visits in this period yet");
        expect(empty).not.toContain('role="img"');
    });
});
