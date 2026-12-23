import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

// QA S3R-09: at 375 px the "Test connection" result was squeezed into a ~120 px column beside the
// button, and a screen reader heard the engine choices as bare buttons.
const src = fs.readFileSync(path.join(__dirname, "..", "page.tsx"), "utf8");

describe("install wizard on a phone", () => {
    it("the engine choices are a named radio group, each named by its title", () => {
        expect(src).toMatch(/role="radiogroup" aria-label="Database engine"/);
        expect(src).toMatch(/role="radio" aria-checked=\{dbDriver === opt\.id\}/);
        expect(src).toMatch(/aria-labelledby=\{`install-engine-\$\{opt\.id\}`\}/);
        expect(src).toMatch(/<span id=\{`install-engine-\$\{opt\.id\}`\}/);
        expect(src).toMatch(/<p id=\{`install-engine-\$\{opt\.id\}-desc`\}/);
    });

    it("the connection result stacks under the button below sm and wraps", () => {
        const row = src.slice(src.indexOf("data-install-test-row") - 200, src.indexOf("data-install-test-row") + 1200);
        expect(row).toMatch(/className="flex flex-col items-start gap-2 sm:flex-row/);
        expect(row).toMatch(/role="status" className="min-w-0 w-full sm:w-auto sm:flex-1 wrap-anywhere"/);
    });
});
