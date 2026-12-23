import { applyCsrfHeader, csrfHeaders } from './csrf';
import { collabSaveHeaders } from './verso/collab/saveEpoch';
import { createContentClient } from './generated/content-client.generated';
import { HERMETIC_BACKEND_BASE, isHermeticBuild } from '../../hermetic-build.js';
export type {
    ContentCreateInput,
    ContentRecord,
    ContentUpdateInput,
    CoreContentFieldMap,
    CoreContentTypeName,
    Post,
    PostTermRef,
} from './generated/content-client.generated';

const getBaseUrl = () => {
    if (typeof window !== 'undefined') {
        // Client-side: Always use relative URL so it works behind Gateway on any port/protocol
        return '/api/v1';
    }
    // Server-side (SSR):
    // Release build: no backend at all, the same answer lib/server-api.ts gives (see hermetic-build.js).
    if (isHermeticBuild()) return HERMETIC_BACKEND_BASE;
    // Monolith mode: hit the in-process backend over its loopback HTTP listener (plain HTTP, so the
    // public HTTPS self-signed cert never blocks server-side fetches).
    if (process.env.WORDJS_MODE === 'mono') {
        return `${process.env.WORDJS_MONO_ORIGIN || 'http://127.0.0.1:4000'}/api/v1`;
    }
    // Separate-machine override (mirrors lib/server-api.ts so every SSR path agrees): reach a backend on
    // another host via INTERNAL_API_URL (env) or config.internalApiUrl, instead of always localhost.
    if (process.env.INTERNAL_API_URL) {
        return process.env.INTERNAL_API_URL.replace(/\/+$/, '');
    }
    let backendPort = 4000;
    try {
        // Dynamically require fs/path to avoid bundling issues on client
        // Dynamically import fs/path to avoid bundling issues on client
        // This block only runs on server
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const path = require('path');
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const fs = require('fs');

        // Priority: Local (Distributed) -> Backend (Monolith)
        let configPath = path.resolve(process.cwd(), 'wordjs-config.json');
        if (!fs.existsSync(configPath)) {
            configPath = path.resolve(process.cwd(), '../backend/wordjs-config.json');
        }

        if (fs.existsSync(configPath)) {
            const fileContent = fs.readFileSync(configPath, 'utf-8');
            const config = JSON.parse(fileContent);
            if (config.internalApiUrl) {
                return String(config.internalApiUrl).replace(/\/+$/, '');
            }
            // LOCAL SPLIT: an installed backend serves HTTPS with mTLS enforced, so the plain-HTTP
            // fallback below can never reach it. Route SSR through the gateway (see lib/server-api.ts,
            // which this deliberately mirrors — every SSR path must agree on the base).
            const backendCert = path.resolve(path.dirname(configPath), 'certs', 'backend.crt');
            if (fs.existsSync(backendCert)) {
                // The gateway on this machine over loopback first, as in lib/server-api.ts.
                const local = String(process.env.WORDJS_LOCAL_GATEWAY_ORIGIN || '').replace(/\/+$/, '');
                if (local) return `${local}/api/v1`;
                const front = String(config.gatewayUrl || config.siteUrl || '').replace(/\/+$/, '');
                if (front) return `${front}/api/v1`;
            }
            if (config.port) {
                backendPort = config.port;
            }
        }
    } catch {
        // console.warn('Could not load wordjs-config.json, using default port 4000');
    }

    return `http://localhost:${backendPort}/api/v1`;
};

const API_URL = getBaseUrl();

/**
 * Fired once on `window` when a request discovers the session is over, so session state is cleared in
 * ONE place (AuthContext) rather than by whichever request happened to notice first.
 */
export const SESSION_ENDED_EVENT = "wjs:session-ended";

/**
 * The 401 codes that mean THE SESSION IS OVER — the credential is missing, expired, revoked, or its
 * user no longer exists — as opposed to a request that failed while the session is perfectly valid.
 *
 * Deliberately NOT included:
 *   • `rest_csrf_invalid` — a CSRF rejection is a security signal. Quietly logging the user out would
 *     bury it, and the session itself is fine.
 *   • `rest_token_scope_insufficient` — an API token missing a scope; the browser session is unaffected.
 * A 403 is never here either: authenticated-but-forbidden is not a session problem, which is the same
 * distinction AuthContext.fetchUser already documents.
 */
const SESSION_ENDED_CODES = new Set([
    "rest_token_expired",
    "rest_token_revoked",
    "rest_token_invalid",
    "rest_not_logged_in",
    "rest_user_invalid",
]);

/**
 * True when an error thrown by `api()` means the session ended. Callers use this to stay quiet about an
 * expected sign-out instead of reporting it as a failure — an expired session is not a bug in the
 * request that tripped over it.
 */
export function isSessionEnded(error: unknown): boolean {
    return !!error && typeof error === "object"
        && SESSION_ENDED_CODES.has((error as { code?: string }).code ?? "");
}

/** Where a fresh install funnels every page: the one navigation an API response may cause. */
const INSTALL_PATH = "/install";

/**
 * Fired once per page on `window` when the backend answers 421: this site is not served at the address
 * in the location bar. HostNotAllowedNotice (root layout) listens for it and explains where the site
 * does answer; AuthContext uses the same signal to withhold the sign-in form.
 */
export const HOST_NOT_ALLOWED_EVENT = "wordjs:host-not-allowed";

/** What the backend's host gate answers for an address it does not serve (421 rest_host_not_allowed). */
export class HostNotAllowedError extends Error {
    readonly code = "rest_host_not_allowed";
    readonly status = 421;

    constructor(message = "This address is not configured for this site.") {
        super(message);
        this.name = "HostNotAllowedError";
    }
}

/** True for the 421 refusal, whether `api()` threw it or a raw-fetch caller rebuilt it. */
export function isHostNotAllowed(error: unknown): boolean {
    return error instanceof HostNotAllowedError
        || (!!error && typeof error === "object" && (error as { code?: string }).code === "rest_host_not_allowed");
}

// Once per page: a refused address refuses EVERY call the page makes (fonts, settings, the session
// probe, polling), and the notice needs to hear about it once, not once per request.
let hostNotAllowedAnnounced = false;

/**
 * Tell the page its address is refused. Idempotent, so `api()` and the raw-fetch callers (AuthContext)
 * can each report what they saw without coordinating.
 */
export function announceHostNotAllowed(): void {
    if (typeof window === "undefined" || hostNotAllowedAnnounced) return;
    hostNotAllowedAnnounced = true;
    window.dispatchEvent(new CustomEvent(HOST_NOT_ALLOWED_EVENT, { detail: { host: window.location.host } }));
}

/** Whether this page already learned its address is refused — for a listener that mounts after the event. */
export function hostNotAllowedWasAnnounced(): boolean {
    return hostNotAllowedAnnounced;
}

type RequestMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

interface ApiOptions {
    method?: RequestMethod;
    body?: unknown;
    headers?: Record<string, string>;
    responseType?: "json" | "text" | "blob";
}

export async function api<T>(endpoint: string, options: ApiOptions = {}): Promise<T> {
    // Note: Token is now sent via HttpOnly cookie automatically
    // We no longer read from localStorage for security

    const isFormData = options.body instanceof FormData;
    const headers: Record<string, string> = {
        ...(isFormData ? {} : { "Content-Type": "application/json" }),
        // DOUBLE-SUBMIT CSRF: echo the `wjs_csrf` cookie back in X-CSRF-Token. Added for EVERY method
        // (the backend only enforces it on mutating ones) so no caller has to remember which of its
        // requests is a mutation — and BEFORE options.headers, so an explicit caller override still
        // wins, exactly like Content-Type.
        ...csrfHeaders(),
        // A save made from a live collaborative editing session names the room generation it was seeded
        // from, so the backend can tell it from a write made outside the session (lib/verso/collab/saveEpoch).
        ...collabSaveHeaders(endpoint, options.method),
        ...options.headers,
    };

    const res = await fetch(`${API_URL}${endpoint}`, {
        method: options.method || "GET",
        headers,
        body: options.body ? (isFormData ? (options.body as FormData) : JSON.stringify(options.body)) : undefined,
        cache: "no-store",
        credentials: "include", // SECURITY: Send HttpOnly cookies with requests
    });

    if (!res.ok) {
        let errorMessage = `HTTP ${res.status} ${res.statusText}`;
        // Read the body exactly once, then attempt to parse it as JSON.
        const raw = await res.text().catch(() => "");
        let error: any = null;
        try {
            error = raw ? JSON.parse(raw) : null;
        } catch {
            error = null;
        }

        // 421 Misdirected Request: the backend's host gate does not serve the address in the location
        // bar. That is a property of the PAGE, not of this request (every other call is refused the
        // same way), so it is announced once for the notice to explain and thrown as a typed error that
        // callers can stay quiet about. Never a navigation: a refused address must not be able to send
        // the browser anywhere; the notice links to the configured main address instead.
        if (res.status === 421) {
            announceHostNotAllowed();
            throw new HostNotAllowedError(typeof error?.message === "string" && error.message ? error.message : undefined);
        }

        if (error) {
            // A fresh install answers 503 setup_required to every call, and the wizard lives at a fixed
            // path — the only place a response body can send the browser. The body's `redirect` field is
            // deliberately NOT followed: any route, plugin routes included, can put a URL there, so
            // following it made every API response a potential open redirect, and the old host guard
            // used it to steer visitors to whatever address it believed in.
            if (typeof window !== 'undefined' && res.status === 503 && error.error === 'setup_required') {
                if (!window.location.pathname.startsWith(INSTALL_PATH)) {
                    // A full page load on purpose: api() is not a component (no router), and the wizard
                    // must start from a clean document, not from whatever page tripped over the 503.
                    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                    window.location.href = INSTALL_PATH;
                    throw new Error(`Redirecting to ${INSTALL_PATH}...`);
                }
            }

            // Enforced MFA: a required-role user past their grace window is blocked from every non-exempt
            // call. Funnel them to the account page, where the layout's forced-enrolment gate takes over.
            if (typeof window !== 'undefined' && res.status === 403 && error.code === 'mfa_enrollment_required') {
                if (!window.location.pathname.startsWith('/admin/account')) {
                    window.location.href = '/admin/account';
                    throw new Error('Two-factor authentication is required. Redirecting…');
                }
            }

            // A DEAD SESSION is a global condition, like the two above — not a failure of whichever
            // request happened to notice it first. Announce it once so the session is cleared centrally
            // (AuthContext owns that state) instead of every caller inventing its own handling, which is
            // how a routine expiry ended up logged as an application error by a background refresh.
            //
            // Deliberately NOT a redirect from here: this fires from background polling too, and yanking
            // the location out from under someone mid-form would be worse than the bug. The admin layout
            // already routes an unauthenticated user to /login once AuthContext clears the user.
            if (typeof window !== 'undefined' && res.status === 401 && SESSION_ENDED_CODES.has(error.code)) {
                window.dispatchEvent(new CustomEvent(SESSION_ENDED_EVENT, { detail: { code: error.code } }));
            }

            errorMessage = error.message || error.error || errorMessage;
        } else if (raw) {
            // Not JSON (e.g. HTML 500 error): include the raw text snippet.
            errorMessage += `: ${raw.slice(0, 100)}`;
        }
        const thrown: Error & { details?: unknown; data?: Record<string, unknown>; status?: number; errors?: string[]; code?: string } = new Error(errorMessage);
        // Carry the backend's STABLE error code. Callers that need to tell one 401 from another must key
        // on this, never on the human-readable message (which is copy, and translated).
        if (error && typeof error.code === 'string') thrown.code = error.code;
        // Preserve any structured `details` (e.g. a plugin activation reject's
        // missingPermissions/dangerousCalls) so callers can render more than a flat string.
        if (error && error.details !== undefined) thrown.details = error.details;
        // ...and the WordPress-style `data` member, where REST errors put their structure next to
        // `status` (e.g. the site-address interlock's list of what still depends on an address).
        if (error && error.data && typeof error.data === 'object' && !Array.isArray(error.data)) thrown.data = error.data;
        // Preserve a validator's `errors` array (e.g. the chrome contract's 400) the same way.
        if (error && Array.isArray(error.errors)) thrown.errors = error.errors;
        thrown.status = res.status;
        throw thrown;
    }

    if (options.responseType === "text") {
        return res.text() as unknown as T;
    }
    if (options.responseType === "blob") {
        return res.blob() as unknown as T;
    }

    return res.json();
}

// Convenience methods
export const apiGet = <T>(endpoint: string) => api<T>(endpoint);
export const apiPost = <T>(endpoint: string, body: unknown) => api<T>(endpoint, { method: "POST", body });
export const apiPut = <T>(endpoint: string, body: unknown) => api<T>(endpoint, { method: "PUT", body });
export const apiDelete = <T>(endpoint: string) => api<T>(endpoint, { method: "DELETE" });

/**
 * Paged GET: the list endpoints emit X-WP-Total / X-WP-TotalPages headers that `api()`
 * discards. Same cookie/error semantics; also returns the totals so lists can paginate.
 */
export async function apiGetPaged<T>(endpoint: string): Promise<{ data: T; total: number; totalPages: number }> {
    const res = await fetch(`${API_URL}${endpoint}`, { cache: "no-store", credentials: "include" });
    if (res.status === 421) {
        // Same page-level condition as in api(): announce once, throw the typed error.
        announceHostNotAllowed();
        throw new HostNotAllowedError();
    }
    if (!res.ok) {
        let msg = `HTTP ${res.status} ${res.statusText}`;
        try { const e = await res.json(); msg = e?.message || e?.error || msg; } catch { /* non-JSON body */ }
        throw new Error(msg);
    }
    const data = (await res.json()) as T;
    const total = parseInt(res.headers.get("X-WP-Total") || "", 10);
    const totalPages = parseInt(res.headers.get("X-WP-TotalPages") || "", 10);
    return {
        data,
        total: Number.isFinite(total) ? total : (Array.isArray(data) ? (data as unknown[]).length : 0),
        totalPages: Number.isFinite(totalPages) && totalPages > 0 ? totalPages : 1,
    };
}

/** A per-account capability an active plugin declares (GET /users/account-capabilities). */
export interface AccountCapabilityDeclaration {
    slug: string;
    plugin: string;
    name: string;
    description: string;
    locksEmail: boolean;
    defaultForNewAccounts: boolean;
}

/** The body of POST /users and PUT /users/:id: grants are written as a map of slug → on/off. */
export type UserWrite = Omit<Partial<User>, 'accountCapabilities'> & { accountCapabilities?: Record<string, boolean> };

