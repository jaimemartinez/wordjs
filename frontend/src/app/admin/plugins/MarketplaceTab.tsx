"use client";

/**
 * Marketplace tab for /admin/plugins — browse the plugin catalog and install with one click.
 * Installs go through POST /api/v1/marketplace/install, which downloads the zip server-side,
 * sha256-verifies it and runs the exact same security pipeline as a manual upload. After a
 * successful install the plugin appears in the "Instalados" tab (inactive, permissions
 * default-deny) where the admin activates it and grants its capabilities.
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import DialogLayer from "@/components/DialogLayer";
import { marketplaceApi, MarketplaceEntry, MarketplaceSourceStatus, marketplaceSourceKey, marketplaceSourceKeysPayload, normMarketplaceSource } from "@/lib/api";
import { permMeta } from "@/lib/permissionMeta";
import { useToast } from "@/contexts/ToastContext";
import { useI18n, useOptionalI18n } from "@/contexts/I18nContext";
import { t as translate } from "@/lib/i18n";
import { FaSyncAlt, FaDownload, FaCheck, FaThLarge, FaStore, FaCog, FaShieldAlt, FaCodeBranch, FaQuestionCircle } from "react-icons/fa";
import type { IconType } from "react-icons";
import { Button, Checkbox, EmptyState, IconButton, Input, SegmentedControl } from "@/components/ui";
import ExistingDataDialog, { existingDataFrom, type ExistingDataChoice, type ExistingDataPrompt } from "./ExistingDataDialog";

const permToken = (p: { scope: string; access?: string }) =>
    p.scope === 'network' ? 'network' : `${p.scope}:${p.access || 'read'}`;

/**
 * One source's catalog status in the sources editor: plugin count + signature (Signed (verified) / Unsigned)
 * for a loaded source, or the error a refused one (unreachable, missing or invalid signature) answered.
 */
export function SourceStatusBadges({ status, t }: { status: MarketplaceSourceStatus | undefined; t: (key: string) => string }) {
    if (!status) return null;
    if (!status.ok) return <span title={status.error} className="text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-rose-50 text-rose-600 border border-rose-100 shrink-0">error</span>;
    return (
        <>
            {status.signature && (status.signature === "verified"
                ? <span data-signature="verified" className="text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-600 border border-emerald-100 shrink-0 inline-flex items-center gap-1"><FaShieldAlt aria-hidden /> {t("plugins.marketplace.signatureVerified")}</span>
                : <span data-signature="unsigned" className="text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 border border-slate-200 shrink-0">{t("plugins.marketplace.signatureUnsigned")}</span>)}
            <span className="text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-600 border border-emerald-100 shrink-0">{status.count ?? 0}</span>
        </>
    );
}

/** `{name}` placeholders → values (inserted as text; React escapes them when rendered). */
const fill = (template: string, values: Record<string, string | number>) =>
    template.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m));

/**
 * Catalog categories are published as data (backend/scripts/build-marketplace.js writes them in Spanish,
 * and catalogs already released keep those values), so the tab translates the ones it knows and shows any
 * other category as the catalog wrote it. The raw value stays the filter key.
 */
const CATEGORY_KEYS: Record<string, string> = {
    formularios: "forms", forms: "forms", marketing: "marketing", eventos: "events", events: "events",
    legal: "legal", social: "social", contenido: "content", content: "content", seo: "seo",
    medios: "media", media: "media", comercio: "commerce", commerce: "commerce", email: "email",
    correo: "email", general: "general",
};
export function categoryLabel(category: string, t: (key: string) => string): string {
    const key = CATEGORY_KEYS[category.trim().toLowerCase()];
    return key ? t(`plugins.marketplace.category.${key}`) : category;
}

