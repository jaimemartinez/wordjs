/**
 * The public half of redirects: what a page that found nothing answers (lib/publicRedirects), that every
 * public page asks it, how long a browser keeps the answer (redirect-caching.js), and the panel's texts.
 * The rules themselves are the backend's (backend/src/tests/redirects.test.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { notFoundOrRedirect } from "../publicRedirects";
import { redirectError } from "../redirectsApi";
import { t, translations } from "../i18n";
import redirectCaching from "../../../redirect-caching.js";
import mediaCsp from "../../../media-csp.js";

const { installRedirectCaching } = redirectCaching as { installRedirectCaching: (res: http.ServerResponse) => http.ServerResponse };
const { installMediaCsp } = mediaCsp as { installMediaCsp: (res: http.ServerResponse, origin?: () => string | null) => http.ServerResponse };

const digestOf = async (work: Promise<unknown>) => { try { await work; return ""; } catch (e) { return String((e as { digest?: string }).digest || e); } };

describe("a public page that found nothing", () => {
    afterEach(() => { vi.unstubAllGlobals(); });
    const answer = (status: number, body: unknown) => {
        const asked: string[] = [];
        vi.stubGlobal("fetch", async (url: string) => { asked.push(String(url)); return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); });
        return asked;
    };

    it("goes where the backend says: 308 for a permanent redirect, 307 for a temporary one", async () => {
        const asked = answer(200, { target: "/new", status: 301 });
        expect(await digestOf(notFoundOrRedirect(["caf%C3%A9", "old"]))).toMatch(/^NEXT_REDIRECT;replace;\/new;308;/);
        expect(asked[0]).toContain(`/redirects/resolve?path=${encodeURIComponent("/caf%C3%A9/old")}`);
        answer(200, { target: "https://shop.example/", status: 302 });
        expect(await digestOf(notFoundOrRedirect(["x"]))).toMatch(/^NEXT_REDIRECT;replace;https:\/\/shop\.example\/;307;/);
    });

    it("answers 404 without a redirect, and when the lookup itself is refused", async () => {
        for (const [status, body] of [[200, { target: null, status: null }], [429, {}], [500, {}]] as const) {
            answer(status, body);
            expect(await digestOf(notFoundOrRedirect(["x"])), String(status)).toMatch(/404/);
        }
    });

    it("every public page asks it; only the preview keeps the plain 404", () => {
        const root = path.resolve(__dirname, "../../app/(public)");
        const plain: string[] = [];
        const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const file = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(file);
                else if (entry.name === "page.tsx" && /\bcontentNotFound\(\)/.test(fs.readFileSync(file, "utf8"))) plain.push(path.relative(root, file).replace(/\\/g, "/"));
            }
        };
        walk(root);
        expect(plain).toEqual(["preview/[slug]/page.tsx"]);
    });
});

describe("redirect-caching: a browser asks again for a page's permanent redirect", () => {
    async function served(status: number, cacheControl: string | null, viaWriteHead = false): Promise<string | null> {
        const server = http.createServer((_req, res) => {
            installMediaCsp(res, () => null);
            installRedirectCaching(res);
            if (viaWriteHead) { res.writeHead(status, { Location: "/b", ...(cacheControl ? { "Cache-Control": cacheControl } : {}) }); return res.end(); }
            res.statusCode = status;
            res.setHeader("Location", "/b");
            if (cacheControl) res.setHeader("Cache-Control", cacheControl);
            res.end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/a`, { redirect: "manual" });
            return res.headers.get("cache-control");
        } finally { await new Promise((resolve) => server.close(resolve)); }
    }

    it("keeps Next's shared lifetime and drops what a browser would hold on to", async () => {
        const next = "s-maxage=60, stale-while-revalidate=31535940";
        const safe = "public, max-age=0, must-revalidate, s-maxage=60";
        expect(await served(308, next)).toBe(safe);
        expect(await served(308, next, true)).toBe(safe);
        expect(await served(301, null)).toBe("public, max-age=0, must-revalidate");
    });

    it("leaves every other answer, and one that already says how long, alone", async () => {
        expect(await served(200, "s-maxage=60, stale-while-revalidate=31535940")).toBe("s-maxage=60, stale-while-revalidate=31535940");
        expect(await served(307, "s-maxage=60")).toBe("s-maxage=60");
        expect(await served(308, "private, no-store")).toBe("private, no-store");
        expect(await served(308, "max-age=10")).toBe("max-age=10");
    });

    it("both servers install it", () => {
        for (const file of ["../../../server.js", "../../../../monolith.js"]) {
            const source = fs.readFileSync(path.resolve(__dirname, file), "utf8");
            const count = (name: string) => source.split(`${name}(res);`).length - 1;
            expect(count("installRedirectCaching"), file).toBeGreaterThan(0);
            expect(count("installRedirectCaching"), file).toBe(count("installMediaCsp"));
        }
    });
});

describe("the panel says why a redirect is refused", () => {
    it("in every language, for every code the backend sends", () => {
        const source = fs.readFileSync(path.resolve(__dirname, "../../../../backend/src/core/redirects.ts"), "utf8");
        const codes = [...new Set([...source.matchAll(/^ {4}(redirect_\w+): /gm)].map((m) => m[1]))];
        expect(codes.length).toBeGreaterThan(12);
        for (const lang of ["es", "en", "pt"] as const) {
            for (const code of codes) expect(translations[lang][`redirects.error.${code}`], `${lang} ${code}`).toBeTruthy();
        }
        expect(redirectError((k) => t(k, "en"), { code: "redirect_loop", message: "x" })).toBe(translations.en["redirects.error.redirect_loop"]);
        expect(redirectError((k) => t(k, "en"), { code: "something_new", message: "The server's words" })).toBe("The server's words");
    });
});
