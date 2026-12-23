/**
 * The handful of UI strings that the PUBLIC site paints itself (as opposed to content the author
 * wrote): the motion pause control and the Form block's runtime texts.
 *
 * They follow the SITE language — the same `WPLANG` that drives `<html lang>` (lib/documentLanguage)
 * — and come from the lib/i18n catalogue like every other WordJS string. The catalogue is resolved
 * HERE, on the server, and only the few resulting strings travel to the page as plain props: lib/i18n
 * is the whole admin catalogue and no public page should ship it (same reasoning as
 * HostNotAllowedNotice, which also loads it only on demand).
 *
 * Import this module from server components only (HomeContent, PostContent).
 */
import { t, type Language } from "@/lib/i18n";
import { resolveDocumentLanguage } from "@/lib/documentLanguage";

/** Already-resolved strings; serializable, so they can cross into client islands. */
export interface PublicUiStrings {
    motionPause: string;
    motionResume: string;
    formSelectPlaceholder: string;
    formSending: string;
    formSuccess: string;
    formError: string;
    formSubmit: string;
    backToTop: string;
    countdownDays: string;
    countdownHours: string;
    countdownMinutes: string;
    countdownSeconds: string;
    mediaPlay: string;
    mediaPause: string;
    mediaPosition: string;
    /** "{now} of {total}" */
    mediaPositionOf: string;
    mediaDownloadAudio: string;
    mediaPlayVideo: string;
    close: string;
}

/** Catalogue language for a document language tag: its primary subtag when the catalogue has it, else English. */
export function catalogueLanguage(documentLang: string | null | undefined): Language {
    const base = (documentLang ?? "").toLowerCase().split(/[-_]/)[0];
    return base === "es" || base === "en" || base === "pt" ? base : "en";
}

export function publicUiStringsFor(lang: Language): PublicUiStrings {
    return {
        motionPause: t("public.motion.pause", lang),
        motionResume: t("public.motion.resume", lang),
        formSelectPlaceholder: t("public.form.selectPlaceholder", lang),
        formSending: t("public.form.sending", lang),
        formSuccess: t("public.form.success", lang),
        formError: t("public.form.error", lang),
        formSubmit: t("public.form.submit", lang),
        backToTop: t("public.backToTop", lang),
        countdownDays: t("public.countdown.days", lang),
        countdownHours: t("public.countdown.hours", lang),
        countdownMinutes: t("public.countdown.minutes", lang),
        countdownSeconds: t("public.countdown.seconds", lang),
        mediaPlay: t("public.media.play", lang),
        mediaPause: t("public.media.pause", lang),
        mediaPosition: t("public.media.position", lang),
        mediaPositionOf: t("public.media.positionOf", lang),
        mediaDownloadAudio: t("public.media.downloadAudio", lang),
        mediaPlayVideo: t("public.media.playVideo", lang),
        close: t("public.close", lang),
    };
}

/** Strings for a site, from its settings (`WPLANG`; nothing configured → English, like `<html lang>`). */
export function publicUiStrings(settings: Record<string, unknown> | null | undefined): PublicUiStrings {
    return publicUiStringsFor(catalogueLanguage(resolveDocumentLanguage(settings).lang));
}

/** The built-in footer's two column headings (components/public/Footer). */
export interface FooterStrings {
    quickLinks: string;
    connect: string;
}

export function footerStringsFor(lang: Language): FooterStrings {
    return {
        quickLinks: t("public.footer.quickLinks", lang),
        connect: t("public.footer.connect", lang),
    };
}

/** Footer headings for a site, from its settings (`WPLANG`; nothing configured → English). */
export function footerStrings(settings: Record<string, unknown> | null | undefined): FooterStrings {
    return footerStringsFor(catalogueLanguage(resolveDocumentLanguage(settings).lang));
}

/** The password form of a password-protected entry (components/public/ProtectedEntryUnlock). */
export interface ProtectedEntryStrings {
    notice: string;
    password: string;
    submit: string;
    wrong: string;
    tooMany: string;
}