export interface Category {
    id: number;
    name: string;
    slug: string;
    count: number;
    description?: string;
    /** The parent category's id; 0 at the top level. */
    parent?: number;
}

/** A change of one's own primary address waiting for the link sent to it (`expires`: epoch ms). */
export interface PendingEmailChange { email: string; expires: number }

export interface User {
    id: number;
    username: string;
    email: string;
    displayName: string;
    role: string;
    capabilities: string[];
    personalEmail?: string | null;
    /** The uploaded profile picture (a site-relative /uploads/avatars/… path), or null. */
    avatarUrl?: string | null;
    /**
     * The plugin-declared account capabilities an administrator granted this account (slugs). Written as
     * a map `{slug: on/off}` through POST /users and PUT /users/:id, and only by a caller holding
     * `edit_users`; the self-service PUT /users/me ignores it entirely.
     */
    accountCapabilities?: string[];
    mfa?: {
        required: boolean;
        enabled: boolean;
        enforced: boolean;
        withinGrace: boolean;
        graceDeadline: number | null;
    };
}

export interface Role {
    name: string;
    capabilities: string[];
    /** A role a plugin declared (backend/src/core/plugin-roles.ts): 'plugin', with the plugin's id. */
    source?: "plugin";
    plugin?: string;
    description?: string;
    /** Its plugin is still installed — while it is, the role cannot be renamed or deleted. */
    pluginInstalled?: boolean;
    /** Its plugin was deleted while users held it: they keep only read/access_admin_panel. */
    orphaned?: boolean;
}

/** A role a plugin's manifest declares (shown on the grant screens next to `roles:declare`). */
export interface DeclaredPluginRole {
    slug: string;
    name: string;
    description?: string;
    capabilities: string[];
    /** GET /plugins: how many users already hold this role slug (e.g. kept from an earlier installation). */
    holders?: number;
}

export interface Plugin {
    name: string;
    slug: string;
    description: string;
    version: string;
    active: boolean;
    permissions?: {
        scope: string;
        access: string;
        reason: string;
        // Projected by GET /plugins (not in the manifest): browser:script for a plugin that ships browser
        // code but predates the permission, so the admin can still see and revoke the upgrade-time grant.
        undeclared?: boolean;
    }[];
    roles?: DeclaredPluginRole[];     // roles the manifest declares (registered only with the roles:declare grant)
    requestedPermissions?: string[];  // "scope:access" tokens the manifest requests (the togglable set)
    grantedPermissions?: string[];    // tokens the admin has granted (subset of requested + optional "network")
    // Multisite, on a site other than the main one only: does the network offer this plugin here, and the
    // most this site may grant it (the network administrator's ceiling). Absent on the main site.
    offered?: boolean;
    grantCeiling?: string[];
    // Would activating it now grant every permission its manifest declares? (no grant record, or an empty
    // one no administrator decided). false after an administrator revoked every grant: activation grants nothing.
    activationSeedsGrants?: boolean;
    author?: string;
    homepage?: string;
    runtime?: PluginRuntime | null;   // live isolate health when active (null if inactive / not an isolate)
    hasTheme?: boolean;               // plugin bundles a companion theme/ folder (installable via installTheme)
    themeInstalled?: boolean;         // themes/<slug>-theme already exists
    packable?: boolean;               // dev mode: POST /plugins/:slug/pack can build + package it (pluginsApi.pack)
    // ORPHANED entry: the backend claims this slug (active_plugins named it, or a directory is still
    // on disk) but nothing loadable is there. Always `active: false`, so no other consumer of a plugin
    // list can mistake one for a running plugin — only the admin screen acts on these.
    broken?: boolean;
    brokenReason?: 'missing' | 'no-manifest' | 'unreadable-manifest';
    wasActive?: boolean;              // it was still listed in active_plugins when the backend looked
    removable?: boolean;              // its directory holds no code, so "Quitar restos" may delete it
}

export interface PluginRuntime {
    // 'refused': the server's plugin sandbox would not start it (at boot, on a supervised restart or on
    // another node). lastError is the refusal; `sandbox` is the same object a 409 sandbox_unavailable
    // carries in details.sandbox.
    state: 'running' | 'restarting' | 'crashed' | 'crash-looping' | 'stopped' | 'refused';
    pid?: number | null;
    startedAt?: number;
    uptimeMs?: number;
    restarts?: number;
    lastExitCode?: number | null;
    lastError?: string | null;
    rssBytes?: number | null;
    sandbox?: { mechanism?: string; state?: string; reason?: string; failure?: string | null; action?: string } | null;
}

// A manifest-claimed port and who (if anyone) is squatting it. `canFree` = WordJS can permanently
// disable the occupant (known system MTA, running as root) after explicit admin confirmation.
export interface PluginPortConflict {
    port: number;
    inUse: boolean;
    canFree: boolean;
    occupant?: {
        process: string;
        pids: number[];
        loopbackOnly: boolean;
        service?: string;
        label?: string;
    };
    reason?: string;
}

export interface Theme {
    name: string;
    slug: string;
    description: string;
    version: string;
    active: boolean;
}

export interface Stats {
    posts: number;
    pages: number;
    comments: number;
    users: number;
}

export interface Comment {
    id: number;
    postId: number;
    author: string;
    authorEmail: string;
    authorUrl: string;
    date: string;
    /** The same instant in UTC; read this one (lib/serverDate) — `date` carries no zone. */
    dateGmt?: string;
    content: string;
    /** `pending` | `approved` | `spam` | `trash` (the stored `0`/`1` are accepted too — see commentState). */
    status: string;
    authorAvatarUrl?: string;
    parent?: number;
    replies?: Comment[];
}

export interface MenuItem {
    id: number;
    title: string;
    url: string;
    type?: string;
    target?: string;
    objectId?: number;
    parent_id: number | null;
    /** Parent item id, 0 = raíz — the name the backend's toJSON actually returns and PUT /menus/items/:id updates. */
    parent?: number;
    order: number;
    children?: MenuItem[];
}

export interface Menu {
    id: number;
    name: string;
    slug: string;
    items: MenuItem[];
}

export interface Revision {
    id: number;
    postId: number;
    authorId: number;
    title: string;
    content: string;
    excerpt: string;
    date: string;
    modified: string;
    /** UTC twins of date/modified (lib/serverDate): the plain fields carry no zone. */
    dateGmt?: string | null;
    modifiedGmt?: string | null;
    meta?: Record<string, any>;
    restore?: RevisionRestoreDescriptor;
    /** Set when the write this revision was taken before was made by an AI agent (backend core/agent-publishing). */
    source?: { kind: "agent"; agentId: number; agentName: string } | null;
}

export interface RevisionRestoreField {
    name: string;
    description: string;
    storage: "column" | "meta";
    present: boolean;
    willClear: boolean;
}

export interface RevisionRestoreDescriptor {
    compatible: boolean;
    legacy: boolean;
    schemaVersion: number;
    codecVersion: number;
    schemaFingerprint: string | null;
    inactivePluginPolicy: "snapshot-authoritative";
    preservesUndeclaredFields: true;
    fields: RevisionRestoreField[];
    errorCode?: string;
}

// F2 client: paths and request DTOs are generated from the F1 content declarations.
export const postsApi = createContentClient({
    get: apiGet,
    getPaged: apiGetPaged,
    post: apiPost,
    put: apiPut,
    delete: apiDelete,
});

// ── Categories (taxonomy `category`) ───────────────────────────────────────────────────────────────
// WHY THERE IS NO PLAIN `list()` ANY MORE: `GET /categories` is PAGED and hard-caps `per_page` at
// 100 (routes/categories.ts), ordered by name. The old `list()` sent no pager at all, so every
// consumer silently saw the first 100 categories and treated that as "all of them" — which on any
// site with more (trivial after a WXR import) meant the post editor could not offer, nor even NAME,
// a category past the cap, and the categories screen could neither show nor delete one. Reading the
// taxonomy therefore goes through the bounded pager below, exactly like `tagsApi`.
/** Page size for the category reads. The router CAPS `per_page` at 100, so asking for more is a lie. */
export const CATEGORY_PAGE_SIZE = 100;
/** Bound on the walk: a pathological taxonomy must not turn opening a screen into dozens of requests. */
export const CATEGORY_MAX_PAGES = 20;

interface CategoryListOptions {
    page?: number;
    perPage?: number;
    search?: string;
    hideEmpty?: boolean;
    orderby?: string;
    order?: "asc" | "desc";
}

function categoryListQuery(opts: CategoryListOptions): URLSearchParams {
    const params = new URLSearchParams();
    params.append("page", String(opts.page || 1));
    params.append("per_page", String(opts.perPage || CATEGORY_PAGE_SIZE));
    if (opts.search) params.append("search", opts.search);
    if (opts.hideEmpty) params.append("hide_empty", "true");
    if (opts.orderby) params.append("orderby", opts.orderby);
    if (opts.order) params.append("order", opts.order);
    return params;
}

/** One page, with the X-WP-Total / X-WP-TotalPages totals the router already emits. */
function listCategoriesPaged(opts: CategoryListOptions = {}) {
    return apiGetPaged<Category[]>(`/categories?${categoryListQuery(opts).toString()}`);
}

/**
 * EVERY category, walking the pager up to `CATEGORY_MAX_PAGES`.
 *
 * `truncated` is part of the contract on purpose: a caller that renders a count (or a picker) must be
 * able to say "there are more" instead of asserting that what it got is the whole taxonomy — the
 * failure this replaces was precisely a UI stating something the database contradicted.
 */
async function listAllCategories(
    opts: { search?: string; hideEmpty?: boolean; maxPages?: number } = {},
): Promise<{ data: Category[]; total: number; truncated: boolean }> {
    const maxPages = Math.max(1, opts.maxPages ?? CATEGORY_MAX_PAGES);
    const collected: Category[] = [];
    let page = 1;
    let totalPages = 1;
    let total = 0;
    do {
        const res = await listCategoriesPaged({
            page,
            perPage: CATEGORY_PAGE_SIZE,
            search: opts.search,
            hideEmpty: opts.hideEmpty,
            orderby: "name",
            order: "asc",
        });
        collected.push(...res.data);
        totalPages = res.totalPages;
        total = res.total;
        page += 1;
    } while (page <= totalPages && page <= maxPages);
    return { data: collected, total, truncated: collected.length < total };
}

export const categoriesApi = {
    listPaged: listCategoriesPaged,
    listAll: listAllCategories,
    create: (data: { name: string; slug?: string; description?: string; parent?: number }) => apiPost<Category>("/categories", data),
    update: (id: number, data: { name?: string; slug?: string; description?: string; parent?: number }) => apiPut<Category>(`/categories/${id}`, data),
    delete: (id: number) => apiDelete(`/categories/${id}`),
};

// ── Tags (taxonomy `post_tag`) ─────────────────────────────────────────────────────────────────────
// The backend has had a full CRUD router at /api/v1/tags since forever (routes/tags.ts, gated on
// `manage_categories`) with NO client at all, so nothing in the admin could reach it. Mirrors
// categoriesApi above, plus the get/update the tags router exposes and categories does not.
export interface Tag {
    id: number;
    name: string;
    slug: string;
    /** always 'post_tag' from this endpoint — the router pins the taxonomy. */
    taxonomy?: string;
    description?: string;
    parent?: number;
    count: number;
}

export const tagsApi = {
    /** Backend defaults per_page to 100 and caps it at 100; `hide_empty` drops unused tags. */
    list: (opts: { page?: number; perPage?: number; search?: string; hideEmpty?: boolean; orderby?: string; order?: "asc" | "desc" } = {}) => {
        const params = new URLSearchParams();
        if (opts.page) params.append("page", String(opts.page));
        if (opts.perPage) params.append("per_page", String(opts.perPage));
        if (opts.search) params.append("search", opts.search);
        if (opts.hideEmpty) params.append("hide_empty", "true");
        if (opts.orderby) params.append("orderby", opts.orderby);
        if (opts.order) params.append("order", opts.order);
        const qs = params.toString();
        return apiGet<Tag[]>(qs ? `/tags?${qs}` : "/tags");
    },
    /** Same list, with the X-WP-Total / X-WP-TotalPages totals the router already emits. */
    listPaged: (opts: { page?: number; perPage?: number; search?: string; hideEmpty?: boolean; orderby?: string; order?: "asc" | "desc" } = {}) => {
        const params = new URLSearchParams();
        params.append("page", String(opts.page || 1));
        params.append("per_page", String(opts.perPage || 20));
        if (opts.search) params.append("search", opts.search);
        if (opts.hideEmpty) params.append("hide_empty", "true");
        if (opts.orderby) params.append("orderby", opts.orderby);
        if (opts.order) params.append("order", opts.order);
        return apiGetPaged<Tag[]>(`/tags?${params.toString()}`);
    },
    get: (id: number) => apiGet<Tag>(`/tags/${id}`),
    create: (data: { name: string; slug?: string; description?: string }) => apiPost<Tag>("/tags", data),
    update: (id: number, data: { name?: string; slug?: string; description?: string }) => apiPut<Tag>(`/tags/${id}`, data),
    /** DELETE returns `{ deleted, previous }` — the previous term is what a "deshacer" toast would need. */
    remove: (id: number) => apiDelete<{ deleted: boolean; previous: Tag }>(`/tags/${id}`),
};

/**
 * ─── SUDO-GATED SELF-SERVICE FIELDS: the one place the UI learns which edits need a password ───────
 *
 * THE CLASS this closes: the backend hardened a set of SELF-EDIT fields behind a "re-enter your current
 * password" gate (routes/users.ts), and every screen that submits one of them needs to (a) know which
 * fields are gated, (b) ask for the password only when one of them ACTUALLY changed, and (c) read the
 * refusal back as a password problem. One screen got that treatment (MfaSetup) and its twins did not, so
 * the account page could no longer set a recovery email at all and editing your own user record 403'd
 * with a generic "could not save". A rule that lives in N screens is a rule that covers N-1 of them.
 *
 * So the rule lives HERE, next to the call it governs, and every screen consumes it:
 *   • frontend/src/app/admin/account/page.tsx      — the profile form
 *   • frontend/src/app/admin/users/[id]/page.tsx   — the user editor, when the target is yourself
 *   • frontend/src/app/admin/users/UserFormModal.tsx — the same, in modal form
 * A screen that starts submitting one of these fields must call `selfEditNeedsCurrentPassword`; adding a
 * newly gated field to SUDO_GATED_SELF_FIELDS then reaches all of them at once.
 *
 * The predicate MIRRORS the backend by intent, not by copy: an absent or blank address is "not supplied"
 * and never a change (every profile form re-sends its whole object on every save, so presence alone would
 * demand a password for "rename my display name"); comparison is case/whitespace-insensitive because that
 * is how the addresses are normalized before they are stored.
 */
