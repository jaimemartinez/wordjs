/**
 * Follow-up of the three-mode QA pass: the pure pieces behind bulk user actions, the account
 * self-service, the reading/permalink settings, menus and image editing.
 */
import { describe, it, expect } from "vitest";
import { runEach } from "@/lib/bulkRun";
import { isPostsPage, postsPageHref, postsPageId } from "@/lib/public/postsPage";
import { formatSiteDate, siteDateFormats } from "@/lib/public/siteDate";
import { flattenMenu, indent, moveWithinSiblings, outdent, parentCandidates } from "@/lib/menuTree";
import { commentThread } from "@/lib/commentThread";
import { mediaTypeIcon } from "@/lib/mediaUsage";
import { listAllEntries } from "@/lib/motionLibrary";
import { paletteRowOrder } from "@/components/verso/editor/paletteActions";
import { canEditImage, cropForAspect, dragCrop, editRequest, FULL_CROP, resultSize, turn } from "@/lib/imageEdit";
import { needsClientFonts } from "@/components/SystemFontsLoader";
import { isStarterText } from "@/lib/verso/defaultContent";
import { locationsNoteKey } from "@/lib/wpImportLocations";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CommentsSection, { DEFAULT_COMMENT_STRINGS } from "@/components/CommentsSection";
import { COMMENT_STRING_KEYS, commentStrings, commentStringsFor } from "@/lib/public/uiStrings";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("bulk actions run one write per row and report what failed", () => {
    it("keeps going past a failure and names the first reason", async () => {
        const seen: number[] = [];
        const result = await runEach([1, 2, 3], async (id) => {
            seen.push(id);
            if (id === 2) throw new Error("You cannot delete yourself.");
        });
        expect(seen).toEqual([1, 2, 3]);
        expect(result.done).toEqual([1, 3]);
        expect(result.failed).toEqual([{ id: 2, reason: "You cannot delete yourself.", error: expect.any(Error) }]);
    });

    it("an empty selection does nothing", async () => {
        expect(await runEach([], async () => { throw new Error("never"); })).toEqual({ done: [], failed: [] });
    });
});

describe("the posts page (Settings → Reading)", () => {
    it("applies only with a static front page, and never to the front page itself", () => {
        expect(postsPageId({ homepage_id: "5", page_for_posts: "9" })).toBe("9");
        expect(postsPageId({ homepage_id: "", page_for_posts: "9" })).toBe("");
        expect(postsPageId({ homepage_id: "9", page_for_posts: "9" })).toBe("");
        expect(postsPageId({ homepage_id: 5, page_for_posts: 9 })).toBe("9");
        expect(isPostsPage({ id: 9 }, { homepage_id: "5", page_for_posts: "9" })).toBe(true);
        expect(isPostsPage({ id: 8 }, { homepage_id: "5", page_for_posts: "9" })).toBe(false);
    });
    it("pages at /<slug>/page/<n>", () => {
        expect(postsPageHref("blog", 1)).toBe("/blog");
        expect(postsPageHref("blog", 3)).toBe("/blog/page/3");
    });
});

describe("date and time formats (Settings → General)", () => {
    it("an explicit format is rendered token by token, in the site language", () => {
        expect(formatSiteDate("2026-10-21 17:05:00", "en", { format: "Y-m-d" })).toBe("2026-10-21");
        expect(formatSiteDate("2026-10-21 17:05:00", "en", { format: "d/m/Y" })).toBe("21/10/2026");
        expect(formatSiteDate("2026-10-21 17:05:00", "en", { format: "M j, Y" })).toBe("Oct 21, 2026");
        expect(formatSiteDate("2026-10-21 17:05:00", "es", { format: "j F Y" })).toBe("21 octubre 2026");
    });
    it("no format keeps the language's own long date", () => {
        expect(formatSiteDate("2026-10-21 17:05:00", "en")).toBe("October 21, 2026");
    });
    it("a time format adds the time, in the site's zone when the UTC moment is known", () => {
        expect(formatSiteDate("2026-10-21 17:05:00", "en", { format: "Y-m-d", timeFormat: "H:i" })).toBe("2026-10-21 17:05");
        expect(formatSiteDate("2026-10-21 17:05:00", "en", { format: "Y-m-d", timeFormat: "g:i a" })).toBe("2026-10-21 5:05 pm");
        expect(formatSiteDate("2026-10-21 17:05:00", "en", { gmt: "2026-10-21 15:05:00", timeZone: "Europe/Madrid", format: "Y-m-d", timeFormat: "H:i" })).toBe("2026-10-21 17:05");
    });
    it("reads the choice from the settings", () => {
        expect(siteDateFormats({ date_format: "Y-m-d", time_format: "" })).toEqual({ format: "Y-m-d" });
        expect(siteDateFormats(null)).toEqual({});
    });
});

