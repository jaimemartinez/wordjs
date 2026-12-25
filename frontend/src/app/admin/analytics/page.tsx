"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { apiGet } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { useI18n } from "@/contexts/I18nContext";
import { Button, ButtonLink, Card, DataTable, EmptyState, PageHeader, SegmentedControl, StatCard } from "@/components/ui";
import { formatDay, percentChange, reportCsv, reportPath, type TrafficPeriod, type TrafficReport } from "@/lib/trafficReport";

/**
 * Admin → Dashboard → Traffic report: the site's own count of page views (backend core/analytics-report,
 * GET /analytics/report): how many, on which days, of which pages, brought by which campaigns. The chart is a
 * picture for the eye only: its summary and the day table under it carry the same figures as text.
 */

const PERIODS: TrafficPeriod[] = ["7", "30", "90"];
// Told apart by more than hue: visitors is also dashed, in the chart and in its legend.
const VIEWS_COLOR = "#2563eb";
const VISITORS_COLOR = "#b45309";

const fill = (text: string, values: Record<string, string | number>) =>
    text.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));

function LegendItem({ color, dashed, label }: { color: string; dashed?: boolean; label: string }) {
    return (
        <li className="flex items-center gap-2">
            <svg width="24" height="8" aria-hidden="true"><line x1="0" y1="4" x2="24" y2="4" stroke={color} strokeWidth="3" strokeDasharray={dashed ? "5 4" : undefined} /></svg>
            {label}
        </li>
    );
}

