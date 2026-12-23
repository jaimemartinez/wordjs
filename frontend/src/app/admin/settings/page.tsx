"use client";

import { normalizeWeekStart, weekdayNames } from "@/lib/datePicker";
import { resetWeekStart } from "@/lib/useWeekStart";
import { useEffect, useState } from "react";
import Link from "next/link";
import { SITE_ADDRESS_SETTINGS_PATH } from "@/lib/siteAddress";
import { MEDIA_STORAGE_SETTINGS_PATH } from "@/lib/mediaStorage";

/** Settings → Network: turning the network of sites on and off (multisite). */
const NETWORK_SETTINGS_PATH = "/admin/settings/network";
import { settingsApi, accountMailApi, AccountMailStatus, MediaItem, postsApi, Post, rolesApi, Role } from "@/lib/api";
import { useI18n } from "@/contexts/I18nContext";
import MediaPickerModal from "@/components/MediaPickerModal";
import ModernSelect from "@/components/ModernSelect";
import { useModal } from "@/contexts/ModalContext";
import { useOptionalAuth } from "@/contexts/AuthContext";
import { withServerReason } from "@/lib/errorText";
import { isSignupSafeRole } from "@/lib/signupRoles";
import { PageHeader } from "@/components/ui";
import { DateTimeFormats, ImageSizes, ReadingExtras, SITE_BEHAVIOUR_DEFAULTS, WritingDiscussion, siteBehaviourFrom, type SiteBehaviourValues } from "./SiteBehaviourSettings";
import RedisServerPanel from "./RedisServerPanel";
import MapTileSettings, { mapTileProblem } from "./MapTileSettings";
import { resetSiteTiles } from "@/components/map/siteTiles";


/**
 * Locales offered in the picker. Mirrors backend/src/core/i18n.ts `languages` (the set WordJS ships
 * plural rules and translation loading for) plus the RTL locales that were the whole point of the
 * `dir` work — Hebrew, Persian and Urdu — so the feature is reachable from the UI and not only from
 * the API. Native names, because that is what a site owner recognises.
 */
const SITE_LOCALES: { value: string; label: string }[] = [
    { value: "en_US", label: "English (US)" },
    { value: "es_ES", label: "Español" },
    { value: "fr_FR", label: "Français" },
    { value: "de_DE", label: "Deutsch" },
    { value: "it_IT", label: "Italiano" },
    { value: "pt_BR", label: "Português do Brasil" },
    { value: "ru_RU", label: "Русский" },
    { value: "zh_CN", label: "简体中文" },
    { value: "ja", label: "日本語" },
    { value: "ko_KR", label: "한국어" },
    { value: "ar", label: "العربية" },
    { value: "he_IL", label: "עברית" },
    { value: "fa_IR", label: "فارسی" },
    { value: "ur", label: "اردو" },
];

/**
 * Un interruptor de la pantalla, leído del payload de ajustes.
 *
 * Hace falta porque una opción que EXISTE pero nunca se ha escrito vuelve como `null`, no como
 * `undefined`: la ruta hace `getOption(key)` para toda la lista y mete el resultado tal cual. El
 * `x !== undefined ? String(x) : defecto` que había aquí dejaba pasar ese `null` y lo convertía en
 * la cadena `"null"` — que no es `"1"`, así que el interruptor se pintaba APAGADO por defecto
 * (mal para `comments_enabled`, cuyo defecto es encendido) y, en cuanto alguien pulsaba «Guardar»,
 * escribía el literal `"null"` en la base de datos. Un valor ausente debe caer en su defecto y en
 * ningún otro sitio.
 */
export function boolSetting(value: unknown, fallback: "0" | "1"): string {
    if (value === undefined || value === null || value === "") return fallback;
    return String(value);
}

