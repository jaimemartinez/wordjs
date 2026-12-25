/**
 * WordJS - Settings Routes
 * /api/v1/settings/*
 */

import type { Request, Response } from 'express';

const express = require('express');
const router = express.Router();
const { getOption, updateOption } = require('../core/options');
const { getActiveThemeVersion, isActiveThemeMissing } = require('../core/themes');
// Plugin-sandbox hardening state, surfaced to admins (see DERIVED_ADMIN_SETTINGS below). Required lazily
// inside the compute functions so a load error there can never break the settings route at import time.
// refuseAccountAuthority: neither an API token nor a session started at an address other than the main
// one may change who can register, or as what (core/registration-settings).
const { authenticate, refuseAccountAuthority } = require('../middleware/auth');
const { isAdmin } = require('../middleware/permissions');
const { asyncHandler } = require('../middleware/errorHandler');
const { recordAudit } = require('../core/audit');
const { changedRegistrationSettings } = require('../core/registration-settings');

/**
 * @swagger
 * tags:
 *   name: Settings
 *   description: Site configuration
 */

// Public settings that can be viewed without authentication
const PUBLIC_SETTINGS = [
    'blogname',
    'blogdescription',
    'siteurl',
    'home',
    'timezone_string',
    'date_format',
    'time_format',
    'start_of_week',        // first day of the week of the admin's calendars (components/ui/DatePicker)
    'posts_per_page',
    'page_for_posts',      // the page that lists the posts when the front page is a static page
    'site_logo',
    'homepage_id',
    'footer_text',
    'footer_copyright',
    'footer_socials',
    'comments_enabled',
    'site_icon',
    'template',             // active theme SLUG (getActiveTheme) — lets the SSR public layout render
                            // the theme stylesheet <link> on first paint (no FOUC). Already public:
                            // the slug is visible in the /themes/<slug>/style.css URL anyway.
    'active_theme_layout',  // active theme's structure config (JSON) for the SSR public layout
    'active_theme_mods',    // active theme's live token overrides (JSON) from the customizer
    'site_chrome_header',   // site-level composable chrome (JSON, contract v1) — the SSR public
    'site_chrome_footer',   //   layout renders these; written ONLY via PUT /api/v1/chrome/:part
    'site_chrome_announcement', // optional top/announcement bar, full-bleed above the header
    'wjs_ix_presets',       // preajustes de interacción del sitio (JSON, motor F9). PÚBLICO porque
                            // el renderer del sitio los necesita para compilar el CSS de la página
                            // en el servidor. No son secreto: describen movimiento, y su efecto ya
                            // es visible en la hoja emitida. Un bloque guarda solo el ID del
                            // preajuste, así que editarlos NO toca un byte de `_puck_data`.
    'wjs_view_transitions',  // transiciones entre páginas (C1): 'off' | 'fade' | 'slide'. PÚBLICO
    'wjs_motion',            // política de movimiento del sitio (C5): 'full' | 'calm' | 'off'. PÚBLICO
                             // porque el layout público emite su CSS en el servidor, y la variante
                             // entre documentos exige la regla en AMBOS documentos. No es secreto:
                             // describe movimiento y su efecto ya se ve en la hoja emitida.
    'users_can_register',
    // 'admin_email' - SECURITY: Removed from public to prevent email harvesting
    'default_role',
    'comment_registration',
    'WPLANG',               // site locale — drives <html lang> (and the RSS <language>, see routes/seo)
    'site_text_direction',  // explicit <html dir> override: '' (derive from WPLANG) | ltr | rtl | auto
    'blog_public',          // '0' = discourage search engines: the SSR layout adds noindex (routes/seo robots.txt too)
    // The tile server every map on the site draws from, and the credit it requires (core/map-tiles).
    // PUBLIC: public pages draw maps, and each visitor's browser requests the template for every tile anyway.
    'map_tile_url',
    'map_tile_attribution'
];

// All settings that can be modified
const ALL_SETTINGS = [
    ...PUBLIC_SETTINGS,
    'admin_email', // SECURITY: Admin-only access
    'default_category',
    // (default_post_format, the two pingback switches and permalink_structure are gone: no code ever read
    // them, so writing them changed nothing. WordJS has no post formats or pingbacks, and its addresses are
    // always /<slug>. start_of_week stays: the admin's calendars read it — public, above.)
    'show_on_front',
    'page_on_front',
    'posts_per_rss',        // items in the RSS / Atom / JSON feeds (core/feeds)
    'robots_txt_extra',     // Settings → Reading: the admin's own robots.txt rules (core/seo-helper)

    'default_comment_status', // 'open' | 'closed' for new entries
    'comments_notify',
    'moderation_notify',
    'comment_moderation',
    'require_name_email',
    'comment_previously_approved',
    'comment_max_links',
    'thumbnail_size_w',
    'thumbnail_size_h',
    'medium_size_w',
    'medium_size_h',
    'large_size_w',
    'large_size_h',
    'backup_schedule', // Backup Scheduler Frequency
    'audit_retention_days', // core/audit prune window (Admin › Auditoría); 0 keeps the log for ever
    'forms_retention_days',              // Admin › Forms: how long submissions are kept (core/record-retention); 0 = for ever
    'webhook_deliveries_retention_days', // Admin › Webhooks: the same for finished deliveries
    'backup_time',     // Backup Time of Day (HH:mm)
    'backup_day',      // Backup Day (0-6)
    'upload_max_size_mb', // Settings → Media: the largest upload, in MB (core/upload-limit; '' = configured default)
    'backup_retention', // How many backups to keep (core/backup pruneBackups; 0 = keep every one)
    // Opt-in email verification on self-registration (FRENTE C-3). '1' requires a newly self-registered
    // user to confirm their email via a tokenized link before they can log in; the auth layer fails this
    // CLOSED (treats it as OFF) when no mail provider can deliver. Admin-only (not in PUBLIC_SETTINGS).
    'require_email_verification',
    // Interruptor maestro de la caché de objetos en Redis. Estaba SEEDEADO (core/options seedDefaults),
    // se APLICA solo al escribirlo (updateOption → cache.setEnabled), se relee en cada arranque
    // (initCacheSetting) y en cada nodo del clúster (core/coherence), y la pantalla de ajustes pinta un
    // interruptor de verdad para él… pero no estaba en esta lista, así que GET /settings/all no lo
    // devolvía y PUT lo descartaba en silencio: el interruptor no hacía nada en NINGUNA de las dos
    // direcciones, y encima se pintaba siempre apagado aunque la caché estuviera encendida.
    //
    // ADMIN-ONLY a propósito (fuera de PUBLIC_SETTINGS): si hay una caché compartida delante del sitio
    // es postura de infraestructura, del mismo tipo que sandbox_hardening_* — no lo necesita ningún
    // render público, y contárselo a un visitante anónimo solo ayuda a quien mide la caché desde fuera.
    // Tampoco es DERIVED: es un valor ALMACENADO, y el estado en memoria se deriva de él, no al revés.
    'redis_cache_enabled',
    // Whether GET/POST /api/v1/graphql answers introspection (__schema / __type). Unset means "on in
    // development, off in production" (core/graphql); '1'/'0' force it. Admin-only: the schema is not a
    // secret, but turning discovery on is a posture decision, not something a visitor needs to read.
    'graphql_introspection',
    // Whether the author slugs migration 0017 retired (they were derived from the login) still resolve on
    // the public author archive and feed (core/author-aliases). Off unless an administrator turns it on:
    // resolving one confirms that login to anyone who guesses it. Admin-only.
    'author_legacy_slugs'
];

