import { apiDelete, apiGet, apiPost, apiPut } from "@/lib/api";

/** Client of /api/v1/redirects (backend/src/routes/redirects.ts). */
export type RedirectOrigin = "manual" | "auto" | "import";
export type RedirectMatch = "exact" | "prefix";

export interface Redirect {
    id: number;
    source: string;
    match: RedirectMatch;
    /** Null while the entry an automatic redirect leads to is not public. */
    target: string | null;
    status: 301 | 302;
    origin: RedirectOrigin;
    postId: number | null;
    enabled: boolean;
    /** Why an enabled redirect does nothing now: a page answers at its address, or its target is not public. */
    inactive: "live" | "target" | null;
    updatedAt: number;
}
export interface RedirectInput { source: string; target: string; status: number; match: RedirectMatch }
export interface MissingPage { id: string; path: string; hits: number; firstSeen: number; lastSeen: number }
export interface RedirectImportResult {
    dryRun: boolean;
    total: number;
    accepted: number;
    refusedCount: number;
    refused: { line: number; source: string; target: string; code: string }[];
    sample: RedirectInput[];
}
export interface Paged<T> { items: T[]; total: number; page: number; perPage: number }

export const redirectsApi = {
    list: (q: { page: number; perPage: number; search: string; origin: string }) => {
        const params = new URLSearchParams({ page: String(q.page), per_page: String(q.perPage) });
        if (q.search) params.set("search", q.search);
        if (q.origin) params.set("origin", q.origin);
        return apiGet<Paged<Redirect>>(`/redirects?${params}`);
    },
    create: (input: RedirectInput) => apiPost<Redirect>("/redirects", input),
    update: (id: number, input: Partial<RedirectInput> & { enabled?: boolean }) => apiPut<Redirect>(`/redirects/${id}`, input),
    remove: (id: number) => apiDelete<{ deleted: boolean }>(`/redirects/${id}`),
    import: (csv: string, dryRun: boolean) => apiPost<RedirectImportResult>("/redirects/import", { csv, dryRun }),
    exportUrl: "/api/v1/redirects/export",
    missing: (page: number, perPage: number) => apiGet<Paged<MissingPage>>(`/redirects/missing?page=${page}&per_page=${perPage}`),
    forgetMissing: (id: string) => apiDelete<{ removed: number }>(`/redirects/missing/${encodeURIComponent(id)}`),
    clearMissing: () => apiDelete<{ removed: number }>("/redirects/missing"),
};

/** A refusal in the panel's language; the server's own sentence for one this version does not know. */
export function redirectError(t: (key: string) => string, error: unknown): string {
    const { code, message } = (error || {}) as { code?: string; message?: string };
    return refusalText(t, code, message);
}
export function refusalText(t: (key: string) => string, code?: string, fallback?: string): string {
    const key = `redirects.error.${code}`;
    const text = code ? t(key) : key;
    return text !== key ? text : fallback || t("common.error");
}
