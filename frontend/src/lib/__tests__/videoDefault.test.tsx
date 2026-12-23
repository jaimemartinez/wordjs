import { describe, it, expect } from "vitest";
import React from "react";
import fs from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { VideoEmbedBlock } from "@/components/content/blocks";

// QA S1-R2-03: a new Video block started on a demo video from youtube.com, published as is.
describe("video block default", () => {
    it("starts with no video in both registries", () => {
        for (const file of ["components/versoConfig.tsx", "lib/verso/coreBlocks.tsx"]) {
            const src = fs.readFileSync(path.join(__dirname, "..", "..", file), "utf8");
            expect(src, file).not.toContain("dQw4w9WgXcQ");
        }
    });

    it("an empty one is absent from the published page and marked in the editor", () => {
        expect(renderToStaticMarkup(<VideoEmbedBlock url="" isEditing={false} />)).toBe("");
        expect(renderToStaticMarkup(<VideoEmbedBlock url="" isEditing />)).toContain("video-embed__placeholder");
        expect(renderToStaticMarkup(<VideoEmbedBlock url="" />)).toContain("video-embed__placeholder");
    });
});
