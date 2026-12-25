"use client";

/**
 * The editor's «Language and translations» control, for posts and pages.
 *
 * It writes through the API at once (lib/translations) and never through the field's own onChange: the
 * language and the links are columns of the record, not part of the page's document, so using them must
 * neither land in `_puck_data` nor mark the page as changed.
 *
 * On a site with one language it is a single select: creating and linking translations appears once the
 * entry has a language of its own. A choice in a select is applied with a button, not on change, because
 * moving through a closed select with the arrow keys changes it at every step.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useI18n } from "@/contexts/I18nContext";
import { useModal } from "@/contexts/ModalContext";
import { Input, NativeSelect, UnstyledButton } from "@/components/ui";
import { statusBadgeView } from "@/components/ContentTable";
import { withServerReason } from "@/lib/errorText";
import type { Post } from "@/lib/api";
import type { VersoField } from "@/lib/verso/registry";
import {
    COMMON_LANGUAGES, TranslationError, activeTranslations, changeLanguage, createTranslation, languageDirection,
    languageName, languagesInUse, linkDraft, linkExisting, normalizeLanguage, repeatedLanguages, searchLinkable,
    translationsApi, type TranslationDraft, type TranslationInfo,
} from "@/lib/translations";

const OTHER = "other";
const BUTTON = "min-h-9 pointer-coarse:min-h-11 px-3 rounded-md text-xs font-semibold disabled:opacity-50";
const PRIMARY = `${BUTTON} bg-[var(--ed-primary)] text-[var(--ed-on-primary)]`;
const QUIET = `${BUTTON} border border-[var(--ed-outline-variant)] text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container)]`;
const LINK = "font-medium text-[var(--ed-primary)] underline underline-offset-2 break-words";
const HINT = "text-[11px] leading-4 text-[var(--ed-on-surface-variant)]";

type T = (key: string) => string;
export type EntryType = "post" | "page";

/** What the control tells the editor after changing the record itself (see advanceBaseModified). */
export type RecordChange = { before: string; after: string };

const fill = (text: string, values: Record<string, string>) =>
    Object.entries(values).reduce((out, [key, value]) => out.split(`{${key}}`).join(value), text);

/** The sentence for a failed action: our own words for a refusal we know, the server's reason otherwise. */
export function translationErrorText(error: unknown, t: T, uiLanguage: string): string {
    if (error instanceof TranslationError) {
        return fill(t(`translations.error.${error.code}`), { language: error.language ? languageName(error.language, uiLanguage) : "" });
    }
    const code = (error as { code?: string } | null)?.code;
    if (code === "rest_forbidden" || code === "rest_cannot_create") return t("translations.error.forbidden");
    if (code === "rest_invalid_language") return t("translations.error.invalid");
    return withServerReason(t("translations.error.generic"), error);
}

/** A language choice: the common ones by name, plus «Other» with a box for its tag. */
function LanguagePicker({ label, help, emptyLabel, emptyDisabled, exclude = [], include = [], choice, onChoice, disabled }: {
    label: string;
    help?: string;
    emptyLabel: string;
    emptyDisabled?: boolean;
    exclude?: readonly string[];
    include?: readonly string[];
    choice: LanguageChoice;
    onChoice: (choice: LanguageChoice) => void;
    disabled?: boolean;
}) {
    const { t, language: ui } = useI18n();
    const tags = [...new Set([...COMMON_LANGUAGES, ...include])].filter((tag) => !exclude.includes(tag));
    const invalid = choice.value === OTHER && choice.other.trim() !== "" && !normalizeLanguage(choice.other);
    return (
        <div className="space-y-2">
            <NativeSelect
                label={label}
                help={help}
                value={choice.value}
                disabled={disabled}
                onChange={(value) => onChoice({ ...choice, value })}
                className="min-h-9 pointer-coarse:min-h-11"
                options={[
                    { value: "", label: emptyLabel, disabled: emptyDisabled },
                    ...tags.map((tag) => ({ value: tag, label: languageName(tag, ui) })),
                    { value: OTHER, label: t("translations.other") },
                ]}
            />
            {choice.value === OTHER && (
                <Input
                    tone="editor"
                    label={t("translations.otherTag")}
                    help={t("translations.otherTag.help")}
                    error={invalid ? t("translations.error.invalid") : undefined}
                    value={choice.other}
                    disabled={disabled}
                    maxLength={35}
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => onChoice({ ...choice, other: e.target.value })}
                    className="min-h-9 pointer-coarse:min-h-11"
                />
            )}
        </div>
    );
}