export function protectedEntryStrings(settings: Record<string, unknown> | null | undefined): ProtectedEntryStrings {
    const lang = catalogueLanguage(resolveDocumentLanguage(settings).lang);
    return {
        notice: t("public.protected.notice", lang),
        password: t("public.protected.password", lang),
        submit: t("public.protected.submit", lang),
        wrong: t("public.protected.wrong", lang),
        tooMany: t("public.protected.tooMany", lang),
    };
}

/** The members-only notice (core/content-access): shown where a gated entry's teaser ends. */
export interface MembersGateStrings {
    title: string;
    body: string;
    login: string;
    signup: string;
    checking: string;
    /** Visitors may create an account (users_can_register). False hides "Create an account": on a site whose
     *  registration is closed the link only led to "Registration closed". Unknown → shown, as before. */
    signupOpen: boolean;
}

function registrationOpen(settings: Record<string, unknown> | null | undefined): boolean {
    if (!settings || !("users_can_register" in settings)) return true;
    const v = settings.users_can_register;
    return !!v && v !== "0" && v !== "false";
}

export function membersGateStrings(settings: Record<string, unknown> | null | undefined): MembersGateStrings {
    const lang = catalogueLanguage(resolveDocumentLanguage(settings).lang);
    return {
        title: t("public.members.title", lang),
        body: t("public.members.body", lang),
        login: t("public.members.login", lang),
        signup: t("public.members.signup", lang),
        checking: t("public.members.checking", lang),
        signupOpen: registrationOpen(settings),
    };
}

/** The 404 page's own texts (components/NotFoundState). */
export interface NotFoundStrings {
    title: string;
    message: string;
    back: string;
}

export function notFoundStringsFor(lang: Language): NotFoundStrings {
    return {
        title: t("public.notFound.title", lang),
        message: t("public.notFound.message", lang),
        back: t("public.backHome", lang),
    };
}

/** 404 texts for a site, from its settings (`WPLANG`; nothing configured → English). */
export function notFoundStrings(settings: Record<string, unknown> | null | undefined): NotFoundStrings {
    return notFoundStringsFor(catalogueLanguage(resolveDocumentLanguage(settings).lang));
}

/** The labels of a single post's category and tag links (components/public/PostTerms). */
export interface PostTermsStrings {
    categories: string;
    tags: string;
}

export function postTermsStrings(settings: Record<string, unknown> | null | undefined): PostTermsStrings {
    const lang = catalogueLanguage(resolveDocumentLanguage(settings).lang);
    return { categories: t("public.post.categories", lang), tags: t("public.post.tags", lang) };
}

/** The public comment thread and form (components/CommentsSection). */
export interface CommentStrings {
    /** «Comments ({count})». */
    title: string;
    empty: string;
    loading: string;
    reply: string;
    formTitle: string;
    /** «You must be {link} to post a comment.» — `{link}` is replaced by the `loginLink` anchor. */
    loginRequired: string;
    loginLink: string;
    replyingTo: string;
    cancelReply: string;
    commentingAs: string;
    name: string;
    email: string;
    website: string;
    comment: string;
    honeypot: string;
    submit: string;
    submitting: string;
    required: string;
    published: string;
    pending: string;
    failed: string;
}

export const COMMENT_STRING_KEYS: readonly (keyof CommentStrings)[] = [
    "title", "empty", "loading", "reply", "formTitle", "loginRequired", "loginLink", "replyingTo", "cancelReply",
    "commentingAs", "name", "email", "website", "comment", "honeypot", "submit", "submitting", "required",
    "published", "pending", "failed",
];

export function commentStringsFor(lang: Language): CommentStrings {
    const out = {} as CommentStrings;
    for (const key of COMMENT_STRING_KEYS) out[key] = t(`public.comments.${key}`, lang);
    return out;
}

/** Comment texts for a site, from its settings (`WPLANG`; nothing configured → English). */
export function commentStrings(settings: Record<string, unknown> | null | undefined): CommentStrings {
    return commentStringsFor(catalogueLanguage(resolveDocumentLanguage(settings).lang));
}
