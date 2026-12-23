import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// QA S1-R2-07: at 1440 px the «+» of «Create new menu» was cut by the card's right edge.
describe("menus: the create and select rows fit the narrow desktop column", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../page.tsx"), "utf8");
    it("the text box and the menu picker may shrink (min-w-0)", () => {
        const form = src.slice(src.indexOf('data-create-menu-form=""'), src.indexOf('data-create-menu-form=""') + 900);
        expect(form).toMatch(/className="flex-1 min-w-0 bg-gray-50/);
        expect(src).toContain('containerClassName="flex-1 min-w-0"');
    });
});