// Publicly readable, but NOT writable through the generic settings writers: these have a
// dedicated API that validates before storing (chrome-validate is the write authority for
// site_chrome_* — see routes/chrome.ts). Writing them here would bypass that validation.
// 'template'/'stylesheet' name the ACTIVE THEME, and switching one is far more than an option write:
// switchTheme also republishes the new theme's `layout`, clears the previous theme's customizer mods,
// re-initializes the theme engine (which retires the outgoing theme's isolated functions.js child) and
// fires the switch_theme hook that purges the frontend. Written through here the option moved alone —
// the site then served the new theme's CSS with the old theme's structure and token overrides, and the
// replaced theme's code kept running. Their dedicated API is POST /themes/:slug/activate.
// 'active_theme_layout' is DERIVED: switchTheme publishes the active theme.json's `layout` block, and
// nothing reconciles a value written by hand — the site would render a structure the theme never
// declared, until the next activation silently replaced it. ('active_theme_mods' is deliberately NOT
// here: the customizer saves through this very API, and the overlay sanitizes it at render time.)
// 'siteurl' / 'home' are MIRRORS of the site's main address, written only by core/site-address together
// with wordjs-config.json (PUT /api/v1/site-address/canonical: session, MFA, password, audit, notice to
// every administrator). Written here they had no validator and no re-authentication, and they are the
// base of every password-reset link — a settings save could redirect the site's tokens to any host.
const DEDICATED_WRITE_API = new Set([
    'site_chrome_header', 'site_chrome_footer', 'site_chrome_announcement',
    'template', 'stylesheet', 'active_theme_layout',
    'siteurl', 'home',
    // Shortening how long the audit log is kept re-authenticates (routes/audit.ts PUT /audit/settings).
    'audit_retention_days',
]);

/** Where a key that refuses the generic writers is changed instead, for the 400 that names it. */
function dedicatedApiFor(key: string): string {
    if (key.startsWith('site_chrome_')) return 'PUT /api/v1/chrome/:part';
    if (key === 'siteurl' || key === 'home') return 'PUT /api/v1/site-address/canonical (Settings → Site address)';
    if (key === 'audit_retention_days') return 'PUT /api/v1/audit/settings (Admin → Audit)';
    return 'POST /api/v1/themes/:slug/activate';
}

// Public settings that are DERIVED, not stored. Computed per request from the memoized theme scan
// (core/themes), so they add no SQL and no fs to the read path — and deliberately absent from
// ALL_SETTINGS, because an option row for one of these could only ever drift from the theme on disk.
//
// A MAP, not an object literal (SECURITY / CodeQL #611, js/unvalidated-dynamic-method-call). The key
// arrives from the URL (`GET /settings/:key`) and selects a FUNCTION TO CALL — it chooses STRUCTURE,
// not a value. An object indexed by an outside string is one prototype hop away from dispatching
// `constructor` / `toString` / `valueOf`, and `__proto__` is a live accessor on every object literal;
// a hasOwnProperty guard closes today's hole but leaves the dangerous SHAPE (an external string
// indexing an object) in place for the next edit to reopen. A Map has no prototype chain to walk and
// no property access at all: `.get()` can only ever return something `.set()` put there.
const DERIVED_PUBLIC_SETTINGS: Map<string, () => Promise<any>> = new Map(Object.entries({
    // theme.json `version` of the ACTIVE theme. The frontend appends it to the theme stylesheet URL
    // so an in-place theme edit (PUT /api/v1/themes/:slug bumps the patch) busts the browser/CDN
    // copy — the build-time asset version cannot see that edit. That route purges the 'settings' tag.
    active_theme_version: getActiveThemeVersion,
    // TRUE when the `template` option names a theme that is not on disk. The site keeps rendering —
    // the framework's own :root tokens in public/css/wordjs-ui.css are the floor, and that fallback is
    // correct — but nothing used to SAY so, so a deleted or renamed theme looked like a styling bug.
    // Consumed by the admin themes screen (frontend/src/app/admin/themes/page.tsx), which renders a
    // banner naming the missing slug, and mirrored by a boot-time warning in index.ts.
    // Boolean, not a string: `Boolean("false")` is true, and a health flag that reads backwards when
    // stringified is worse than no flag. Derived, so it can never drift from the directory on disk.
    active_theme_missing: isActiveThemeMissing,
    // MEDIA OFFLOAD (core/media-storage). `media_cdn_origin`: the one origin offloaded media is served
    // from whenever an s3 store is configured ('' otherwise) — the frontend adds exactly it to the
    // page CSP's img-src/media-src. `media_public_base`: the URL the /uploads tree maps to, but ONLY once
    // the whole library is in the bucket (state 'offloaded'); the public SSR rewrites /uploads/ to it.
    // Before that (or during a restore) it is '' and pages keep /uploads, which the backend redirects
    // for files it does not hold. Derived per request: content and the DB only ever hold /uploads paths.
    // The upload size limit in bytes as it applies right now (core/upload-limit): the media screens
    // check a file against it before sending it, and say what the limit is. Not a secret — every refused
    // upload already answers with it.
    upload_max_bytes: async () => require('../core/upload-limit').maxUploadBytes(),
    media_cdn_origin: async () => require('../core/media-storage').resolveMediaStorage().publicOrigin || '',
    media_public_base: async () => {
        const store = require('../core/media-storage').resolveMediaStorage();
        if (store.driver !== 's3' || !store.publicBase) return '';
        const state = await require('../core/media-storage-migrate').getState();
        return state === 'offloaded' ? store.publicBase : '';
    },
}));

