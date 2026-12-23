import { describe, it, expect } from "vitest";
import { menuItemKind } from "../menuTree";
import { translations } from "../i18n";

// QA S1-R2-07: a category in a menu was labelled "LINK", a post "PAGE", and adding one said "Page added".
describe("menu item kind", () => {
    it("names pages, posts, categories, tags and links apart", () => {
        expect(menuItemKind({ type: "post", url: "/pages/about" })).toBe("page");
        expect(menuItemKind({ type: "post", url: "/hello-world" })).toBe("post");
        expect(menuItemKind({ type: "taxonomy", url: "/category/news" })).toBe("category");
        expect(menuItemKind({ type: "taxonomy", url: "/tag/events" })).toBe("tag");
        expect(menuItemKind({ type: "custom", url: "https://example.org" })).toBe("link");
        expect(menuItemKind({})).toBe("link");
    });

    it("every label and the generic add message exist in es, en and pt", () => {
        for (const lang of ["es", "en", "pt"] as const) {
            for (const key of ["menus.typePage", "menus.typePost", "menus.typeCategory", "menus.typeTag", "menus.typeLink", "menus.itemsAddedSuccess", "menus.itemsAddedError"]) {
                expect((translations as any)[lang][key], `${lang} ${key}`).toBeTruthy();
            }
        }
    });
});
