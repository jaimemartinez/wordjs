import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildSrcSet } from "@/lib/imageSrcset";

// QA S1-R2-09 / S1-R2-10.
describe("public featured images and search paging", () => {
    it("the featured image offers the upload's sizes", () => {
        const set = buildSrcSet("/uploads/2026/10/a.jpg", { width: 1600, height: 900, sizes: { w640: { file: "a-640.jpg", width: 640, height: 360 }, w960: { file: "a-960.jpg", width: 960, height: 540 } } as never });
        expect(set.srcSet).toContain("/uploads/2026/10/a-640.jpg 640w");
        const post = fs.readFileSync(path.resolve(__dirname, "../PostContent.tsx"), "utf8");
        expect(post).toMatch(/<img src=\{featuredSrc\} srcSet=\{featuredSet\.srcSet\}/);
    });

    it("archive cards show the entry's featured image, lazily", () => {
        const src = fs.readFileSync(path.resolve(__dirname, "../ArchiveContent.tsx"), "utf8");
        expect(src).toContain("featuredImageSrc(post as Parameters<typeof featuredImageSrc>[0], mediaBase)");
        expect(src).toMatch(/className="wjs-post-card-image block"/);
        expect(src).toMatch(/loading="lazy"/);
        const route = fs.readFileSync(path.resolve(__dirname, "../../../lib/public/archiveRoute.tsx"), "utf8");
        expect(route).toContain("mediaBase={mediaBaseFromSettings(settings)}");
    });

    it("a search page past the last one is a 404", () => {
        const src = fs.readFileSync(path.resolve(__dirname, "../../../app/(public)/search/page.tsx"), "utf8");
        expect(src).toContain("if (found && readPage(params.page) > found.totalPages) notFound();");
    });
});