// Admin-ONLY derived settings: computed per request, never stored, and returned only from GET
// /settings/all (behind authenticate + isAdmin). Same shape as DERIVED_PUBLIC_SETTINGS, but deliberately
// NOT public — the plugin-sandbox hardening posture is a security-internal signal (telling an anonymous
// visitor "this host's OS backstop is off" only helps an attacker), so it rides the admin payload the
// audit's item 6 asks for, mirroring the active_theme_missing derived-boolean pattern.
//
// State is read from core/plugin-isolate (populated by the boot-time probe, or lazily on first isolate
// load). 'unknown' until the probe resolves; 'degraded' is the dangerous "looks secure but isn't" state.
// Same Map discipline as DERIVED_PUBLIC_SETTINGS above (this one is only ever enumerated, never
// indexed by an outside key — keeping the two the same shape is what stops a future single-key admin
// route from reintroducing the object-indexing pattern).
const DERIVED_ADMIN_SETTINGS: Map<string, () => Promise<any>> = new Map(Object.entries({
    // Raw hardening state enum: 'unknown' | 'unsupported' | 'disabled' | 'active' | 'degraded'.
    sandbox_hardening_state: async () => {
        try { return require('../core/plugin-isolate').getSandboxHardeningState(); } catch { return 'unknown'; }
    },
    // Derived BOOLEAN (not a string — `Boolean("false")` is true): TRUE only when hardening is 'degraded',
    // i.e. the native sandbox probe failed and plugins run without that OS backstop.
    sandbox_hardening_degraded: async () => {
        try { return require('../core/plugin-isolate').isSandboxHardeningDegraded() === true; } catch { return false; }
    },
    // Derived BOOLEAN: TRUE only while a mail-PROVIDER plugin has registered a host-wide send function
    // (email:provider capability → global.wordjs_send_mail). The core cannot send email itself, so when
    // this is FALSE password recovery fails closed and silently — a fresh install with no mail plugin has
    // NO self-service password reset. Surfacing it here lets the admin UI say so instead of leaving a
    // dead "Forgot password?" flow. Live/fail-closed: the host deletes the global when the provider
    // unloads. Mirrors the active_theme_missing / sandbox_hardening_degraded derived-boolean pattern.
    email_provider_available: async () => {
        try { return require('../core/mail-provider').isEmailProviderAvailable() === true; } catch { return false; }
    }
}));

/**
 * Resolve a URL-supplied key to a derived-setting COMPUTE FUNCTION, or null.
 *
 * The allowlist IS the Map: `.get()` on a Map never consults a prototype, so `constructor`,
 * `__proto__`, `toString`, `valueOf` and every other inherited member resolve to undefined instead of
 * to a callable. `?? null` normalizes the miss, and the `typeof === 'function'` assertion is the last
 * word: only something this module put in the Map is ever invoked.
 */
const derivedSetting = (key: string): (() => Promise<any>) | null => {
    const compute = DERIVED_PUBLIC_SETTINGS.get(key);
    return typeof compute === 'function' ? compute : null;
};

// ---------------------------------------------------------------------------
// Per-key write validation
// ---------------------------------------------------------------------------
// Most options are free text that only ever renders as TEXT. These two do not: they are written
// verbatim into the `lang` and `dir` ATTRIBUTES of <html>, i.e. they choose document structure
// rather than content. So they are validated here, at the write, against a closed shape — the same
// posture as chrome-validate and template-validate, and a second independent gate in front of the
// frontend's own fail-closed resolver (frontend/src/lib/documentLanguage.ts). A key with no entry
// here keeps its existing unvalidated behaviour; adding one is opt-in and fail-closed.
//
// `site_text_direction` admits '' as the DERIVE sentinel: no override, take the direction from the
// locale. The three real values are exactly HTML's `dir` enum.
const TEXT_DIRECTIONS = ['', 'ltr', 'rtl', 'auto'];
// Transiciones entre páginas: el espejo EXACTO de IX_VT_STYLES en el frontend, más '' (= apagado).
// Si un día crece la lista, crece en los dos sitios — el frontend manda, este gate solo cierra.
/** Política de movimiento del sitio (C5). '' = sin ajuste = 'full'. */
const MOTION_POLICIES = ['', 'full', 'calm', 'off'];

const VIEW_TRANSITION_STYLES = ['', 'off', 'fade', 'slide'];
// language [ - script ] [ - region ]. Underscore form ('es_ES') is what the WPLANG option has
// always used (locale files are named by it), so it is accepted and normalized to a
// BCP 47 tag on READ by whoever renders it — core/language-tag for the RSS <language>, the frontend
// resolver for <html lang>. Both hyphenate; neither rewrites the stored value. Deliberately
// narrower than full BCP 47: extensions/variants/private-use have no consumer here and every
// character admitted ends up in an attribute.
const LOCALE_RE = /^[A-Za-z]{2,3}([-_][A-Za-z]{4})?([-_]([A-Za-z]{2}|[0-9]{3}))?$/;

/** The language subtag (and region, if any) of a LOCALE_RE tag are ones ICU can name. */
function knownLocaleTag(tag: string): boolean {
    try {
        const parts = tag.split(/[-_]/);
        const language = parts[0].toLowerCase();
        const region = parts.find((p, i) => i > 0 && /^([A-Za-z]{2}|[0-9]{3})$/.test(p));
        const names = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
        if (!names.of(language)) return false;
        if (region && !new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(region.toUpperCase())) return false;
        return true;
    } catch {
        return true; // no locale data on this runtime: keep the syntax check only
    }
}

