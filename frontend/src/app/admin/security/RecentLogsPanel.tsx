"use client";

import { useEffect, useState } from "react";
import { apiGet } from "@/lib/api";
import { useI18n } from "@/contexts/I18nContext";
import { Button, Input, Select, UnstyledButton } from "@/components/ui";

/**
 * Security → Server → Recent log (QA X1R-02): the backend's last log lines (backend core/recent-logs,
 * GET /system/server/logs), so an administrator without a shell can read why something failed. The
 * lines are already redacted by the logger; they live in memory and are gone at restart.
 */

export interface RecentLogEntry {
    seq: number;
    time: string | null;
    level: string;
    msg: string;
    module: string | null;
    requestId: string | null;
    extra: string | null;
}

interface RecentLogs {
    entries: RecentLogEntry[];
    capacity: number;
    kept: number;
    since: string;
    lastSeq: number;
    logLevel: string;
}

const LEVEL_CLASS: Record<string, string> = {
    fatal: "text-red-700 font-bold",
    error: "text-red-600 font-semibold",
    warn: "text-amber-700 font-semibold",
    info: "text-sky-700",
    debug: "text-gray-500",
    trace: "text-gray-400",
};

/** The lines as one text file, for "Download". */
export function logsAsText(entries: RecentLogEntry[]): string {
    return entries.map((e) => [e.time || "", e.level.toUpperCase(), e.module ? `[${e.module}]` : "", e.msg, e.extra || ""].filter(Boolean).join(" ")).join("\n") + "\n";
}

export default function RecentLogsPanel() {
    const { t } = useI18n();
    const [level, setLevel] = useState("warn");
    const [q, setQ] = useState("");
    const [data, setData] = useState<RecentLogs | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [live, setLive] = useState(false);
    const [open, setOpen] = useState<number | null>(null);

    const load = async (lvl = level, text = q) => {
        setBusy(true);
        try {
            const params = new URLSearchParams({ level: lvl, limit: "500" });
            if (text.trim()) params.set("q", text.trim());
            setData(await apiGet<RecentLogs>(`/system/server/logs?${params.toString()}`));
            setError(null);
        } catch (e: any) {
            setError(e?.message || t("server.logs.loadFailed"));
        } finally {
            setBusy(false);
        }
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps, react-hooks/set-state-in-effect -- read the server's log (an external system) when the level changes
    useEffect(() => { load(level); }, [level]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => { if (!live) return; const id = setInterval(() => load(), 5000); return () => clearInterval(id); }, [live, level, q]);

    const download = () => {
        if (!data) return;
        const url = URL.createObjectURL(new Blob([logsAsText(data.entries)], { type: "text/plain;charset=utf-8" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `wordjs-backend-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.log`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    const entries = data ? [...data.entries].reverse() : [];

    return (
        <div className="space-y-4" data-testid="recent-logs">
            <p className="text-sm text-gray-600">{t("server.logs.help")}</p>
            <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); load(); }}>
                <Select
                    id="recent-logs-level"
                    label={t("server.logs.level")}
                    value={level}
                    onChange={setLevel}
                    options={[
                        { value: "error", label: t("server.logs.level.error") },
                        { value: "warn", label: t("server.logs.level.warn") },
                        { value: "info", label: t("server.logs.level.info") },
                        { value: "debug", label: t("server.logs.level.debug") },
                    ]}
                />
                <Input size="md" id="recent-logs-q" label={t("server.logs.search")} value={q} onChange={(e) => setQ(e.target.value)} containerClassName="md:w-72" />
                <Button type="submit" size="md" variant="secondary" pending={busy}>{t("server.logs.refresh")}</Button>
                <Button type="button" size="md" variant={live ? "primary" : "secondary"} aria-pressed={live} onClick={() => setLive((v) => !v)}>
                    {live ? t("server.logs.liveOn") : t("server.logs.live")}
                </Button>
                <Button type="button" size="md" variant="secondary" onClick={download} disabled={!data || !data.entries.length}>{t("server.logs.download")}</Button>
            </form>
            {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
            {data && (
                <p className="text-xs text-gray-400">
                    {t("server.logs.meta").replace("{shown}", String(data.entries.length)).replace("{kept}", String(data.kept)).replace("{capacity}", String(data.capacity)).replace("{level}", data.logLevel)}
                </p>
            )}
            {data && !entries.length && <p className="text-sm text-gray-500">{t("server.logs.empty")}</p>}
            {!!entries.length && (
                <ol className="max-h-[28rem] overflow-auto rounded-2xl border border-gray-200 bg-gray-950 p-3 font-mono text-xs leading-relaxed text-gray-100" aria-label={t("server.logs.title")}>
                    {entries.map((e) => (
                        <li key={e.seq} className="border-b border-gray-800/60 py-1 last:border-0">
                            <UnstyledButton
                                type="button"
                                className="w-full text-left break-words focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 rounded"
                                aria-expanded={open === e.seq}
                                onClick={() => setOpen(open === e.seq ? null : e.seq)}
                            >
                                <span className="text-gray-400">{e.time ? new Date(e.time).toLocaleTimeString() : ""}</span>{" "}
                                <span className={`uppercase ${LEVEL_CLASS[e.level] || ""} bg-white/90 rounded px-1`}>{e.level}</span>{" "}
                                {e.module && <span className="text-violet-300">[{e.module}]</span>}{" "}
                                <span>{e.msg}</span>
                            </UnstyledButton>
                            {open === e.seq && (e.extra || e.requestId) && (
                                <pre className="mt-1 whitespace-pre-wrap break-all text-gray-300">{[e.requestId ? `requestId: ${e.requestId}` : "", e.extra || ""].filter(Boolean).join("\n")}</pre>
                            )}
                        </li>
                    ))}
                </ol>
            )}
        </div>
    );
}