interface LanguageChoice { value: string; other: string }
const NO_CHOICE: LanguageChoice = { value: "", other: "" };
const chosenTag = (choice: LanguageChoice) => (choice.value === OTHER ? normalizeLanguage(choice.other) : choice.value || null);

export interface TranslationsPanelProps {
    recordId: number;
    type: EntryType;
    info: TranslationInfo;
    /** Re-reads the set from the server. */
    onReload: () => Promise<void>;
    onRecordChange?: (change: RecordChange) => void;
    /** A draft that was created but could not be linked. */
    unlinked: TranslationDraft | null;
    onUnlinked: (draft: TranslationDraft | null) => void;
}

/** The control for a saved entry whose translation set is loaded. */
export function TranslationsPanel({ recordId, type, info, onReload, onRecordChange, unlinked, onUnlinked }: TranslationsPanelProps) {
    const { t, language: ui } = useI18n();
    const { confirm } = useModal();
    const [own, setOwn] = useState<LanguageChoice>({ value: info.language ?? "", other: "" });
    const [target, setTarget] = useState<LanguageChoice>(NO_CHOICE);
    const [search, setSearch] = useState("");
    const [results, setResults] = useState<Post[] | null>(null);
    // A result with no language of its own: which one it is has to be said before linking it.
    const [asking, setAsking] = useState<Post | null>(null);
    const [askedLanguage, setAskedLanguage] = useState<LanguageChoice>(NO_CHOICE);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState("");
    const [error, setError] = useState("");

    const basePath = type === "page" ? "/admin/pages" : "/admin/posts";
    const name = (tag: string) => languageName(tag, ui);
    const used = languagesInUse(info);
    const repeated = repeatedLanguages(info);
    const hasTranslations = activeTranslations(info).length > 0;
    const ownTag = chosenTag(own);
    const ownChanged = ownTag !== info.language && (own.value === "" || !!ownTag);
    const targetTag = chosenTag(target);
    const askedTag = chosenTag(askedLanguage);

    /** One action at a time; the set is re-read afterwards whatever happened, so the list is never stale. */
    const run = async (work: () => Promise<string>) => {
        setBusy(true);
        setNotice("");
        setError("");
        try {
            setNotice(await work());
        } catch (e) {
            setError(translationErrorText(e, t, ui));
        }
        await onReload();
        setBusy(false);
    };

    const applyLanguage = () => run(async () => {
        const change = await changeLanguage(recordId, ownTag);
        onRecordChange?.(change);
        setOwn({ value: ownTag ?? "", other: "" });
        return t("translations.saved.language");
    });

    const create = () => run(async () => {
        if (!targetTag) return "";
        const { draft, linkError } = await createTranslation(recordId, targetTag);
        setTarget(NO_CHOICE);
        onUnlinked(linkError ? draft : null);
        return linkError ? "" : fill(t("translations.saved.created"), { language: name(draft.language) });
    });

    const retry = () => run(async () => {
        if (!unlinked) return "";
        await linkDraft(recordId, unlinked);
        onUnlinked(null);
        return t("translations.saved.linked");
    });

    const find = () => run(async () => {
        setAsking(null);
        setResults(await searchLinkable(info, recordId, type, search.trim()));
        return "";
    });

    const link = (post: Post, language?: string | null) => run(async () => {
        await linkExisting(recordId, post.id, language);
        setResults(null);
        setSearch("");
        setAsking(null);
        setAskedLanguage(NO_CHOICE);
        return t("translations.saved.linked");
    });

    const unlink = async () => {
        if (!await confirm(t("translations.unlink.confirm"), t("translations.unlink"), true, { confirmText: t("translations.unlink") })) return;
        await run(async () => {
            await translationsApi.unlink(recordId);
            return t("translations.saved.unlinked");
        });
    };

    const editLink = (id: number, title: string) => (
        // A new tab: this one may hold unsaved changes.
        <a href={`${basePath}/${id}`} target="_blank" rel="noopener noreferrer" className={LINK}>
            {title || t("table.untitled")}
            <span className="sr-only"> ({t("translations.newTab")})</span>
        </a>
    );
    const statusLabel = (status?: string) => (status ? statusBadgeView(status, t).label : "");

    return (
        <div className="space-y-4">
            <div className="space-y-2">
                <LanguagePicker
                    label={t("translations.own")}
                    help={info.language ? undefined : t("translations.own.help")}
                    emptyLabel={t("translations.own.none")}
                    emptyDisabled={hasTranslations}
                    include={info.language ? [info.language] : []}
                    choice={own}
                    onChoice={setOwn}
                    disabled={busy || !info.canEdit}
                />
                {ownChanged && (
                    <UnstyledButton className={PRIMARY} disabled={busy} onClick={applyLanguage}>{t("translations.own.apply")}</UnstyledButton>
                )}
            </div>

            {!info.canEdit && <p className={HINT}>{t("translations.readOnly")}</p>}

            {info.translations.length > 0 && (
                <div className="space-y-2">
                    <ul className="space-y-2" aria-label={t("translations.list")}>
                        {info.translations.map((ref) => (
                            <li key={ref.id} className="rounded-md border border-[var(--ed-outline-variant)] px-3 py-2 text-xs text-[var(--ed-on-surface)]">
                                <span className="block text-[11px] text-[var(--ed-on-surface-variant)]">
                                    {name(ref.language)}{ref.status ? ` · ${statusLabel(ref.status)}` : ""}
                                </span>
                                <span dir={languageDirection(ref.language)} className="block">{editLink(ref.id, ref.title || ref.slug)}</span>
                            </li>
                        ))}
                    </ul>
                    {repeated.length > 0 && (
                        <p role="alert" className="text-xs text-[var(--ed-error,#dc2626)]">
                            {fill(t("translations.repeated"), { language: repeated.map(name).join(", ") })}
                        </p>
                    )}
                    {info.canEdit && (
                        <UnstyledButton className={QUIET} disabled={busy} onClick={unlink}>{t("translations.unlink")}</UnstyledButton>
                    )}
                </div>
            )}

            {unlinked && (
                <div role="alert" className="space-y-2 rounded-md border border-[var(--ed-error,#dc2626)] px-3 py-2 text-xs text-[var(--ed-on-surface)]">
                    <p>{fill(t("translations.unlinked"), { language: name(unlinked.language) })}</p>
                    <p>{editLink(unlinked.id, unlinked.title)}</p>
                    <UnstyledButton className={PRIMARY} disabled={busy} onClick={retry}>{t("translations.retry")}</UnstyledButton>
                </div>
            )}

            {info.canEdit && info.language && (
                <>
                    <div className="space-y-2">
                        <LanguagePicker
                            label={t("translations.create")}
                            help={t("translations.create.help")}
                            emptyLabel={t("translations.choose")}
                            exclude={used}
                            choice={target}
                            onChoice={setTarget}
                            disabled={busy}
                        />
                        <UnstyledButton className={PRIMARY} disabled={busy || !targetTag} onClick={create}>{t("translations.create.action")}</UnstyledButton>
                    </div>

                    <div className="space-y-2">
                        <Input
                            tone="editor"
                            type="search"
                            label={t("translations.link")}
                            placeholder={t("translations.link.placeholder")}
                            value={search}
                            disabled={busy}
                            onChange={(e) => setSearch(e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (search.trim()) void find(); } }}
                            className="min-h-9 pointer-coarse:min-h-11"
                        />
                        <UnstyledButton className={QUIET} disabled={busy || !search.trim()} onClick={find}>{t("search")}</UnstyledButton>
                        {results && results.length === 0 && <p role="status" className={HINT}>{t("translations.link.none")}</p>}
                        {results && results.length > 0 && (
                            <ul className="space-y-2" aria-label={t("translations.link.results")}>
                                {results.map((post) => (
                                    <li key={post.id} className="space-y-2 rounded-md border border-[var(--ed-outline-variant)] px-3 py-2 text-xs text-[var(--ed-on-surface)]">
                                        <span className="block break-words font-medium">{post.title || t("table.untitled")}</span>
                                        <span className="block text-[11px] text-[var(--ed-on-surface-variant)]">
                                            {post.language ? name(post.language) : t("translations.own.none")} · {statusLabel(post.status)}
                                        </span>
                                        {asking?.id === post.id ? (
                                            <>
                                                <LanguagePicker
                                                    label={t("translations.link.ask")}
                                                    emptyLabel={t("translations.choose")}
                                                    exclude={used}
                                                    choice={askedLanguage}
                                                    onChoice={setAskedLanguage}
                                                    disabled={busy}
                                                />
                                                <UnstyledButton className={PRIMARY} disabled={busy || !askedTag} onClick={() => link(post, askedTag)}>
                                                    {t("translations.link.action")}
                                                </UnstyledButton>
                                            </>
                                        ) : (
                                            <UnstyledButton
                                                className={QUIET}
                                                disabled={busy}
                                                aria-label={`${t("translations.link.action")}: ${post.title || t("table.untitled")}`}
                                                onClick={() => {
                                                    if (post.language) { void link(post); return; }
                                                    setAskedLanguage(NO_CHOICE);
                                                    setAsking(post);
                                                }}
                                            >
                                                {t("translations.link.action")}
                                            </UnstyledButton>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                </>
            )}

            <p role="status" className={notice ? HINT : "sr-only"}>{busy ? t("loading") : notice}</p>
            {error && <p role="alert" className="whitespace-pre-line text-xs text-[var(--ed-error,#dc2626)]">{error}</p>}
        </div>
    );
}

interface TranslationsRecord {
    /** null until the entry is saved for the first time. */
    recordId: number | null;
    onRecordChange?: (change: RecordChange) => void;
}
const TranslationsRecordContext = createContext<TranslationsRecord>({ recordId: null });

/** Says which entry the editor inside it has open. The root fields are built once; the entry's id is not known then. */
export function TranslationsRecordProvider({ recordId, onRecordChange, children }: TranslationsRecord & { children: ReactNode }) {
    const value = useMemo(() => ({ recordId, onRecordChange }), [recordId, onRecordChange]);
    return <TranslationsRecordContext.Provider value={value}>{children}</TranslationsRecordContext.Provider>;
}

export default function TranslationsField({ type }: { type: EntryType }) {
    const { t } = useI18n();
    const { recordId, onRecordChange } = useContext(TranslationsRecordContext);
    const headingId = useId();
    const [info, setInfo] = useState<TranslationInfo | null>(null);
    const [failed, setFailed] = useState(false);
    const [unlinked, setUnlinked] = useState<TranslationDraft | null>(null);

    const load = useCallback(async () => {
        if (!recordId) return;
        try {
            setInfo(await translationsApi.get(recordId));
            setFailed(false);
        } catch {
            setFailed(true);
        }
    }, [recordId]);
    useEffect(() => { void load(); }, [load]);

    let body;
    if (!recordId) {
        body = <p className={HINT}>{t("translations.saveFirst")}</p>;
    } else if (info) {
        body = (
            <TranslationsPanel
                recordId={recordId}
                type={type}
                info={info}
                onReload={load}
                onRecordChange={onRecordChange}
                unlinked={unlinked}
                onUnlinked={setUnlinked}
            />
        );
    } else if (failed) {
        body = (
            <div className="space-y-2">
                <p role="alert" className="text-xs text-[var(--ed-error,#dc2626)]">{t("translations.error.load")}</p>
                <UnstyledButton className={QUIET} onClick={() => void load()}>{t("translations.retry")}</UnstyledButton>
            </div>
        );
    } else {
        body = <p role="status" className={HINT}>{t("loading")}</p>;
    }
    return (
        <section aria-labelledby={headingId} data-testid="verso-translations-field" className="space-y-2">
            <h4 id={headingId} className="text-xs font-semibold text-[var(--ed-on-surface)]">{t("translations.title")}</h4>
            {body}
        </section>
    );
}

/** The key of the control among the root fields. Nothing is ever stored under it. */
export const TRANSLATIONS_FIELD_KEY = "_wjs_translations";

/** The root fields plus this control, right behind the excerpt (or last, if there is none). */
export function withTranslationsField(fields: Record<string, VersoField>, type: EntryType): Record<string, VersoField> {
    const field = {
        type: "custom" as const,
        // No onChange and no value: see the note at the top of this file.
        render: () => createElement(TranslationsField, { type }),
    } as VersoField;
    const out: Record<string, VersoField> = {};
    for (const [key, value] of Object.entries(fields)) {
        out[key] = value;
        if (key === "excerpt") out[TRANSLATIONS_FIELD_KEY] = field;
    }
    if (!(TRANSLATIONS_FIELD_KEY in out)) out[TRANSLATIONS_FIELD_KEY] = field;
    return out;
}