/**
 * Settings whose validity depends on stored data. `homepage_id` must name a published page: an id that
 * does not exist (or a draft, or a post) was stored and the front page fell back without a word.
 */
/**
 * What a save does to how long records are kept, for its audit row: `<key>_from`, `<key>_to` and `<key>_shortens`
 * for each window that changes (flat: core/audit stores no nested objects). Asked BEFORE writing. Day counts are not sensitive, and a shorter window deletes
 * records, so — unlike every other setting — the row says the values, as audit.settings.update does.
 */
async function retentionChanges(updates: Record<string, any>): Promise<Record<string, any>> {
    const { RETENTION_DEFAULTS, retentionDays } = require('../core/record-retention');
    const { retentionShortens } = require('../core/audit');
    const changes: Record<string, any> = {};
    for (const key of Object.keys(RETENTION_DEFAULTS)) {
        if (!Object.prototype.hasOwnProperty.call(updates, key)) continue;
        const from = await retentionDays(key);
        const to = Number(normalizedSettingValue(key, updates[key]));
        if (from === to) continue;
        changes[`${key}_from`] = from;
        changes[`${key}_to`] = to;
        changes[`${key}_shortens`] = retentionShortens(from, to);
    }
    return changes;
}

async function settingDataProblem(key: string, value: any): Promise<string | null> {
    if (key === 'page_for_posts') {
        const raw = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim() : '');
        if (raw === '' || raw === '0') return null; // no posts page
        if (!/^[0-9]{1,10}$/.test(raw)) return 'page_for_posts must be the id of a published page (or empty).';
        const page = await require('../models/Post').findById(Number(raw));
        if (!page || page.postType !== 'page' || page.postStatus !== 'publish') return 'page_for_posts ' + raw + ' is not a published page.';
        const home = String(await require('../core/options').getOption('homepage_id', '') ?? '');
        if (home && home === raw) return 'The posts page cannot also be the front page.';
        return null;
    }
    if (key === 'default_category') {
        const raw = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim() : '');
        if (raw === '' || raw === '0') return null;
        if (!/^[0-9]{1,10}$/.test(raw)) return 'default_category must be a category id.';
        const term = await require('../models/Term').findById(Number(raw), 'category');
        return term ? null : 'Category ' + raw + ' does not exist.';
    }
    if (key !== 'homepage_id') return null;
    const raw = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim() : '');
    if (raw === '' || raw === '0') return null; // "Latest posts"
    if (!/^[0-9]{1,10}$/.test(raw)) return 'homepage_id must be the id of a published page (or empty for the latest posts).';
    const page = await require('../models/Post').findById(Number(raw));
    if (!page || page.postType !== 'page' || page.postStatus !== 'publish') {
        return `homepage_id ${raw} is not a published page.`;
    }
    return null;
}

// Preajustes de interacción del sitio (`wjs_ix_presets`, motor F9). Se guardan como JSON y los
// consume el compilador del frontend, que YA los trata como dato hostil: los pasa uno a uno por
// `normalizeIxPreset` y descarta lo que no encaje (frontend/src/lib/verso/interactions/sitePresets).
//
// Esto es la SEGUNDA vuelta de la llave, en la escritura, y deliberadamente ESTRUCTURAL en vez de
// semántica: el backend no compila animaciones y no va a mantener una copia de las 8 propiedades
// permitidas —dos validadores de la misma gramática acaban discrepando, y el que manda es el que
// compila—. Lo que sí impone aquí es lo que el lector no puede arreglar después: que sea JSON, que
// sea una lista, que no ocupe megabytes y que no venga con 10.000 entradas. Un JSON de 40 MB
// bloquea el hilo del render antes de que ningún normalizador llegue a opinar.
const IX_PRESETS_MAX_BYTES = 256 * 1024;
const IX_PRESETS_MAX_ENTRIES = 50;
const IX_PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Opciones BOOLEANAS cuyo valor almacenado lo vuelve a leer OTRO consumidor más tarde.
//
// `cache.setEnabled` (core/cache) reconoce EXACTAMENTE `1`, `'1'` y `true`; todo lo demás es APAGADO,
// y en silencio. Y updateOption le pasa el valor CRUDO que llegó por HTTP, así que un ajuste guardado
// como `'on'`, `'yes'` o `'TRUE'` —formas que cualquiera escribiría queriendo decir SÍ— se acepta con
// un 200, se almacena tal cual, y deja la caché apagada mientras el interruptor de la pantalla se
// pinta encendido a partir de ese mismo valor. Un interruptor que dice lo contrario de lo que hace es
// peor que uno roto, porque nadie vuelve a mirarlo.
//
// Por eso aquí el vocabulario se CIERRA (400 a lo que no sea booleano) y el valor se NORMALIZA a
// '1'/'0' antes de escribir: es la única forma que entienden igual los tres lectores —el setEnabled
// en caliente de updateOption, el initCacheSetting del arranque y el core/coherence de cada nodo—,
// que además leen a través de getOption, y getOption hace JSON.parse ('1' → 1, y `1` sí está en la
// lista de setEnabled).
const BOOLEANISH_TRUE = new Set(['1', 'true', 'on', 'yes']);
const BOOLEANISH_FALSE = new Set(['', '0', 'false', 'off', 'no']);
/** '1' | '0' cuando el valor es un booleano reconocible; null cuando no lo es (→ 400). */
const booleanishSetting = (v: any): '1' | '0' | null => {
    if (v === true || v === 1) return '1';
    if (v === false || v === 0 || v === null || v === undefined) return '0';
    if (typeof v !== 'string') return null;
    const s = v.trim().toLowerCase();
    if (BOOLEANISH_TRUE.has(s)) return '1';
    if (BOOLEANISH_FALSE.has(s)) return '0';
    return null;
};

/** The date and time formats the panel offers (WordPress spellings; lib/public/siteDate renders them). */
const DATE_FORMATS = ['F j, Y', 'M j, Y', 'j F Y', 'Y-m-d', 'm/d/Y', 'd/m/Y'];
const TIME_FORMATS = ['g:i a', 'H:i'];

