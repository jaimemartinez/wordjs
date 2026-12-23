import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { translations } from "@/lib/i18n";

// QA S1-R2-08: Escape did not close the media details; the grid loaded each original (28 MB) as its
// tile; texts said "entry(ies)".
const src = fs.readFileSync(path.join(__dirname, "..", "page.tsx"), "utf8");

describe("media library details", () => {
    it("Escape closes the details unless another dialog is on top", () => {
        expect(src).toMatch(/e\.key !== "Escape"/);
        expect(src).toMatch(/data-media-details=""/);
        expect(src).toMatch(/getAttribute\("data-media-details"\) === null\) return;/);
    });

    it("grid and list tiles use the thumbnail size, lazily", () => {
        const tiles = src.match(/<img src=\{[^}]+\} alt=""[^>]*\/>/g) || [];
        expect(tiles.length).toBe(2);
        for (const tile of tiles) {
            expect(tile).toContain("mediaThumbnailUrl(item)");
            expect(tile).toContain('loading="lazy"');
        }
    });

    it("no (s)/(ies) plurals in those messages", () => {
        for (const lang of ["es", "en", "pt"] as const) {
            for (const key of ["media.delete.featuredIn", "users.delete.content"]) {
                const text = (translations as any)[lang][key] as string;
                expect(text, `${lang} ${key}`).toContain("{n}");
                expect(text, `${lang} ${key}`).not.toMatch(/\((s|ies|es)\)/);
            }
        }
    });
});