export const SUDO_GATED_SELF_FIELDS = ["password", "email", "personalEmail", "removeEmail"] as const;

export interface SelfEditFields {
    email?: string | null;
    personalEmail?: string | null;
    password?: string | null;
    removeEmail?: boolean;
}

const normalizeAddress = (v: unknown) => String(v ?? "").trim().toLowerCase();

/** True when this self-edit will be refused unless it carries `currentPassword`. */
export function selfEditNeedsCurrentPassword(current: SelfEditFields, submitted: SelfEditFields): boolean {
    if (submitted.password) return true;
    // Removing the primary email moves where a reset link would go.
    if (submitted.removeEmail === true && normalizeAddress(current.email) !== "") return true;
    // Primary email: blank means "left alone" (the backend applies the identical rule).
    if (submitted.email !== undefined) {
        const next = normalizeAddress(submitted.email);
        if (next !== "" && next !== normalizeAddress(current.email)) return true;
    }
    // Recovery email: CLEARING it is a change too — it moves where a reset link would go.
    if (submitted.personalEmail !== undefined
        && normalizeAddress(submitted.personalEmail) !== normalizeAddress(current.personalEmail)) return true;
    return false;
}

/**
 * The user forms' save body. The backend reads a blank `email` as "left alone" (every form resends its whole
 * object), so an account email that was there and is now empty — the administrator cleared it, or a plugin
 * took its address away — is sent as the explicit `removeEmail`.
 */
export function withEmailRemoval<T extends SelfEditFields>(current: SelfEditFields, submitted: T): T {
    if (normalizeAddress(current.email) !== "" && normalizeAddress(submitted.email) === "") {
        return { ...submitted, removeEmail: true };
    }
    return submitted;
}

/**
 * Build exactly what goes on the wire: the submitted fields, plus `currentPassword` IF AND ONLY IF this
 * save is sudo-gated. Screens call THIS rather than assembling the body themselves — the bug being closed
 * here is precisely a screen that assembled its own body and left the proof out, and a second screen that
 * did the same one directory away. Passing the proof when it is not needed is not harmless either: the
 * backend would then spend a sudo attempt (and answer 403) on a save that required nothing.
 */
export function withSudoProof<T extends SelfEditFields>(
    current: SelfEditFields,
    submitted: T,
    currentPassword: string | null | undefined,
): T & { currentPassword?: string } {
    if (!selfEditNeedsCurrentPassword(current, submitted)) return submitted;
    return { ...submitted, currentPassword: String(currentPassword ?? "") };
}

/** The backend's refusal for a wrong/absent sudo password, so a screen can say so instead of "save failed". */
export function isBadCurrentPassword(error: unknown): boolean {
    return !!error && typeof error === "object"
        && (error as { code?: string }).code === "rest_bad_current_password";
}

/**
 * A write to accounts refused because this session was started at an address other than the main one
 * (rest_account_bound_session): the main address to sign in at, or "" when the server did not name one.
 * null for any other error. QA S4-02: the user screens showed only "Failed to save user".
 */
export function accountBoundSessionAddress(error: unknown): string | null {
    if (!error || typeof error !== "object" || (error as { code?: string }).code !== "rest_account_bound_session") return null;
    const main = (error as { data?: { mainAddress?: unknown } }).data?.mainAddress;
    return typeof main === "string" ? main : "";
}

/** The alert text for a refused user save: the bound-session explanation when that is why, else the server's words. */
export function userSaveErrorText(error: unknown, t: (key: string) => string): string {
    const main = accountBoundSessionAddress(error);
    if (main !== null) {
        return main
            ? t("user.edit.boundSession").replace("{url}", () => main)
            : t("user.edit.boundSessionNoUrl");
    }
    const message = (error as { message?: string })?.message;
    if (isBadCurrentPassword(error)) return message || t("user.edit.saveError");
    return message ? `${t("user.edit.saveError")}: ${message}` : t("user.edit.saveError");
}

export const usersApi = {
    /** First page only (the server pages at 10) — screens that list accounts use listPaged. */
    list: () => apiGet<User[]>("/users"),
    /**
     * One page of accounts with X-WP-Total. `excludeRole: "subscriber"` is the Team list and
     * `role: "subscriber"` the Subscribers list (a user with no stored role counts as a subscriber).
     */
    listPaged: (opts: { page?: number; perPage?: number; search?: string; role?: string; excludeRole?: string } = {}) => {
        const params = new URLSearchParams();
        params.append("page", String(opts.page || 1));
        params.append("per_page", String(opts.perPage || 20));
        if (opts.search) params.append("search", opts.search);
        if (opts.role) params.append("role", opts.role);
        if (opts.excludeRole) params.append("exclude_role", opts.excludeRole);
        return apiGetPaged<User[]>(`/users?${params.toString()}`);
    },
    get: (id: number) => apiGet<User>(`/users/${id}`),
    // `currentPassword` / `mfaCode`: the step-up the server asks for (403 rest_sudo_required, then
    // rest_mfa_step_up_required) before it creates a privileged account, promotes one, or changes another
    // privileged account's password or address — see components/MfaStepUp.
    create: (data: UserWrite & { password: string; currentPassword?: string; mfaCode?: string }) => apiPost<User>("/users", data),
    update: (id: number, data: UserWrite & { currentPassword?: string; mfaCode?: string }) => apiPut<User>(`/users/${id}`, data),
    /** What the user screen renders as plugin toggles (edit_users only). */
    accountCapabilities: () => apiGet<AccountCapabilityDeclaration[]>("/users/account-capabilities"),
    // Self-service update for the logged-in user (any role). Changing the password OR either recovery
    // address requires currentPassword — ask selfEditNeedsCurrentPassword, do not re-derive the rule.
    // When the site can send account mail, a new primary address is not applied at once: the answer
    // carries `pendingEmail` and the change waits for the link sent to that address.
    updateMe: (data: { displayName?: string; email?: string; personalEmail?: string; password?: string; currentPassword?: string }) =>
        apiPut<User & { pendingEmail?: PendingEmailChange }>("/users/me", data),
    /** The change of my own address waiting for its link, or null. */
    pendingEmailChange: () => apiGet<{ pending: PendingEmailChange | null }>("/users/me/email-change"),
    /** Forget that change: its link stops working. */
    cancelEmailChange: () => apiDelete<{ pending: null }>("/users/me/email-change"),
    /**
     * "Sign me out everywhere" — ends every session of MY account and leaves the API tokens alone.
     *
     * The documented recovery for a leaked machine token is "revoke the token"; on a site upgraded into
     * the headless/session split that does not reach a 7-day cookie minted from the token BEFORE the
     * upgrade, and single-token revocation deliberately does not stamp the JWT epoch (rotating a CI token
     * must not sign the owner out of their browsers). This is the other half of that pair, and until now
     * it had no client at all — a backend route no screen could reach is a capability nobody has.
     * Sudo-gated, and it signs out the CALLING session too: send the user back to /login afterwards.
     */
    revokeSessions: (currentPassword: string) =>
        apiPost<{ signedOut: boolean }>("/users/me/sessions/revoke", { currentPassword }),
    /**
     * An administrator signs ANOTHER account out of every device (POST /users/:id/sessions/revoke):
     * edit_users, never yourself, an administrator for a privileged account, with the caller's step-up.
     * `tokens` also revokes the account's API tokens.
     */
    revokeSessionsFor: (userId: number, opts: { tokens?: boolean; currentPassword?: string; mfaCode?: string } = {}) =>
        apiPost<{ signedOut: boolean; id: number; tokensRevoked: number }>(`/users/${userId}/sessions/revoke`, opts),
    /** Profile picture: re-encoded server-side to a 256×256 WebP. Answers the updated user. */
    uploadAvatar: (file: File) => {
        const form = new FormData();
        form.append("avatar", file);
        return api<User>("/users/me/avatar", { method: "PUT", body: form });
    },
    removeAvatar: () => apiDelete<User>("/users/me/avatar"),
    /** Your data as a JSON file (profile, entries, comments, media). */
    exportMe: () => api<Blob>("/users/me/export", { responseType: "blob" }),
    /** Delete your own account (asks for the current password); the session ends with it. */
    deleteMe: (currentPassword: string) => api<{ deleted: boolean }>("/users/me", { method: "DELETE", body: { currentPassword } }),
    /** `reassign`: attribute the account's entries to this other user first (DELETE /users/:id?reassign=). */
    delete: (id: number, reassign?: number) => apiDelete<{ deleted: boolean; reassigned?: number }>(reassign ? `/users/${id}?reassign=${reassign}` : `/users/${id}`),
};

// Public password-recovery endpoints (unauthenticated). Available only when the mail server is active
// and its DNS is fully verified — the login page probes `passwordResetAvailable` before offering it.
export const authApi = {
    passwordResetAvailable: () => apiGet<{ available: boolean }>("/auth/password-reset-available"),
    forgotPassword: (login: string) => apiPost<{ ok: boolean; message: string }>("/auth/forgot-password", { login }),
    resetPassword: (data: { uid: number; token: string; password: string }) =>
        apiPost<{ ok: boolean; message: string }>("/auth/reset-password", data),
    /**
     * Self-registration. 403 `rest_cannot_register` when the `users_can_register` option is off, so a
     * sign-up screen must gate on that setting (it is PUBLIC) instead of assuming this works.
     *
     * TWO OUTCOMES: with email verification off the backend sets the session cookie and the caller is
     * logged in; with `require_email_verification` on it returns `verificationRequired: true` and NO
     * cookie — the account cannot log in until it confirms. Callers MUST branch on that flag rather
     * than navigating straight to the dashboard, which would land on a signed-out redirect. In that case
     * the body carries no `user` (an already-registered address gets the same answer, by design).
     */
    register: (data: { username: string; email: string; password: string; displayName?: string }) =>
        apiPost<{ user?: User; verificationRequired?: boolean; message?: string }>("/auth/register", data),
    /**
     * Consumes the single-use link from the verification email: `/verify-email?token=…` (the account is
     * created by this call), or `?uid=…&token=…` from a version that created the account first.
     */
    verifyEmail: (data: { uid?: number; token: string }) =>
        apiPost<{ ok: boolean; message: string }>("/auth/verify-email", data),
    /** Follows the link sent to a new address of one's own: `/verify-email?change=email&uid=…&token=…`. */
    confirmEmailChange: (data: { uid: number; token: string }) =>
        apiPost<{ ok: boolean; email: string }>("/auth/confirm-email-change", data),
    /**
     * Multisite: redeem a network administrator's one-time handoff into this site (the token from the
     * fragment of /login/handoff). Sets a 30-minute session marked as a handoff.
     */
    redeemHandoff: (token: string) =>
        apiPost<{ user: User; handoff: SessionHandoff }>("/auth/handoff", { token }),
};

/** A network administrator's handoff session (GET /auth/me `handoff`, POST /auth/handoff). */
export interface SessionHandoff {
    networkAdmin: string;
    from: string;
    expiresAt: string;
}

export const commentsApi = {
    list: (params: { post?: number; status?: string; page?: number; per_page?: number } = {}) => {
        const query = new URLSearchParams();
        if (params.post) query.append('post', String(params.post));
        if (params.status) query.append('status', params.status);
        if (params.page) query.append('page', String(params.page));
        if (params.per_page) query.append('per_page', String(params.per_page));
        return apiGet<Comment[]>(`/comments?${query.toString()}`);
    },
    get: (id: number) => apiGet<Comment>(`/comments/${id}`),
    create: (data: { post: number; content: string; author_name: string; author_email: string; author_url?: string; parent?: number }) => apiPost<Comment>("/comments", data),
    update: (id: number, data: Partial<Comment>) => apiPut<Comment>(`/comments/${id}`, data),
    delete: (id: number, force = false) => apiDelete<{ deleted: boolean }>(`/comments/${id}?force=${force}`),
    approve: (id: number) => apiPost<Comment>(`/comments/${id}/approve`, {}),
    spam: (id: number) => apiPost<Comment>(`/comments/${id}/spam`, {}),
    /** Back to pending: Unapprove, Not spam and Restore from the trash (moderate_comments, like approve). */
    unapprove: (id: number) => apiPost<Comment>(`/comments/${id}/unapprove`, {}),
};

export const revisionsApi = {
    list: (postId: number, limit = 10, offset = 0) => apiGet<{ revisions: Revision[]; total: number; postId: number }>(`/revisions/post/${postId}?limit=${limit}&offset=${offset}`),
    get: (id: number) => apiGet<Revision>(`/revisions/${id}`),
    restore: (id: number) => apiPost<{ success: boolean; message: string }>(`/revisions/${id}/restore`, {}),
    compare: (id1: number, id2: number) => apiGet<{ revision1: Revision; revision2: Revision; titleChanged: boolean; contentChanged: boolean; excerptChanged: boolean }>(`/revisions/compare/${id1}/${id2}`),
};

