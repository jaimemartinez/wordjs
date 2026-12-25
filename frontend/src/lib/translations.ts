/**
 * Languages and translations of an entry, for the panel (the editor's field and the content tables).
 *
 * The server already stores an optional language tag per entry and a translation group that ties the
 * versions of one entry together (backend models/Post.ts, "MULTILINGUAL"). This module is everything the
 * screens need on top of the API: which languages to offer and how to name them, the copy a translation
 * starts from, and the multi-step actions with their refusals. No React and no DOM, so it is testable.
 *
 * Every action re-reads the translation set right before it writes: another editor may have added the
 * same language since the screen was drawn, and two entries in one language would leave only one of them
 * in the public hreflang set.
 */
import { apiDelete, apiGet, apiPost, apiPut, postsApi, type Post } from "@/lib/api";
import { isRtlLocale, parseLocale, sameLanguage } from "@/lib/documentLanguage";
import { buildDuplicatePayload } from "@/lib/duplicateContent";

export interface TranslationRef {
    id: number;
    language: string;
    slug: string;
    type: string;
    status?: string;
    title?: string;
}

/** What GET /posts/:id/translations answers. */
export interface TranslationInfo {
    language: string | null;
    group: string | null;
    /** Whether this account may change the entry's language and links (the server's own edit gate). */
    canEdit: boolean;
    translations: TranslationRef[];
}

/** The languages offered by name; any other goes through its tag. */
export const COMMON_LANGUAGES: readonly string[] = ["es", "en", "pt", "fr", "de", "it"];

/** The canonical tag of what somebody typed ("pt_br " → "pt-BR"), or null. Same subset as the server. */
export function normalizeLanguage(raw: unknown): string | null {
    return typeof raw === "string" ? parseLocale(raw.trim())?.tag ?? null : null;
}

/** "Spanish", "español de México"…: the language's name in the panel's language, or the tag itself. */
export function languageName(tag: string, uiLanguage: string): string {
    try {
        const name = new Intl.DisplayNames([uiLanguage], { type: "language" }).of(tag);
        return name ? name.charAt(0).toLocaleUpperCase(uiLanguage) + name.slice(1) : tag;
    } catch {
        return tag;
    }
}

/** The writing direction of a language, for text shown in it. */
export function languageDirection(tag: string): "ltr" | "rtl" {
    return isRtlLocale(parseLocale(tag)) ? "rtl" : "ltr";
}

/** The translations that count: one in the trash is not published and must not block its language. */
export function activeTranslations(info: Pick<TranslationInfo, "translations">): TranslationRef[] {
    return info.translations.filter((ref) => ref.status !== "trash");
}

/** Languages the set already has, the entry's own included. */
export function languagesInUse(info: TranslationInfo): string[] {
    const own = info.language ? [info.language] : [];
    return [...own, ...activeTranslations(info).map((ref) => ref.language)];
}

/** Languages held by more than one entry of the set (two editors linked at the same moment). */
export function repeatedLanguages(info: TranslationInfo): string[] {
    const all = languagesInUse(info);
    return [...new Set(all.filter((tag, i) => all.indexOf(tag) !== i))];
}

export type TranslationErrorCode = "forbidden" | "ownLanguage" | "taken" | "needsLanguage" | "invalid" | "linked";

/** A refusal the screen explains in its own words; `language` names the one it is about. */
export class TranslationError extends Error {
    constructor(readonly code: TranslationErrorCode, readonly language?: string) {
        super(code);
        this.name = "TranslationError";
    }
}

export const translationsApi = {
    get: (id: number) => apiGet<TranslationInfo>(`/posts/${id}/translations`),
    setLanguage: (id: number, language: string | null) => apiPut<Post>(`/posts/${id}/language`, { language }),
    link: (id: number, translationId: number) =>
        apiPost<{ group: string; translations: TranslationRef[] }>(`/posts/${id}/translations`, { translationId }),
    unlink: (id: number) => apiDelete<{ success: boolean }>(`/posts/${id}/translations`),
};

/** The set as it is now, once this account is known to be allowed to change it. */
async function editableInfo(id: number): Promise<TranslationInfo> {
    const info = await translationsApi.get(id);
    if (!info.canEdit) throw new TranslationError("forbidden");
    return info;
}

/**
 * Sets (or, with null, clears) an entry's language. Refused when a translation already has it, and when
 * clearing an entry that has translations: an entry without a language drops out of its own set.
 *
 * `before` and `after` are the entry's `modified` around the write, for advanceBaseModified().
 */