describe("menu tree (submenus in the menu editor)", () => {
    const items = [
        { id: 1, order: 0, parent: 0 },
        { id: 2, order: 1, parent: 0 },
        { id: 3, order: 0, parent: 2 },
        { id: 4, order: 2, parent: 0 },
    ];

    it("lists parents before children, with depth", () => {
        expect(flattenMenu(items).map(({ item, depth }) => `${item.id}@${depth}`)).toEqual(["1@0", "2@0", "3@1", "4@0"]);
    });

    it("moves among siblings only", () => {
        expect(moveWithinSiblings(items, items[3], "up")).toEqual([{ id: 1, order: 0 }, { id: 4, order: 1 }, { id: 2, order: 2 }]);
        expect(moveWithinSiblings(items, items[2], "up")).toEqual([], );
    });

    it("indents under the previous sibling and outdents right after the parent", () => {
        expect(indent(items, items[1])).toEqual([{ id: 2, parent: 1, order: 0 }]);
        expect(indent(items, items[0])).toEqual([]);
        expect(outdent(items, items[2])).toEqual([{ id: 1, order: 0 }, { id: 2, order: 1 }, { id: 3, parent: 0, order: 2 }, { id: 4, order: 3 }]);
        expect(outdent(items, items[0])).toEqual([]);
    });

    it("never offers an item or its descendants as its parent", () => {
        expect(parentCandidates(items, items[1]).map((i) => i.id)).toEqual([1, 4]);
    });
});

describe("public comments as threads", () => {
    it("puts each reply under the comment it answers, with its depth", () => {
        const rows = commentThread([
            { id: 1 }, { id: 2 }, { id: 3, parent: 1 }, { id: 4, parent: 3 }, { id: 5, parent: 2 },
        ]);
        expect(rows.map((r) => [r.comment.id, r.depth])).toEqual([[1, 0], [3, 1], [4, 2], [2, 0], [5, 1]]);
    });
    it("shows a reply whose parent is not listed at the top level instead of dropping it", () => {
        const rows = commentThread([{ id: 7, parent: 99 }, { id: 8, parent: 8 }]);
        expect(rows.map((r) => [r.comment.id, r.depth])).toEqual([[7, 0], [8, 0]]);
    });
});

describe("media library icons for files that are not images", () => {
    it("picks the icon by type", () => {
        expect(mediaTypeIcon("video/mp4")).toBe("fa-file-video");
        expect(mediaTypeIcon("audio/mpeg")).toBe("fa-file-audio");
        expect(mediaTypeIcon("application/pdf")).toBe("fa-file-pdf");
        expect(mediaTypeIcon("application/zip")).toBe("fa-file-zipper");
        expect(mediaTypeIcon(null)).toBe("fa-file");
    });
});

describe("the motion usage scan reads every page", () => {
    it("keeps asking until the last page", async () => {
        const asked: number[] = [];
        const all = await listAllEntries(async (page) => { asked.push(page); return { data: [page * 10, page * 10 + 1], totalPages: 3 }; });
        expect(asked).toEqual([1, 2, 3]);
        expect(all).toHaveLength(6);
    });
    it("stops at the page cap", async () => {
        const all = await listAllEntries(async (page) => ({ data: [page], totalPages: 50 }), 4);
        expect(all).toEqual([1, 2, 3, 4]);
    });
});

describe("Ctrl+K: Enter runs a block once the author types", () => {
    it("lists actions first only while nothing is typed", () => {
        expect(paletteRowOrder("", 3, 5)).toEqual({ actionsFirst: true, actionOffset: 0, blockOffset: 3 });
        expect(paletteRowOrder("p", 1, 5)).toEqual({ actionsFirst: false, actionOffset: 5, blockOffset: 0 });
    });
});