export const pluginsApi = {
    list: () => apiGet<Plugin[]>("/plugins"),
    /** The plugin portal pages served right now (/portal/<slug>), with their titles. */
    portals: () => apiGet<{ slug: string; title?: string }[]>("/plugins/portals"),
    activate: (slug: string) => apiPost(`/plugins/${slug}/activate`, {}),
    /** Also the cleanup door for an ORPHANED slug: it always clears the stale active_plugins entry, and
     * removes the leftover directory when that directory holds no plugin code (`residueRemoved`). */
    deactivate: (slug: string) => apiPost<{ success: boolean; message?: string; orphaned?: boolean; residueRemoved?: boolean }>(`/plugins/${slug}/deactivate`, {}),
    /** Hot-reload a running isolated plugin (re-runs the AST scan, re-registers routes). */
    reload: (slug: string) => apiPost<{ success: boolean; slug: string; message: string }>(`/plugins/${slug}/reload`, {}),
    /** Live runtime health of an isolated plugin. */
    status: (slug: string) => apiGet<PluginRuntime>(`/plugins/${slug}/status`),
    /** Who is squatting the ports this plugin's manifest claims (e.g. the distro MTA on 25)? */
    portConflicts: (slug: string) => apiGet<{ slug: string; conflicts: PluginPortConflict[] }>(`/plugins/${slug}/port-conflicts`),
    /** Admin-confirmed fix: permanently disable the known system MTA holding a claimed port, then reload
     * the plugin. `allowDisable` carries the modal consent — without it the server only reloads (and
     * refuses to disable anything with a 409 CONSENT_REQUIRED). */
    freePort: (slug: string, port: number, allowDisable = false) =>
        apiPost<{ success: boolean; freed: boolean; alreadyFree?: boolean; port: number; service?: string; label?: string; reloaded: boolean }>(`/plugins/${slug}/free-port`, { port, allowDisable }),
    /** System mail services a "Free port" disabled, and whether the plugin that needed the port is still active. */
    freedServices: () =>
        apiGet<{ services: Array<{ slug: string; port: number; service: string; label: string; at: string; pluginActive: boolean }> }>(`/plugins/freed-services`),
    /** Admin-confirmed: turn such a service back on (refused while its plugin is active). */
    restoreFreedService: (service: string) =>
        apiPost<{ success: boolean; restored: boolean; service: string; label: string; port: number }>(`/plugins/freed-services/restore`, { service, allowEnable: true }),

    /** Install the companion theme a plugin bundles (its theme/ folder) as themes/<slug>-theme.
     * `activate` = also switch the site to it (one click, plugin-completeness option B). */
    installTheme: (slug: string, activate = false) =>
        apiPost<{ success: boolean; slug: string; activated: boolean; message: string }>(`/plugins/${slug}/install-theme`, { activate }),

    // Android-style per-permission grants (default-deny). `granted` = the "scope:access" tokens the admin
    // approves; `network` = grant outbound network to an untrusted plugin.
    setPermissions: (slug: string, granted: string[], network: boolean) =>
        apiPost<{ success: boolean; granted: string[]; network: boolean; reloaded: boolean; message: string }>(`/plugins/${slug}/permissions`, { granted, network }),
    delete: (slug: string, password?: string, dropData?: boolean) => api<{ success: boolean; message: string; cleanup?: any }>(`/plugins/${slug}`, {
        method: "DELETE",
        body: { password, dropData: !!dropData }
    }),
    download: (slug: string) => {
        // Direct window location change for file download
        // Cookies are sent automatically if SameSite is Lax/None
        const baseUrl = getBaseUrl();
        window.location.href = `${baseUrl}/plugins/${slug}/download`;
    },
    /** DEV MODE ONLY: build the plugin and package it like `npm run pack:plugin` — resolves to the ZIP. */
    pack: (slug: string) => api<Blob>(`/plugins/${encodeURIComponent(slug)}/pack`, { method: "POST", responseType: "blob" }),
    upload: (formData: FormData) => api<{ success: boolean; message: string }>("/plugins/upload", {
        method: "POST",
        body: formData,
        headers: {} // Let browser set boundary
    }),
    /** Replace an installed plugin's code with a newer zip (field `plugin`); data, tables and grants are kept. */
    update: (slug: string, formData: FormData) => api<{ success: boolean; updated: boolean; slug: string; fromVersion: string | null; toVersion: string | null; reactivated: boolean; newPermissions: string[]; ungrantedPermissions: string[] }>(`/plugins/${encodeURIComponent(slug)}/update`, {
        method: "POST",
        body: formData,
        headers: {}
    }),
};

// ---------------------------------------------------------------------------
// Plugin Marketplace (catalog browse + one-click install)
// ---------------------------------------------------------------------------

export interface MarketplaceEntry {
    id: string;
    name: string;
    version: string;
    description: string;
    author: string;
    category: string;
    permissions: { scope: string; access?: string; reason?: string }[];
    hasAdminPage: boolean;
    // "ships an editor block". The catalog is fetched at RUNTIME from the GitHub Release, so this
    // frontend can be reading an index built by an OLDER version that only emits `hasPuckBlock`.
    // Both are optional here and read new-first at the call site; the old name is deprecated and
    // still published by the builder for the mirror-image case (older frontend, newer catalog).
    hasVersoBlock?: boolean;
    /** @deprecated pre-Verso spelling of `hasVersoBlock` — kept so old catalogs still render. */
    hasPuckBlock?: boolean;
    blockName: string | null;
    adminMenu: { label: string; icon?: string } | null;
    file: string;
    size: number;
    sha256: string;
    source?: string; // which configured source (URL) this entry came from
    // Whether `source` is the catalog the review programme actually speaks for — this project's own
    // release assets, or this checkout's marketplace/dist. Stamped by the BACKEND (routes/marketplace.ts
    // isOfficialSource), never by the index: an admin may point WordJS at any number of catalogs, and
    // `review` inside a third-party index is that index's claim, not ours. The backend already rewrites
    // such an entry to `unreviewed`; the UI treats a missing/false flag the same way, so the two would
    // have to fail together for an unvetted listing to render as a vetted one.
    official?: boolean;
    // Maintainer review state, built into the index from marketplace/reviews.json (policy: marketplace/REVIEW.md).
    // Optional for the same reason as `hasVersoBlock`: the catalog is fetched at RUNTIME and can be an index
    // built BEFORE reviews existed. A missing field therefore means "unreviewed", never "reviewed".
    review?: {
        status: 'first-party' | 'reviewed' | 'unreviewed';
        reviewer?: string;
        date?: string;
        notes?: string;
    };
    // Annotations added by the backend against the local install:
    installed: boolean;
    active: boolean;
    installedVersion: string | null;
    updateAvailable: boolean;
    // One-click update is possible only if installed + a newer version + the entry's source MATCHES the
    // source it was installed from. `installedFrom` is that recorded source (null = installed by upload or
    // before origin-binding existed).
    updatable?: boolean;
    installedFrom?: string | null;
    // How an installed plugin with a newer version takes it (backend plugin-origins catalogApplyMode):
    // 'update' (same source), 'adopt' (no recorded source + the official catalog: in place, permissions
    // asked again) or 'reinstall' (another source: explicit, keeping the data is a choice). Optional:
    // an older backend does not send it, and then neither button is offered.
    applyMode?: 'update' | 'adopt' | 'reinstall' | null;
    // The WordJS this version needs (manifest `requires.wordjs`) against this install's. `compatible`
    // false = not installable or updatable here until WordJS is updated (the API refuses it with 409
    // core_version_too_old). Optional: an older backend does not send them, and then nothing is blocked.
    compatible?: boolean;
    requiresWordjs?: string | null;
    minWordjs?: string | null;
    /** This WordJS is ABOVE the version's range (an upper bound): a newer plugin build is needed, not a newer WordJS. */
    coreTooNew?: boolean;
    currentWordjs?: string;
    /** Whether the catalog index this entry came from carried a verified Ed25519 signature. */
    catalogSignature?: MarketplaceSignature;
}

/** What POST /marketplace/adopt answers on success: the update result plus what changed hands. */
export interface MarketplaceAdoptResult {
    success: boolean;
    slug: string;
    fromVersion: string | null;
    toVersion: string | null;
    mode: 'adopt' | 'reinstall';
    keptData: boolean;
    previousSource: string | null;
    newSource: string | null;
    previousGrants: string[];
    grants: string[];
}

export interface MarketplaceSourceStatus {
    url: string;
    isLocal: boolean;
    ok: boolean;
    count?: number;
    added?: number;
    error?: string;
    /** Present on a loaded source (ok true). A refused signature is reported as ok false + error instead. */
    signature?: MarketplaceSignature;
}

export type MarketplaceSignature = 'verified' | 'unsigned';

/**
 * `keys`: the Ed25519 public key pinned per source URL (base64 or PEM). The server keys the map by the
 * normalized URL (trailing slashes dropped, lowercased) — look a row up with marketplaceSourceKey().
 * Optional: an older backend does not send it.
 */
// `effective`: the sources the catalog is really read from ("local" = a directory on the server).
export type MarketplaceSources = { configured: string[]; default: string; usingDefault: boolean; effective?: string[]; keys?: Record<string, string> };

/** The server's normalization of a source URL (core/plugin-origins normSource). */
export const normMarketplaceSource = (u: string) => String(u || '').replace(/\/+$/, '').toLowerCase();

/** The pinned key of `url` in a GET/PUT /sources answer, or '' when none. */
export const marketplaceSourceKey = (keys: Record<string, string> | undefined, url: string): string =>
    (keys && keys[normMarketplaceSource(url)]) || '';

/**
 * The `keys` body of PUT /sources for the list being saved: one entry per listed URL — its trimmed key, or ''
 * which unpins it. URLs not in the list are never sent (the server refuses a key for an unlisted source).
 */
export const marketplaceSourceKeysPayload = (list: string[], draft: Record<string, string>): Record<string, string> =>
    Object.fromEntries(list.map((u) => [u, String(draft[u] || '').trim()]));

/** A background install or update (POST /marketplace/install|update with background: true). */
export interface MarketplaceJob {
    id: string; slug: string; kind: "install" | "update"; state: "running" | "done";
    step: "queued" | "download" | "install"; startedAt: string; finishedAt: string | null;
    result: { status: number; body: any } | null;
}

/** The error api() would have thrown for this status and body (code, data, details and status carried). */
export function apiErrorFrom(status: number, body: any): Error & { status: number; code?: string; data?: Record<string, unknown>; details?: unknown; errors?: string[] } {
    const b = body && typeof body === "object" ? body : {};
    const thrown: any = new Error(b.message || b.error || `Request failed (${status})`);
    if (typeof b.code === "string") thrown.code = b.code;
    if (b.details !== undefined) thrown.details = b.details;
    if (b.data && typeof b.data === "object" && !Array.isArray(b.data)) thrown.data = b.data;
    if (Array.isArray(b.errors)) thrown.errors = b.errors;
    thrown.status = status;
    return thrown;
}

/**
 * Run an install or update as a background job and wait for its answer (QA 150): the request that starts
 * it returns at once and the wait is a series of short reads, so no proxy cuts a long request and the
 * browser never reports "Load failed" for an install that went on. Resolves with the body the synchronous
 * route would have answered; rejects with the error it would have thrown.
 */
export async function runMarketplaceJob<T>(endpoint: "/marketplace/install" | "/marketplace/update", payload: Record<string, unknown>,
    onStep?: (step: MarketplaceJob["step"]) => void, opts: { pollMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<T> {
    const sleep = opts.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const pollMs = opts.pollMs ?? 1500;
    const deadline = Date.now() + (opts.timeoutMs ?? 20 * 60 * 1000);
    let { job } = await apiPost<{ job: MarketplaceJob }>(endpoint, { ...payload, background: true });
    let misses = 0;
    while (job.state !== "done") {
        onStep?.(job.step);
        if (Date.now() > deadline) throw apiErrorFrom(504, { error: "The install is taking too long; check Plugins in a moment." });
        await sleep(pollMs);
        try {
            job = (await apiGet<{ job: MarketplaceJob }>(`/marketplace/jobs/${encodeURIComponent(job.id)}`)).job;
            misses = 0;
        } catch (e: any) {
            // A dropped connection (a phone changing networks) is not the install failing: keep asking.
            if (e && e.status === 404) throw apiErrorFrom(404, { error: "The install job is gone (the server restarted?); check Plugins." });
            if (++misses > 10) throw e;
        }
    }
    const result = job.result || { status: 500, body: { error: "The install finished without an answer." } };
    if (result.status >= 400) throw apiErrorFrom(result.status, result.body);
    return result.body as T;
}

export const marketplaceApi = {
    catalog: (refresh = false) =>
        apiGet<{ source: string; isLocal: boolean; sources: MarketplaceSourceStatus[]; count: number; plugins: MarketplaceEntry[] }>(`/marketplace/catalog${refresh ? '?refresh=1' : ''}`),
    // `existingData` answers a 409 existing_plugin_data: keep (adopt) or discard what a previous uninstall left.
    // Runs as a background job (runMarketplaceJob); `onStep` hears download / install as they start.
    install: (id: string, existingData?: "adopt" | "discard", onStep?: (step: MarketplaceJob["step"]) => void) => runMarketplaceJob<{ success: boolean; message?: string; slug: string; updated?: boolean; newPermissions?: string[]; ungrantedPermissions?: string[] }>(`/marketplace/install`, existingData ? { id, existingData } : { id }, onStep),
    // In-place update of an already-installed plugin (preserves data + tables + grants; gated to the
    // install origin server-side). /install also updates when installed, so this is the explicit alias.
    update: (id: string, onStep?: (step: MarketplaceJob["step"]) => void) => runMarketplaceJob<{ success: boolean; slug: string; updated: boolean; fromVersion: string | null; toVersion: string | null; newPermissions: string[]; ungrantedPermissions: string[] }>(`/marketplace/update`, { id }, onStep),
    // An installed plugin whose recorded source is not this entry's: 'adopt' (official catalog, no recorded
    // source) or 'reinstall' (another source, `keepData` chosen by the admin). `grants` is what the admin
    // approved in the consent dialog — the previous grants are never carried over.
    adopt: (id: string, body: { mode: 'adopt' | 'reinstall'; grants: string[]; keepData?: boolean; confirmSourceChange?: boolean }) =>
        apiPost<MarketplaceAdoptResult>(`/marketplace/adopt`, { id, ...body }),
    // Configurable catalog sources (managed from the Marketplace UI — no hard-coded URL).
    // Saving an EMPTY list disables the remote marketplace; resetSources returns to the official default.
    getSources: () => apiGet<MarketplaceSources>(`/marketplace/sources`),
    // `keys` (optional): { url: public key | '' } for URLs in `sources` — see marketplaceSourceKeysPayload.
    setSources: (sources: string[], keys?: Record<string, string>) =>
        apiPut<MarketplaceSources>(`/marketplace/sources`, keys ? { sources, keys } : { sources }),
    resetSources: () => apiPut<MarketplaceSources>(`/marketplace/sources`, { reset: true }),
};

// Theme marketplace — same system (and the same configurable sources) as the plugin marketplace.
export interface ThemeMarketplaceEntry {
    id: string;
    name: string;
    version: string;
    description: string;
    author: string;
    file: string;
    size: number;
    sha256: string;
    source?: string;
    installed: boolean;
    active: boolean;
    installedVersion: string | null;
    updateAvailable: boolean;
    catalogSignature?: MarketplaceSignature;
}

export const themesMarketplaceApi = {
    catalog: (refresh = false) =>
        apiGet<{ source: string; isLocal: boolean; sources: MarketplaceSourceStatus[]; count: number; themes: ThemeMarketplaceEntry[] }>(`/marketplace/themes/catalog${refresh ? '?refresh=1' : ''}`),
    install: (id: string) => apiPost<{ success: boolean; message: string; slug: string }>(`/marketplace/themes/install`, { id }),
    // Own source list, independent from the plugin marketplace (option marketplace_theme_sources).
    getSources: () => apiGet<MarketplaceSources>(`/marketplace/themes/sources`),
    // The key map is shared with the plugin list (keyed by URL); `keys` as in marketplaceApi.setSources.
    setSources: (sources: string[], keys?: Record<string, string>) =>
        apiPut<MarketplaceSources>(`/marketplace/themes/sources`, keys ? { sources, keys } : { sources }),
    resetSources: () => apiPut<MarketplaceSources>(`/marketplace/themes/sources`, { reset: true }),
};

export interface Theme {
    slug: string;
    name: string;
    version: string;
    description: string;
    /** theme.json `translations`: per-language metadata, e.g. { es: { description } }. */
    translations?: Record<string, { description?: string }> | null;
    author: string;
    screenshot?: string;
    /** How many permissions the theme's functions.js declares (theme.json `permissions`). */
    declaredPermissions?: number;
    /** Site-chrome compositions the theme ships (chrome/header.json, footer.json, announcement.json). */
    chrome?: string[];
    active: boolean;
}

/**
 * POST a theme zip (field `theme`) with upload progress. A refusal rejects with the backend's message,
 * and its stable `code` and `slug` (e.g. `theme_exists` on a re-upload — the Themes screen offers the
 * in-place update from it).
 */
function uploadThemeZip<T>(url: string, file: File, onProgress?: (percent: number) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const formData = new FormData();
        formData.append("theme", file);

        const xhr = new XMLHttpRequest();
        xhr.open("POST", url);
        xhr.withCredentials = true; // Use HttpOnly cookies
        applyCsrfHeader(xhr); // cookie-authenticated mutation — must carry X-CSRF-Token (after open())

        if (onProgress) {
            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) {
                    onProgress((event.loaded / event.total) * 100);
                }
            };
        }

        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve(JSON.parse(xhr.responseText));
            } else {
                let err: { error?: string; message?: string; code?: string; slug?: string } | null = null;
                try { err = JSON.parse(xhr.responseText); } catch { /* non-JSON body */ }
                const thrown: Error & { code?: string; slug?: string; status?: number } = new Error((err && (err.error || err.message)) || "Upload failed");
                if (err && typeof err.code === "string") thrown.code = err.code;
                if (err && typeof err.slug === "string") thrown.slug = err.slug;
                thrown.status = xhr.status;
                reject(thrown);
            }
        };

        xhr.onerror = () => reject(new Error("Network error"));
        xhr.send(formData);
    });
}

