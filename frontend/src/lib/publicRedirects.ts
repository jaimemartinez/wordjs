import { permanentRedirect, redirect } from "next/navigation";
import { contentNotFound, serverFetch } from "@/lib/server-api";

/**
 * The end of every public page that found nothing at its address: the redirect an administrator wrote (or a
 * changed address left behind), or the 404.
 *
 * Asked only here, after the page's own lookup, so an existing page always wins and a page that exists costs
 * no extra read. The answer is cached like the page itself and purged with it: a changed redirect purges
 * `redirects`, changed content purges `posts` (backend/src/core/redirects.ts).
 *
 * `segments` are the route's own params, still percent-encoded as they were asked for. The target comes
 * from the site's own data, already validated; nothing of the request is in it.
 */
export async function notFoundOrRedirect(segments: string[]): Promise<never> {
    const path = `/${segments.join("/")}`;
    const found = await serverFetch<{ target: string | null; status: number | null }>(
        `/redirects/resolve?path=${encodeURIComponent(path)}`,
        { revalidate: 60, tags: ["redirects", "posts"] }
    );
    if (found?.target) {
        if (found.status === 302) redirect(found.target);
        permanentRedirect(found.target);
    }
    // Also when the backend gave no answer: that one throws instead of a 404 (server-api).
    contentNotFound();
}