export async function changeLanguage(id: number, language: string | null): Promise<{ before: string; after: string }> {
    const info = await editableInfo(id);
    const siblings = activeTranslations(info);
    if (language === null && siblings.length) throw new TranslationError("linked");
    if (language && siblings.some((ref) => ref.language === language)) throw new TranslationError("taken", language);
    const before = (await postsApi.get(id)).modified || "";
    const saved = await translationsApi.setLanguage(id, language);
    return { before, after: saved?.modified || "" };
}

/**
 * The `modified` an open editor should compare its next save with, after the panel itself changed the
 * entry's language. Without this, that change (which moves `modified`) made the editor's next save look
 * like it was overwriting somebody else. It only moves when the editor was up to date: if another person
 * saved in between, the old value stays and the save still warns.
 */
export function advanceBaseModified(base: string, change: { before: string; after: string }): string {
    return base && change.after && base.slice(0, 19) === change.before.slice(0, 19) ? change.after : base;
}

/**
 * The draft a translation starts from: the same copy "Duplicate" makes (blocks, taxonomy, SEO, template),
 * under the ORIGINAL's title, in the new language and with no slug, so the server gives it its own
 * address. A password travels with it: the copy holds the text the password protects.
 */
export function buildTranslationPayload(full: Post, language: string) {
    return { ...buildDuplicatePayload(full, ""), language, ...(full.password ? { password: full.password } : {}) };
}

export interface TranslationDraft {
    id: number;
    language: string;
    title: string;
}

/**
 * Creates the draft and links it. A link that fails does not lose the draft: it comes back with
 * `linkError`, and linkDraft() tries that half again.
 */
export async function createTranslation(id: number, language: string): Promise<{ draft: TranslationDraft; linkError?: unknown }> {
    const info = await editableInfo(id);
    if (!info.language) throw new TranslationError("ownLanguage");
    if (languagesInUse(info).includes(language)) throw new TranslationError("taken", language);
    const full = await postsApi.get(id);
    const created = await postsApi.create(buildTranslationPayload(full, language) as Parameters<typeof postsApi.create>[0]);
    const draft: TranslationDraft = { id: created.id, language, title: created.title || full.title };
    try {
        await translationsApi.link(id, draft.id);
        return { draft };
    } catch (linkError) {
        return { draft, linkError };
    }
}

/** The second half of createTranslation, for a draft that could not be linked. */
export async function linkDraft(id: number, draft: TranslationDraft): Promise<void> {
    await linkExisting(id, draft.id, draft.language);
}

/**
 * Links an entry that already exists. Linking joins the two whole sets, so every language of both is
 * checked, not only the two entries' own. `language` is used when the other entry has none yet.
 */
export async function linkExisting(id: number, otherId: number, language?: string | null): Promise<void> {
    const info = await editableInfo(id);
    if (!info.language) throw new TranslationError("ownLanguage");
    if (info.translations.some((ref) => ref.id === otherId)) return;
    const other = await editableInfo(otherId);
    const otherLanguage = other.language || language || null;
    if (!otherLanguage) throw new TranslationError("needsLanguage");
    const mine = languagesInUse(info);
    const theirs = [otherLanguage, ...activeTranslations(other).map((ref) => ref.language)];
    const clash = theirs.find((tag) => mine.includes(tag));
    if (clash) throw new TranslationError("taken", clash);
    if (!other.language) await translationsApi.setLanguage(otherId, otherLanguage);
    await translationsApi.link(id, otherId);
}

/** Entries of the same type that could be linked; the entry itself and its current set are left out. */
export async function searchLinkable(info: TranslationInfo, id: number, type: string, search: string): Promise<Post[]> {
    const { data } = await postsApi.listPaged({ type, status: "any", search, page: 1, perPage: 10, summary: true });
    const known = new Set<number>([id, ...info.translations.map((ref) => ref.id)]);
    return data.filter((post) => !known.has(post.id));
}

/**
 * The language to show next to a row of a content table, or null for none. A site in one language shows
 * nothing, even when its entries carry that language: a row is labelled when its language is not the
 * site's, or when it has translations.
 */
export function rowLanguage(row: Pick<Post, "language" | "translations">, siteLanguage: string | null): string | null {
    if (!row.language) return null;
    if (row.translations?.length) return row.language;
    return siteLanguage && !sameLanguage(row.language, siteLanguage) ? row.language : null;
}