/** One permission a theme's functions.js declares (theme.json `permissions`), as GET /themes/:slug/permissions reports it. */
export interface ThemePermissionRow {
    token: string;
    scope: string;
    access: string | null;
    reason: string;
    /** Can an administrator grant it here (declared validly, and a theme may hold it on this site)? */
    grantable: boolean;
    granted: boolean;
    problem?: 'not_available_to_themes' | 'not_available_on_this_site' | string;
}

/** What the theme Permissions dialog needs: what the theme declares, what is granted, what its code is doing. */
export interface ThemePermissions {
    slug: string;
    hasLogic: boolean;
    declared: ThemePermissionRow[];
    granted: string[];
    /** An administrator has decided this theme's grants on this site (possibly "nothing"). */
    decided: boolean;
    logic: { state: 'none' | 'running' | 'blocked' | 'error'; reason: string } | null;
}

export interface ThemeDoctorFinding { code: string; message: string; detail?: unknown }
export interface ThemeDoctorReport { slug: string; available: boolean; errors: ThemeDoctorFinding[]; warnings: ThemeDoctorFinding[]; info: ThemeDoctorFinding[] }
export const themesApi = {
    /** Create a theme from four seed colours (a declarative theme.json the server compiles). */
    create: (data: { slug: string; metadata: { name: string; description?: string }; seeds: { primary: string; secondary: string; bg: string; text: string }; tokens?: Record<string, string>; enforceContrast?: boolean }) =>
        apiPost<{ slug: string; diagnostics: unknown[] }>("/themes", data),
    /** The theme doctor: token contract, layout, templates and WCAG contrast findings (read-only). */
    doctor: (slug: string) => apiGet<ThemeDoctorReport>(`/themes/${encodeURIComponent(slug)}/doctor`),
    list: () => apiGet<Theme[]>("/themes"),
    /**
     * Switch the active theme. `grant` is what the administrator left on in the activation dialog: the
     * theme's functions.js gets exactly those of its declared permissions. Omitted, no grant changes —
     * nothing is ever granted implicitly.
     */
    activate: (slug: string, grant?: string[]) =>
        apiPost<{ success?: boolean; permissions?: ThemePermissions }>(`/themes/${encodeURIComponent(slug)}/activate`, grant ? { grant } : {}),
    /** The permissions a theme declares and which of them are granted on this site. */
    permissions: (slug: string) => apiGet<ThemePermissions>(`/themes/${encodeURIComponent(slug)}/permissions`),
    /** Replace what an administrator grants the theme's functions.js (an active theme's code restarts with it). */
    setPermissions: (slug: string, granted: string[]) => apiPut<ThemePermissions>(`/themes/${encodeURIComponent(slug)}/permissions`, { granted }),
    /**
     * Rewrite all eight files of `themes/default` (theme.json, functions.js, style.css, the two
     * partials and the three templates) from the literals embedded in backend/src/core/themes.ts,
     * bump its version, and drop the memoized theme scan + the public HTML cache. DESTRUCTIVE: this
     * is the one path that clobbers, and any hand edit to those files is overwritten.
     *
     * This is the site's only recovery path when the active theme is gone from disk — boot no longer
     * re-creates the default (createDefaultTheme runs at install and from here, nowhere else), so
     * without this call the `active_theme_missing` state has no way out inside the product. It is the
     * escape hatch the backend names in its own error messages and boot warnings.
     */
    restoreDefault: () => apiPost<{ success: boolean; message: string }>("/themes/default", {}),
    upload: (file: File, onProgress?: (percent: number) => void) =>
        uploadThemeZip<{ success: boolean; message: string; slug: string }>(`${API_URL}/themes/upload`, file, onProgress),
    /** Replace an installed theme with a newer zip (rooted at `<slug>/`); it stays active and keeps its customizer settings. */
    update: (slug: string, file: File, onProgress?: (percent: number) => void) =>
        uploadThemeZip<{ success: boolean; updated: boolean; message: string; slug: string; fromVersion: string | null; toVersion: string | null; active: boolean }>(
            `${API_URL}/themes/${encodeURIComponent(slug)}/update`, file, onProgress),
    delete: (slug: string) => apiDelete(`/themes/${slug}`),
    download: (slug: string) => {
        const baseUrl = getBaseUrl();
        window.location.href = `${baseUrl}/themes/${slug}/download`;
    },
    /** The page templates a theme ships (templates/*.json), for the per-page template picker. */
    listTemplates: (slug: string) => apiGet<{ slug: string; templates: string[] }>(`/themes/${slug}/templates`),
    /** Download the active theme's customizer mods as a JSON file. Cookie-auth, like download(). */
    exportMods: () => {
        const baseUrl = getBaseUrl();
        window.location.href = `${baseUrl}/themes/mods/export`;
    },
    /** Apply an uploaded customizer-mods file. The backend validates every key/value before writing. */
    importMods: (data: unknown) => apiPost<{ applied: boolean; count: number }>(`/themes/mods/import`, data),
};

// The public settings payload also carries DERIVED, non-string fields (see DERIVED_PUBLIC_SETTINGS in
// backend/src/routes/settings.ts). `get()` keeps its string typing — every other caller reads stored
// options through it — and `getPublicHealth()` reads the same URL with honest types for those.
// active_theme_missing MUST stay a boolean end to end: as a string, `Boolean("false")` is true.
export interface PublicSettingsHealth {
    /** true when the `template` option names a theme that is not installed on disk. */
    active_theme_missing?: boolean;
    /** active theme.json version, '' when there is no active theme. */
    active_theme_version?: string;
    /** slug of the configured active theme, so a warning can name it. */
    template?: string;
}

// The ADMIN settings payload (/settings/all) also carries DERIVED, non-string flags (see
// DERIVED_ADMIN_SETTINGS in backend/src/routes/settings.ts) that must stay boolean end to end.
export interface AdminSettingsHealth extends Record<string, unknown> {
    /** true only while a mail-provider plugin has registered a host-wide sender; when false the core
     *  cannot send email and self-service password recovery is unavailable. */
    email_provider_available?: boolean;
    /** true when kernel hardening was enabled but the bwrap probe failed (OS backstop off). */
    sandbox_hardening_degraded?: boolean;
}

export const settingsApi = {
    get: () => apiGet<Record<string, string>>("/settings"),
    getPublicHealth: () => apiGet<PublicSettingsHealth>("/settings"),
    getAll: () => apiGet<Record<string, string>>("/settings/all"),
    /** Admin payload read with honest boolean typing for the derived health flags. */
    getAdminHealth: () => apiGet<AdminSettingsHealth>("/settings/all"),
    update: (data: Record<string, string>) => apiPut("/settings", data),
};

// Composable chrome (contract v1): the DEDICATED write API — the generic settings writers reject
// site_chrome_* so nothing bypasses the backend validator. Reads travel via settingsApi.get()
// (site_chrome_header / site_chrome_footer are PUBLIC_SETTINGS). A 400 carries the validator's
// errors[] — api() preserves them on the thrown Error for field-level display.
export type ChromePart = "header" | "footer" | "announcement";
export const chromeApi = {
    save: (part: ChromePart, data: unknown) => apiPut<{ part: string; saved: boolean }>(`/chrome/${part}`, { data }),
    reset: (part: ChromePart) => apiDelete<{ part: string; deleted: boolean }>(`/chrome/${part}`),
    // The built-in (pre-composition) header/footer of this site, converted to a composition — read only.
    legacy: (part: "header" | "footer") => apiGet<{ part: string; data: unknown }>(`/chrome/${part}/legacy`),
    // One-shot, idempotent conversion of the legacy footer settings into the site footer composition.
    migrateLegacy: () => apiPost<{ footer: ChromeMigrationOutcome; header: ChromeMigrationOutcome }>("/chrome/migrate-legacy", {}),
};
export type ChromeMigrationOutcome = "migrated" | "site-composition" | "theme-composition" | "nothing-to-migrate";

export const rolesApi = {
    list: () => apiGet<Record<string, Role>>("/roles"),
    getCapabilities: () => apiGet<string[]>("/roles/capabilities"),
    save: (slug: string, data: { name: string; capabilities: string[]; currentPassword?: string; mfaCode?: string }) => apiPost<Role>("/roles", { slug, ...data }),
    delete: (slug: string) => apiDelete(`/roles/${slug}`),
};

// Media API
export interface MediaItem {
    id: number;
    title: string;
    guid: string;
    sourceUrl: string;
    mimeType: string;
    date: string;
    /**
     * 'private' = stored outside the public uploads tree, hidden from every public listing; its
     * sourceUrl is the authenticated /api/v1/media/:id/file route (backend/src/core/private-media.ts).
     */
    visibility?: MediaVisibility;
    /** 's3' = in the media bucket (served from there; not editable here yet). */
    storage?: "local" | "s3";
    /** Edited in the media library and different from the uploaded file («Restore original» applies). */
    edited?: boolean;
    /** The media-library folder it is in; 0 = in no folder. Organisation only (the URL never depends on it). */
    folder?: number;
    mediaDetails?: {
        width: number;
        height: number;
        file: string;
        filesize: number;
        /** Full-size WebP/AVIF siblings keyed by MIME type (backend/src/models/Media.ts); absent or {} when none. */
        sources?: Record<string, MediaDerivativeSource>;
        sizes: Record<string, {
            file: string;
            width: number;
            height: number;
            mimeType: string;
            filesize: number;
            /** Per-size WebP/AVIF siblings keyed by MIME type; absent or {} when none. */
            sources?: Record<string, MediaDerivativeSource>;
        }>;
    };
}

/** One modern-format derivative as the media API reports it (see lib/imageSrcset.ts for the consumer). */
export interface MediaDerivativeSource {
    file: string;
    width: number;
    height: number;
    mimeType: string;
    filesize?: number;
}

export type MediaVisibility = "public" | "private";

/** The query the media list endpoint understands (backend/src/routes/media.ts GET /). */
export interface MediaListOptions {
    page?: number;
    perPage?: number;
    search?: string;
    /** e.g. "image/" or "image/png" — matched server-side against the attachment's MIME type. */
    mimeType?: string;
    orderby?: "date" | "modified" | "title" | "id";
    order?: "asc" | "desc";
    /** "all" (server default), "public" or "private". Private items are only listed to uploaders. */
    visibility?: "all" | MediaVisibility;
    /** A media folder's id (its files only), 0 for the files in no folder; absent = the whole library. */
    folder?: number;
}

/** A media-library folder (GET /media/folders). Organisation only: a file's URL never depends on it. */
export interface MediaFolder { id: number; name: string; parent: number; count: number }

const mediaListQuery = (opts: MediaListOptions): URLSearchParams => {
    const params = new URLSearchParams();
    params.append("page", String(opts.page || 1));
    params.append("per_page", String(opts.perPage || 20));
    if (opts.search) params.append("search", opts.search);
    if (opts.mimeType) params.append("mime_type", opts.mimeType);
    if (opts.orderby) params.append("orderby", opts.orderby);
    if (opts.order) params.append("order", opts.order);
    if (opts.visibility) params.append("visibility", opts.visibility);
    if (opts.folder !== undefined && opts.folder !== null) params.append("folder", String(opts.folder));
    return params;
};

/** GET /media/:id/usage — entries using the item as their featured image (titles only for editable ones). */
export interface MediaUsage {
    featuredIn: number;
    entries: Array<{ id: number; title: string; type: string }>;
}