describe("image editor arithmetic (media library)", () => {
    const base = { rotate: 0 as const, flipH: false, flipV: false, crop: FULL_CROP, width: null };
    it("only JPEG, PNG and WebP on this server can be edited", () => {
        expect(canEditImage("image/jpeg")).toBe(true);
        expect(canEditImage("image/gif")).toBe(false);
        expect(canEditImage("image/svg+xml")).toBe(false);
        expect(canEditImage("image/png", "s3")).toBe(false);
    });
    it("turns wrap around", () => {
        expect(turn(0, -90)).toBe(270);
        expect(turn(270, 90)).toBe(0);
    });
    it("a ratio crop is the largest centred box", () => {
        const c = cropForAspect(1, 400, 200);
        expect(c.width).toBeCloseTo(0.5);
        expect(c.x).toBeCloseTo(0.25);
        expect(c.height).toBe(1);
        expect(cropForAspect(null, 400, 200)).toEqual(FULL_CROP);
    });
    it("the result size follows the turn, the crop and the scale", () => {
        expect(resultSize(400, 200, { ...base, rotate: 90 })).toEqual({ width: 200, height: 400 });
        expect(resultSize(400, 200, { ...base, rotate: 90, crop: { x: 0, y: 0, width: 1, height: 0.5 }, width: 100 })).toEqual({ width: 100, height: 100 });
        expect(resultSize(400, 200, { ...base, width: 1000 })).toEqual({ width: 400, height: 200 }); // never enlarges
    });
    it("asks the server only for what changed", () => {
        expect(editRequest(400, 200, base)).toBeNull();
        expect(editRequest(400, 200, { ...base, width: 1000 })).toBeNull();
        expect(editRequest(400, 200, { ...base, rotate: 90, flipH: true, width: 120 })).toEqual({ rotate: 90, flipH: true, width: 120 });
        expect(editRequest(400, 200, { ...base, crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } })?.crop).toEqual({ x: 0.1, y: 0.1, width: 0.5, height: 0.5 });
    });
    it("dragging keeps the box inside the image, and a ratio box keeps its ratio", () => {
        const moved = dragCrop({ x: 0.5, y: 0.5, width: 0.4, height: 0.4 }, "move", 0.5, 0.5, null, 100, 100);
        expect(moved.x).toBeCloseTo(0.6);
        expect(moved.y).toBeCloseTo(0.6);
        const square = dragCrop({ x: 0.25, y: 0, width: 0.5, height: 1 }, "se", -0.2, 0, 1, 400, 200);
        expect(square.width * 400).toBeCloseTo(square.height * 200);
    });
});

describe("public pages do not re-fetch what the server already wrote (page weight)", () => {
    it("fonts are fetched in the browser only in the admin, or when the server wrote none", () => {
        expect(needsClientFonts(true, "/welcome")).toBe(false);
        expect(needsClientFonts(true, "/admin/fonts")).toBe(true);
        expect(needsClientFonts(true, "/administer-things")).toBe(false);
        expect(needsClientFonts(false, "/welcome")).toBe(true);
    });
});

describe("a new block's sample text is replaced, not appended to (FALLOS 136)", () => {
    it("recognises the starter texts in every language, and nothing an author wrote", () => {
        expect(isStarterText("Write here...")).toBe(true);
        expect(isStarterText("  Escribe aquí...\n")).toBe(true);
        expect(isStarterText("Escreva aqui...")).toBe(true);
        expect(isStarterText("Write here...my text")).toBe(false);
        expect(isStarterText("Our story")).toBe(false);
        expect(isStarterText("")).toBe(false);
    });
});

describe("FALLOS 143 — the import summary words the menu-location note itself", () => {
    it("maps the backend code to a translated sentence, never printing it", () => {
        expect(locationsNoteKey("no_locations_in_export")).toBe("wpImport.menus.noLocation");
        expect(locationsNoteKey(null)).toBe("wpImport.menus.unmatchedLocation");
    });
    it("registers both sentences in es, en and pt, and the page no longer prints the raw reason", () => {
        const page = readFileSync(join(__dirname, "../../app/admin/import/page.tsx"), "utf8");
        expect(page.match(/"wpImport\.menus\.noLocation":/g)).toHaveLength(3);
        expect(page.match(/"wpImport\.menus\.unmatchedLocation":/g)).toHaveLength(3);
        expect(page).not.toContain("locations.reason ||");
    });
});

describe("FALLOS 138 — CommentsSection texts in the site language", () => {
    it("keeps its English fallback identical to the catalogue's English", () => {
        expect(commentStringsFor("en")).toEqual(DEFAULT_COMMENT_STRINGS);
    });

    it("has every text in es, en and pt, none left as its key", () => {
        for (const lang of ["es", "en", "pt"] as const) {
            const s = commentStringsFor(lang);
            for (const key of COMMENT_STRING_KEYS) {
                expect(s[key], `${lang}.${key}`).toBeTruthy();
                expect(s[key]).not.toBe(`public.comments.${key}`);
            }
            expect(s.title).toContain("{count}");
            expect(s.loginRequired).toContain("{link}");
        }
    });

    it("follows WPLANG: a Spanish site gets Spanish texts", () => {
        const es = commentStrings({ WPLANG: "es_ES" });
        expect(es.formTitle).toBe("Deja un comentario");
        expect(es.submit).toBe("Publicar comentario");
        expect(commentStrings({}).formTitle).toBe("Leave a Reply");
    });

    it("renders the texts it is given, not the English ones", () => {
        const html = renderToStaticMarkup(React.createElement(CommentsSection, { postId: 1, strings: commentStringsFor("es") }));
        expect(html).toContain("Cargando comentarios");
        expect(html).not.toContain("Loading comments");
    });
});