/** A whole number in [min, max], given as a number or a numeric string ('' is not one). */
function integerSettingProblem(key: string, v: any, min: number, max: number): string | null {
    const s = typeof v === 'number' ? String(v) : (typeof v === 'string' ? v.trim() : '');
    if (!/^[0-9]{1,6}$/.test(s) || Number(s) < min || Number(s) > max) return key + ' must be a whole number from ' + min + ' to ' + max + '.';
    return null;
}

const SETTING_VALIDATORS: Record<string, (v: any) => string | null> = {
    upload_max_size_mb: (v: any) => require('../core/upload-limit').uploadLimitProblem(v),
    // The role an anonymous sign-up receives: an existing role that cannot run the site
    // (core/registration-settings). Administrator here turned the next registration into an admin.
    default_role: (v: any) => require('../core/registration-settings').signupRoleProblem(v),
    // The settings screen offers 1–100; the API took -5 and "abc" and the site rendered with them.
    posts_per_page: (v: any) => {
        const s = typeof v === 'number' ? String(v) : (typeof v === 'string' ? v.trim() : '');
        if (!/^[0-9]{1,4}$/.test(s) || Number(s) < 1 || Number(s) > 1000) return 'posts_per_page must be a whole number from 1 to 1000.';
        return null;
    },
    // A real address (or empty). "not-an-email" was stored and shown as the site's contact.
    admin_email: (v: any) => {
        if (v === '' || v === null || v === undefined) return null;
        return typeof v === 'string' && require('../core/email-address').isValidAddress(v.trim()) ? null : 'admin_email must be a valid email address.';
    },
    // On/off switches the public site and POST /comments read (see core/options getBooleanOption).
    comments_enabled: (v: any) => booleanishSetting(v) === null ? 'comments_enabled must be a boolean ("1" or "0").' : null,
    // Settings → Reading / Discussion / Media (M2-06): every one of these now has a control and a reader.
    blog_public: (v: any) => booleanishSetting(v) === null ? 'blog_public must be a boolean ("1" or "0").' : null,
    comment_moderation: (v: any) => booleanishSetting(v) === null ? 'comment_moderation must be a boolean ("1" or "0").' : null,
    comment_previously_approved: (v: any) => booleanishSetting(v) === null ? 'comment_previously_approved must be a boolean ("1" or "0").' : null,
    require_name_email: (v: any) => booleanishSetting(v) === null ? 'require_name_email must be a boolean ("1" or "0").' : null,
    default_comment_status: (v: any) => (v === 'open' || v === 'closed') ? null : 'default_comment_status must be "open" or "closed".',
    comment_max_links: (v: any) => integerSettingProblem('comment_max_links', v, 0, 100),
    // Admin › Auditoría offers exactly these windows; anything else would be a value no screen can show.
    audit_retention_days: (v: any) => ['0', '90', '180', '365', '730'].includes(typeof v === 'number' ? String(v) : (typeof v === 'string' ? v.trim() : '')) ? null : 'audit_retention_days must be 0, 90, 180, 365 or 730.',
    forms_retention_days: (v: any) => integerSettingProblem('forms_retention_days', v, 0, 3650),
    webhook_deliveries_retention_days: (v: any) => integerSettingProblem('webhook_deliveries_retention_days', v, 0, 3650),
    posts_per_rss: (v: any) => integerSettingProblem('posts_per_rss', v, 1, 100),
    robots_txt_extra: (v: any) => require('../core/seo-helper').robotsExtraProblem(v),
    date_format: (v: any) => (v === '' || DATE_FORMATS.includes(v)) ? null : 'date_format must be one of: ' + DATE_FORMATS.join(', ') + '.',
    time_format: (v: any) => (v === '' || TIME_FORMATS.includes(v)) ? null : 'time_format must be one of: ' + TIME_FORMATS.join(', ') + '.',
    thumbnail_size_w: (v: any) => integerSettingProblem('thumbnail_size_w', v, 0, 4000),
    thumbnail_size_h: (v: any) => integerSettingProblem('thumbnail_size_h', v, 0, 4000),
    medium_size_w: (v: any) => integerSettingProblem('medium_size_w', v, 0, 4000),
    medium_size_h: (v: any) => integerSettingProblem('medium_size_h', v, 0, 4000),
    large_size_w: (v: any) => integerSettingProblem('large_size_w', v, 0, 4000),
    large_size_h: (v: any) => integerSettingProblem('large_size_h', v, 0, 4000),
    comment_registration: (v: any) => booleanishSetting(v) === null ? 'comment_registration must be a boolean ("1" or "0").' : null,
    // Who may sign up and whether they must prove their address, and the two comment e-mail switches: the
    // same closed vocabulary, stored as '1'/'0' (SETTING_NORMALIZERS), so no spelling reads one way here
    // and another way in POST /auth/register.
    users_can_register: (v: any) => booleanishSetting(v) === null ? 'users_can_register must be a boolean ("1" or "0").' : null,
    require_email_verification: (v: any) => booleanishSetting(v) === null ? 'require_email_verification must be a boolean ("1" or "0").' : null,
    comments_notify: (v: any) => booleanishSetting(v) === null ? 'comments_notify must be a boolean ("1" or "0").' : null,
    moderation_notify: (v: any) => booleanishSetting(v) === null ? 'moderation_notify must be a boolean ("1" or "0").' : null,
    // Interruptor de la caché de objetos: booleano cerrado (ver booleanishSetting arriba).
    redis_cache_enabled: (v: any) => booleanishSetting(v) === null
        ? 'redis_cache_enabled must be a boolean ("1" or "0").'
        : null,
    // Introspection of /api/v1/graphql: the same closed boolean vocabulary.
    graphql_introspection: (v: any) => booleanishSetting(v) === null
        ? 'graphql_introspection must be a boolean ("1" or "0").'
        : null,
    author_legacy_slugs: (v: any) => booleanishSetting(v) === null
        ? 'author_legacy_slugs must be a boolean ("1" or "0").'
        : null,
    wjs_ix_presets: (v: any) => {
        if (v === '' || v === null || v === undefined) return null; // sin preajustes de sitio
        if (typeof v !== 'string') return 'wjs_ix_presets must be a JSON string.';
        if (v.length > IX_PRESETS_MAX_BYTES) {
            return `wjs_ix_presets must be at most ${IX_PRESETS_MAX_BYTES} characters.`;
        }
        let parsed: any;
        try {
            parsed = JSON.parse(v);
        } catch {
            return 'wjs_ix_presets must be valid JSON.';
        }
        if (!Array.isArray(parsed)) return 'wjs_ix_presets must be a JSON array of presets.';
        if (parsed.length > IX_PRESETS_MAX_ENTRIES) {
            return `wjs_ix_presets must contain at most ${IX_PRESETS_MAX_ENTRIES} presets.`;
        }
        for (const entry of parsed) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return 'Each wjs_ix_presets entry must be an object.';
            }
            // El id `sys:` está RESERVADO al catálogo del código: si un ajuste pudiera declararlo,
            // redefiniría en silencio el movimiento que traen los bloques nuevos por defecto.
            if (typeof entry.id !== 'string' || !IX_PRESET_ID_RE.test(entry.id)) {
                return 'Each wjs_ix_presets entry needs an `id` slug (a-z, 0-9, - and _; the `sys:` namespace is reserved).';
            }
            if (!Array.isArray(entry.tracks)) {
                return 'Each wjs_ix_presets entry needs a `tracks` array.';
            }
        }
        return null;
    },
    // Política de movimiento del sitio (C5). Mismo trato que las transiciones: vocabulario cerrado
    // y '' con el sentido del defecto ('full'), porque borrar un ajuste manda cadena vacía.
    wjs_motion: (v: any) => {
        const s = v === null || v === undefined ? '' : v;
        if (typeof s !== 'string' || !MOTION_POLICIES.includes(s)) {
            return 'wjs_motion must be one of "full", "calm", "off".';
        }
        return null;
    },
    // Transiciones entre páginas (C1). Vocabulario CERRADO y diminuto: el frontend elige entre
    // variantes ya escritas en código, así que aquí basta con rechazar lo que no sea uno de los
    // tres nombres. '' es el mismo sentido que 'off' (sin transición), como en site_text_direction.
    wjs_view_transitions: (v: any) => {
        const s = v === null || v === undefined ? '' : v;
        if (typeof s !== 'string' || !VIEW_TRANSITION_STYLES.includes(s)) {
            return 'wjs_view_transitions must be one of "off", "fade", "slide".';
        }
        return null;
    },
    // Settings → Backups: keep the newest N backups (0 keeps every one). A whole number, so a typo can
    // neither switch pruning off by accident (parseInt('x') was read as the default) nor keep thousands.
    backup_retention: (v: any) => {
        const s = typeof v === 'number' ? String(v) : (typeof v === 'string' ? v.trim() : '');
        if (!/^[0-9]{1,3}$/.test(s) || Number(s) > 365) return 'backup_retention must be a whole number from 0 (keep every backup) to 365.';
        return null;
    },
    WPLANG: (v: any) => {
        if (v === '' || v === null || v === undefined) return null; // unset → the resolver's "en"
        if (typeof v !== 'string' || !LOCALE_RE.test(v)) {
            return 'WPLANG must be a language tag like "en", "es_ES" or "ar-SA".';
        }
        // Well-formed is not enough: `xx_YY` reached <html lang="xx-YY">. The language (and the region,
        // when given) must be one the platform's locale data knows.
        if (!knownLocaleTag(v)) return `WPLANG "${v}" is not a known language.`;
        return null;
    },
    // The site's time zone (IANA name, e.g. "Europe/Madrid"): the public site prints dates in it.
    // The first day of the week of every calendar the admin shows (components/ui/DatePicker): 0 = Sunday
    // … 6 = Saturday, WordPress's meaning. Now editable in Settings → General, so it gets a closed shape.
    start_of_week: (v: any) => {
        if (v === '' || v === null || v === undefined) return null; // unset → Monday (the default option)
        const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d$/.test(v) ? Number(v) : NaN;
        return Number.isInteger(n) && n >= 0 && n <= 6 ? null : 'start_of_week must be a day number from 0 (Sunday) to 6 (Saturday).';
    },
    timezone_string: (v: any) => {
        if (v === '' || v === null || v === undefined) return null; // unset → UTC
        if (typeof v !== 'string' || v.length > 64) return 'timezone_string must be an IANA time zone like "Europe/Madrid".';
        try { new Intl.DateTimeFormat('en', { timeZone: v }); } catch { return 'timezone_string must be an IANA time zone like "Europe/Madrid".'; }
        return null;
    },
    map_tile_url: (v: any) => require('../core/map-tiles').tileUrlProblem(v),
    map_tile_attribution: (v: any) => require('../core/map-tiles').tileAttributionProblem(v),
    site_text_direction: (v: any) => {
        const s = v === null || v === undefined ? '' : v;
        if (typeof s !== 'string' || !TEXT_DIRECTIONS.includes(s)) {
            return 'site_text_direction must be one of "", "ltr", "rtl", "auto".';
        }
        return null;
    },
};