export function TrafficReportView({ report }: { report: TrafficReport }) {
    const { t, language } = useI18n();
    const number = (n: number) => new Intl.NumberFormat(language).format(n);
    const day = (date: string) => formatDay(date, language);
    const fullDay = (date: string) => formatDay(date, language, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    const { totals, previous, series } = report;

    const trend = (now: number, before: number | undefined) => {
        const change = percentChange(now, before);
        return change === null ? undefined : { value: change, isPositive: change >= 0 };
    };
    const peak = series.reduce((best, d) => (d.views > best.views ? d : best), series[0]);

    return (
        <div className="space-y-6 md:space-y-8" data-testid="traffic-report">
            <p className="text-sm text-gray-600 break-words" data-testid="traffic-range">
                {fill(t("traffic.range"), { from: fullDay(report.from), to: fullDay(report.to), zone: report.timeZone })}
            </p>

            <section className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 md:gap-6">
                    <StatCard icon="fa-eye" color="blue" label={t("traffic.views")} value={number(totals.views)} trend={trend(totals.views, previous?.views)} />
                    <StatCard icon="fa-user-group" color="orange" label={t("traffic.visitors")} value={number(totals.visitors)} trend={trend(totals.visitors, previous?.visitors)} />
                </div>
                <p className="text-sm text-gray-600">
                    {previous
                        ? `${fill(t("traffic.previous"), { from: day(previous.from), to: day(previous.to), views: number(previous.views), visitors: number(previous.visitors) })} ${t("traffic.previous.sameTime")}`
                        : t("traffic.previous.none")}
                </p>
                <p className="text-sm text-gray-600">{t("traffic.visitors.help")}</p>
            </section>

            {totals.views === 0 ? (
                <Card><EmptyState icon="fa-chart-line" title={t("traffic.empty.title")} description={t("traffic.empty.text")} /></Card>
            ) : (
                <>
                    <Card>
                        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
                            <h2 className="text-xl font-black text-gray-900 italic tracking-tight">{t("traffic.chart")}</h2>
                            <ul className="flex flex-wrap gap-x-5 gap-y-2 text-sm text-gray-700">
                                <LegendItem color={VIEWS_COLOR} label={t("traffic.views")} />
                                <LegendItem color={VISITORS_COLOR} dashed label={t("traffic.visitors")} />
                            </ul>
                        </div>
                        <div role="img" className="h-64 w-full" data-testid="traffic-chart"
                            aria-label={fill(t("traffic.chart.summary"), {
                                from: day(report.from), to: day(report.to), views: number(totals.views), visitors: number(totals.visitors),
                                peak: day(peak.date), peakViews: number(peak.views),
                            })}>
                            <ResponsiveContainer width="100%" height="100%">
                                <AreaChart data={series} margin={{ top: 10, right: 10, left: 0, bottom: 0 }} accessibilityLayer={false}>
                                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                                    <XAxis dataKey="date" tickFormatter={day} minTickGap={24} axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: "#64748b" }} dy={8} />
                                    <YAxis allowDecimals={false} width={44} tickFormatter={number} axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: "#64748b" }} />
                                    <Tooltip labelFormatter={(label) => fullDay(String(label))} formatter={(value) => number(Number(value))}
                                        contentStyle={{ borderRadius: "12px", border: "1px solid #e2e8f0", fontSize: "13px" }} />
                                    <Area type="linear" dataKey="views" name={t("traffic.views")} stroke={VIEWS_COLOR} strokeWidth={2} fill={VIEWS_COLOR} fillOpacity={0.12} />
                                    <Area type="linear" dataKey="visitors" name={t("traffic.visitors")} stroke={VISITORS_COLOR} strokeWidth={2} strokeDasharray="5 4" fill="none" />
                                </AreaChart>
                            </ResponsiveContainer>
                        </div>
                        <details className="mt-6" data-testid="traffic-days">
                            <summary className="cursor-pointer py-2 text-sm font-semibold text-blue-700 hover:underline">{t("traffic.table.days")}</summary>
                            <DataTable
                                className="mt-3"
                                density="compact"
                                caption={t("traffic.chart")}
                                rows={[...series].reverse()}
                                rowKey={(d) => d.date}
                                columns={[
                                    { key: "date", header: t("traffic.day"), primary: true, cell: (d) => fullDay(d.date) },
                                    { key: "views", header: t("traffic.views"), align: "right", cell: (d) => number(d.views) },
                                    { key: "visitors", header: t("traffic.visitors"), align: "right", cell: (d) => number(d.visitors) },
                                ]}
                            />
                        </details>
                    </Card>

                    {report.listsFrom > report.from && (
                        <p role="note" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" data-testid="traffic-partial">
                            {fill(t("traffic.lists.partial"), { date: fullDay(report.listsFrom) })}
                        </p>
                    )}

                    <Card>
                        <h2 className="text-xl font-black text-gray-900 italic tracking-tight mb-4">{t("traffic.pages")}</h2>
                        {/* The addresses come from anonymous visits: text, never a link. */}
                        <DataTable
                            density="compact"
                            caption={t("traffic.pages")}
                            rows={report.pages}
                            rowKey={(p) => p.path}
                            columns={[
                                { key: "path", header: t("traffic.page"), primary: true, cell: (p) => <span className="break-all">{p.path}</span> },
                                { key: "views", header: t("traffic.views"), align: "right", cell: (p) => number(p.views) },
                                { key: "visitors", header: t("traffic.visitors"), align: "right", cell: (p) => number(p.visitors) },
                            ]}
                        />
                    </Card>

                    <Card>
                        <h2 className="text-xl font-black text-gray-900 italic tracking-tight mb-4">{t("traffic.campaigns")}</h2>
                        {report.campaigns.length === 0 ? (
                            <p className="text-sm text-gray-600 break-words">{t("traffic.campaigns.none")}</p>
                        ) : (
                            <DataTable
                                density="compact"
                                caption={t("traffic.campaigns")}
                                rows={report.campaigns}
                                rowKey={(c) => JSON.stringify([c.source, c.campaign])}
                                columns={[
                                    { key: "campaign", header: t("traffic.campaign"), primary: true, cell: (c) => <span className="break-all">{c.campaign || "—"}</span> },
                                    { key: "source", header: t("traffic.source"), cell: (c) => <span className="break-all">{c.source || "—"}</span> },
                                    { key: "views", header: t("traffic.views"), align: "right", cell: (c) => number(c.views) },
                                ]}
                            />
                        )}
                    </Card>
                </>
            )}

            <Card padding="md">
                <h2 className="text-sm font-bold text-gray-900 mb-1">{t("traffic.privacy.title")}</h2>
                <p className="text-sm text-gray-600" data-testid="traffic-privacy">
                    {t("traffic.privacy.text")}{" "}
                    {report.retentionDays > 0 ? fill(t("traffic.privacy.days"), { n: number(report.retentionDays) }) : t("traffic.privacy.forever")}
                </p>
            </Card>
        </div>
    );
}