export const mediaApi = {
    usage: (id: number) => apiGet<MediaUsage>(`/media/${id}/usage`),
    /**
     * The endpoint has ALWAYS paged (per_page defaults to 20, capped at 100), so the old no-argument
     * `list()` was silently showing only the first page of a library and calling it the whole thing.
     * Left callable with no arguments so existing callers keep working; pass options to page/search.
     */
    list: (opts: MediaListOptions = {}) => apiGet<MediaItem[]>(`/media?${mediaListQuery(opts).toString()}`),
    /**
     * Same query, plus the X-WP-Total / X-WP-TotalPages totals — which `apiGet` throws away, so a pager
     * built on `list()` alone can never know how many items exist. Same shape as postsApi.listPaged.
     * NOTE the totals are visibility-adjusted server-side (attachments of another author's unpublished
     * post are discounted), so `total` is what THIS caller may see, not the raw table count.
     */
    listPaged: (opts: MediaListOptions = {}) => apiGetPaged<MediaItem[]>(`/media?${mediaListQuery(opts).toString()}`),
    upload: (formData: FormData) => api<MediaItem>("/media", {
        method: "POST",
        body: formData,
        headers: {}
    }),
    /**
     * `visibility: "private"` goes in the QUERY STRING on purpose: the server picks the storage root
     * before the body is streamed, so a private file is never written under the public uploads tree.
     */
    uploadWithProgress: (formData: FormData, onProgress: (progress: number) => void, opts: { visibility?: MediaVisibility; folder?: number } = {}): Promise<MediaItem> => {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            // Both in the QUERY STRING: the server decides where the file goes before the body is read.
            const q = new URLSearchParams();
            if (opts.visibility === "private") q.set("visibility", "private");
            if (opts.folder) q.set("folder", String(opts.folder));
            xhr.open("POST", q.toString() ? `${API_URL}/media?${q.toString()}` : `${API_URL}/media`);
            xhr.withCredentials = true; // Use HttpOnly cookies
            applyCsrfHeader(xhr); // cookie-authenticated mutation — must carry X-CSRF-Token (after open())

            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) {
                    const percentComplete = (event.loaded / event.total) * 100;
                    onProgress(percentComplete);
                }
            };

            xhr.onload = () => {
                if (xhr.status >= 200 && xhr.status < 300) {
                    try {
                        const response = JSON.parse(xhr.responseText);
                        resolve(response);
                    } catch {
                        reject(new Error("Invalid JSON response"));
                    }
                } else {
                    // The server's own words (e.g. "File too large", a refused type, the site's quota),
                    // with the status and code, so the screen can say WHY instead of "Failed to upload".
                    let body: { message?: unknown; code?: unknown } | null = null;
                    try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
                    const message = body && typeof body.message === "string" && body.message ? body.message : `Upload failed: ${xhr.statusText || xhr.status}`;
                    reject(Object.assign(new Error(message), {
                        status: xhr.status,
                        code: body && typeof body.code === "string" ? body.code : undefined,
                    }));
                }
            };

            xhr.onerror = () => reject(Object.assign(new Error("Network error"), { status: 0 }));

            xhr.send(formData);
        });
    },
    /**
     * Edit an attachment's metadata (the "detalles del archivo" panel). Only these four fields are
     * accepted server-side; `alt` is the accessibility text and is stored as post meta, the other
     * three are the attachment post's title/content/excerpt.
     *
     * Authorization is OWNERSHIP-based, not just `upload_files`: editing someone else's media needs
     * `edit_others_posts`, so a 403 `rest_forbidden` here is expected for an author touching another
     * user's upload and should be surfaced as such, not retried.
     */
    update: (id: number, data: { title?: string; description?: string; caption?: string; alt?: string; visibility?: MediaVisibility }) =>
        apiPut<MediaItem>(`/media/${id}`, data),
    /** Rotate/flip/crop/scale into a new file (backend core/media-edit); the crop is in fractions of the turned image. */
    editImage: (id: number, ops: { rotate?: number; flipH?: boolean; flipV?: boolean; crop?: { x: number; y: number; width: number; height: number }; width?: number }) =>
        apiPost<MediaItem>(`/media/${id}/edit`, ops),
    restoreOriginal: (id: number) => apiPost<MediaItem>(`/media/${id}/restore-original`, {}),
    delete: (id: number) => apiDelete(`/media/${id}`),
    // Folders (organisation only — moving a file never changes its URL).
    folders: () => apiGet<{ folders: MediaFolder[]; unfiled: number; total: number }>("/media/folders"),
    createFolder: (name: string, parent = 0) => apiPost<MediaFolder>("/media/folders", { name, parent }),
    updateFolder: (id: number, data: { name?: string; parent?: number }) => apiPut<MediaFolder>(`/media/folders/${id}`, data),
    /** Deletes the folder; its files and subfolders go to `moveTo` (0 = no folder) first. */
    deleteFolder: (id: number, moveTo: number) => apiDelete<{ deleted: boolean; movedFiles: number; movedFolders: number }>(`/media/folders/${id}?moveTo=${moveTo}`),
    moveToFolder: (ids: number[], folder: number) => apiPost<{ moved: number[]; refused: Array<{ id: number; code: string }>; folder: number }>("/media/folders/move", { ids, folder }),
};

export const menusApi = {
    list: () => apiGet<Menu[]>("/menus"),
    get: (id: number) => apiGet<Menu>(`/menus/${id}`),
    getByLocation: (location: string) => apiGet<Menu>(`/menus/location/${location}`),
    getLocations: () => apiGet<Record<string, number>>("/menus/locations"),
    create: (data: { name: string; slug?: string; description?: string }) => apiPost<Menu>("/menus", data),
    update: (id: number, data: Partial<Menu>) => apiPut<Menu>(`/menus/${id}`, data),
    delete: (id: number) => apiDelete(`/menus/${id}`),
    // Locations
    setLocation: (id: number, location: string) => apiPost(`/menus/${id}/location`, { location }),
    // Items
    addItem: (menuId: number, data: Partial<MenuItem>) => apiPost<MenuItem>(`/menus/${menuId}/items`, data),
    updateItem: (itemId: number, data: Partial<MenuItem>) => apiPut<MenuItem>(`/menus/items/${itemId}`, data),
    deleteItem: (itemId: number) => apiDelete(`/menus/items/${itemId}`),
};

/** One setting of a widget instance (backend core/widgets WidgetField). */
export interface WidgetField {
    name: string;
    label: string;
    type: "text" | "textarea" | "html" | "number" | "checkbox";
    min?: number;
    max?: number;
    default?: string | number | boolean;
}

export interface Widget {
    id: string;
    name: string;
    description: string;
    /** The instance settings form; null for a widget that declares none. */
    fields?: WidgetField[] | null;
}

export interface Sidebar {
    id: string;
    name: string;
    description: string;
    widgets: string[]; // List of instance keys like "text-k12345"
}

export const widgetsApi = {
    listWidgets: () => apiGet<Widget[]>("/widgets"),
    listSidebars: () => apiGet<Sidebar[]>("/widgets/sidebars"),
    addToSidebar: (sidebarId: string, widgetId: string, settings: any = {}) => apiPost<{ success: boolean; instanceKey: string }>(`/widgets/sidebars/${sidebarId}`, { widgetId, settings }),
    getInstance: (widgetId: string, instanceId: string) =>
        apiGet<{ settings: Record<string, unknown>; fields: WidgetField[] | null }>(`/widgets/${encodeURIComponent(widgetId)}/instances/${encodeURIComponent(instanceId)}`),
    updateInstance: (widgetId: string, instanceId: string, settings: any) =>
        apiPut<{ success: boolean; settings: Record<string, unknown> }>(`/widgets/${encodeURIComponent(widgetId)}/instances/${encodeURIComponent(instanceId)}`, { settings }),
    removeFromSidebar: (sidebarId: string, instanceKey: string) => apiDelete<{ success: boolean }>(`/widgets/sidebars/${sidebarId}/${instanceKey}`),
    reorderSidebar: (sidebarId: string, widgets: string[]) => apiPost<{ success: boolean }>(`/widgets/sidebars/${sidebarId}/reorder`, { widgets }),
    renderSidebar: (sidebarId: string) => api<string>(`/widgets/sidebars/${sidebarId}/render`, { headers: { Accept: "text/html" }, responseType: "text" }),
};

// =============================================================================
// PLUGIN APIs
// =============================================================================
// Plugin-specific types and APIs have been moved to their respective plugins.
// Each plugin now defines its own types and API helpers locally.
// See: plugins/<plugin-name>/client/components/*.tsx
// =============================================================================

// System Health API
export interface SystemStatus {
    database: { status: string; driver: string; message?: string };
    mtls: {
        status: string;
        enabled: boolean;
        cert: string;
        ca: string;
        expiry: string | null;
    };
    filesystem: Record<string, string>;
    timestamp: string;
}

// Backup API
export interface BackupFile {
    filename: string;
    size: number;
    date: string;
}

export const backupsApi = {
    list: () => apiGet<BackupFile[]>("/backups"),
    create: () => apiPost<{ filename: string; size: number; date: string }>("/backups", {}),
    /** restart: how the backend restarts itself to load what was restored (manual: restart it by hand; null: nothing to restart). */
    restore: (filename: string, stepUp: { currentPassword?: string; mfaCode?: string } = {}) => apiPost<{ success: boolean; results: any; restart?: "supervisor" | "watch" | "service" | "manual" | null }>(`/backups/${filename}/restore`, stepUp),
    delete: (filename: string) => apiDelete<{ success: boolean }>(`/backups/${filename}`),
    download: (filename: string) => {
        const baseUrl = getBaseUrl();
        window.location.href = `${baseUrl}/backups/${filename}/download`;
    },
};

export const systemApi = {
    getStatus: () => apiGet<SystemStatus>("/health/details"),
};

// WordPress (WXR) import API
export interface WxrAnalysis {
    wxrVersion: string;
    site: { title: string; link: string; description: string; baseUrl: string };
    counts: {
        authors: number; categories: number; tags: number; customTerms: number;
        posts: number; pages: number; attachments: number; navItems: number; other: number; comments: number;
    };
}

/** What to do with the attachment items in a WXR — see documentation/wordpress-import.md. */
export type ImportMediaMode = "download" | "link" | "skip";

export interface ImportSummary {
    site: { title: string; link: string };
    authors: { created: number; matched: number };
    terms: { categories: number; tags: number; custom: number };
    posts: { created: number; skipped: number };
    pages: { created: number; skipped: number };
    attachments: { created: number; skipped: number };
    comments: { created: number; skipped: number };
    navItems: { skipped: number };
    /** WordPress site-editor records (navigation, templates, styles) left out on purpose; absent on older servers. */
    siteEditor?: { skipped: number };
    /** The media pass: what was fetched, what was not, and exactly why not, per file. */
    media: {
        mode: ImportMediaMode | string;
        downloaded: number;
        linked: number;
        skipped: number;
        failed: number;
        /** Bytes that landed in the media library. */
        bytes: number;
        /** Bytes pulled off the network, refused and failed items included. */
        fetchedBytes: number;
        failures: { url: string; reason: string }[];
    };
    /** The menu pass: menus, their items, and whether any theme location could be assigned. */
    menus: {
        created: number;
        matched: number;
        items: { created: number; skipped: number };
        locations: { assigned: number; unassigned: number; reason: string | null };
    };
    errors: string[];
}

export const importApi = {
    analyze: (file: File) => {
        const fd = new FormData();
        fd.append("file", file);
        return api<{ success: boolean; analysis: WxrAnalysis; privateSourceAllowed?: boolean }>("/import/wordpress/analyze", {
            method: "POST",
            body: fd,
            headers: {}, // let the browser set the multipart boundary
        });
    },
    wordpress: async (
        file: File,
        options: {
            defaultAuthorId?: number;
            importComments?: boolean;
            /** download / link / skip. Wins over the legacy importAttachments boolean. */
            media?: ImportMediaMode;
            /** Allow `http://` attachment sources. Off by default — the SSRF guard applies either way. */
            allowHttp?: boolean;
            /** Download from the export's own site even on a private network (backend core/wxr-media). */
            allowPrivateSource?: boolean;
            importAttachments?: boolean;
            /** Called while a long import runs in the background: items of the export handled so far. */
            onProgress?: (progress: { done: number; total: number }) => void;
        } = {}
    ): Promise<{ success: boolean; summary: ImportSummary }> => {
        const fd = new FormData();
        fd.append("file", file);
        if (options.defaultAuthorId) fd.append("defaultAuthorId", String(options.defaultAuthorId));
        fd.append("importComments", options.importComments === false ? "0" : "1");
        if (options.media) fd.append("media", options.media);
        fd.append("allowHttp", options.allowHttp ? "1" : "0");
        fd.append("allowPrivateSource", options.allowPrivateSource ? "1" : "0");
        fd.append("importAttachments", options.importAttachments ? "1" : "0");
        // A long import answers 202 with a background job; follow it until it is done (or failed).
        const first = await api<{ success: boolean; summary?: ImportSummary; job?: WxrImportJob }>("/import/wordpress", {
            method: "POST",
            body: fd,
            headers: {},
        });
        if (first.summary) return { success: true, summary: first.summary };
        let job = first.job;
        while (job && job.status === "running") {
            options.onProgress?.(job.progress);
            await new Promise((resolve) => setTimeout(resolve, 2000));
            job = (await api<{ job: WxrImportJob }>(`/import/wordpress/jobs/${encodeURIComponent(job.id)}`)).job;
        }
        if (job && job.status === "done" && job.summary) return { success: true, summary: job.summary };
        throw new Error(job?.error?.message || "The import failed.");
    },
};

/** A WordPress import running in the background (POST /import/wordpress answered 202). */
export interface WxrImportJob {
    id: string;
    status: "running" | "done" | "failed";
    startedAt: string;
    finishedAt: string | null;
    progress: { done: number; total: number };
    summary: ImportSummary | null;
    error: { code: string; message: string } | null;
}

// ── Scoped API tokens (personal access tokens for headless clients) ────────────────────────────────
export interface ApiToken {
    id: number;
    name: string;
    tokenPrefix: string;
    scopes: string[];
    lastUsedAt: number | null;
    expiresAt: number | null;
    revoked: boolean;
    createdAt: string;
}
export interface ApiTokenCreated {
    id: number;
    token: string; // plaintext — shown once
    tokenPrefix: string;
    name: string;
    scopes: string[];
    expiresAt: number | null;
}
export const tokensApi = {
    list: () => apiGet<{ tokens: ApiToken[] }>("/auth/tokens"),
    // `mfaCode` is the step-up code: required only when the caller's role requires 2FA and the session was
    // not signed in with the second factor (the backend answers 403 `rest_mfa_step_up_required` first).
    // `currentPassword` goes with it once the account is past its invalid-code ceiling (403
    // `rest_mfa_password_required`). components/MfaStepUp.tsx turns both answers into fields.
    create: (data: { name: string; scopes: string; expiresInDays?: number | null; mfaCode?: string; currentPassword?: string }) =>
        apiPost<ApiTokenCreated>("/auth/tokens", data),
    revoke: (id: number) => apiDelete<{ revoked: boolean; id: number }>(`/auth/tokens/${id}`),
};

// ── AI agent connections (MCP) ─────────────────────────────────────────────────────────────────────
// The connection REQUESTS capabilities, an administrator GRANTS a subset; every call runs as the bound
// user narrowed by the grant (backend core/agent-capabilities). The `wja_` token is shown once.
export type AgentCapability =
    | "content:read" | "content:draft" | "content:publish" | "content:others" | "media:upload"
    | "taxonomy:write" | "comments:moderate" | "settings:read";
