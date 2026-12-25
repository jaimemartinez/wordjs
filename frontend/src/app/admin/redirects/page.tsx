"use client";

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/contexts/I18nContext";
import { useModal } from "@/contexts/ModalContext";
import { useToast } from "@/contexts/ToastContext";
import { Button, Card, DataTable, EmptyState, FileButton, Input, PageHeader, Pagination, Select, StatusBadge, Tabs } from "@/components/ui";
import { formatServerTimestamp } from "@/lib/serverTimestamp";
import { redirectError, redirectsApi, type MissingPage, type Paged, type Redirect, type RedirectImportResult } from "@/lib/redirectsApi";
import RedirectForm from "./RedirectForm";
import ImportPreview from "./ImportPreview";

const PER_PAGE = 20;
type Tab = "redirects" | "missing";
type Panel =
    | { kind: "form"; editing?: Redirect; source?: string }
    | { kind: "import"; csv: string; preview: RedirectImportResult }
    | null;

export default function RedirectsPage() {
    const { t } = useI18n();
    const { confirm } = useModal();
    const { addToast } = useToast();
    const [tab, setTab] = useState<Tab>("redirects");
    const [panel, setPanel] = useState<Panel>(null);
    const [rules, setRules] = useState<Paged<Redirect> | null>(null);
    const [missing, setMissing] = useState<Paged<MissingPage> | null>(null);
    const [failed, setFailed] = useState(false);
    const [page, setPage] = useState(1);
    const [missingPage, setMissingPage] = useState(1);
    const [typed, setTyped] = useState("");
    const [search, setSearch] = useState("");
    const [origin, setOrigin] = useState("");

    // The search waits for a pause in the typing.
    useEffect(() => {
        const timer = setTimeout(() => { setSearch(typed.trim()); setPage(1); }, 300);
        return () => clearTimeout(timer);
    }, [typed]);

    const loadRules = useCallback(async () => {
        const data = await redirectsApi.list({ page, perPage: PER_PAGE, search, origin });
        // The last row of the last page is gone: the page before it.
        if (!data.items.length && page > 1) setPage(page - 1);
        else setRules(data);
    }, [page, search, origin]);
    const loadMissing = useCallback(async () => {
        const data = await redirectsApi.missing(missingPage, PER_PAGE);
        if (!data.items.length && missingPage > 1) setMissingPage(missingPage - 1);
        else setMissing(data);
    }, [missingPage]);

    /** Run a load or a change, and say so when it fails. */
    const attempt = useCallback(async (work: () => Promise<unknown>) => {
        try { await work(); return true; }
        catch (err) { addToast(redirectError(t, err), "error"); return false; }
    }, [addToast, t]);
    useEffect(() => { void attempt(loadRules).then((ok) => setFailed(!ok)); }, [attempt, loadRules]);
    useEffect(() => { void attempt(loadMissing); }, [attempt, loadMissing]);

    const reload = () => attempt(() => Promise.all([loadRules(), loadMissing()]));
    const closePanel = () => setPanel(null);

    const remove = async (r: Redirect) => {
        if (!(await confirm(t("redirects.deleteConfirm").replace("{source}", r.source), t("redirects.deleteTitle"), true))) return;
        if (await attempt(() => redirectsApi.remove(r.id))) { addToast(t("redirects.deleted"), "success"); await reload(); }
    };
    const toggle = async (r: Redirect) => {
        if (await attempt(() => redirectsApi.update(r.id, { enabled: !r.enabled }))) await reload();
    };
    const pickFile = async ([file]: File[]) => {
        if (!file) return;
        await attempt(async () => {
            const csv = await file.text();
            setPanel({ kind: "import", csv, preview: await redirectsApi.import(csv, true) });
        });
    };
    const clearMissing = async () => {
        if (!(await confirm(t("redirects.clearConfirm"), t("redirects.clear"), true))) return;
        if (await attempt(() => redirectsApi.clearMissing())) await reload();
    };

    const stateOf = (r: Redirect) => {
        if (!r.enabled) return <StatusBadge status="neutral" label={t("redirects.stateOff")} />;
        if (r.inactive) return <StatusBadge status="warning" label={t(r.inactive === "live" ? "redirects.stateLive" : "redirects.stateTarget")} />;
        return <StatusBadge status="success" label={t("redirects.stateOn")} />;
    };

    const filtered = !!(search || origin);
    const redirectsPanel = (
        <>
            <div className="flex flex-col lg:flex-row lg:items-end gap-4 mb-6">
                <div className="flex-1 min-w-0">
                    <Input type="search" size="md" label={t("redirects.search")} icon="fa-magnifying-glass" value={typed} onChange={(e) => setTyped(e.target.value)} />
                </div>
                <div className="lg:w-56">
                    <Select label={t("redirects.origin")} value={origin} onChange={(v) => { setOrigin(v); setPage(1); }} options={[
                        { value: "", label: t("redirects.originAll") },
                        { value: "manual", label: t("redirects.origin.manual") },
                        { value: "auto", label: t("redirects.origin.auto") },
                        { value: "import", label: t("redirects.origin.import") },
                    ]} />
                </div>
                <div className="flex flex-wrap gap-3">
                    <FileButton variant="secondary" icon="fa-file-import" accept=".csv,text/csv" onFiles={pickFile}>{t("redirects.import")}</FileButton>
                    <Button variant="secondary" icon="fa-download" onClick={() => { window.location.href = redirectsApi.exportUrl; }}>{t("redirects.export")}</Button>
                </div>
            </div>
            <Card variant="default" padding="none">
                {!rules ? (
                    failed
                        ? <EmptyState icon="fa-triangle-exclamation" title={t("redirects.loadFailed")} action={<Button icon="fa-rotate" onClick={() => { void reload().then((ok) => setFailed(!ok)); }}>{t("common.refresh")}</Button>} />
                        : <p className="p-10 text-center text-sm text-gray-500" role="status">{t("common.loading")}</p>
                ) : rules.items.length === 0 ? (
                    <EmptyState icon="fa-signs-post" title={t(filtered ? "redirects.noMatches" : "redirects.emptyTitle")} description={filtered ? undefined : t("redirects.emptyDescription")} />
                ) : (
                    <DataTable
                        caption={t("redirects.title")}
                        rows={rules.items}
                        rowKey={(r) => r.id}
                        rowLabel={(r) => r.source}
                        stackBelow="lg"
                        actionsLabel={t("common.actions")}
                        moreActionsLabel={t("common.actions")}
                        columns={[
                            { key: "source", header: t("redirects.source"), primary: true, cell: (r) => <span className="font-semibold text-gray-800 break-all">{r.source}{r.match === "prefix" && "/*"}</span> },
                            { key: "target", header: t("redirects.target"), cell: (r) => <span className="break-all">{r.target ?? "—"}</span> },
                            { key: "type", header: t("redirects.type"), cell: (r) => t(r.status === 302 ? "redirects.temporaryShort" : "redirects.permanentShort") },
                            { key: "origin", header: t("redirects.origin"), showFrom: "xl", cell: (r) => t(`redirects.origin.${r.origin}`) },
                            { key: "state", header: t("redirects.state"), cell: stateOf },
                        ]}
                        actions={(r) => [
                            { key: "edit", label: t("common.edit"), icon: "fa-pen", onClick: () => { setPanel({ kind: "form", editing: r }); } },
                            { key: "toggle", label: t(r.enabled ? "redirects.turnOff" : "redirects.turnOn"), icon: "fa-power-off", onClick: () => { void toggle(r); }, menu: true },
                            { key: "delete", label: t("common.delete"), icon: "fa-trash", tone: "danger", onClick: () => { void remove(r); } },
                        ]}
                    />
                )}
            </Card>
            {rules && rules.total > PER_PAGE && <Pagination className="mt-6" page={page} totalPages={Math.ceil(rules.total / PER_PAGE)} onChange={setPage} />}
        </>
    );

    const missingPanel = (
        <>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
                <p className="text-sm text-gray-600 max-w-2xl">{t("redirects.missingHelp")}</p>
                {!!missing?.items.length && <Button variant="secondary" icon="fa-broom" onClick={clearMissing}>{t("redirects.clear")}</Button>}
            </div>
            <Card variant="default" padding="none">
                {!missing ? (
                    <p className="p-10 text-center text-sm text-gray-500" role="status">{t("common.loading")}</p>
                ) : missing.items.length === 0 ? (
                    <EmptyState icon="fa-circle-check" title={t("redirects.missingEmptyTitle")} description={t("redirects.missingEmptyDescription")} />
                ) : (
                    <DataTable
                        caption={t("redirects.tabMissing")}
                        rows={missing.items}
                        rowKey={(m) => m.id}
                        rowLabel={(m) => m.path}
                        actionsLabel={t("common.actions")}
                        moreActionsLabel={t("common.actions")}
                        columns={[
                            { key: "path", header: t("redirects.address"), primary: true, cell: (m) => <span className="font-semibold text-gray-800 break-all">{m.path}</span> },
                            { key: "hits", header: t("redirects.hits"), cell: (m) => m.hits },
                            { key: "last", header: t("redirects.lastSeen"), cell: (m) => formatServerTimestamp(m.lastSeen) },
                        ]}
                        actions={(m) => [
                            { key: "create", label: t("redirects.createFromMissing"), icon: "fa-signs-post", tone: "primary", onClick: () => { setTab("redirects"); setPanel({ kind: "form", source: m.path }); } },
                            { key: "forget", label: t("redirects.forget"), icon: "fa-xmark", onClick: () => { void attempt(() => redirectsApi.forgetMissing(m.id)).then((ok) => { if (ok) void reload(); }); } },
                        ]}
                    />
                )}
            </Card>
            {missing && missing.total > PER_PAGE && <Pagination className="mt-6" page={missingPage} totalPages={Math.ceil(missing.total / PER_PAGE)} onChange={setMissingPage} />}
        </>
    );

    return (
        <div className="px-4 py-6 sm:p-8 md:p-12 h-full overflow-auto bg-gray-50/50 min-h-full">
            <PageHeader title={t("redirects.title")} subtitle={t("redirects.subtitle")} icon="fa-signs-post" actions={
                <Button icon="fa-plus" onClick={() => { setTab("redirects"); setPanel({ kind: "form" }); }}>{t("redirects.add")}</Button>
            } />
            <Tabs<Tab>
                aria-label={t("redirects.title")}
                value={tab}
                onChange={(next) => { setTab(next); closePanel(); }}
                tabs={[
                    { value: "redirects", label: t("redirects.title"), icon: "fa-signs-post" },
                    { value: "missing", label: t("redirects.tabMissing"), icon: "fa-link-slash", badge: missing?.total || undefined },
                ]}
            >
                <div className="pt-6">
                    {panel?.kind === "form" && (
                        <RedirectForm key={panel.editing?.id ?? panel.source ?? "new"} editing={panel.editing} source={panel.source}
                            onSaved={() => { closePanel(); void reload(); }} onCancel={closePanel} />
                    )}
                    {panel?.kind === "import" && (
                        <ImportPreview csv={panel.csv} preview={panel.preview} onDone={() => { closePanel(); void reload(); }} onCancel={closePanel} />
                    )}
                    {tab === "redirects" ? redirectsPanel : missingPanel}
                </div>
            </Tabs>
        </div>
    );
}