export default function TrafficReportPage() {
    const { user } = useAuth();
    const { t } = useI18n();
    const forbidden = !!user && user.role !== "administrator"; // the endpoint's own rule

    const [period, setPeriod] = useState<TrafficPeriod>("30");
    const [report, setReport] = useState<TrafficReport | null>(null);
    const [failed, setFailed] = useState(false);
    const [loading, setLoading] = useState(true);
    const siteToday = useRef<string | null>(null);
    const latest = useRef(0);

    const load = useCallback(async (wanted: TrafficPeriod) => {
        const turn = ++latest.current;
        setLoading(true);
        setFailed(false);
        try {
            const data = await apiGet<TrafficReport>(reportPath(wanted, siteToday.current));
            if (turn !== latest.current) return; // another period was chosen meanwhile
            siteToday.current = data.to;
            setReport(data);
        } catch {
            if (turn === latest.current) { setReport(null); setFailed(true); }
        } finally {
            if (turn === latest.current) setLoading(false);
        }
    }, []);

    // eslint-disable-next-line react-hooks/set-state-in-effect -- reads the report (an external system) for the chosen period
    useEffect(() => { if (user && !forbidden) load(period); }, [user, forbidden, period, load]);

    const download = () => {
        if (!report) return;
        const csv = reportCsv(report, [t("traffic.csv.kind"), t("traffic.csv.name"), t("traffic.views"), t("traffic.visitors")],
            { day: t("traffic.day"), page: t("traffic.page"), campaign: t("traffic.campaign") });
        // The BOM is what makes a spreadsheet read the accents as UTF-8.
        const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `traffic-${report.from}-${report.to}.csv`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    if (forbidden) {
        return (
            <div className="p-4 sm:p-8 md:p-12 min-h-full bg-gray-50/50">
                <EmptyState icon="fa-lock" title={t("traffic.forbidden.title")} description={t("traffic.forbidden.text")} />
            </div>
        );
    }

    return (
        <div className="p-4 sm:p-8 md:p-12 h-full overflow-auto bg-gray-50/50 min-h-full">
            <PageHeader
                title={t("traffic.title")}
                subtitle={t("traffic.subtitle")}
                icon="fa-chart-line"
                actions={<>
                    <SegmentedControl<TrafficPeriod>
                        aria-label={t("traffic.period")}
                        size="sm"
                        value={period}
                        onChange={setPeriod}
                        options={PERIODS.map((n) => ({ value: n, label: fill(t("traffic.period.days"), { n }) }))}
                    />
                    <Button size="sm" variant="secondary" icon="fa-download" onClick={download} disabled={!report || loading}>{t("traffic.csv")}</Button>
                    <ButtonLink size="sm" variant="ghost" icon="fa-arrow-left" href="/admin">{t("nav.dashboard")}</ButtonLink>
                </>}
            />
            <div className="max-w-5xl space-y-6" aria-busy={loading}>
                {failed && (
                    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-100 bg-red-50 px-4 py-3 text-sm text-red-700">
                        {t("traffic.error")}
                        <Button size="sm" variant="secondary" onClick={() => load(period)}>{t("traffic.retry")}</Button>
                    </div>
                )}
                {loading && (
                    <p role="status" className="flex items-center gap-3 text-sm font-semibold text-gray-700">
                        <i className="fa-solid fa-circle-notch fa-spin text-blue-600" aria-hidden="true"></i>
                        {t("traffic.loading")}
                    </p>
                )}
                {report && <div className={loading ? "opacity-50" : ""}><TrafficReportView report={report} /></div>}
            </div>
        </div>
    );
}