/** null when the value is acceptable (or the key carries no validator), else the reason. */
const settingWriteProblem = (key: string, value: any): string | null =>
    Object.prototype.hasOwnProperty.call(SETTING_VALIDATORS, key) ? SETTING_VALIDATORS[key](value) : null;

// Canonicalización POR CLAVE, aplicada DESPUÉS de validar y justo antes de escribir. Una clave sin
// entrada aquí se guarda tal cual, como siempre: esto es opt-in y no toca a nadie más.
const SETTING_NORMALIZERS: Record<string, (v: any) => any> = {
    // El validador ya garantizó que es reconocible; el `?? '0'` es solo un fail-closed defensivo por si
    // algún día se escribe por un camino que no valide (apagado es el lado seguro).
    redis_cache_enabled: (v: any) => booleanishSetting(v) ?? '0',
    backup_retention: (v: any) => String(Number(String(v).trim())),
    forms_retention_days: (v: any) => String(Number(String(v).trim())),
    webhook_deliveries_retention_days: (v: any) => String(Number(String(v).trim())),
    graphql_introspection: (v: any) => booleanishSetting(v) ?? '0',
    author_legacy_slugs: (v: any) => booleanishSetting(v) ?? '0',
    posts_per_page: (v: any) => String(Number(String(v).trim())),
    upload_max_size_mb: (v: any) => { const mb = require('../core/upload-limit').parseUploadLimitMb(v); return mb ? String(mb) : ''; },
    admin_email: (v: any) => (v === null || v === undefined ? '' : String(v).trim()),
    // Stored as the canonical "1"/"0" so every reader agrees on what was saved.
    comments_enabled: (v: any) => booleanishSetting(v) ?? '1',
    comment_registration: (v: any) => booleanishSetting(v) ?? '0',
    // Registration closed and verification required are the safe sides when in doubt.
    users_can_register: (v: any) => booleanishSetting(v) ?? '0',
    require_email_verification: (v: any) => booleanishSetting(v) ?? '1',
    comments_notify: (v: any) => booleanishSetting(v) ?? '1',
    moderation_notify: (v: any) => booleanishSetting(v) ?? '1',
    blog_public: (v: any) => booleanishSetting(v) ?? '1',
    comment_moderation: (v: any) => booleanishSetting(v) ?? '1',
    comment_previously_approved: (v: any) => booleanishSetting(v) ?? '1',
    require_name_email: (v: any) => booleanishSetting(v) ?? '1',
    comment_max_links: (v: any) => String(Number(String(v).trim())),
    posts_per_rss: (v: any) => String(Number(String(v).trim())),
    robots_txt_extra: (v: any) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : ''),
    thumbnail_size_w: (v: any) => String(Number(String(v).trim())),
    thumbnail_size_h: (v: any) => String(Number(String(v).trim())),
    medium_size_w: (v: any) => String(Number(String(v).trim())),
    medium_size_h: (v: any) => String(Number(String(v).trim())),
    large_size_w: (v: any) => String(Number(String(v).trim())),
    large_size_h: (v: any) => String(Number(String(v).trim())),
    map_tile_url: (v: any) => require('../core/map-tiles').normalizedTileSetting(v),
    map_tile_attribution: (v: any) => require('../core/map-tiles').normalizedTileSetting(v),
};

