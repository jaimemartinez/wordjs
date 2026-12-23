"use client";

import { useEffect, useState } from "react";
import { apiGet, apiPost, apiPut } from "@/lib/api";
import { useI18n } from "@/contexts/I18nContext";
import { Button, Checkbox, Input } from "@/components/ui";

/**
 * Settings → Performance: the Redis server the object cache and the cluster bus use (QA M2-09). It used to
 * be settable only in wordjs-config.json or REDIS_* variables, while the cache switch said «Redis is active»
 * with no server at all. This panel shows the REAL state of the connection, tries a server before saving,
 * and saves it (password, audited); the backend then restarts itself to connect (backend
 * routes/redis-settings.ts). It sits inside the settings page's form, so it has buttons, not a form.
 */

interface RedisState {
    enabled: boolean;
    host: string;
    port: number;
    db: number;
    passwordSet: boolean;
    fromEnvironment: boolean;
    inForce: { configured: boolean; connected: boolean; host: string | null; port: number | null };
    restart: unknown;
}

type Message = { kind: "error" | "ok" | "info"; text: string } | null;

export default function RedisServerPanel({ cacheOn }: { cacheOn: boolean }) {
    const { t } = useI18n();
    const [data, setData] = useState<RedisState | null>(null);
    const [hidden, setHidden] = useState(false);
    const [enabled, setEnabled] = useState(false);
    const [host, setHost] = useState("127.0.0.1");
    const [port, setPort] = useState("6379");
    const [db, setDb] = useState("0");
    const [password, setPassword] = useState("");
    const [removePassword, setRemovePassword] = useState(false);
    const [currentPassword, setCurrentPassword] = useState("");
    const [busy, setBusy] = useState<"" | "test" | "save">("");
    const [message, setMessage] = useState<Message>(null);

    useEffect(() => {
        apiGet<RedisState>("/system/redis")
            .then((d) => {
                setData(d);
                setEnabled(d.enabled);
                setHost(d.host);
                setPort(String(d.port));
                setDb(String(d.db));
            })
            // Not an administrator of the main site: the switch above still works; this panel is not theirs.
            .catch(() => setHidden(true));
    }, []);

    if (hidden || !data) return null;

    const target = () => ({
        host: host.trim(),
        port: Number(port) || 6379,
        db: Number(db) || 0,
        ...(removePassword ? { password: "" } : password ? { password } : {}),
    });

    const test = async () => {
        setMessage(null);
        setBusy("test");
        try {
            // The saved password is reused only for the saved server; for another one the backend asks for
            // the administrator's own password first (rest_sudo_required) — the field below the buttons.
            const r = await apiPost<{ ok: boolean; reason?: string }>("/system/redis/test", { ...target(), ...(currentPassword ? { currentPassword } : {}) });
            setMessage(r.ok
                ? { kind: "ok", text: t("settings.redisServer.testOk") }
                : { kind: "error", text: t(`settings.redisServer.reason.${r.reason || "failed"}`) });
        } catch (e: any) {
            if (e?.code === "rest_sudo_required") {
                setMessage({ kind: "info", text: t("settings.redisServer.testNeedsPassword") });
                document.getElementById("redis-current-password")?.focus();
                return;
            }
            setMessage({ kind: "error", text: e?.message || t("settings.redisServer.reason.failed") });
        } finally {
            setBusy("");
        }
    };

    const save = async () => {
        setMessage(null);
        setBusy("save");
        try {
            const r = await apiPut<RedisState & { restart: string | null }>("/system/redis", { enabled, ...target(), currentPassword });
            setCurrentPassword("");
            setPassword("");
            setRemovePassword(false);
            if (r.restart === null) { setData(r); setMessage({ kind: "info", text: t("settings.redisServer.unchanged") }); return; }
            if (r.restart === "manual") { setData(r); setMessage({ kind: "ok", text: t("server.savedManual") }); return; }
            setMessage({ kind: "ok", text: t("server.restarting") });
            await new Promise((res) => setTimeout(res, 3000));
            for (let i = 0; i < 120; i++) {
                try { await apiGet("/system/redis"); break; } catch { await new Promise((res) => setTimeout(res, 1000)); }
            }
            window.location.reload();
        } catch (e: any) {
            setMessage({ kind: "error", text: e?.message || t("server.saveFailed") });
        } finally {
            setBusy("");
        }
    };

    const where = data.inForce.host ? `${data.inForce.host}:${data.inForce.port}` : "";
    const status = data.inForce.connected
        ? { tone: "bg-emerald-50 border-emerald-100 text-emerald-800", icon: "fa-circle-check text-emerald-500", text: t("settings.redisServer.connected").replace("{where}", where) }
        : data.inForce.configured
            ? { tone: "bg-amber-50 border-amber-100 text-amber-800", icon: "fa-triangle-exclamation text-amber-500", text: t("settings.redisServer.down").replace("{where}", where) }
            : { tone: "bg-gray-50 border-gray-200 text-gray-700", icon: "fa-circle-info text-gray-400", text: t(cacheOn ? "settings.redisServer.noneCacheOn" : "settings.redisServer.none") };


    return (
        <div className="space-y-5" data-testid="redis-server">
            <div role="status" className={`p-4 rounded-xl border flex items-start gap-3 ${status.tone}`}>
                <i className={`fa-solid ${status.icon} mt-0.5`} aria-hidden="true"></i>
                <p className="text-xs leading-relaxed">{status.text}</p>
            </div>
            {data.fromEnvironment && <p className="text-xs text-amber-700">{t("settings.redisServer.env")}</p>}

            <Checkbox label={t("settings.redisServer.use")} help={t("settings.redisServer.useHelp")} checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Input id="redis-host" size="md" containerClassName="sm:col-span-2" className="font-mono" label={t("settings.redisServer.host")}
                    value={host} disabled={!enabled} onChange={(e) => setHost(e.target.value)} placeholder="127.0.0.1" />
                <Input id="redis-port" size="md" type="number" min={1} max={65535} inputMode="numeric" label={t("settings.redisServer.port")}
                    value={port} disabled={!enabled} onChange={(e) => setPort(e.target.value)} />
                <Input id="redis-db" size="md" type="number" min={0} max={255} inputMode="numeric" label={t("settings.redisServer.db")}
                    value={db} disabled={!enabled} onChange={(e) => setDb(e.target.value)} />
                <div className="sm:col-span-2">
                    <Input
                        id="redis-password"
                        size="md"
                        type="password"
                        autoComplete="new-password"
                        label={t("settings.redisServer.password")}
                        value={password}
                        disabled={!enabled || removePassword}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={data.passwordSet ? t("settings.redisServer.passwordKept") : t("settings.redisServer.passwordNone")}
                    />
                    {data.passwordSet && (
                        <Checkbox containerClassName="mt-2" label={t("settings.redisServer.removePassword")} checked={removePassword} disabled={!enabled} onChange={(e) => setRemovePassword(e.target.checked)} />
                    )}
                </div>
            </div>

            <div className="flex flex-wrap items-end gap-4">
                <Button variant="secondary" size="md" onClick={test} disabled={!enabled || !!busy || !host.trim()} pending={busy === "test"}>
                    {t("settings.redisServer.test")}
                </Button>
                <Input id="redis-current-password" size="md" type="password" autoComplete="current-password" containerClassName="flex-1 min-w-[12rem] max-w-xs"
                    label={t("network.currentPassword")} value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
                <Button size="md" onClick={save} disabled={!!busy || !currentPassword} pending={busy === "save"}>
                    {t("settings.redisServer.save")}
                </Button>
            </div>
            {message && (
                <p role={message.kind === "error" ? "alert" : "status"} className={`text-sm ${message.kind === "error" ? "text-red-600" : message.kind === "ok" ? "text-emerald-700" : "text-gray-600"}`}>{message.text}</p>
            )}
            <p className="text-xs text-gray-400">{t("settings.redisServer.restartNote")}</p>
        </div>
    );
}
