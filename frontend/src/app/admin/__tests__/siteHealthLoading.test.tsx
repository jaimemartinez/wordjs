import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { translations } from "@/lib/i18n";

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