/** El valor EXACTO que se persiste para esta clave (idéntico al recibido si no hay normalizador). */
const normalizedSettingValue = (key: string, value: any): any =>
    Object.prototype.hasOwnProperty.call(SETTING_NORMALIZERS, key) ? SETTING_NORMALIZERS[key](value) : value;

// Multisite: settings whose effect is NETWORK-wide, not the site's. The Redis object-cache switch is one
// process-wide flag (core/cache) shared by every site this server answers, so it is the main site's to
// set. On another site a CHANGE is refused before anything is written (the settings screen sends every
// field back on save, so an unchanged value passes untouched and is not rewritten). On the main site of a
// network a change takes a NETWORK administrator (core/network-auth), not just an administrator of the
// main site. A single site is unaffected.
const { NETWORK_WIDE_SETTINGS, networkSettingsReadOnly } = require('../core/network-auth');
async function changedNetworkSettings(req: Request, updates: Record<string, any>): Promise<string[]> {
    if (!networkSettingsReadOnly(req)) return [];
    const changed: string[] = [];
    for (const [key, value] of Object.entries(updates)) {
        if (!NETWORK_WIDE_SETTINGS.has(key)) continue;
        if (normalizedSettingValue(key, value) !== normalizedSettingValue(key, await getOption(key))) changed.push(key);
    }
    return changed;
}
function refuseNetworkSettings(res: Response, keys: string[]) {
    return res.status(403).json({
        code: 'rest_network_only',
        message: 'Only a network administrator on the main site can change this.',
        data: { status: 403, params: keys }
    });
}

/**
 * @swagger
 * /settings:
 *   get:
 *     summary: Get public site settings
 *     tags: [Settings]
 *     responses:
 *       200:
 *         description: Key-value map of public settings
 */
router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const settings: Record<string, any> = {};

    await Promise.all([
        ...PUBLIC_SETTINGS.map(async (key) => {
            settings[key] = await getOption(key);
        }),
        ...[...DERIVED_PUBLIC_SETTINGS].map(async ([key, compute]) => {
            settings[key] = await compute();
        })
    ]);

    res.json(settings);
}));

/**
 * @swagger
 * /settings/all:
 *   get:
 *     summary: Get all settings (Admin)
 *     tags: [Settings]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Key-value map of all settings
 *       403:
 *         description: Forbidden
 */
router.get('/all', authenticate, isAdmin, asyncHandler(async (req: Request, res: Response) => {
    const settings: Record<string, any> = {};

    await Promise.all([
        ...ALL_SETTINGS.map(async (key) => {
            settings[key] = await getOption(key);
        }),
        // Admin-only derived flags (sandbox hardening posture) — computed, never stored.
        ...[...DERIVED_ADMIN_SETTINGS].map(async ([key, compute]) => {
            settings[key] = await compute();
        })
    ]);

    res.json(settings);
}));

/**
 * /notices/* — admin notices, kept reachable at the legacy path.
 *
 * LITERAL PREFIX — mounted before the `/:key` wildcard, the same remedy routes/webhooks.ts applies
 * deliberately ("literal prefix — declared before the /:id routes"). The handlers used to sit 145
 * lines BELOW `router.get('/:key')`, and Express matches in registration order: every GET
 * /settings/notices was answered by the wildcard with key='notices', which is not in PUBLIC_SETTINGS
 * and — because the wildcard never consults the session — replied 403 rest_forbidden even to an
 * administrator. The notices CrashGuard writes when it auto-disables a plugin were therefore
 * unreadable, and since the list could not be fetched the ids for DELETE /notices/:id were
 * unknowable, so the autoloaded `admin_notices` option grew without ever being pruned. (DELETE was
 * never shadowed: there is no DELETE /:key.)
 *
 * Notices are NOT a setting — they now have their own router at /api/v1/notices, which is where the
 * admin screen calls. This mount DELEGATES to that one module rather than keeping a second copy, so
 * the old path keeps working (nothing that already integrated against it breaks) and the two can
 * never drift apart. `router.use` also means the wildcard below can no longer see /notices at all.
 */
router.use('/notices', require('./notices'));

/**
 * @swagger
 * /settings/{key}:
 *   get:
 *     summary: Get a single setting
 *     tags: [Settings]
 *     parameters:
 *       - in: path
 *         name: key
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Setting value
 *       403:
 *         description: Forbidden (if private)
 */
