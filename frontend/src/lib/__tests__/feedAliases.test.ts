// QA S1-R2-10: WordPress feed URLs (/category/<slug>/feed, /comments/feed…) answered 404.
import { describe, it, expect } from "vitest";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import nextConfig from "../../../next.config";

describe("WordPress feed aliases", () => {
    it("redirect permanently to the feeds this site publishes", async () => {
        const redirects = (await nextConfig.redirects!()) as Array<{ source: string; destination: string; permanent: boolean }>;
        const go = (path: string): string | null => {
            for (const r of redirects) {
                const params = getPathMatch(r.source, { strict: true, sensitive: true })(path);
                if (params) return r.destination.replace(/:(\w+)/g, (_, k) => String((params as Record<string, string>)[k]));
            }
            return null;
        };
        expect(go("/feed")).toBe("/feed.xml");
        expect(go("/comments/feed")).toBe("/comments/feed.xml");
        expect(go("/category/noticias/feed")).toBe("/category/noticias/feed.xml");
        expect(go("/tag/x/feed")).toBe("/tag/x/feed.xml");
        expect(go("/author/ana/feed")).toBe("/author/ana/feed.xml");
        expect(go("/category/noticias")).toBeNull();
        expect(go("/feed.xml")).toBeNull();
        expect(redirects.every((r) => r.permanent)).toBe(true);
    });
});