export interface AgentConnection {
    id: number;
    userId: number;
    name: string;
    tokenPrefix: string;
    requested: AgentCapability[];
    granted: AgentCapability[];
    /** Granted AND backed by a capability the bound user really holds — the rest is inert. */
    effective: AgentCapability[];
    status: "pending" | "active" | "revoked";
    expired: boolean;
    createdBy: number | null;
    grantedBy: number | null;
    grantedAt: number | null;
    lastUsedAt: number | null;
    expiresAt: number | null;
    createdAt: string | null;
    user: { id: number; login: string; displayName: string; role: string } | null;
}
/** An entry an AI agent asked to publish while the site requires a person to confirm (routes/agents.ts). */
export interface AgentPublishRequest {
    id: number;
    title: string;
    type: string;
    modified: string | null;
    agentId: number | null;
    agentName: string;
    requestedAt: string | null;
}
export const agentsApi = {
    list: () => apiGet<{ connections: AgentConnection[]; capabilities: AgentCapability[]; canGrant: boolean; mcpUrl: string; publishConfirmation?: boolean }>("/agents"),
    // Turning confirmation OFF follows the agent-grant MFA rule: `mfaCode` / `currentPassword` as agentsApi.grant.
    setPublishConfirmation: (publishConfirmation: boolean, stepUp: { mfaCode?: string; currentPassword?: string } = {}) =>
        apiPut<{ publishConfirmation: boolean }>("/agents/settings", { publishConfirmation, ...stepUp }),
    publishQueue: () => apiGet<{ entries: AgentPublishRequest[] }>("/agents/publish-queue"),
    dismissPublishRequest: (postId: number) => apiDelete<{ dismissed: boolean; id: number }>(`/agents/publish-queue/${postId}`),
    // Creating and granting follow the API-token MFA rule: `mfaCode` / `currentPassword` exactly as tokensApi.create.
    create: (data: { name: string; requested: AgentCapability[]; userId?: number; expiresInDays?: number | null; mfaCode?: string; currentPassword?: string }) =>
        apiPost<{ token: string; connection: AgentConnection; mcpUrl: string }>("/agents", data),
    grant: (id: number, granted: AgentCapability[], stepUp: { mfaCode?: string; currentPassword?: string } = {}) =>
        apiPut<{ connection: AgentConnection }>(`/agents/${id}/grant`, { granted, ...stepUp }),
    revoke: (id: number) => apiDelete<{ revoked: boolean; id: number }>(`/agents/${id}`),
    audit: (id: number, page = 1) =>
        apiGet<{ entries: AuditEntry[]; total: number; page: number; perPage: number }>(`/agents/${id}/audit?page=${page}&per_page=50`),
};

// ── Account email ──────────────────────────────────────────────────────────────────────────────────
// Backend routes/account-mail.ts: how password-reset and verification email is delivered. The relay
// password is write-only (`hasPassword`); every write needs the administrator's current password.
export interface AccountMailStatus {
    route: "core" | "provider" | "none";
    smtp: { host: string; port: number; security: "tls" | "starttls" | "none"; username: string; fromAddress: string; fromName: string } | null;
    hasPassword: boolean;
    provider: string | null;
    providerAllowed: boolean;
    allowedProviders: string[];
    ready: boolean;
}
export const accountMailApi = {
    status: () => apiGet<AccountMailStatus>("/account-mail"),
    saveSmtp: (data: { host?: string; port?: number; security?: string; username?: string; password?: string; fromAddress?: string; fromName?: string; clear?: boolean; currentPassword: string }) =>
        apiPut<AccountMailStatus>("/account-mail/smtp", data),
    test: (to: string) => apiPost<{ sent: boolean }>("/account-mail/test", { to }),
    setProvider: (slug: string, allowed: boolean, currentPassword: string) =>
        apiPut<AccountMailStatus>("/account-mail/provider", { slug, allowed, currentPassword }),
};

// ── Settings → Emails ─────────────────────────────────────────────────────────────────────────────
// Backend routes/email-templates.ts (core/email-templates). Editing a security message (sign-in mail, the
// site-address notice) needs the current password; the button's link is never part of the text.
export type EmailLang = "en" | "es" | "pt";
export type EmailLocalized = Record<EmailLang, string>;
export interface EmailTemplateSummary {
    id: string;
    group: "account" | "site" | "comments" | "plugin";
    name: EmailLocalized;
    description: EmailLocalized;
    security: boolean;
    hasAction: boolean;
    noLinks: boolean;
    source: string | null;
    placeholders: Array<{ key: string; label: EmailLocalized }>;
    customized: EmailLang[];
}
export interface EmailTemplateText { subject: string; body: string; actionLabel: string }
export interface EmailTemplateDetail extends EmailTemplateSummary {
    languages: Record<EmailLang, EmailTemplateText & { customized: boolean; defaults: EmailTemplateText }>;
}
export interface EmailLayoutSettings { accentColor: string; backgroundColor: string; showLogo: boolean; footerText: string; themeAccent?: string }
export interface EmailRendered { subject: string; html: string; text: string; lang: EmailLang }
export const emailTemplatesApi = {
    list: () => apiGet<{ templates: EmailTemplateSummary[]; layout: EmailLayoutSettings; languages: EmailLang[]; siteLanguage: EmailLang }>("/email-templates"),
    get: (id: string) => apiGet<EmailTemplateDetail>(`/email-templates/${encodeURIComponent(id)}`),
    save: (id: string, lang: EmailLang, data: EmailTemplateText & { currentPassword?: string }) =>
        apiPut<EmailTemplateDetail>(`/email-templates/${encodeURIComponent(id)}/${lang}`, data),
    reset: (id: string, lang: EmailLang | undefined, currentPassword?: string) =>
        apiPost<EmailTemplateDetail>(`/email-templates/${encodeURIComponent(id)}/reset`, { lang, currentPassword }),
    preview: (id: string, lang: EmailLang, draft?: Partial<EmailTemplateText>, layout?: Partial<EmailLayoutSettings>) =>
        apiPost<EmailRendered>(`/email-templates/${encodeURIComponent(id)}/preview`, { lang, draft, layout }),
    test: (id: string, lang: EmailLang, draft?: Partial<EmailTemplateText>) =>
        apiPost<{ sent: boolean; queued?: boolean; to: string }>(`/email-templates/${encodeURIComponent(id)}/test`, { lang, draft }),
    saveLayout: (layout: EmailLayoutSettings) => apiPut<EmailLayoutSettings>("/email-templates/layout", layout),
};

// ── AI provider layer ──────────────────────────────────────────────────────────────────────────────
// Backend routes/ai.ts. The provider key is write-only: settings come back with `hasKey`/`keyHint` only.
export type AiProviderId = "" | "anthropic" | "openai-compatible";
export type AiSuggestTask = "excerpt" | "seo_description" | "alt_text";
export interface AiSettings {
    provider: AiProviderId;
    model: string;
    baseUrl: string;
    hasKey: boolean;
    keyHint: string;
    providers: Exclude<AiProviderId, "">[];
    anthropicModels: string[];
}
export const aiApi = {
    status: () => apiGet<{ enabled: boolean; tasks: AiSuggestTask[] }>("/ai/status"),
    getSettings: () => apiGet<AiSettings>("/ai/settings"),
    saveSettings: (data: { provider: AiProviderId; model?: string; baseUrl?: string; apiKey?: string; clearKey?: boolean; currentPassword?: string }) =>
        apiPut<AiSettings>("/ai/settings", data),
    test: () => apiPost<{ ok: boolean; provider: string; model: string; ms: number }>("/ai/test", {}),
    suggest: (data: { task: AiSuggestTask; title?: string; content?: string; mediaId?: number; language?: string }) =>
        apiPost<{ suggestion: string; model: string }>("/ai/suggest", data),
};

// ── Outgoing webhooks ──────────────────────────────────────────────────────────────────────────────
export interface Webhook {
    id: number;
    userId: number;
    name: string;
    url: string;
    events: string[];
    secretPrefix: string;
    active: boolean;
    failureCount: number;
    lastDeliveryAt: number | null;
    createdAt: string;
}
export interface WebhookDelivery {
    id: number;
    webhookId: number;
    event: string;
    status: string;
    attempts: number;
    responseStatus: number | null;
    error: string | null;
    nextAttemptAt: number | null;
    deliveredAt: number | null;
    createdAt: string;
    payload?: string;
}
/** The event catalogue grouped by the entity each event concerns (GET /webhooks/events). */
export interface WebhookEventGroup {
    entity: string;
    events: string[];
}
export const webhooksApi = {
    list: () => apiGet<{ webhooks: Webhook[] }>("/webhooks"),
    events: () => apiGet<{ events: string[]; groups?: WebhookEventGroup[]; optIn?: string[] }>("/webhooks/events"),
    create: (data: { name?: string; url: string; events?: string[]; active?: boolean; currentPassword?: string }) =>
        apiPost<Webhook & { secret: string; message: string }>("/webhooks", data),
    update: (id: number, data: { name?: string; url?: string; events?: string[]; active?: boolean }) =>
        api<Webhook>(`/webhooks/${id}`, { method: "PATCH", body: data }),
    rotateSecret: (id: number) =>
        apiPost<{ id: number; secret: string; secretPrefix: string; message: string }>(`/webhooks/${id}/rotate-secret`, {}),
    remove: (id: number) => apiDelete<{ deleted: boolean; id: number }>(`/webhooks/${id}`),
    deliveries: (id: number) => apiGet<{ deliveries: WebhookDelivery[] }>(`/webhooks/${id}/deliveries`),
    redeliver: (deliveryId: number) =>
        apiPost<{ requeued: boolean; id: number }>(`/webhooks/deliveries/${deliveryId}/redeliver`, {}),
    /** Send the signed `ping` test delivery to one endpoint; it is attempted at once. */
    ping: (id: number) =>
        apiPost<{ delivered: boolean; delivery: WebhookDelivery | null }>(`/webhooks/${id}/ping`, {}),
};

// ── Network (multisite): the sites of the network, for network administrators ─────────────────────
export interface NetworkSite {
    id: number;
    slug: string;
    url: string;
    host: string;
    status: "active" | "suspended";
    main: boolean;
    /** The site's other host names (answered for it, with its main address's scheme and port). */
    aliases?: string[];
    createdAt: string;
    updatedAt: string;
}
/** One thing a network needs, checked by the server (GET /network/setup), in plain words. */
export interface NetworkRequirement {
    id: "installed" | "driver" | "db_create" | "site_address" | "restart";
    ok: boolean;
    /** Blocks turning the network on (a failed `restart` only means "restart it by hand"). */
    blocking: boolean;
    message: string;
    fix?: { action: "migrate_sqlite_native" | "site_address" | "db_grant" | "restart_by_hand"; detail?: string };
}
export interface NetworkAdministrator { id: number; login: string; displayName: string; networkAdmin: boolean }
/** How the backend restarts after a change it reads at boot; bootId changes on every boot. */
export interface RestartInfo { mode: "supervisor" | "watch" | "service" | "manual"; automatic: boolean; bootId: string; bootedAt: string }
export interface NetworkSetup {
    enabled: boolean;
    ready: boolean;
    requirements: NetworkRequirement[];
    administrators: NetworkAdministrator[];
    mfaEnrolled: boolean;
    driver: string;
    otherSites: number;
    restart: RestartInfo;
}
/** Media storage quotas of the network (bytes; null = none / no limit). `used` is null when a site cannot be read. */
export interface NetworkQuotas {
    defaultQuota: number | null;
    sites: { id: number; quota: number | null; effectiveQuota: number | null; used: number | null }[];
}
export interface NewNetworkSite {
    slug: string;
    url: string;
    title: string;
    adminUsername: string;
    adminEmail: string;
    adminPassword: string;
    currentPassword: string;
}
export interface NetworkPlugin {
    slug: string;
    name: string;
    version: string;
    requestedPermissions: string[];
    /** The most any other site may grant it; null = not offered (main site only). */
    ceiling: string[] | null;
}
/** A site's own TLS certificate, as the network screen shows it (never its key). */
export interface NetworkSiteCertificate {
    siteId: number;
    host: string;
    installed: boolean;
    notAfter?: string;
    issuer?: string;
    daysLeft?: number;
    updatedAt?: string;
    served?: boolean;
}