function fmtKB(bytes: number) {
    return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * What the WordJS maintainers claim about this listing, resolved to the pill that leads the badge row.
 *
 * A MISSING `review` is not an unknown to be hidden: the catalog is fetched at RUNTIME and this install
 * may be reading an index built before reviews existed, so absence resolves to "unreviewed" — the same
 * copy an explicitly unreviewed entry gets. Never let "we don't know" render as "we vouched for it".
 *
 * `official` says whether the entry came from the catalog the review programme actually covers. An
 * administrator may point WordJS at any number of catalogs, and `review` travels INSIDE whichever index
 * answered — so a private or compromised source could otherwise hand this screen an affirmative badge,
 * with a reviewer's name and a date, backed by no ledger anywhere. The backend already rewrites those
 * entries to `unreviewed` (routes/marketplace.ts, isOfficialSource); this is the second lock, and it is
 * deliberately fail-closed: a missing flag reads as not-official, so a badge requires BOTH the backend
 * to have stamped the entry official AND the entry to carry the claim.
 *
 * The reviewed pill does NOT say "sandboxed". REVIEW.md §1 is emphatic that the sandbox "applies to
 * every plugin in the catalog regardless of badge" — putting the word only on the reviewed pill makes
 * the differentiator read as "the others are not sandboxed", which is the exact misreading §1 exists to
 * prevent, on the label that sells the install. The sandbox is stated in the tooltip of every pill.
 *
 * Split out (and exported) because the tab itself is a fetch-on-mount client tree: this is the piece a
 * unit test can drive with one entry per status.
 */
const englishOnly = (key: string) => translate(key, "en");

export function reviewPill(review: MarketplaceEntry["review"], official?: boolean, t: (key: string) => string = englishOnly): { label: string; title: string; tone: string; Icon: IconType } {
    const sandbox = t("plugins.marketplace.review.sandboxNote");
    switch (official ? review?.status : undefined) {
        case "reviewed": {
            const by = [review?.reviewer, review?.date].filter(Boolean).join(" · ");
            return {
                label: t("plugins.marketplace.review.reviewed"),
                title: fill(t("plugins.marketplace.review.reviewedTitle"), {
                    by: by ? fill(t("plugins.marketplace.review.reviewedBy"), { by }) : t("plugins.marketplace.review.reviewedByMaintainers"),
                    sandbox,
                }),
                tone: "bg-emerald-50 border-emerald-100/50 text-emerald-600",
                Icon: FaShieldAlt,
            };
        }
        case "first-party":
            return {
                label: t("plugins.marketplace.review.firstParty"),
                title: review?.notes || t("plugins.marketplace.review.firstPartyTitle"),
                tone: "bg-slate-50 border-slate-200/40 text-slate-500",
                Icon: FaCodeBranch,
            };
        default:
            return {
                label: t("plugins.marketplace.review.unreviewed"),
                title: fill(t(official === false
                    // Not the official catalog: whatever this index claimed about itself is not a claim
                    // the WordJS maintainers ever made, so say that instead of the generic copy.
                    ? "plugins.marketplace.review.unofficialTitle"
                    : "plugins.marketplace.review.unreviewedTitle"), { sandbox }),
                // Muted + dashed: reads as an absent certification rather than a granted one.
                tone: "bg-white/40 border-slate-200 border-dashed text-slate-400",
                Icon: FaQuestionCircle,
            };
    }
}

/**
 * The review pill itself — same shape/typography as the block and permission pills next to it. Speaks the
 * admin's language inside the admin; rendered on its own (no I18nProvider) it falls back to English.
 */
export function ReviewPill({ review, official }: { review: MarketplaceEntry["review"]; official?: boolean }) {
    const i18n = useOptionalI18n();
    const { label, title, tone, Icon } = reviewPill(review, official, i18n?.t);
    return (
        <span title={title} className={`inline-flex items-center gap-1 text-[8px] font-extrabold uppercase tracking-widest px-2.5 py-1 rounded-full border shadow-sm ${tone}`}>
            <Icon className="text-[7px]" /> {label}
        </span>
    );
}

/**
 * `initialSearch` is how the Instalados tab hands over a slug: the "Reinstalar desde el Marketplace"
 * action on an orphaned (broken) entry switches tabs and names the plugin, so the catalog opens
 * already filtered to it instead of asking the admin to find a name they just read. It seeds the
 * search box only — the admin can clear or change it like any other search.
 */
/**
 * The note under the permissions of the install confirmation, as an i18n key. It said "Nada se otorga
 * automáticamente: tras activar el plugin, apruebas cada permiso en su panel" — but confirming the
 * activation dialog of a plugin with no grant on record grants every permission it lists (backend
 * routes/plugins.ts POST /:slug/activate). An update keeps the grants on record, and what this version
 * adds stays off until it is granted in Permissions.
 */
/**
 * Whether the card must withhold its install / update action because this version needs a newer WordJS
 * (backend `compatible: false`). An installed plugin with nothing newer to take keeps its "Installed" badge.
 */
export function needsNewerCore(entry: Pick<MarketplaceEntry, "compatible" | "installed" | "updateAvailable">): boolean {
    return entry.compatible === false && (!entry.installed || !!entry.updateAvailable);
}

export function installGrantNoteKey(entry: Pick<MarketplaceEntry, "installed" | "updateAvailable">): string {
    return entry.installed && entry.updateAvailable ? "plugins.marketplace.grantNote.update" : "plugins.marketplace.grantNote.install";
}

/**
 * The body of POST /marketplace/adopt for what the dialog shows: the ticked permissions are the grants
 * (nothing from the previous install is carried over), and a source change sends the keep-data choice and
 * its confirmation — confirming the dialog IS the confirmation, the dialog having named both sources.
 */
export function adoptRequest(entry: Pick<MarketplaceEntry, "applyMode">, ticked: Record<string, boolean>, keepData: boolean):
    { mode: "adopt" | "reinstall"; grants: string[]; keepData?: boolean; confirmSourceChange?: boolean } {
    const grants = Object.keys(ticked).filter((k) => ticked[k]);
    return entry.applyMode === "reinstall"
        ? { mode: "reinstall", grants, keepData, confirmSourceChange: true }
        : { mode: "adopt", grants };
}

/**
 * The adopt / reinstall dialog's content: the copy installed by upload or from another source takes the
 * catalog version in one step. A source change names both sources and asks whether to keep the data
 * (with a warning when the plugin asks for a high-risk permission); in both modes the permissions are
 * approved again here. Exported so a test can render it without the fetch-on-mount tab around it.
 */
export function AdoptDialogContent({ entry, ticked, keepData, onTick, onKeepData, onCancel, onConfirm, t }: {
    entry: MarketplaceEntry;
    ticked: Record<string, boolean>;
    keepData: boolean;
    onTick: (token: string, on: boolean) => void;
    onKeepData: (on: boolean) => void;
    onCancel: () => void;
    onConfirm: () => void;
    t: (key: string) => string;
}) {
    const reinstall = entry.applyMode === "reinstall";
    const perms = entry.permissions || [];
    // The tokens that make the kept data worth a warning, named in it: a fixed "keys, messages,
    // credentials" read wrong for a polls plugin whose only broad permission is browser:script (QA S4-R2-04).
    const sensitiveTokens = perms.map(permToken).filter((tok) => permMeta(tok, t).risk === "high");
    const sensitive = sensitiveTokens.length > 0;
    return (
        <div role="dialog" aria-modal="true" aria-labelledby="mkt-adopt-title" className="bg-white/95 backdrop-blur-lg rounded-[32px] shadow-[0_32px_64px_-16px_rgba(0,0,0,0.12)] border border-slate-200/50 w-full max-w-md p-8 max-h-[90vh] overflow-y-auto animate-in fade-in zoom-in-95 duration-200" onClick={(ev) => ev.stopPropagation()}>
            <h3 id="mkt-adopt-title" className="font-extrabold text-lg text-slate-900 mb-1">{fill(t(reinstall ? "plugins.marketplace.confirmReinstall" : "plugins.marketplace.confirmAdopt"), { name: entry.name })}</h3>
            <p className="text-xs font-medium text-slate-500 mb-4 leading-relaxed">
                {fill(t("plugins.marketplace.confirmMeta"), { version: entry.version, size: fmtKB(entry.size) })}
            </p>
            {entry.installedVersion && (
                <p className="text-xs font-semibold text-slate-600 mb-4" data-installed-vs-catalog="">
                    {fill(t("plugins.marketplace.installedVsCatalog"), { installed: entry.installedVersion, version: entry.version })}
                </p>
            )}
            {reinstall && (
                <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[11px] text-amber-900" data-source-change="">
                    <div className="font-black uppercase tracking-widest text-[10px] mb-2">{t("plugins.marketplace.sourceChange")}</div>
                    <div className="flex gap-2"><span className="w-10 shrink-0 font-semibold">{t("plugins.marketplace.sourceFrom")}</span><span className="font-mono break-all">{entry.installedFrom || t("plugins.marketplace.sourceUpload")}</span></div>
                    <div className="flex gap-2 mt-1"><span className="w-10 shrink-0 font-semibold">{t("plugins.marketplace.sourceTo")}</span><span className="font-mono break-all">{entry.source || ""}</span></div>
                </div>
            )}
            <p className="text-[11px] text-slate-600 mb-4 bg-blue-50/50 border border-blue-100/50 rounded-xl p-3 leading-relaxed">
                {t(reinstall ? "plugins.marketplace.reinstallNote" : "plugins.marketplace.adoptNote")}
            </p>
            <div className="text-[11px] font-black uppercase tracking-widest text-slate-400 mb-3">{t("plugins.marketplace.approvePermissions")}</div>
            {perms.length === 0 ? (
                <p className="text-xs text-slate-500 mb-4">{t("plugins.marketplace.noPermissions")}</p>
            ) : (
                <div className="space-y-2 mb-4">
                    {perms.map((p) => {
                        const token = permToken(p);
                        const meta = permMeta(token, t);
                        return (
                            <Checkbox
                                key={token}
                                name={`grant-${token}`}
                                checked={!!ticked[token]}
                                onChange={(ev) => onTick(token, ev.target.checked)}
                                label={<><span className="font-mono text-[11px] font-semibold">{token}</span> <span className="text-slate-500 text-[11px]">· {meta.label}</span></>}
                                containerClassName="bg-slate-50 border border-slate-100 rounded-xl p-2.5"
                            />
                        );
                    })}
                </div>
            )}
            {reinstall && (
                <div className="mb-4">
                    <Checkbox
                        name="keep-data"
                        checked={keepData}
                        onChange={(ev) => onKeepData(ev.target.checked)}
                        label={t("plugins.marketplace.keepData")}
                        help={t("plugins.marketplace.keepDataHelp")}
                    />
                    {keepData && sensitive && (
                        <p className="mt-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-100 rounded-xl p-3 leading-relaxed" role="note" data-keep-data-warning="">{fill(t("plugins.marketplace.keepDataSensitive"), { permissions: sensitiveTokens.join(", ") })}</p>
                    )}
                </div>
            )}
            <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-100">
                <Button variant="ghost" size="md" onClick={onCancel}>{t("plugins.marketplace.cancel")}</Button>
                <Button variant={reinstall ? "danger" : "primary"} icon={reinstall ? "fa-right-left" : "fa-download"} onClick={onConfirm}>
                    {reinstall ? t("plugins.marketplace.reinstall") : fill(t("plugins.marketplace.updateTo"), { version: entry.version })}
                </Button>
            </div>
        </div>
    );
}

export default function MarketplaceTab({ onInstalled, initialSearch = "" }: { onInstalled: () => void; initialSearch?: string }) {
    const { addToast } = useToast();
    const { t } = useI18n();
    const [entries, setEntries] = useState<MarketplaceEntry[]>([]);
    const [source, setSource] = useState<string>("");
    const [isLocal, setIsLocal] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string>("");
    const [search, setSearch] = useState(initialSearch);
    const [category, setCategory] = useState<string>("all");
    const [installing, setInstalling] = useState<Record<string, boolean>>({});
    // Where a background install is (download, install), for the button (QA 150).
    const [installStep, setInstallStep] = useState<Record<string, string>>({});
    const [confirmEntry, setConfirmEntry] = useState<MarketplaceEntry | null>(null);
    // Adopt / reinstall dialog: the permissions are approved again (one box per token, ticked by default)
    // and, on a source change, keeping the plugin's data is the administrator's explicit choice.
    const [adoptEntry, setAdoptEntry] = useState<MarketplaceEntry | null>(null);
    // A fresh install found data a previous uninstall kept: the admin chooses to keep or discard it.
    const [existingDataPrompt, setExistingDataPrompt] = useState<(ExistingDataPrompt & { entry: MarketplaceEntry }) | null>(null);
    const [existingDataPending, setExistingDataPending] = useState<ExistingDataChoice | null>(null);
    const [adoptGrants, setAdoptGrants] = useState<Record<string, boolean>>({});
    const [keepData, setKeepData] = useState(true);
    // Configurable catalog sources (managed from the UI — no hard-coded URL).
    const [sourcesStatus, setSourcesStatus] = useState<MarketplaceSourceStatus[]>([]);
    const [showSources, setShowSources] = useState(false);
    const [srcList, setSrcList] = useState<string[]>([]);
    // Optional Ed25519 public key pinned per source (by the URL as listed); '' = none.
    const [srcKeys, setSrcKeys] = useState<Record<string, string>>({});
    const [effectiveSrc, setEffectiveSrc] = useState<string[] | null>(null);
    const [defaultSrc, setDefaultSrc] = useState("");
    const [newSrc, setNewSrc] = useState("");
    const [savingSrc, setSavingSrc] = useState(false);

    const load = async (refresh = false) => {
        setLoading(true);
        setError("");
        try {
            const data = await marketplaceApi.catalog(refresh);
            setEntries(data.plugins || []);
            setSource(data.source);
            setIsLocal(data.isLocal);
            setSourcesStatus(data.sources || []);
        } catch (e: any) {
            setError(e?.message || t("plugins.marketplace.loadFailed"));
        } finally {
            setLoading(false);
        }
    };

    // Open the sources editor, pre-filled with the configured list. Only when nothing was ever
    // configured (usingDefault) does the official default show as a row — an explicitly saved
    // empty list stays empty (remote marketplace disabled).
    const openSources = async () => {
        setShowSources(true);
        try {
            const s = await marketplaceApi.getSources();
            setDefaultSrc(s.default);
            // With nothing saved, the catalog may really come from elsewhere (the legacy single source, a git
            // checkout's own build): say so instead of letting the DEFAULT row read as the one in use.
            const eff = s.usingDefault && Array.isArray(s.effective) && !(s.effective.length === 1 && s.effective[0] === s.default)
                ? s.effective : null;
            setEffectiveSrc(eff);
            const list = s.usingDefault ? [s.default] : s.configured;
            setSrcList(list);
            setSrcKeys(Object.fromEntries(list.map((u) => [u, marketplaceSourceKey(s.keys, u)])));
        } catch (e: any) {
            addToast(e?.message || t("plugins.marketplace.sourcesLoadFailed"), "error");
        }
    };

    const addSource = () => {
        const v = newSrc.trim().replace(/\/+$/, "");
        if (!v) return;
        if (!/^https:\/\//i.test(v) && !/^http:\/\/localhost/i.test(v)) {
            addToast(t("plugins.marketplace.sourceMustBeHttps"), "error");
            return;
        }
        setNewSrc("");
        if (!srcList.includes(v)) setSrcList((l) => [...l, v]);
    };
    const removeSource = (u: string) => setSrcList((l) => l.filter((x) => x !== u));

    const saveSources = async (list = srcList) => {
        setSavingSrc(true);
        try {
            const res = await marketplaceApi.setSources(list, marketplaceSourceKeysPayload(list, srcKeys));
            setSrcList(res.configured);
            setSrcKeys(Object.fromEntries(res.configured.map((u) => [u, marketplaceSourceKey(res.keys, u)])));
            addToast(t(list.length ? "plugins.marketplace.sourcesSaved" : "plugins.marketplace.sourcesSavedEmpty"), "success");
            setShowSources(false);
            await load(true);
        } catch (e: any) {
            addToast(e?.message || t("plugins.marketplace.sourcesSaveFailed"), "error");
        } finally {
            setSavingSrc(false);
        }
    };

    // "Restablecer al default": forget the configured list entirely → official catalog again.
    const resetSources = async () => {
        setSavingSrc(true);
        try {
            const res = await marketplaceApi.resetSources();
            setSrcList([res.default]);
            addToast(t("plugins.marketplace.sourcesReset"), "success");
            setShowSources(false);
            await load(true);
        } catch (e: any) {
            addToast(e?.message || t("plugins.marketplace.sourcesResetFailed"), "error");
        } finally {
            setSavingSrc(false);
        }
    };

    useEffect(() => { load(); }, []);

    const categories = useMemo(() => {
        const set = new Set(entries.map((e) => e.category || "General"));
        return ["all", ...Array.from(set).sort()];
    }, [entries]);

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        return entries.filter((e) => {
            if (category !== "all" && (e.category || "General") !== category) return false;
            if (!q) return true;
            return `${e.name} ${e.id} ${e.description}`.toLowerCase().includes(q);
        });
    }, [entries, search, category]);

    const doInstall = async (entry: MarketplaceEntry, existingData?: ExistingDataChoice) => {
        setConfirmEntry(null);
        setInstalling((m) => ({ ...m, [entry.id]: true }));
        const isUpdate = !!(entry.installed && entry.updateAvailable);
        const onStep = (step: string) => setInstallStep((m) => (m[entry.id] === step ? m : { ...m, [entry.id]: step }));
        try {
            if (isUpdate) {
                const res = await marketplaceApi.update(entry.id, onStep);
                const newPerms = res.newPermissions || [];
                addToast(
                    fill(t(newPerms.length ? "plugins.marketplace.updatedNewPerms" : "plugins.marketplace.updated"), { name: entry.name, version: entry.version, count: newPerms.length }),
                    "success"
                );
                setEntries((list) => list.map((e) => (e.id === entry.id ? { ...e, installedVersion: entry.version, updateAvailable: false, updatable: false } : e)));
            } else {
                await marketplaceApi.install(entry.id, existingData, onStep);
                addToast(fill(t("plugins.marketplace.installed"), { name: entry.name }), "success");
                setEntries((list) => list.map((e) => (e.id === entry.id ? { ...e, installed: true, installedVersion: e.version, updateAvailable: false } : e)));
            }
            onInstalled();
        } catch (e: any) {
            const leftovers = !isUpdate && !existingData ? existingDataFrom(e) : null;
            if (leftovers) setExistingDataPrompt({ ...leftovers, entry });
            else addToast(e?.message || t(isUpdate ? "plugins.marketplace.updateFailed" : "plugins.marketplace.installFailed"), "error");
        } finally {
            setInstalling((m) => ({ ...m, [entry.id]: false }));
            setInstallStep((m) => { const { [entry.id]: _done, ...rest } = m; void _done; return rest; });
        }
    };

    const chooseExistingData = async (choice: ExistingDataChoice) => {
        if (!existingDataPrompt) return;
        setExistingDataPending(choice);
        try { await doInstall(existingDataPrompt.entry, choice); } finally {
            setExistingDataPending(null);
            setExistingDataPrompt(null);
        }
    };

    const openAdopt = (entry: MarketplaceEntry) => {
        setAdoptGrants(Object.fromEntries((entry.permissions || []).map((p) => [permToken(p), true])));
        setKeepData(true);
        setAdoptEntry(entry);
    };

    const doAdopt = async (entry: MarketplaceEntry) => {
        const body = adoptRequest(entry, adoptGrants, keepData);
        const mode = body.mode;
        setAdoptEntry(null);
        setInstalling((m) => ({ ...m, [entry.id]: true }));
        try {
            await marketplaceApi.adopt(entry.id, body);
            addToast(fill(t(mode === "reinstall" ? "plugins.marketplace.reinstalled" : "plugins.marketplace.adopted"), { name: entry.name, version: entry.version, count: body.grants.length }), "success");
            setEntries((list) => list.map((e) => (e.id === entry.id
                ? { ...e, installedVersion: entry.version, updateAvailable: false, updatable: false, applyMode: null, installedFrom: entry.source || null }
                : e)));
            onInstalled();
        } catch (e: any) {
            addToast(e?.message || t(mode === "reinstall" ? "plugins.marketplace.reinstallFailed" : "plugins.marketplace.updateFailed"), "error");
        } finally {
            setInstalling((m) => ({ ...m, [entry.id]: false }));
        }
    };

    if (loading) {
        return (
            <div className="text-center py-20">
                <div className="inline-block w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mb-4"></div>
                <p className="text-gray-500 text-sm">{t("plugins.marketplace.loading")}</p>
            </div>
        );
    }

    if (error) {
        return (
            <div className="max-w-xl mx-auto text-center py-16">
                <div className="w-16 h-16 shrink-0 bg-amber-50 text-amber-500 rounded-2xl flex items-center justify-center text-2xl mx-auto mb-4">
                    <FaStore />
                </div>
                <h3 className="font-bold text-gray-900 mb-2">{t("plugins.marketplace.loadFailedTitle")}</h3>
                <p className="text-sm text-gray-500 mb-6">{error}</p>
                <Button onClick={() => load(true)}><FaSyncAlt className="mr-2" /> {t("plugins.marketplace.retry")}</Button>
            </div>
        );
    }

    return (
        <div>
            {/* Toolbar */}
            <div className="flex flex-col md:flex-row md:items-center gap-4 mb-8">
                <div className="relative flex-1 max-w-md md:min-w-[14rem]">
                    <Input
                        size="md"
                        icon="fa-magnifying-glass"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder={t("plugins.marketplace.search")}
                        aria-label={t("plugins.marketplace.search")}
                    />
                </div>
                <SegmentedControl
                    className="flex-wrap"
                    aria-label={t("plugins.marketplace.category")}
                    value={category}
                    onChange={setCategory}
                    options={categories.map((c) => ({ value: c, label: c === "all" ? t("plugins.marketplace.all") : categoryLabel(c, t) }))}
                />
                <div className="flex items-center gap-2 ml-auto">
                    <IconButton
                        variant="secondary"
                        icon="fa-gear"
                        label={t("plugins.marketplace.configureSources")}
                        aria-pressed={showSources}
                        onClick={() => (showSources ? setShowSources(false) : openSources())}
                    />
                    <IconButton variant="secondary" icon="fa-rotate" label={t("plugins.marketplace.refresh")} onClick={() => load(true)} />
                </div>
            </div>

            {/* Configurable catalog sources — the admin points WordJS at any number of marketplaces
                (official or private https catalogs); the list is merged, earlier entries win. */}
            {showSources && (
                <div className="mb-8 bg-white/70 backdrop-blur-md border border-slate-200/60 rounded-[24px] p-6 shadow-sm animate-in fade-in slide-in-from-top-2 duration-200">
                    <div className="flex items-center justify-between mb-2">
                        <h3 className="font-extrabold text-slate-900 text-sm flex items-center gap-2"><FaCog className="text-blue-500 text-xs" /> {t("plugins.marketplace.sourcesTitle")}</h3>
                        <Button variant="ghost" size="sm" onClick={() => setShowSources(false)}>{t("plugins.marketplace.close")}</Button>
                    </div>
                    <p className="text-[11px] text-slate-500 mb-4 leading-relaxed">
                        {t("plugins.marketplace.sourcesHelp")} {t("plugins.marketplace.publicKeyHelp")}
                    </p>
                    {effectiveSrc && (
                        <p role="status" className="mb-4 text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                            {fill(t("plugins.marketplace.sourcesEffective"), { source: effectiveSrc.map((u) => (u === "local" ? t("plugins.marketplace.sourcesEffectiveLocal") : u)).join(", ") })}
                        </p>
                    )}
                    <div className="space-y-2 mb-4">
                        {srcList.map((u, i) => {
                            const st = sourcesStatus.find((s) => normMarketplaceSource(s.url) === normMarketplaceSource(u));
                            return (
                                <div key={u} className="bg-slate-50 border border-slate-150 rounded-xl px-3 py-2 space-y-1.5">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[11px] font-mono text-slate-400 w-4 shrink-0">{i + 1}</span>
                                        <span className="flex-1 min-w-0 font-mono text-[11px] text-slate-700 truncate" title={u}>{u}</span>
                                        {u === defaultSrc && <span className="text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-blue-50 text-blue-600 border border-blue-100 shrink-0">default</span>}
                                        <SourceStatusBadges status={st} t={t} />
                                        <IconButton size="sm" variant="danger" icon="fa-trash" label={t("plugins.marketplace.remove")} onClick={() => removeSource(u)} />
                                    </div>
                                    {st && !st.ok && st.error && <p className="pl-6 text-[11px] text-rose-600 break-words">{st.error}</p>}
                                    <div className="pl-6">
                                        <Input
                                            size="sm"
                                            className="font-mono"
                                            aria-label={`${t("plugins.marketplace.publicKey")} — ${u}`}
                                            placeholder={t("plugins.marketplace.publicKey")}
                                            spellCheck={false}
                                            autoComplete="off"
                                            value={srcKeys[u] || ""}
                                            onChange={(e) => setSrcKeys((k) => ({ ...k, [u]: e.target.value }))}
                                        />
                                    </div>
                                </div>
                            );
                        })}
                        {srcList.length === 0 && <div className="text-[11px] text-slate-400 italic px-1">{t("plugins.marketplace.noSources")}</div>}
                    </div>
                    <div className="flex items-center gap-2 mb-4">
                        <Input
                            size="sm"
                            type="url"
                            containerClassName="flex-1 min-w-0"
                            className="font-mono"
                            aria-label={t("plugins.marketplace.newSource")}
                            value={newSrc}
                            onChange={(e) => setNewSrc(e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addSource(); } }}
                            placeholder="https://mi-marketplace.com/catalog"
                        />
                        <Button onClick={addSource} className="shrink-0" icon="fa-plus">{t("plugins.marketplace.add")}</Button>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-100">
                        <Button variant="link" onClick={resetSources} disabled={savingSrc}>{t("plugins.marketplace.resetDefault")}</Button>
                        <Button onClick={() => saveSources()} disabled={savingSrc}>{savingSrc ? t("plugins.marketplace.saving") : t("plugins.marketplace.saveSources")}</Button>
                    </div>
                </div>
            )}

            <p className="text-[11px] font-semibold text-slate-450/80 mb-6 bg-slate-50 border border-slate-150/60 px-4 py-2.5 rounded-xl inline-block max-w-full break-words shadow-[inset_0_2px_4px_rgba(0,0,0,0.015)]">
                {sourcesStatus.length > 1
                    ? <>{fill(t("plugins.marketplace.sourcesCount"), { count: sourcesStatus.length })}</>
                    : <>{t("plugins.marketplace.source")} <span className="font-mono text-slate-650 bg-slate-100 px-1.5 py-0.5 rounded break-all">{isLocal ? t("plugins.marketplace.localCatalog") : (source || t("plugins.marketplace.noSourcesShort"))}</span></>}
                {" · "}{fill(t("plugins.marketplace.pluginsCount"), { count: entries.length })}
                {sourcesStatus.some((s) => !s.ok) && <span className="text-rose-500 font-bold"> · {fill(t("plugins.marketplace.sourcesWithErrors"), { count: sourcesStatus.filter((s) => !s.ok).length })}</span>}
                {" · "}{t("plugins.marketplace.installNote")}
            </p>

            {filtered.length === 0 ? (
                entries.length === 0 && sourcesStatus.length === 0
                    ? <EmptyState icon="fa-store-slash" title={t("plugins.marketplace.emptySourcesTitle")} description={t("plugins.marketplace.emptySourcesDescription")} />
                    : <EmptyState icon="fa-puzzle-piece" title={t("plugins.marketplace.noResultsTitle")} description={t("plugins.marketplace.noResultsDescription")} />
            ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                    {filtered.map((e) => {
                        const busy = !!installing[e.id];
                        return (
                            <div key={e.id} className="group bg-gradient-to-b from-white/60 to-white/30 border border-slate-200/50 rounded-[24px] p-6 flex flex-col shadow-[0_10px_20px_-10px_rgba(0,0,0,0.02)] hover:shadow-[0_20px_40px_-15px_rgba(0,0,0,0.08)] hover:-translate-y-1.5 hover:border-slate-300/80 transition-all duration-500 backdrop-blur-xl">
                                <div className="flex items-start justify-between gap-3 mb-4">
                                    <div className="flex items-center gap-3 min-w-0">
                                        <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-blue-500/10 to-indigo-500/10 border border-blue-500/15 text-blue-600 flex items-center justify-center shrink-0 shadow-sm group-hover:scale-105 transition-transform duration-300">
                                            <i className={`fas ${e.adminMenu?.icon || "fa-puzzle-piece"} text-lg`} />
                                        </div>
                                        <div className="min-w-0">
                                            <h3 className="font-extrabold text-slate-900 group-hover:text-blue-600 transition-colors duration-300 truncate">{e.name}</h3>
                                            <div className="text-[11px] text-slate-400 font-mono mt-0.5">v{e.version} · {fmtKB(e.size)}</div>
                                        </div>
                                    </div>
                                    <span className="text-[8px] font-extrabold uppercase tracking-widest px-2.5 py-1 rounded-full bg-slate-50 border border-slate-200/40 text-slate-500 shrink-0 shadow-sm">{categoryLabel(e.category || "General", t)}</span>
                                </div>

                                <p className="text-slate-500 text-xs mb-4 line-clamp-3 flex-1 font-medium leading-relaxed">{e.description}</p>

                                <div className="flex items-center gap-2 flex-wrap mb-5">
                                    {/* trust first: what the maintainers claim about this listing leads the row */}
                                    <ReviewPill review={e.review} official={e.official} />
                                    {/* new field first, pre-Verso catalogs fall back to the old one */}
                                    {(e.hasVersoBlock ?? e.hasPuckBlock) && (
                                        <span className="inline-flex items-center gap-1 text-[8px] font-extrabold uppercase tracking-widest px-2.5 py-1 rounded-full bg-indigo-50 border border-indigo-100/50 text-indigo-650 shadow-sm">
                                            <FaThLarge className="text-[7px]" /> {fill(t("plugins.marketplace.block"), { name: e.blockName || "" })}
                                        </span>
                                    )}
                                    {(e.permissions || []).map((p) => {
                                        const token = permToken(p);
                                        const meta = permMeta(token, t);
                                        return (
                                            <span key={token} title={meta.label} className={`text-[8px] font-extrabold uppercase tracking-widest px-2.5 py-1 rounded-full border shadow-sm ${meta.risk === "high" ? "bg-rose-50 text-rose-600 border-rose-100/50" : meta.risk === "med" ? "bg-amber-50 text-amber-600 border-amber-100/50" : "bg-slate-50 text-slate-550 border-slate-100"}`}>
                                                {token.split(':')[0]}
                                            </span>
                                        );
                                    })}
                                </div>

                                {needsNewerCore(e) ? (
                                    // Built for a newer WordJS than this one: no install or update here — it
                                    // would leave a blank screen. Update WordJS first.
                                    <div className="w-full text-amber-800 text-[11px] font-semibold leading-snug bg-amber-50 border border-amber-100 rounded-xl px-4 py-3 text-center" data-wjs-needs-newer-core={e.id}>
                                        {e.coreTooNew ? (
                                            // Above an upper bound: updating WordJS cannot help (QA M3-28).
                                            <div data-wjs-core-too-new="">{fill(t("plugins.marketplace.coreTooNew"), { range: e.requiresWordjs || "", current: e.currentWordjs || "" })}</div>
                                        ) : (<>
                                        <div>{fill(t("plugins.marketplace.needsNewerCore"), { version: e.minWordjs || e.requiresWordjs || "" })}</div>
                                        <Link href="/admin/update" className="inline-flex items-center gap-1 mt-1.5 font-bold underline">
                                            <i className="fa-solid fa-cloud-arrow-down text-[10px]" aria-hidden="true" /> {t("plugins.marketplace.goToUpdates")}
                                        </Link>
                                        </>)}
                                    </div>
                                ) : e.installed && !e.updateAvailable ? (
                                    <div className="flex items-center gap-2 text-emerald-600 text-xs font-black uppercase tracking-wider bg-emerald-50 border border-emerald-100 rounded-xl px-4 py-3 justify-center w-full shadow-sm">
                                        <FaCheck className="text-[11px]" /> {t(e.active ? "plugins.marketplace.installedActive" : "plugins.marketplace.installedInactive")}
                                    </div>
                                ) : e.installed && e.updateAvailable && !e.updatable ? (
                                    // This copy was installed by upload or from another source: its grants and
                                    // data are not replayed onto catalog code. It still updates in one step —
                                    // the dialog asks for the permissions again, and a source change says so and
                                    // asks whether to keep the data.
                                    e.applyMode === "adopt" || e.applyMode === "reinstall" ? (
                                        <div className="w-full">
                                            <Button
                                                variant={e.applyMode === "reinstall" ? "secondary" : "primary"}
                                                onClick={() => openAdopt(e)}
                                                disabled={busy}
                                                pending={busy}
                                                icon={e.applyMode === "reinstall" ? "fa-right-left" : "fa-download"}
                                                className="w-full justify-center"
                                            >
                                                {e.applyMode === "reinstall" ? fill(t("plugins.marketplace.updateFromSource"), { version: e.version }) : fill(t("plugins.marketplace.updateTo"), { version: e.version })}
                                            </Button>
                                            {e.installedVersion && (
                                                <p className="text-[11px] font-semibold text-slate-600 mt-2 text-center" data-installed-vs-catalog="">
                                                    {fill(t("plugins.marketplace.installedVsCatalog"), { installed: e.installedVersion, version: e.version })}
                                                </p>
                                            )}
                                            <p className="text-[11px] text-slate-500 mt-2 text-center leading-snug">
                                                {t(e.applyMode === "reinstall" ? "plugins.marketplace.reinstallHint" : "plugins.marketplace.adoptHint")}
                                            </p>
                                        </div>
                                    ) : (
                                        <div className="text-slate-500 text-[11px] font-semibold leading-snug bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 w-full text-center">
                                            {fill(t("plugins.marketplace.updateAvailable"), { version: e.version })}
                                        </div>
                                    )
                                ) : (
                                    <Button onClick={() => setConfirmEntry(e)} disabled={busy} className="w-full justify-center shadow-lg shadow-gray-200/50">
                                        {busy ? (
                                            <span className="inline-flex items-center gap-2" role="status">
                                                <span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" aria-hidden="true" />
                                                {installStep[e.id] ? t(`plugins.marketplace.step.${installStep[e.id]}`) : t("plugins.marketplace.step.queued")}
                                            </span>
                                        ) : (
                                            <>
                                                <FaDownload className="mr-2 text-xs" />
                                                {e.updateAvailable ? fill(t("plugins.marketplace.updateTo"), { version: e.version }) : t("plugins.marketplace.install")}
                                            </>
                                        )}
                                    </Button>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}

            {/* Install confirm modal — surfaces the permissions the plugin will REQUEST (grants stay
                default-deny; the admin approves each one after activation, same as uploads). */}
            {confirmEntry && (
                <DialogLayer className="bg-slate-950/40 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setConfirmEntry(null)}>
                    <div className="bg-white/95 backdrop-blur-lg rounded-[32px] shadow-[0_32px_64px_-16px_rgba(0,0,0,0.12)] border border-slate-200/50 w-full max-w-md p-8 animate-in fade-in zoom-in-95 duration-200" onClick={(ev) => ev.stopPropagation()}>
                        <h3 className="font-extrabold text-lg text-slate-900 mb-1">{fill(t(confirmEntry.installed && confirmEntry.updateAvailable ? "plugins.marketplace.confirmUpdate" : "plugins.marketplace.confirmInstall"), { name: confirmEntry.name })}</h3>
                        <p className="text-xs font-medium text-slate-500 mb-5 leading-relaxed">
                            {fill(t("plugins.marketplace.confirmMeta"), { version: confirmEntry.version, size: fmtKB(confirmEntry.size) })}
                        </p>
                        {(confirmEntry.permissions || []).length > 0 && (
                            <>
                                <div className="text-[11px] font-black uppercase tracking-widest text-slate-400 mb-3">{t("plugins.marketplace.requestedPermissions")}</div>
                                <div className="space-y-2 mb-5 max-h-48 overflow-y-auto custom-scrollbar pr-1">
                                    {confirmEntry.permissions.map((p) => {
                                        const token = permToken(p);
                                        const meta = permMeta(token, t);
                                        return (
                                            <div key={token} className="flex items-center gap-2.5 text-xs font-medium bg-slate-50 border border-slate-100 rounded-xl p-2.5 shadow-[inset_0_2px_4px_rgba(0,0,0,0.015)]">
                                                <span className={`w-2 h-2 rounded-full shrink-0 relative flex ${meta.risk === "high" ? "bg-rose-500 shadow-[0_0_6px_rgba(244,63,94,0.4)]" : meta.risk === "med" ? "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.4)]" : "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.4)]"}`} />
                                                <span className="font-mono text-slate-650 text-[11px] font-semibold">{token}</span>
                                                <span className="text-slate-400 text-[11px] truncate ml-auto">{meta.label}</span>
                                            </div>
                                        );
                                    })}
                                </div>
                                <p className="text-[11px] text-slate-600 mb-5 italic bg-blue-50/50 border border-blue-100/50 rounded-xl p-3 leading-relaxed" data-install-grant-note="">{t(installGrantNoteKey(confirmEntry))}</p>
                            </>
                        )}
                        <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-100">
                            <Button variant="ghost" size="md" onClick={() => setConfirmEntry(null)}>{t("plugins.marketplace.cancel")}</Button>
                            <Button onClick={() => doInstall(confirmEntry)}><FaDownload className="mr-2 text-xs" /> {confirmEntry.installed && confirmEntry.updateAvailable ? fill(t("plugins.marketplace.updateTo"), { version: confirmEntry.version }) : t("plugins.marketplace.install")}</Button>
                        </div>
                    </div>
                </DialogLayer>
            )}

            {existingDataPrompt && (
                <ExistingDataDialog
                    prompt={existingDataPrompt}
                    pending={existingDataPending}
                    onChoose={chooseExistingData}
                    onCancel={() => setExistingDataPrompt(null)}
                    t={t}
                />
            )}

            {/* Adopt / reinstall — the copy installed by upload or from another source takes this version in
                one step. Nothing it was granted before is carried over: the boxes below are the grants. */}
            {adoptEntry && (
                <DialogLayer className="bg-slate-950/40 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setAdoptEntry(null)}>
                    <AdoptDialogContent
                        entry={adoptEntry}
                        ticked={adoptGrants}
                        keepData={keepData}
                        onTick={(token, on) => setAdoptGrants((g) => ({ ...g, [token]: on }))}
                        onKeepData={setKeepData}
                        onCancel={() => setAdoptEntry(null)}
                        onConfirm={() => doAdopt(adoptEntry)}
                        t={t}
                    />
                </DialogLayer>
            )}
        </div>
    );
}
