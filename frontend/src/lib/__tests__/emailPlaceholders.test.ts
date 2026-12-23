import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { unknownPlaceholders } from "../emailPlaceholders";

// QA M2-36: a typo in a placeholder was sent as literal text, and a pasted subject was cut at 200
// characters, with nothing on the screen saying either.
describe("email template checks", () => {
    it("lists the placeholders the email does not offer, once each", () => {
        expect(unknownPlaceholders(["Hola {name}, {nmae}", "<p>{site} {link} {nmae} {x.y}</p>"], ["name", "site", "link"])).toEqual(["nmae", "x.y"]);
        expect(unknownPlaceholders(["{name}", "<p>{ not one } {1x} {}</p>"], ["name"])).toEqual([]);
    });

    it("the editor shows them, and counts a subject near its limit", () => {
        const page = fs.readFileSync(path.join(__dirname, "..", "..", "app", "admin", "settings", "email-templates", "page.tsx"), "utf8");
        expect(page).toMatch(/unknownPlaceholders\(\[draft\.subject, draft\.body\], detail\.placeholders\.map\(\(p\) => p\.key\)\)/);
        expect(page).toMatch(/maxLength=\{SUBJECT_MAX\}/);
        expect(page).toMatch(/const SUBJECT_MAX = 200;/);
        const core = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", "backend", "src", "core", "email-templates.ts"), "utf8");
        expect(core).toMatch(/const MAX_SUBJECT = 200;/);
    });
});
