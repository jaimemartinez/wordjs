import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { translations } from "@/lib/i18n";
import "@/app/admin/site-health/links/page";
import { LinkRow, type LinkItem } from "@/app/admin/site-health/links/LinkRow";

vi.mock("@/contexts/I18nContext", () => ({ useI18n: () => ({ language: "en", t: (key: string) => translations.en[key] || key }) }));

// QA X1R-06: Site Health stayed blank for the 2–3 s its checks take, and read as broken.
describe("Site Health while the checks run", () => {
    it("shows a status line and placeholder rows until the report or an error arrives", () => {
        const src = fs.readFileSync(path.resolve(__dirname, "../site-health/page.tsx"), "utf8");
        expect(src).toMatch(/\{!report && !error && \(/);
        expect(src).toMatch(/role="status" aria-live="polite" data-testid="site-health-running"/);
        expect(src).toContain('t("siteHealth.running")');
        for (const lang of ["es", "en", "pt"] as const) expect(translations[lang]["siteHealth.running"], lang).toBeTruthy();
    });
});

describe("Broken links (/admin/site-health/links)", () => {
    const row = (over: Partial<LinkItem>) => renderToStaticMarkup(<LinkRow busy={false} onIgnore={() => undefined} item={{
        address: "https://gone.example/x", kind: "link", state: "broken", reason: "http", status: 404, entryCount: 12, ignored: false,
        entries: [{ id: 7, title: "About us", type: "page" }, { id: 9, title: "", type: "post" }], ...over,
    }} />);

    it("says what is wrong and links to the editor of each page that holds the address", () => {
        const html = row({});
        expect(html).toContain("The site answered with code 404");
        expect(html).toContain('href="/admin/pages/7"');
        expect(html).toContain("Edit “About us”");
        expect(html).toContain('href="/admin/posts/9"');
        expect(html).toContain("Edit “untitled”");
        expect(html).toContain("Found in 12 pages:");
        expect(html).toContain("and 10 more");
        expect(html).toContain('aria-label="Ignore https://gone.example/x"');
    });

    it("only a web address or a path of the site can be opened", () => {
        expect(row({ address: "/missing" })).toContain('href="/missing"');
        for (const address of ["javascript:alert(1)", "data:text/html,x", "//other.example/x", "/\\other.example"]) {
            const html = row({ address, entries: [] });
            expect(html, address).not.toContain("<a ");
        }
    });

    it("an ignored address the last check did not find says so and can be restored", () => {
        const html = row({ kind: null, state: null, reason: null, status: null, entryCount: 0, entries: [], ignored: true });
        expect(html).toContain("Not in the last check");
        expect(html).toContain("Stop ignoring");
    });

    it("every text exists in the three languages, with the same placeholders", () => {
        const keys = Object.keys(translations.en).filter((k) => k.startsWith("links."));
        expect(keys.length).toBeGreaterThan(50);
        const holes = (text: string) => (text.match(/\{\w+\}/g) || []).sort();
        for (const lang of ["es", "pt"] as const) {
            expect(Object.keys(translations[lang]).filter((k) => k.startsWith("links.")).sort()).toEqual([...keys].sort());
            for (const key of keys) expect(holes(translations[lang][key]), `${lang}: ${key}`).toEqual(holes(translations.en[key]));
        }
    });

    it("every reason the backend can give has a text", () => {
        const core = path.resolve(__dirname, "../../../../../backend/src/core");
        const src = ["link-check.ts", "link-probe.ts"].map((f) => fs.readFileSync(path.join(core, f), "utf8")).join("\n");
        const reasons = new Set(Array.from(src.matchAll(/reason(?: =|:) '([a-z_]+)'/g), (m) => m[1]).concat("rate_limited", "no_answer"));
        expect(reasons.size).toBeGreaterThan(9);
        for (const reason of reasons) expect(translations.en[`links.reason.${reason}`], reason).toBeTruthy();
    });
});
