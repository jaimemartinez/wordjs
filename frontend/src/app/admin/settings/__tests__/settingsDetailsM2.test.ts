import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { translations } from "@/lib/i18n";

// QA M2-38 / M2-40.
describe("Settings details", () => {
    it("a stored posts page of 0 shows the None option", () => {
        const src = fs.readFileSync(path.resolve(__dirname, "../SiteBehaviourSettings.tsx"), "utf8");
        expect(src).toContain('value={values.page_for_posts === "0" ? "" : values.page_for_posts}');
    });
    it("the remove-logo button has a name in es, en and pt", () => {
        const src = fs.readFileSync(path.resolve(__dirname, "../page.tsx"), "utf8");
        expect(src).toMatch(/aria-label=\{t\('settings\.site\.removeLogo'\)\}/);
        for (const l of ["es", "en", "pt"] as const) expect(translations[l]["settings.site.removeLogo"], l).toBeTruthy();
    });
});