/** Every IANA time zone this browser knows (UTC first), plus the stored one if it is not among them. */
function timeZoneOptions(current: string): { value: string; label: string }[] {
    let zones: string[] = [];
    try { zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") || []; } catch { zones = []; }
    const list = ["UTC", ...zones.filter((z) => z !== "UTC")];
    if (current && !list.includes(current)) list.push(current);
    return list.map((z) => ({ value: z, label: z.replace(/_/g, " ") }));
}

export default function SettingsPage() {
    // Multisite: the site's addresses, the media storage and the object-cache switch are the NETWORK's —
    // a network administrator on the main site changes them (the server refuses everyone else). A single
    // site (no `network` on the user) is unchanged.
    const viewerNetwork = useOptionalAuth()?.user?.network;
    const networkToolsOffered = !viewerNetwork || (viewerNetwork.mainSite && viewerNetwork.networkAdmin);
    const isAdministrator = useOptionalAuth()?.user?.role === 'administrator';
    const { t, language } = useI18n();
    const [settings, setSettings] = useState({
        blogname: "",
        blogdescription: "",
        admin_email: "",
        posts_per_page: "10",
        site_logo: "",
        site_icon: "",
        homepage_id: "",
        comments_enabled: "1",
        users_can_register: "0",
        default_role: "subscriber",
        // Verificación de correo en el alta pública. Es ADMIN-ONLY (está en ALL_SETTINGS pero no en
        // PUBLIC_SETTINGS), así que solo llega por GET /settings/all — de ahí que se lea abajo desde
        // el mismo payload de administración que el resto.
        require_email_verification: "0",
        comment_registration: "0",
        // Settings → Discussion email notices (core/comment-notify); on by default, as in WordPress.
        comments_notify: "1",
        moderation_notify: "1",
        redis_cache_enabled: "0",
        // Settings → Media: the largest upload in MB ('' = the configured default). Zero config: it used
        // to be wordjs-config.json only.
        upload_max_size_mb: "",
        // Admin-only: resolve the author slugs migration 0017 retired (they were derived from the login).
        author_legacy_slugs: "0",
        WPLANG: "en_US",
        site_text_direction: "",
        timezone_string: "UTC",
        // The first day of the week of the admin's calendars (components/ui/DatePicker); WordPress's option.
        start_of_week: "1",
        // Settings → Maps: the tile server every map draws from ('' = OpenStreetMap) and its credit.
        map_tile_url: "",
        map_tile_attribution: "",
    });
    const [roles, setRoles] = useState<Record<string, Role>>({});
    // Reading / writing / discussion / media settings that had no control (QA M2-06), saved with the rest.
    const [behaviour, setBehaviour] = useState<SiteBehaviourValues>(SITE_BEHAVIOUR_DEFAULTS);
    // The upload limit that applies right now (derived on the server: the panel's value or the default).
    const [uploadLimitBytes, setUploadLimitBytes] = useState<number | null>(null);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [activePicker, setActivePicker] = useState<"logo" | "icon" | null>(null);
    const [pages, setPages] = useState<Post[]>([]);
    // null = not yet known; false = no mail provider registered → password recovery is unavailable.
    const [emailProviderAvailable, setEmailProviderAvailable] = useState<boolean | null>(null);
    // How a reset or verification link would be delivered right now (backend core/account-mail).
    const [accountMail, setAccountMail] = useState<AccountMailStatus | null>(null);

    useEffect(() => {
        loadSettings();
        loadPages();
        loadRoles();
        loadHealth();
    }, []);

    const loadHealth = async () => {
        try {
            const health = await settingsApi.getAdminHealth();
            // Fail CLOSED: a "password recovery unavailable" warning is a safety signal, so treat a
            // missing/undefined flag as "not available" and show the warning. `!== false` did the
            // opposite — an omitted flag silently hid the warning and let an admin believe recovery
            // works when it may not.
            setEmailProviderAvailable(health.email_provider_available === true);
        } catch (error) {
            console.error("Failed to load settings health:", error);
        }
        try {
            setAccountMail(await accountMailApi.status());
        } catch {
            // Not an administrator, or an older backend: the Email screen says the rest.
        }
    };

    const loadRoles = async () => {
        try {
            const data = await rolesApi.list();
            setRoles(data);
        } catch (error) {
            console.error("Failed to load roles:", error);
        }
    };

    const loadPages = async () => {
        try {
            const data = await postsApi.list('page');
            setPages(data);
        } catch (error) {
            console.error("Failed to load pages:", error);
        }
    };

    /**
     * SE LEE POR /settings/all, NO POR /settings.
     *
     * GET /settings devuelve ÚNICAMENTE `PUBLIC_SETTINGS`. Esta pantalla, sin embargo, pinta y
     * guarda claves que son admin-only a propósito: `admin_email` (fuera de lo público para que
     * nadie coseche la dirección), `redis_cache_enabled` y `require_email_verification`. Leídas del
     * endpoint público llegaban SIEMPRE `undefined`, así que el formulario las pintaba en su valor
     * por defecto — apagado, vacío — dijera lo que dijera la base de datos, y el primer guardado
     * escribía ese defecto encima del valor real. Un interruptor que miente en la dirección de
     * LECTURA es exactamente el defecto que ya se corrigió una vez en el backend para
     * `redis_cache_enabled`; corregirlo allí no bastaba mientras el formulario preguntase al sitio
     * equivocado.
     *
     * El respaldo a GET /settings existe porque /settings/all exige `isAdmin`: quien llegue aquí sin
     * ese rol ve al menos los ajustes públicos en vez de un formulario en blanco.
     */
    const loadSettings = async () => {
        try {
            let data: Record<string, string>;
            try {
                data = await settingsApi.getAll();
            } catch {
                data = await settingsApi.get();
            }
            setSettings({
                blogname: data.blogname || "",
                blogdescription: data.blogdescription || "",
                admin_email: data.admin_email || "",
                posts_per_page: data.posts_per_page || "10",
                site_logo: data.site_logo || "",
                site_icon: data.site_icon || "",
                homepage_id: data.homepage_id || "",
                comments_enabled: boolSetting(data.comments_enabled, "1"),
                users_can_register: boolSetting(data.users_can_register, "0"),
                default_role: data.default_role || "subscriber",
                require_email_verification: boolSetting(data.require_email_verification, "0"),
                comment_registration: boolSetting(data.comment_registration, "0"),
                comments_notify: boolSetting(data.comments_notify, "1"),
                moderation_notify: boolSetting(data.moderation_notify, "1"),
                redis_cache_enabled: boolSetting(data.redis_cache_enabled, "0"),
                upload_max_size_mb: data.upload_max_size_mb === undefined || data.upload_max_size_mb === null ? "" : String(data.upload_max_size_mb),
                author_legacy_slugs: boolSetting(data.author_legacy_slugs, "0"),
                WPLANG: data.WPLANG || "en_US",
                site_text_direction: data.site_text_direction || "",
                timezone_string: data.timezone_string || "UTC",
                start_of_week: String(normalizeWeekStart((data as Record<string, unknown>).start_of_week)),
                map_tile_url: typeof data.map_tile_url === "string" ? data.map_tile_url : "",
                map_tile_attribution: typeof data.map_tile_attribution === "string" ? data.map_tile_attribution : "",
            });
            setBehaviour(siteBehaviourFrom(data as Record<string, unknown>));
            const effective = Number((data as Record<string, unknown>).upload_max_bytes);
            setUploadLimitBytes(Number.isFinite(effective) && effective > 0 ? effective : null);
        } catch (error) {
            console.error("Failed to load settings:", error);
        }
    };

    const { alert } = useModal();

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const mapProblem = mapTileProblem(settings);
        if (mapProblem) {
            await alert(t(mapProblem));
            return;
        }
        setSaving(true);
        setSaved(false);

        try {
            await settingsApi.update({ ...settings, ...behaviour });
            resetWeekStart(settings.start_of_week);
            resetSiteTiles(settings);
            setSaved(true);
            setTimeout(() => setSaved(false), 3000);
        } catch (error) {
            console.error("Failed to save settings:", error);
            await alert(withServerReason(t('settings.save.failed'), error));
        } finally {
            setSaving(false);
        }
    };

    const handleSelectMedia = (media: MediaItem) => {
        if (activePicker === "logo") {
            setSettings({ ...settings, site_logo: media.sourceUrl || media.guid });
        } else if (activePicker === "icon") {
            setSettings({ ...settings, site_icon: media.sourceUrl || media.guid });
        }
        setActivePicker(null);
    };

    return (
        <div className="px-4 py-6 sm:p-8 md:p-12 h-full overflow-auto bg-gray-50/50">
            <div className="max-w-4xl mx-auto">
                <PageHeader
                    title={t('settings.title')}
                    subtitle={t('settings.general')}
                />

                {/* Account email (password reset and verification) has its own rule and its own screen:
                    the built-in SMTP transport, or a provider plugin only when allowed by name
                    (backend core/account-mail). The banner says which way a reset link would go now. */}
                {accountMail && accountMail.route !== "core" && (
                    <div data-testid="account-mail-banner" className={`mb-8 flex items-start gap-4 rounded-3xl border-2 px-6 py-5 ${accountMail.route === "provider" ? "border-rose-100 bg-rose-50/60" : "border-amber-100 bg-amber-50/60"}`}>
                        <i className={`fa-solid fa-triangle-exclamation text-xl mt-0.5 ${accountMail.route === "provider" ? "text-rose-500" : "text-amber-500"}`}></i>
                        <div>
                            <h3 className="text-sm font-bold text-gray-900">
                                {accountMail.route === "provider" ? t('accountMail.bannerProviderTitle').replace('{plugin}', accountMail.provider || '') : t('accountMail.bannerNoneTitle')}
                            </h3>
                            <p className="text-sm text-gray-700 mt-1 leading-relaxed">
                                {accountMail.route === "provider" ? t('accountMail.bannerProviderHelp') : t('accountMail.bannerNoneHelp')}
                            </p>
                        </div>
                    </div>
                )}

                <div className="mb-8 flex flex-col lg:flex-row lg:items-center justify-between gap-4 rounded-3xl border-2 border-gray-50 bg-white px-6 py-5 shadow-xl shadow-gray-100/50">
                    <div className="flex min-w-0 flex-1 items-start gap-4">
                        <i className="fa-solid fa-envelope-circle-check text-blue-500 text-xl mt-0.5" aria-hidden="true"></i>
                        <div>
                            <h2 className="text-sm font-bold text-gray-900">{t('accountMail.title')}</h2>
                            <p className="text-sm text-gray-500 mt-1 leading-relaxed">{t('accountMail.cardHelp')}</p>
                        </div>
                    </div>
                    <Link
                        href="/admin/settings/email"
                        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 py-3 text-sm font-bold text-white hover:bg-gray-800 whitespace-nowrap"
                    >
                        {t('accountMail.open')} <i className="fa-solid fa-arrow-right" aria-hidden="true"></i>
                    </Link>
                </div>

                <div className="mb-8 flex flex-col lg:flex-row lg:items-center justify-between gap-4 rounded-3xl border-2 border-gray-50 bg-white px-6 py-5 shadow-xl shadow-gray-100/50">
                    <div className="flex min-w-0 flex-1 items-start gap-4">
                        <i className="fa-solid fa-envelope-open-text text-blue-500 text-xl mt-0.5" aria-hidden="true"></i>
                        <div>
                            <h2 className="text-sm font-bold text-gray-900">{t('emails.title')}</h2>
                            <p className="text-sm text-gray-500 mt-1 leading-relaxed">{t('emails.cardHelp')}</p>
                        </div>
                    </div>
                    <Link
                        href="/admin/settings/email-templates"
                        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 py-3 text-sm font-bold text-white hover:bg-gray-800 whitespace-nowrap"
                    >
                        {t('emails.open')} <i className="fa-solid fa-arrow-right" aria-hidden="true"></i>
                    </Link>
                </div>

                {/* The site address has its own screen: every change there is sudo-gated, audited and
                    notified, so it is deliberately NOT a field of this bulk form (PUT /settings refuses
                    siteurl/home). */}
                {networkToolsOffered && (<>
                <div className="mb-8 flex flex-col lg:flex-row lg:items-center justify-between gap-4 rounded-3xl border-2 border-gray-50 bg-white px-6 py-5 shadow-xl shadow-gray-100/50">
                    <div className="flex min-w-0 flex-1 items-start gap-4">
                        <i className="fa-solid fa-globe text-blue-500 text-xl mt-0.5" aria-hidden="true"></i>
                        <div>
                            <h2 className="text-sm font-bold text-gray-900">{t('settings.siteAddress.title')}</h2>
                            <p className="text-sm text-gray-500 mt-1 leading-relaxed">{t('settings.siteAddress.help')}</p>
                        </div>
                    </div>
                    <Link
                        href={SITE_ADDRESS_SETTINGS_PATH}
                        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 py-3 text-sm font-bold text-white hover:bg-gray-800 whitespace-nowrap"
                    >
                        {t('settings.siteAddress.open')} <i className="fa-solid fa-arrow-right" aria-hidden="true"></i>
                    </Link>
                </div>

                {/* Media storage has its own screen too: it holds write-only bucket credentials and the
                    offload/restore of the existing library (backend/src/routes/media-storage.ts). */}
                <div className="mb-8 flex flex-col lg:flex-row lg:items-center justify-between gap-4 rounded-3xl border-2 border-gray-50 bg-white px-6 py-5 shadow-xl shadow-gray-100/50">
                    <div className="flex min-w-0 flex-1 items-start gap-4">
                        <i className="fa-solid fa-cloud-arrow-up text-blue-500 text-xl mt-0.5" aria-hidden="true"></i>
                        <div>
                            <h2 className="text-sm font-bold text-gray-900">{t('settings.mediaStorage.title')}</h2>
                            <p className="text-sm text-gray-500 mt-1 leading-relaxed">{t('settings.mediaStorage.help')}</p>
                        </div>
                    </div>
                    <Link
                        href={MEDIA_STORAGE_SETTINGS_PATH}
                        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 py-3 text-sm font-bold text-white hover:bg-gray-800 whitespace-nowrap"
                    >
                        {t('settings.mediaStorage.open')} <i className="fa-solid fa-arrow-right" aria-hidden="true"></i>
                    </Link>
                </div>

                {/* The network of sites (multisite) is turned on and off from its own screen: the switch asks
                    for the password and a two-factor code and restarts the backend by itself
                    (backend routes/network.ts /setup, /enable, /disable). Administrators only. */}
                {isAdministrator && (
                <div className="mb-8 flex flex-col lg:flex-row lg:items-center justify-between gap-4 rounded-3xl border-2 border-gray-50 bg-white px-6 py-5 shadow-xl shadow-gray-100/50">
                    <div className="flex min-w-0 flex-1 items-start gap-4">
                        <i className="fa-solid fa-sitemap text-blue-500 text-xl mt-0.5" aria-hidden="true"></i>
                        <div>
                            <h2 className="text-sm font-bold text-gray-900">{t('settings.network.title')}</h2>
                            <p className="text-sm text-gray-500 mt-1 leading-relaxed">{t('settings.network.help')}</p>
                        </div>
                    </div>
                    <Link
                        href={NETWORK_SETTINGS_PATH}
                        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 py-3 text-sm font-bold text-white hover:bg-gray-800 whitespace-nowrap"
                    >
                        {t('settings.network.open')} <i className="fa-solid fa-arrow-right" aria-hidden="true"></i>
                    </Link>
                </div>
                )}
                </>)}

                <form onSubmit={handleSubmit} className="space-y-8">
                    {/* General Settings Section */}
                    <div className="bg-white rounded-3xl md:rounded-[40px] shadow-xl shadow-gray-100/50 border-2 border-gray-50 overflow-hidden">
                        <div className="px-8 py-6 border-b border-gray-50 bg-gray-50/30">
                            <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                                <i className="fa-solid fa-gear text-blue-500"></i> {t('settings.general')}
                            </h2>
                        </div>
                        <div className="p-8 space-y-8">
                            {/* Logo Config */}
                            <div className="flex flex-col md:flex-row gap-8 items-start md:items-center">
                                <div className="relative group">
                                    {settings.site_logo ? (
                                        <div className="h-32 w-32 shrink-0 bg-white rounded-2xl shadow-inner border-2 border-dashed border-gray-200 flex items-center justify-center p-2 relative overflow-hidden group-hover:border-blue-400 transition-colors">
                                            <img
                                                src={settings.site_logo}
                                                alt={t('settings.site.logo')}
                                                className="max-h-full max-w-full object-contain"
                                            />
                                            <button
                                                type="button"
                                                onClick={() => setSettings({ ...settings, site_logo: "" })}
                                                aria-label={t('settings.remove.logo')}
                                                title={t('settings.remove.logo')}
                                                className="absolute top-2 right-2 bg-red-500 text-white rounded-full w-6 h-6 flex items-center justify-center shadow-lg opacity-100 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity transform hover:scale-110"
                                            >
                                                <i className="fa-solid fa-xmark text-xs" aria-hidden="true"></i>
                                            </button>
                                        </div>
                                    ) : (
                                        <div className="h-32 w-32 shrink-0 bg-gray-50 rounded-2xl border-2 border-dashed border-gray-200 flex flex-col items-center justify-center text-gray-400 group-hover:border-blue-400 group-hover:bg-blue-50/30 transition-all">
                                            <i className="fa-solid fa-image text-3xl mb-2"></i>
                                            <span className="text-[11px] uppercase font-bold tracking-widest">{t('settings.no.logo')}</span>
                                        </div>
                                    )}
                                </div>
                                <div className="flex-1">
                                    <h3 className="text-sm font-bold text-gray-900 mb-2">{t('settings.site.logo')}</h3>
                                    <p className="text-sm text-gray-500 mb-4 leading-relaxed">{t('settings.site.logo.help')}</p>
                                    <button
                                        type="button"
                                        onClick={() => setActivePicker("logo")}
                                        className="bg-white hover:bg-gray-50 text-gray-700 font-bold px-5 py-2.5 rounded-xl border-2 border-gray-100 transition-all flex items-center gap-2 text-sm shadow-sm"
                                    >
                                        <i className="fa-solid fa-cloud-arrow-up text-blue-500"></i>
                                        {settings.site_logo ? t('settings.change.logo') : t('settings.select.logo')}
                                    </button>
                                </div>
                            </div>

                            {/* Favicon Config */}
                            <div className="flex flex-col md:flex-row gap-8 items-start md:items-center pt-8 border-t border-gray-50">
                                <div className="relative group">
                                    {settings.site_icon ? (
                                        <div className="h-20 w-20 shrink-0 bg-white rounded-2xl shadow-inner border-2 border-dashed border-gray-200 flex items-center justify-center p-2 relative overflow-hidden group-hover:border-purple-400 transition-colors">
                                            <img
                                                src={settings.site_icon}
                                                alt={t('settings.site.icon')}
                                                className="max-h-full max-w-full object-contain"
                                            />
                                            <button
                                                type="button"
                                                onClick={() => setSettings({ ...settings, site_icon: "" })}
                                                aria-label={t('settings.remove.icon')}
                                                title={t('settings.remove.icon')}
                                                className="absolute top-1 right-1 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center shadow-lg opacity-100 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity transform hover:scale-110"
                                            >
                                                <i className="fa-solid fa-xmark text-[11px]" aria-hidden="true"></i>
                                            </button>
                                        </div>
                                    ) : (
                                        <div className="h-20 w-20 shrink-0 bg-gray-50 rounded-2xl border-2 border-dashed border-gray-200 flex flex-col items-center justify-center text-gray-400 group-hover:border-purple-400 group-hover:bg-purple-50/30 transition-all">
                                            <i className="fa-solid fa-gem text-xl mb-1"></i>
                                            <span className="text-[11px] leading-tight uppercase font-bold tracking-wide text-center">{t('settings.no.icon')}</span>
                                        </div>
                                    )}
                                </div>
                                <div className="flex-1">
                                    <h3 className="text-sm font-bold text-gray-900 mb-2">{t('settings.site.icon')}</h3>
                                    <p className="text-sm text-gray-500 mb-4 leading-relaxed">{t('settings.site.icon.help')}</p>
                                    <button
                                        type="button"
                                        onClick={() => setActivePicker("icon")}
                                        className="bg-white hover:bg-gray-50 text-gray-700 font-bold px-5 py-2.5 rounded-xl border-2 border-gray-100 transition-all flex items-center gap-2 text-sm shadow-sm"
                                    >
                                        <i className="fa-solid fa-wand-magic-sparkles text-purple-500"></i>
                                        {settings.site_icon ? t('settings.change.icon') : t('settings.select.icon')}
                                    </button>
                                </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                                <div className="space-y-2">
                                    <label htmlFor="settings-site-title" className="text-sm font-bold text-gray-700 flex items-center gap-2">
                                        {t('settings.site.title')}
                                    </label>
                                    <div className="relative group">
                                        <i className="fa-solid fa-signature absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-blue-500 transition-colors"></i>
                                        <input id="settings-site-title"
                                            type="text"
                                            value={settings.blogname}
                                            onChange={(e) => setSettings({ ...settings, blogname: e.target.value })}
                                            className="w-full pl-12 pr-4 py-3.5 bg-gray-50/50 border border-gray-200 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none"
                                            placeholder={t('settings.site.title.placeholder')}
                                        />
                                    </div>
                                </div>

                                <div className="space-y-2">
                                    <label htmlFor="settings-tagline" className="text-sm font-bold text-gray-700 flex items-center gap-2">
                                        {t('settings.tagline')}
                                    </label>
                                    <div className="relative group">
                                        <i className="fa-solid fa-quote-left absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-blue-500 transition-colors"></i>
                                        <input id="settings-tagline"
                                            type="text"
                                            value={settings.blogdescription}
                                            onChange={(e) => setSettings({ ...settings, blogdescription: e.target.value })}
                                            className="w-full pl-12 pr-4 py-3.5 bg-gray-50/50 border border-gray-200 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none"
                                            placeholder={t('settings.tagline.placeholder')}
                                        />
                                    </div>
                                </div>

                                <div className="space-y-2 md:col-span-2">
                                    <label htmlFor="settings-admin-email" className="text-sm font-bold text-gray-700 flex items-center gap-2">
                                        {t('settings.admin.email')}
                                    </label>
                                    <div className="relative group">
                                        <i className="fa-solid fa-envelope absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-blue-500 transition-colors"></i>
                                        <input id="settings-admin-email"
                                            type="email"
                                            value={settings.admin_email}
                                            onChange={(e) => setSettings({ ...settings, admin_email: e.target.value })}
                                            className="w-full pl-12 pr-4 py-3.5 bg-gray-50/50 border border-gray-200 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none"
                                            placeholder="admin@example.com"
                                        />
                                    </div>
                                    <p className="text-xs text-gray-400 mt-1">{t('settings.admin.email.help')}</p>
                                </div>

                                {/* Site locale + writing direction — the two options that become
                                    <html lang> and <html dir> (frontend/src/lib/documentLanguage.ts).
                                    The locale list is short and curated rather than fetched: it is a
                                    convenience, not the authority. The backend accepts any well-formed
                                    language tag (routes/settings.ts SETTING_VALIDATORS), so a site on
                                    an unlisted locale can still set it through the API. */}
                                <div className="space-y-2">
                                    <ModernSelect
                                        label={t('settings.site.language')}
                                        value={settings.WPLANG}
                                        onChange={(e) => setSettings({ ...settings, WPLANG: e.target.value })}
                                        options={SITE_LOCALES.map((l) => ({ value: l.value, label: l.label }))}
                                    />
                                    <p className="text-xs text-gray-400 mt-1">{t('settings.site.language.help')}</p>
                                </div>

                                {/* The site's time zone: the public site prints post and comment dates in it
                                    (lib/public/siteDate). Stored as an IANA name, validated by the backend. */}
                                <div className="space-y-2">
                                    <ModernSelect
                                        label={t('settings.site.timezone')}
                                        value={settings.timezone_string}
                                        onChange={(e) => setSettings({ ...settings, timezone_string: e.target.value })}
                                        options={timeZoneOptions(settings.timezone_string)}
                                    />
                                    <p className="text-xs text-gray-400 mt-1">{t('settings.site.timezone.help')}</p>
                                </div>

                                <DateTimeFormats values={behaviour} onChange={setBehaviour} />

                                {/* The admin calendars' first day of the week (start_of_week, 0 = Sunday). */}
                                <div className="space-y-2">
                                    <ModernSelect
                                        label={t('settings.site.weekStart')}
                                        value={settings.start_of_week}
                                        onChange={(e) => setSettings({ ...settings, start_of_week: e.target.value })}
                                        options={weekdayNames(language, 0).map((d, i) => ({ value: String(i), label: d.long.charAt(0).toLocaleUpperCase() + d.long.slice(1) }))}
                                    />
                                    <p className="text-xs text-gray-400 mt-1">{t('settings.site.weekStart.help')}</p>
                                </div>

                                <div className="space-y-2">
                                    <ModernSelect
                                        label={t('settings.text.direction')}
                                        value={settings.site_text_direction}
                                        onChange={(e) => setSettings({ ...settings, site_text_direction: e.target.value })}
                                        options={[
                                            { value: "", label: t('settings.text.direction.derived') },
                                            { value: "ltr", label: t('settings.text.direction.ltr') },
                                            { value: "rtl", label: t('settings.text.direction.rtl') },
                                            { value: "auto", label: t('settings.text.direction.auto') },
                                        ]}
                                    />
                                    <p className="text-xs text-gray-400 mt-1">{t('settings.text.direction.help')}</p>
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Content Settings Section */}
                    <div className="bg-white rounded-3xl md:rounded-[40px] shadow-xl shadow-gray-100/50 border-2 border-gray-50 overflow-hidden">
                        <div className="px-8 py-6 border-b border-gray-50 bg-gray-50/30">
                            <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                                <i className="fa-solid fa-book-open text-purple-500"></i> {t('settings.reading.discussion')}
                            </h2>
                        </div>
                        <div className="p-8 space-y-8">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                                <div className="space-y-2">
                                    <ModernSelect
                                        label={t('settings.homepage.display')}
                                        value={settings.homepage_id}
                                        onChange={(e) => setSettings({ ...settings, homepage_id: e.target.value })}
                                        options={[
                                            { value: "", label: t('settings.homepage.default') },
                                            ...pages.map((page) => ({ value: page.id, label: page.title }))
                                        ]}
                                    />
                                </div>

                                <div className="space-y-2">
                                    <label htmlFor="settings-posts-per-page" className="text-sm font-bold text-gray-700">{t('settings.posts.per.page')}</label>
                                    <input id="settings-posts-per-page"
                                        type="number"
                                        value={settings.posts_per_page}
                                        onChange={(e) => setSettings({ ...settings, posts_per_page: e.target.value })}
                                        className="w-full px-4 py-3.5 bg-gray-50/50 border border-gray-200 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none"
                                    />
                                </div>
                            </div>

                            <ReadingExtras values={behaviour} onChange={setBehaviour} pages={pages} homepageId={settings.homepage_id ? String(settings.homepage_id) : ""} />

                            <div className="p-5 bg-blue-50/50 rounded-2xl border border-blue-100 space-y-4 group hover:bg-blue-100/50 transition-colors">
                                <div className="flex items-center justify-between gap-6">
                                    <div className="flex gap-4 items-center">
                                        <div className="bg-white p-3 rounded-xl shadow-sm border border-blue-200 text-blue-600">
                                            <i className="fa-solid fa-user-plus text-xl"></i>
                                        </div>
                                        <div>
                                            <h4 className="text-sm font-bold text-gray-900">{t('settings.membership')}</h4>
                                            <p className="text-xs text-gray-500 mt-0.5">{t('settings.membership.help')}</p>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        role="switch"
                                        aria-checked={settings.users_can_register === "1"}
                                        aria-label={t('settings.membership')}
                                        onClick={() => setSettings({ ...settings, users_can_register: settings.users_can_register === "1" ? "0" : "1" })}
                                        className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 ${settings.users_can_register === "1" ? 'bg-blue-500' : 'bg-gray-200'}`}
                                    >
                                        <span
                                            className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform duration-200 ease-in-out ${settings.users_can_register === "1" ? 'translate-x-6' : 'translate-x-1'}`}
                                        />
                                    </button>
                                </div>

                                {settings.users_can_register === "1" && (
                                    <div className="pl-16 pt-2 animate-in fade-in slide-in-from-top-2 duration-300">
                                        <ModernSelect
                                            label={t('settings.new.user.role')}
                                            value={settings.default_role}
                                            onChange={(e) => setSettings({ ...settings, default_role: e.target.value })}
                                            // Only roles that cannot run the site: the server refuses the rest.
                                            options={Object.entries(roles).filter(([slug, role]) => isSignupSafeRole(slug, role)).map(([slug, role]) => ({
                                                value: slug,
                                                label: role.name
                                            }))}
                                        />
                                    </div>
                                )}
                            </div>

                            {/*
                              * Verificación de correo en el alta pública (`require_email_verification`).
                              *
                              * Va pegado al interruptor de registro porque es su compañero: la ruta de alta
                              * ya sabía crear la cuenta sin verificar, mintar el enlace y enviarlo, y
                              * /verify-email ya sabe consumirlo — lo único que faltaba era poder encenderlo
                              * sin llamar a la API a mano.
                              *
                              * Se enseña SIEMPRE, también con el registro cerrado, para que se pueda dejar
                              * configurado ANTES de abrir las altas y no después. Los dos avisos de abajo
                              * dicen la verdad sobre cuándo la opción no hace nada, en lugar de dejar un
                              * interruptor encendido que el backend ignora: sin proveedor de correo el
                              * propio backend resuelve esto como APAGADO (falla cerrado), porque un enlace
                              * que nadie puede enviar dejaría cada cuenta nueva encerrada para siempre.
                              */}
                            <div className="p-5 bg-indigo-50/50 rounded-2xl border border-indigo-100 space-y-4 group hover:bg-indigo-100/50 transition-colors">
                                <div className="flex items-center justify-between gap-6">
                                    <div className="flex gap-4 items-center">
                                        <div className="bg-white p-3 rounded-xl shadow-sm border border-indigo-200 text-indigo-600">
                                            <i className="fa-solid fa-envelope-circle-check text-xl"></i>
                                        </div>
                                        <div>
                                            <h4 className="text-sm font-bold text-gray-900">{t("settings.verifyEmail.title")}</h4>
                                            <p className="text-xs text-gray-500 mt-0.5">
                                                {t("settings.verifyEmail.hint")}
                                            </p>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        role="switch"
                                        aria-checked={settings.require_email_verification === "1"}
                                        aria-label={t("settings.verifyEmail.title")}
                                        onClick={() => setSettings({ ...settings, require_email_verification: settings.require_email_verification === "1" ? "0" : "1" })}
                                        className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 ${settings.require_email_verification === "1" ? 'bg-indigo-500' : 'bg-gray-200'}`}
                                    >
                                        <span
                                            className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform duration-200 ease-in-out ${settings.require_email_verification === "1" ? 'translate-x-6' : 'translate-x-1'}`}
                                        />
                                    </button>
                                </div>

                                {settings.require_email_verification === "1" && (accountMail ? !accountMail.ready : emailProviderAvailable === false) && (
                                    <p className="pl-16 text-xs text-amber-800 leading-relaxed">
                                        <i className="fa-solid fa-triangle-exclamation mr-1.5"></i>
                                        El sitio no puede enviar correo de cuenta (Ajustes → Correo de la cuenta), así que esta opción queda inactiva: el sitio no
                                        puede enviar el enlace y las cuentas nuevas seguirán entrando sin verificar.
                                    </p>
                                )}
                                {settings.require_email_verification === "1" && settings.users_can_register !== "1" && (
                                    <p className="pl-16 text-xs text-gray-500 leading-relaxed">
                                        Solo afecta al alta pública, que ahora mismo está desactivada. Las cuentas que crea la
                                        administración no necesitan confirmación.
                                    </p>
                                )}
                            </div>

                            <div className="p-5 bg-amber-50 rounded-2xl border border-amber-100 flex items-center justify-between gap-6 group hover:bg-amber-100/50 transition-colors">
                                <div className="flex gap-4 items-center">
                                    <div className="bg-white p-3 rounded-xl shadow-sm border border-amber-200 text-amber-600">
                                        <i className="fa-solid fa-comments text-xl"></i>
                                    </div>
                                    <div>
                                        <h4 className="text-sm font-bold text-gray-900">{t('settings.comments.enable')}</h4>
                                        <p className="text-xs text-gray-500 mt-0.5">{t('settings.comments.enable.help')}</p>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={settings.comments_enabled === "1"}
                                    aria-label={t('settings.comments.enable')}
                                    onClick={() => setSettings({ ...settings, comments_enabled: settings.comments_enabled === "1" ? "0" : "1" })}
                                    className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-amber-500 focus:ring-offset-2 ${settings.comments_enabled === "1" ? 'bg-amber-500' : 'bg-gray-200'}`}
                                >
                                    <span
                                        className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform duration-200 ease-in-out ${settings.comments_enabled === "1" ? 'translate-x-6' : 'translate-x-1'}`}
                                    />
                                </button>
                            </div>

                            <div className="p-5 bg-emerald-50/50 rounded-2xl border border-emerald-100 flex items-center justify-between gap-6 group hover:bg-emerald-100/50 transition-colors">
                                <div className="flex gap-4 items-center">
                                    <div className="bg-white p-3 rounded-xl shadow-sm border border-emerald-200 text-emerald-600">
                                        <i className="fa-solid fa-user-lock text-xl"></i>
                                    </div>
                                    <div>
                                        <h4 className="text-sm font-bold text-gray-900">{t('settings.comments.registered')}</h4>
                                        <p className="text-xs text-gray-500 mt-0.5">{t('settings.comments.registered.help')}</p>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={settings.comment_registration === "1"}
                                    aria-label={t('settings.comments.registered')}
                                    onClick={() => setSettings({ ...settings, comment_registration: settings.comment_registration === "1" ? "0" : "1" })}
                                    className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2 ${settings.comment_registration === "1" ? 'bg-emerald-500' : 'bg-gray-200'}`}
                                >
                                    <span
                                        className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform duration-200 ease-in-out ${settings.comment_registration === "1" ? 'translate-x-6' : 'translate-x-1'}`}
                                    />
                                </button>
                            </div>

                            <div className="p-5 bg-sky-50/50 rounded-2xl border border-sky-100 space-y-3" data-testid="comment-notify">
                                <div className="flex gap-4 items-center">
                                    <div className="bg-white p-3 rounded-xl shadow-sm border border-sky-200 text-sky-600">
                                        <i className="fa-solid fa-envelope-open-text text-xl"></i>
                                    </div>
                                    <h4 className="text-sm font-bold text-gray-900">{t('settings.comments.notify')}</h4>
                                </div>
                                {([['moderation_notify', 'settings.comments.notifyModeration'], ['comments_notify', 'settings.comments.notifyAuthor']] as const).map(([key, label]) => (
                                    <div key={key} className="flex items-center justify-between gap-6 pl-16">
                                        <p className="text-xs text-gray-700">{t(label)}</p>
                                        <button
                                            type="button"
                                            role="switch"
                                            aria-checked={(settings as any)[key] === "1"}
                                            aria-label={t(label)}
                                            onClick={() => setSettings({ ...settings, [key]: (settings as any)[key] === "1" ? "0" : "1" })}
                                            className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-sky-500 focus:ring-offset-2 ${(settings as any)[key] === "1" ? 'bg-sky-500' : 'bg-gray-200'}`}
                                        >
                                            <span className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform duration-200 ease-in-out ${(settings as any)[key] === "1" ? 'translate-x-6' : 'translate-x-1'}`} />
                                        </button>
                                    </div>
                                ))}
                                {emailProviderAvailable === false && (
                                    <p className="pl-16 text-xs text-amber-800"><i className="fa-solid fa-triangle-exclamation mr-1.5"></i>{t('settings.comments.notify.noMail')}</p>
                                )}
                            </div>

                            {/*
                              * Old author URLs (`author_legacy_slugs`). The slugs migration 0017 retired were
                              * derived from each author's LOGIN, so resolving them confirms that login to
                              * anyone who guesses it. Off by default; turning it on is an informed choice,
                              * so the warning is always visible, not only after the switch is flipped.
                              */}
                            <div className="p-5 bg-rose-50/50 rounded-2xl border border-rose-100 space-y-3 group hover:bg-rose-100/50 transition-colors" data-testid="author-legacy-slugs">
                                <div className="flex items-center justify-between gap-6">
                                    <div className="flex gap-4 items-center">
                                        <div className="bg-white p-3 rounded-xl shadow-sm border border-rose-200 text-rose-600">
                                            <i className="fa-solid fa-link-slash text-xl"></i>
                                        </div>
                                        <div>
                                            <h4 className="text-sm font-bold text-gray-900">{t('settings.authorLegacySlugs')}</h4>
                                            <p className="text-xs text-gray-500 mt-0.5">{t('settings.authorLegacySlugs.help')}</p>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        role="switch"
                                        aria-checked={settings.author_legacy_slugs === "1"}
                                        aria-label={t('settings.authorLegacySlugs')}
                                        onClick={() => setSettings({ ...settings, author_legacy_slugs: settings.author_legacy_slugs === "1" ? "0" : "1" })}
                                        className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-rose-500 focus:ring-offset-2 ${settings.author_legacy_slugs === "1" ? 'bg-rose-500' : 'bg-gray-200'}`}
                                    >
                                        <span
                                            className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform duration-200 ease-in-out ${settings.author_legacy_slugs === "1" ? 'translate-x-6' : 'translate-x-1'}`}
                                        />
                                    </button>
                                </div>
                                <p className="pl-16 text-xs text-rose-800 leading-relaxed">
                                    <i className="fa-solid fa-triangle-exclamation mr-1.5"></i>
                                    {t('settings.authorLegacySlugs.warning')}
                                </p>
                            </div>
                        </div>
                    </div>
                    <WritingDiscussion values={behaviour} onChange={setBehaviour} />

                    {/* Media Section */}
                    <div className="bg-white rounded-3xl md:rounded-[40px] shadow-xl shadow-gray-100/50 border-2 border-gray-50 overflow-hidden" data-testid="settings-media">
                        <div className="px-8 py-6 border-b border-gray-50 bg-gray-50/30">
                            <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                                <i className="fa-solid fa-photo-film text-pink-500" aria-hidden="true"></i> {t('settings.media.title')}
                            </h2>
                        </div>
                        <div className="p-8 space-y-2 max-w-md">
                            <label htmlFor="settings-upload-max" className="text-sm font-bold text-gray-700">{t('settings.media.maxUpload')}</label>
                            <input
                                id="settings-upload-max"
                                type="number"
                                min={1}
                                max={2048}
                                inputMode="numeric"
                                value={settings.upload_max_size_mb}
                                placeholder={t('settings.media.maxUpload.default')}
                                onChange={(e) => setSettings({ ...settings, upload_max_size_mb: e.target.value })}
                                className="w-full px-4 py-3.5 bg-gray-50/50 border border-gray-200 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none"
                            />
                            <p className="text-xs text-gray-500">
                                {t('settings.media.maxUpload.help')}
                                {uploadLimitBytes ? " " + t('settings.media.maxUpload.current').replace('{mb}', String(Math.round((uploadLimitBytes / 1048576) * 10) / 10)) : ''}
                            </p>
                        </div>
                        <ImageSizes values={behaviour} onChange={setBehaviour} />
                    </div>

                    <MapTileSettings
                        values={{ map_tile_url: settings.map_tile_url, map_tile_attribution: settings.map_tile_attribution }}
                        onChange={(v) => setSettings({ ...settings, ...v })}
                    />

                    {/* Performance Section */}
                    <div className="bg-white rounded-3xl md:rounded-[40px] shadow-xl shadow-gray-100/50 border-2 border-gray-50 overflow-hidden">
                        <div className="px-8 py-6 border-b border-gray-50 bg-gray-50/30">
                            <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                                <i className="fa-solid fa-bolt text-amber-500"></i> {t('settings.performance.cache')}
                            </h2>
                        </div>
                        <div className="p-8 space-y-8">
                            <div className="p-5 bg-blue-50/30 rounded-2xl border border-blue-100 flex items-center justify-between gap-6 group hover:bg-blue-100/50 transition-colors">
                                <div className="flex gap-4 items-center">
                                    <div className="bg-white p-3 rounded-xl shadow-sm border border-blue-200 text-blue-600">
                                        <i className="fa-solid fa-server text-xl"></i>
                                    </div>
                                    <div>
                                        <h4 className="text-sm font-bold text-gray-900">{t('settings.redis.cache')}</h4>
                                        <p className="text-xs text-gray-500 mt-0.5">{t('settings.redis.cache.help')}</p>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={settings.redis_cache_enabled === "1"}
                                    aria-label={t('settings.redis.cache')}
                                    disabled={!networkToolsOffered}
                                    data-network-only={networkToolsOffered ? undefined : ""}
                                    onClick={() => setSettings({ ...settings, redis_cache_enabled: settings.redis_cache_enabled === "1" ? "0" : "1" })}
                                    className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed ${settings.redis_cache_enabled === "1" ? 'bg-blue-500' : 'bg-gray-200'}`}
                                >
                                    <span
                                        className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform duration-200 ease-in-out ${settings.redis_cache_enabled === "1" ? 'translate-x-6' : 'translate-x-1'}`}
                                    />
                                </button>
                            </div>

                            {/* The real state of the connection and the server to use (QA M2-09): the old tip
                                said «Redis is active» whenever the switch was on, server or no server. */}
                            {networkToolsOffered && <RedisServerPanel cacheOn={settings.redis_cache_enabled === "1"} />}
                        </div>
                    </div>



                    <div className="flex items-center justify-end gap-4 pt-4 pb-12">
                        {saved && (
                            <span className="text-sm font-bold text-emerald-600 flex items-center gap-2 animate-bounce">
                                <i className="fa-solid fa-circle-check"></i> {t('settings.saved.success')}
                            </span>
                        )}
                        <button
                            type="submit"
                            disabled={saving}
                            className="bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white px-10 py-4 rounded-2xl font-bold transition-all flex items-center gap-3 shadow-lg shadow-blue-200 hover:shadow-blue-300 transform hover:-translate-y-0.5 active:translate-y-0 active:shadow-md"
                        >
                            {saving ? (
                                <i className="fa-solid fa-spinner fa-spin"></i>
                            ) : (
                                <i className="fa-solid fa-floppy-disk"></i>
                            )}
                            {saving ? t('settings.saving') : t('settings.save')}
                        </button>
                    </div>
                </form>
            </div>

            <MediaPickerModal
                isOpen={activePicker !== null}
                onClose={() => setActivePicker(null)}
                onSelect={handleSelectMedia}
                // The logo and the icon are images.
                mimeType="image"
            />
        </div>
    );
}