export const networkApi = {
    status: () => apiGet<{ enabled: boolean; networkAdmin: boolean }>("/network/status"),
    /** Settings → Network: what turning the network on needs, and who can run it. */
    setup: () => apiGet<NetworkSetup>("/network/setup"),
    /** Turn the network on (password + a current two-factor code); the backend then restarts itself. */
    enable: (admins: number[], currentPassword: string, mfaCode: string) =>
        apiPost<{ enabled: true; admins: Array<{ id: number; login: string }>; restart: RestartInfo["mode"] }>("/network/enable", { admins, currentPassword, mfaCode }),
    disable: (currentPassword: string, mfaCode: string) =>
        apiPost<{ enabled: false; restart: RestartInfo["mode"] }>("/network/disable", { currentPassword, mfaCode }),
    admins: () => apiGet<{ administrators: NetworkAdministrator[] }>("/network/admins"),
    addAdmin: (userId: number, currentPassword: string) => apiPost<{ administrators: NetworkAdministrator[] }>("/network/admins", { userId, currentPassword }),
    removeAdmin: (userId: number, currentPassword: string) =>
        api<{ administrators: NetworkAdministrator[] }>(`/network/admins/${userId}`, { method: "DELETE", body: { currentPassword } }),
    plugins: () => apiGet<{ plugins: NetworkPlugin[] }>("/network/plugins"),
    offerPlugin: (slug: string, tokens: string[], currentPassword: string) =>
        apiPut<{ slug: string; ceiling: string[] }>(`/network/plugins/${encodeURIComponent(slug)}/ceiling`, { tokens, currentPassword }),
    withdrawPlugin: (slug: string, currentPassword: string) =>
        api<{ slug: string; withdrawn: boolean; deactivatedOn: number[] }>(`/network/plugins/${encodeURIComponent(slug)}/ceiling`, { method: "DELETE", body: { currentPassword } }),
    /** localAddresses: the main site is on this computer, so a new site may use a <name>.localhost address. */
    sites: () => apiGet<{ sites: NetworkSite[]; localAddresses?: boolean }>("/network/sites"),
    /** `warnings`: `network_https_not_served` when the address is https:// and the edge serves plain HTTP. */
    create: (data: NewNetworkSite) => apiPost<{ site: NetworkSite; warnings?: string[] }>("/network/sites", data),
    suspend: (id: number, currentPassword: string) => apiPost<{ site: NetworkSite }>(`/network/sites/${id}/suspend`, { currentPassword }),
    resume: (id: number, currentPassword: string) => apiPost<{ site: NetworkSite }>(`/network/sites/${id}/resume`, { currentPassword }),
    /** Move a site to another address and/or replace its other host names. */
    changeAddress: (id: number, url: string, aliases: string[], currentPassword: string) =>
        apiPut<{ site: NetworkSite; warnings?: string[] }>(`/network/sites/${id}/address`, { url, aliases, currentPassword }),
    /** Open a site's admin as administrator: a one-time URL on the site's address, valid for a minute. */
    handoff: (id: number, currentPassword: string) => apiPost<{ url: string; expiresAt: string }>(`/network/sites/${id}/handoff`, { currentPassword }),
    /** Delete a suspended site and everything it holds (confirmSlug repeats its slug). */
    remove: (id: number, confirmSlug: string, currentPassword: string) =>
        api<{ deleted: number }>(`/network/sites/${id}`, { method: "DELETE", body: { confirmSlug, currentPassword } }),
    quotas: () => apiGet<NetworkQuotas>("/network/quotas"),
    /** Every other site's TLS certificate (status only) and whether Let's Encrypt issues them on its own. */
    /** `edgeServes`: what the public listener serves now ('https' | 'http'), null when it cannot be told. */
    certificates: () => apiGet<{ autoIssue: boolean; edgeServes?: "https" | "http" | null; certificates: NetworkSiteCertificate[] }>("/network/certificates"),
    issueCertificate: (id: number, currentPassword: string) =>
        apiPost<{ certificate: NetworkSiteCertificate }>(`/network/sites/${id}/certificate`, { currentPassword }),
    installCertificate: (id: number, certPem: string, keyPem: string, currentPassword: string) =>
        apiPut<{ certificate: NetworkSiteCertificate }>(`/network/sites/${id}/certificate`, { certPem, keyPem, currentPassword }),
    setDefaultQuota: (bytes: number | null, currentPassword: string) =>
        apiPut<{ defaultQuota: number | null }>("/network/quotas/default", { bytes, currentPassword }),
    setSiteQuota: (id: number, bytes: number | null, currentPassword: string) =>
        apiPut<{ id: number; quota: number | null; effectiveQuota: number | null }>(`/network/sites/${id}/quota`, { bytes, currentPassword }),
};

// ── Form submissions (Webflow "Forms + submissions" parity) ────────────────────────────────────────
export interface FormSubmission {
    id: number;
    formName: string;
    pageId: number | null;
    fields: Record<string, string>;
    ip: string;
    userAgent: string;
    createdAt: string;
}
export interface FormName {
    formName: string;
    count: number;
}
export const formsApi = {
    /** Paged list with totals (backend caps per_page at 100; gated on manage_options). */
    listSubmissions: (opts: { formName?: string; page?: number; perPage?: number } = {}) => {
        const params = new URLSearchParams();
        if (opts.formName !== undefined) params.append("formName", opts.formName);
        params.append("page", String(opts.page || 1));
        params.append("per_page", String(opts.perPage || 20));
        return apiGetPaged<FormSubmission[]>(`/forms/submissions?${params.toString()}`);
    },
    /** DISTINCT form names with submission counts (the admin viewer's form picker). */
    names: () => apiGet<{ names: FormName[] }>("/forms/names"),
    removeSubmission: (id: number) =>
        apiDelete<{ deleted: boolean; previous: FormSubmission }>(`/forms/submissions/${id}`),
};

// ── Site export (admin only) ───────────────────────────────────────────────────────────────────────
// GET /export (JSON) and GET /export/wxr (WordPress XML). Both are `authenticate + isAdmin` and both
// answer with Content-Disposition: attachment, so the browser saves the file itself. Same navigation
// trick as themesApi.download / backupsApi.download / themesApi.exportMods: the HttpOnly session
// cookie rides along on a top-level GET, which is exactly why fetch()+blob is NOT used here (it would
// buffer a whole site export in memory for no gain).

/**
 * What GET /export includes. The backend's defaults are INCLUDE for everything except users
 * (`req.query.X !== 'false'`), so only the toggles that differ from the default are sent — and
 * `users` is opt-IN because an export carrying user rows is a different kind of file to hand around.
 */
export interface ExportOptions {
    media?: boolean;
    posts?: boolean;
    pages?: boolean;
    users?: boolean;
    settings?: boolean;
    menus?: boolean;
}

/**
 * The query string for GET /export. Exported so the caller can render a real link (and so the
 * mapping to the backend's include-by-default semantics is testable without a browser).
 */
export function buildExportQuery(opts: ExportOptions = {}): string {
    const params = new URLSearchParams();
    // Include-by-default keys: only say something when the admin asks to LEAVE ONE OUT.
    for (const key of ["media", "posts", "pages", "settings", "menus"] as const) {
        if (opts[key] === false) params.append(key, "false");
    }
    // Opt-in key: only say something when the admin asks to PUT IT IN.
    if (opts.users === true) params.append("users", "true");
    return params.toString();
}

export const exportApi = {
    /** Full site export as JSON (wordjs-export.json). */
    downloadJson: (opts: ExportOptions = {}) => {
        const qs = buildExportQuery(opts);
        window.location.href = `${getBaseUrl()}/export${qs ? `?${qs}` : ""}`;
    },
    /** WordPress-compatible WXR export (wordjs-export.xml). Takes no options server-side. */
    downloadWxr: () => {
        window.location.href = `${getBaseUrl()}/export/wxr`;
    },
};

// ── Audit trail (admin only, read-only) ────────────────────────────────────────────────────────────
// GET /audit is the ONLY route on the append-only audit_log: there is deliberately no write, update
// or delete. Newest first, and the values of a change are never recorded — only which keys changed.
export interface AuditEntry {
    id: number;
    /** the acting user's id, or null for a system/unauthenticated action. */
    actorId: number | null;
    /** stable dotted action name, e.g. "settings.update". */
    action: string;
    targetType: string;
    targetId: string;
    /** sanitized structured context ({} when the row had none) — never raw option values. */
    detail: Record<string, unknown>;
    createdAt: string;
}

export const auditApi = {
    /**
     * A page of audit entries, newest first. The backend clamps per_page to 1..200 (default 50) and
     * page to >= 1. The JSON body already carries `total`, and the same number rides on X-WP-Total —
     * read through apiGetPaged so a pager gets `totalPages` without recomputing it.
     */
    list: (opts: { page?: number; perPage?: number } = {}) => {
        const params = new URLSearchParams();
        params.append("page", String(opts.page || 1));
        params.append("per_page", String(opts.perPage || 50));
        return apiGetPaged<{ entries: AuditEntry[]; total: number; page: number; perPage: number }>(
            `/audit?${params.toString()}`
        );
    },
    /** Recompute the hash chain over the log (backend core/audit-chain). */
    verify: () => apiGet<AuditChainReport>("/audit/verify"),
    settings: () => apiGet<AuditSettings>("/audit/settings"),
    /** Shortening retention or changing the copy needs currentPassword (+ mfaCode with 2FA). */
    saveSettings: (body: { retentionDays?: number; export?: AuditExportConfig & { secret?: string }; currentPassword?: string; mfaCode?: string }) =>
        apiPut<AuditSettings>("/audit/settings", body),
    /** One test event through the SAVED copy (the backend never takes an address from the request). */
    testExport: () => apiPost<{ ok: boolean; error?: string }>("/audit/export/test", {}),
    flushExport: () => apiPost<{ delivered: number; export: AuditExportStatus }>("/audit/export/flush", {}),
    /** After a `truncated` report: record the loss in the log and go on from the head that remains. */
    acceptHeadLoss: (body: { currentPassword?: string; mfaCode?: string }) => apiPost<{ ok: boolean; fromSeq: number; toSeq: number }>("/audit/head/accept", body),
};

export interface AuditChainReport {
    ok: boolean;
    complete: boolean;
    checked: number;
    pending: number;
    oldestPendingAt: string | null;
    head: { seq: number; hash: string } | null;
    anchor: { seq: number; hash: string } | null;
    firstBreak: { seq: number | null; id: number | null; reason: "start" | "gap" | "link" | "altered" | "truncated" } | null;
    rewinds: { action: string; fromSeq: number; toSeq: number; at: string; actorId: number | null }[];
}
export interface AuditExportConfig {
    mode: "off" | "syslog" | "webhook";
    host: string;
    port: number;
    transport: "udp" | "tcp" | "tls";
    url: string;
    allowPrivate: boolean;
}
export interface AuditExportStatus {
    config: AuditExportConfig;
    hasSecret: boolean;
    cursor: number;
    behind: number;
    oldestUndeliveredAt: string | null;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
}
export interface AuditSettings { retentionDays: number; choices: number[]; export: AuditExportStatus }

// ── Admin → Duplicate records (backend routes/database-integrity.ts) ────────────────────────────────
export type UniqueRuleId = "users.login" | "users.email" | "posts.slug" | "terms.slug";
export interface UniqueRuleStatus { id: UniqueRuleId; table: string; index: string; enforced: boolean; duplicateGroups: number; error?: string }
export interface DuplicateGroup { key: string; count: number; rows: Array<Record<string, unknown> & { id: number }> }
export interface DuplicateChange { id: number; field: string; from: string; to: string }
export const databaseIntegrityApi = {
    status: () => apiGet<{ rules: UniqueRuleStatus[] }>("/database-integrity"),
    duplicates: (rule: UniqueRuleId) => apiGet<{ rule: UniqueRuleId; groups: DuplicateGroup[] }>(`/database-integrity/${encodeURIComponent(rule)}/duplicates`),
    resolve: (body: { rule: UniqueRuleId; key: string; keepId: number; currentPassword: string; mfaCode?: string }) =>
        apiPost<{ changes: DuplicateChange[]; rules: UniqueRuleStatus[] }>("/database-integrity/resolve", body),
    enforce: () => apiPost<{ enforced: UniqueRuleId[]; missing: UniqueRuleId[]; rules: UniqueRuleStatus[] }>("/database-integrity/enforce", {}),
};

// ── Multi-factor auth (TOTP) ─────────────────────────────────────────────────────────────────────
export interface MfaStatus {
    enabled: boolean;
    backupCodesRemaining: number;
}
// Admin-enforced MFA-by-role policy.
export interface MfaPolicy {
    requiredRoles: string[];
    graceDays: number;
    enforcedAt: number | null;
    // Opt-in: extend the enforcement gate to `Bearer wjt_…` personal API tokens. Off on every install that
    // predates the field, so headless clients keep working until an admin deliberately turns it on.
    enforceForApiTokens: boolean;
}
// What the policy means for EXISTING API tokens (counts only) — returned next to the policy.
export interface MfaTokenExposure {
    requiredRoleTokens: number;      // active tokens owned by users whose role requires 2FA
    unenrolledOwnerTokens: number;   // ...of which the owner has not enrolled
    unenrolledOwners: number;        // distinct owners behind those
}
/**
 * Enrolment is SUDO-GATED on the backend (routes/auth.ts): both /auth/mfa/setup — the call that hands
 * out the TOTP secret — and /auth/mfa/enable — the call that actually locks the account — demand the
 * account password, because a hijacked cookie must never be able to bind its own authenticator and lock
 * the owner out. Calling either without `currentPassword` answers 403 `rest_bad_current_password`.
 *
 * Empty passwords are refused HERE, before the network: the backend proves the password through the SAME
 * per-account lockout bucket as /auth/login, so a screen that fired setup() with a blank field would
 * record a failed login attempt and could throttle the user out of their own account. The password must
 * therefore be collected BEFORE setup() is called, not after the QR is on screen.
 */
function requireCurrentPassword(currentPassword: string): string {
    const pw = String(currentPassword || "");
    if (!pw) throw new Error("Your current password is required to change two-factor authentication.");
    return pw;
}
export const mfaApi = {
    status: () => apiGet<MfaStatus>("/auth/mfa/status"),
    // `async` so the empty-password guard REJECTS like every other failure here: a method that throws
    // synchronously for one input and rejects for the rest breaks any caller holding a bare .catch().
    setup: async (currentPassword: string) =>
        apiPost<{ secret: string; otpauthUri: string }>("/auth/mfa/setup", { currentPassword: requireCurrentPassword(currentPassword) }),
    enable: async (code: string, currentPassword: string) =>
        apiPost<{ enabled: boolean; backupCodes: string[]; message: string }>("/auth/mfa/enable", { code, currentPassword: requireCurrentPassword(currentPassword) }),
    // `currentPassword` only once the account is past its invalid-code ceiling (403 `rest_mfa_password_required`).
    disable: (code: string, currentPassword?: string) =>
        apiPost<{ disabled: boolean }>("/auth/mfa/disable", { code, ...(currentPassword ? { currentPassword } : {}) }),
    regenerateBackupCodes: (code: string, currentPassword?: string) =>
        apiPost<{ backupCodes: string[]; message: string }>("/auth/mfa/backup-codes", { code, ...(currentPassword ? { currentPassword } : {}) }),
    // `enforceForApiTokensDefault`: true only on a freshly installed site whose policy has never required a
    // role — the screen then pre-checks the API-token switch (the admin can still uncheck it).
    getPolicy: () => apiGet<{ policy: MfaPolicy; tokenExposure?: MfaTokenExposure; enforceForApiTokensDefault?: boolean }>("/auth/mfa/policy"),
    savePolicy: (policy: { requiredRoles: string[]; graceDays: number; enforceForApiTokens: boolean; currentPassword?: string; mfaCode?: string }) => apiPut<{ policy: MfaPolicy; tokenExposure?: MfaTokenExposure; enforceForApiTokensDefault?: boolean }>("/auth/mfa/policy", policy),
    /**
     * Administrative two-factor reset — the way OUT of a 2FA lockout, and the reason enrolment above can
     * be password-gated without creating an unrecoverable state. It lives under the USERS router
     * (POST /users/:id/mfa/reset), not /auth/mfa/*, because it is account administration: `edit_users`,
     * session-only, never on yourself, and only an administrator may reset a privileged account.
     * Clears every mfa_* key on the target, so they sign in with their password alone and can re-enrol.
     */
    // Always asks for the caller's password (and a current code when the caller has 2FA): see components/MfaStepUp.
    resetForUser: (userId: number, stepUp: { currentPassword?: string; mfaCode?: string } = {}) =>
        apiPost<{ reset: boolean; id: number }>(`/users/${userId}/mfa/reset`, stepUp),
};
