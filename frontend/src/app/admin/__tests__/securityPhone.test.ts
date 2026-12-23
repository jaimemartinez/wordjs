import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// QA X1R-05: at 375 px the certificate form sat inside two cards with p-8 each and was half the screen wide.
describe("Security Center on a phone", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../security/page.tsx"), "utf8");
    it("section bodies and the nested certificate card use a slim padding below sm", () => {
        expect(src).not.toMatch(/className="p-8 md:p-10 /);
        expect((src.match(/className="p-4 sm:p-8 md:p-10 /g) || []).length).toBeGreaterThanOrEqual(5);
        expect(src).toMatch(/border border-blue-100 p-4 sm:p-8 shadow-inner" data-cert-manager-card=""/);
    });
});
