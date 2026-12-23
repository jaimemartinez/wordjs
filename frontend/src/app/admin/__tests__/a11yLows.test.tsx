import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import SearchBarBlock from "@/components/content/SearchBarBlock";

const src = (...p: string[]) => fs.readFileSync(path.join(__dirname, "..", "..", "..", ...p), "utf8");

describe("small accessibility fixes (QA M1-35, M1-37, M2-40)", () => {
    it("the search block's field and an icon-only button have a name, and the form is a search landmark", () => {
        const html = renderToStaticMarkup(<SearchBarBlock placeholder="Buscar en el sitio" />);
        expect(html).toMatch(/<form[^>]*role="search"/);
        expect(html).toMatch(/<input[^>]*aria-label="Buscar en el sitio"/);
        expect(html).toMatch(/<button[^>]*aria-label="Buscar en el sitio"/);
        const withText = renderToStaticMarkup(<SearchBarBlock buttonText="Go" />);
        expect(withText).not.toMatch(/<button[^>]*aria-label/);
        expect(withText).toMatch(/<input[^>]*aria-label="Go"/);
        expect(renderToStaticMarkup(<SearchBarBlock />)).toMatch(/aria-label="Search"/);
    });

    it("the logo and favicon remove buttons are named", () => {
        const page = src("app", "admin", "settings", "page.tsx");
        expect(page).toMatch(/aria-label=\{t\('settings\.remove\.logo'\)\}/);
        expect(page).toMatch(/aria-label=\{t\('settings\.remove\.icon'\)\}/);
    });

    it("the only administrator is told before being asked for a password", () => {
        const page = src("app", "admin", "account", "page.tsx");
        expect(page).toMatch(/usersApi\.listPaged\(\{ role: 'administrator', perPage: 1 \}\)/);
        expect(page).toMatch(/onlyAdministrator \? \([\s\S]{0,200}account\.delete\.lastAdmin/);
    });
});
