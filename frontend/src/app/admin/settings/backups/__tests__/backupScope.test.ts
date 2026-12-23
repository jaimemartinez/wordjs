import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { translations } from "@/lib/i18n";

// QA X1R-03: the screen did not say a backup leaves out the gateway/frontend config and the cluster PKI.
describe("Backups say what a backup holds", () => {
    it("shows the scope line in es, en and pt", () => {
        const src = fs.readFileSync(path.resolve(__dirname, "../page.tsx"), "utf8");
        expect(src).toContain("{t('backups.scope')}");
        for (const l of ["es", "en", "pt"] as const) expect(translations[l]["backups.scope"], l).toMatch(/gateway/);
    });
});