router.get('/:key', asyncHandler(async (req: Request, res: Response) => {
    const { key } = req.params as { key: string };

    const compute = derivedSetting(key);
    if (compute) {
        return res.json({ key, value: await compute() });
    }

    // Check if it's a public setting
    if (!PUBLIC_SETTINGS.includes(key)) {
        return res.status(403).json({
            code: 'rest_forbidden',
            message: 'This setting is not publicly accessible.',
            data: { status: 403 }
        });
    }

    const value = await getOption(key);

    res.json({
        key,
        value
    });
}));

/**
 * @swagger
 * /settings:
 *   put:
 *     summary: Update multiple settings
 *     tags: [Settings]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             example:
 *               blogname: "My Awesome Site"
 *               posts_per_page: 10
 *     responses:
 *       200:
 *         description: Settings updated
 *       403:
 *         description: >-
 *           Not an administrator, or a CHANGE to who may register or as what (users_can_register,
 *           default_role, require_email_verification) from an API token (rest_token_management_forbidden)
 *           or from a session started at an address other than the main one (rest_account_bound_session).
 *           data.params names the refused settings; nothing is written.
 */
router.put('/', authenticate, isAdmin, asyncHandler(async (req: Request, res: Response) => {
    const updates = req.body;
    const updated: Record<string, any> = {};

    // An API token, or a session started at another address, may save the rest of the screen (which
    // sends every field back), but not a CHANGE to who may register or as what — refused as a whole,
    // before any write. Only what this route writes is judged: a key it skips changes nothing. The
    // allowlist is matched byte for byte, so `REQUIRE_EMAIL_VERIFICATION` is skipped here rather than
    // landing on the real row under MySQL's case-insensitive names; the check compares canonical names
    // anyway (core/registration-settings), as the site import needs it to. Asked BEFORE the values are
    // validated: a caller who may not change these settings is told so, not which value would be wrong.
    const writable = Object.fromEntries(Object.entries(updates).filter(([key]) => ALL_SETTINGS.includes(key) && !DEDICATED_WRITE_API.has(key)));
    const registration = await changedRegistrationSettings(writable);
    if (registration.length && refuseAccountAuthority(req, res, registration)) return;

    // Validate the WHOLE payload before writing any of it: a bulk save that stored half its keys and
    // then 400'd would leave the site in a state the admin never asked for.
    for (const [key, value] of Object.entries(updates)) {
        if (!ALL_SETTINGS.includes(key) || DEDICATED_WRITE_API.has(key)) continue;
        const problem = settingWriteProblem(key, value) || await settingDataProblem(key, value);
        if (problem) {
            return res.status(400).json({
                code: 'rest_invalid_param',
                message: problem,
                data: { status: 400, params: [key] }
            });
        }
    }

    const network = await changedNetworkSettings(req, writable);
    if (network.length) return refuseNetworkSettings(res, network);
    const skipUnchangedNetwork = networkSettingsReadOnly(req);
    const retention = await retentionChanges(writable);

    for (const [key, value] of Object.entries(updates)) {
        if (skipUnchangedNetwork && NETWORK_WIDE_SETTINGS.has(key)) continue;
        if (ALL_SETTINGS.includes(key) && !DEDICATED_WRITE_API.has(key)) {
            // Se escribe (y se devuelve) el valor NORMALIZADO, no el recibido: la respuesta es lo que
            // el cliente usa para repintar, y decirle otra cosa que lo almacenado es cómo un
            // interruptor acaba mintiendo hasta el siguiente recargado.
            const stored = normalizedSettingValue(key, value);
            await updateOption(key, stored);
            updated[key] = stored;
        }
    }

    // AUDIT: record WHICH settings changed — the key names only, never their values (a value could be
    // admin_email / other sensitive config), except a retention window (retentionChanges). One row per bulk save.
    const changedKeys = Object.keys(updated);
    if (changedKeys.length) {
        await recordAudit(req.user && req.user.id, 'settings.update', 'settings', '', { keys: changedKeys, ...retention });
    }

    res.json(updated);
}));

/**
 * @swagger
 * /settings/{key}:
 *   put:
 *     summary: Update a single setting
 *     tags: [Settings]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: key
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               value:
 *                 type: string
 *     responses:
 *       200:
 *         description: Setting updated
 *       403:
 *         description: >-
 *           Not an administrator, or a CHANGE to a registration setting (users_can_register,
 *           default_role, require_email_verification) from an API token (rest_token_management_forbidden)
 *           or from a session started at an address other than the main one (rest_account_bound_session).
 */
router.put('/:key', authenticate, isAdmin, asyncHandler(async (req: Request, res: Response) => {
    const { key } = req.params as { key: string };
    const { value } = req.body;

    if (!ALL_SETTINGS.includes(key) || DEDICATED_WRITE_API.has(key)) {
        return res.status(400).json({
            code: 'rest_invalid_param',
            message: DEDICATED_WRITE_API.has(key)
                ? `This setting is managed by its dedicated API (${dedicatedApiFor(key)}).`
                : 'Invalid setting key.',
            data: { status: 400 }
        });
    }

    // The same rule as the bulk save above, asked before the value is validated. `key` is one of
    // ALL_SETTINGS by now, never a prototype name.
    const registration = await changedRegistrationSettings({ [key]: value });
    if (registration.length && refuseAccountAuthority(req, res, registration)) return;

    const problem = settingWriteProblem(key, value) || await settingDataProblem(key, value);
    if (problem) {
        return res.status(400).json({
            code: 'rest_invalid_param',
            message: problem,
            data: { status: 400, params: [key] }
        });
    }
    const network = await changedNetworkSettings(req, { [key]: value });
    if (network.length) return refuseNetworkSettings(res, network);

    if (!(networkSettingsReadOnly(req) && NETWORK_WIDE_SETTINGS.has(key))) {
        const retention = await retentionChanges({ [key]: value });
        await updateOption(key, normalizedSettingValue(key, value));
        await recordAudit(req.user && req.user.id, 'settings.update', 'settings', '', { keys: [key], ...retention });
    }

    res.json({
        key,
        value: await getOption(key)
    });
}));

module.exports = router;
