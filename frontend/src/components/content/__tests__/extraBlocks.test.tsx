import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
    NoticeBlock, CodeBlock, ProgressBarsBlock, GalleryBlock,
    safeImageSrc, progressValue, galleryColumns, noticeVariant,
} from "../extraBlocks";
import CountdownBlock, { countdownParts, countdownTarget } from "../CountdownBlock";
import { toLocalInput, fromLocalInput } from "@/components/blocks/extraBlockFields";

/**
 * Notice / Code / ProgressBars / Gallery (server renders) and Countdown (client island): what reaches
 * the HTML, and the render-time guards on author values.
 */

describe("Notice", () => {
    it("paints the variant class, the icon and both texts", () => {
        const html = renderToStaticMarkup(<NoticeBlock variant="warning" title="Ojo" message="Cuidado" />);
        expect(html).toContain("wjs-block-notice--warning");
        expect(html).toContain('role="note"');
        expect(html).toContain("fa-triangle-exclamation");
        expect(html).toContain("Ojo");
        expect(html).toContain("Cuidado");
    });

    it("an unknown variant falls back to info; the icon can be hidden", () => {
        expect(noticeVariant("bogus")).toBe("info");
        const html = renderToStaticMarkup(<NoticeBlock variant="x" message="m" showIcon={false} />);
        expect(html).toContain("wjs-block-notice--info");
        expect(html).not.toContain("fa-solid");
    });

    it("the message is text, and the rich title is sanitized", () => {
        const html = renderToStaticMarkup(
            <NoticeBlock title={'<img src=x onerror="alert(1)">T'} message="<b>no</b>" />,
        );
        expect(html).not.toContain("onerror");
        expect(html).toContain("&lt;b&gt;no&lt;/b&gt;");
    });
});

describe("Code", () => {
    it("escapes the code and shows the language label", () => {
        const html = renderToStaticMarkup(<CodeBlock code={"<script>x()</script>"} language="HTML" />);
        expect(html).toContain("&lt;script&gt;x()&lt;/script&gt;");
        expect(html).not.toContain("<script>");
        expect(html).toContain("wjs-block-code__lang");
        expect(html).toContain('tabindex="0"');
    });

    it("wrap adds the modifier; no language means no caption", () => {
        const html = renderToStaticMarkup(<CodeBlock code="a" wrap />);
        expect(html).toContain("wjs-block-code--wrap");
        expect(html).not.toContain("figcaption");
    });
});

describe("ProgressBars", () => {
    it("clamps and parses the value", () => {
        expect(progressValue("75%")).toBe(75);
        expect(progressValue("12,6")).toBe(13);
        expect(progressValue(140)).toBe(100);
        expect(progressValue(-3)).toBe(0);
        expect(progressValue("%80%")).toBe(80);
        expect(progressValue("abc")).toBe(0);
    });

    it("renders an accessible progressbar per item, width through a guarded variable", () => {
        const html = renderToStaticMarkup(<ProgressBarsBlock items={[{ label: "Diseño", value: "90" }]} />);
        expect(html).toContain('role="progressbar"');
        expect(html).toContain('aria-valuenow="90"');
        expect(html).toContain("--wjs-progress-value:90%");
        expect(html).toContain("90%</span>");
    });
});

describe("Gallery", () => {
    it("only same-origin paths and http(s) URLs survive", () => {
        expect(safeImageSrc("/uploads/a.jpg")).toBe("/uploads/a.jpg");
        expect(safeImageSrc("https://cdn.example.com/a.jpg")).toBe("https://cdn.example.com/a.jpg");
        expect(safeImageSrc("javascript:alert(1)")).toBeUndefined();
        expect(safeImageSrc("data:image/png;base64,AAAA")).toBeUndefined();
        expect(safeImageSrc("//evil.example/a.jpg")).toBeUndefined();
        expect(safeImageSrc("/\\evil.example/a.jpg")).toBeUndefined();
    });

    it("drops unsafe images, keeps alt and caption, clamps the columns", () => {
        expect(galleryColumns("9")).toBe(6);
        expect(galleryColumns("0")).toBe(1);
        expect(galleryColumns("")).toBe(3);
        const html = renderToStaticMarkup(
            <GalleryBlock
                columns="4"
                ratio="16/9"
                images={[
                    { src: "/a.jpg", alt: "Uno", caption: "Pie" },
                    { src: "javascript:alert(1)", alt: "Dos" },
                ]}
            />,
        );
        expect(html.match(/<img/g)).toHaveLength(1);
        expect(html).toContain('alt="Uno"');
        expect(html).toContain('loading="lazy"');
        expect(html).toContain("Pie");
        expect(html).toContain("wjs-block-gallery--wide");
        expect(html).toContain("--wjs-gallery-columns:4");
        expect(html).toContain("--wjs-gallery-columns-sm:2");
    });
});

describe("Countdown", () => {
    it("splits the remaining time and never goes negative", () => {
        expect(countdownParts(((2 * 24 + 3) * 3600 + 4 * 60 + 5) * 1000)).toEqual({ days: 2, hours: 3, minutes: 4, seconds: 5 });
        expect(countdownParts(-5000)).toEqual({ days: 0, hours: 0, minutes: 0, seconds: 0 });
    });

    it("parses only real dates", () => {
        expect(countdownTarget("2027-01-01T05:00:00.000Z")).toBe(Date.UTC(2027, 0, 1, 5));
        expect(countdownTarget("mañana")).toBeNull();
        expect(countdownTarget("")).toBeNull();
    });

    it("the server render shows placeholders (no clock on the server) with the given labels", () => {
        const html = renderToStaticMarkup(
            <CountdownBlock target="2027-01-01T00:00:00Z" showSeconds={false} ui={{ countdownDays: "Días" }} />,
        );
        expect(html).toContain('role="timer"');
        expect(html).toContain("Días");
        expect(html.match(/--<\/span>/g)).toHaveLength(3);
    });

    it("the editor's local input round-trips through the stored instant", () => {
        const iso = fromLocalInput("2027-03-04T10:30");
        expect(iso).toMatch(/Z$/);
        expect(toLocalInput(iso)).toBe("2027-03-04T10:30");
        expect(fromLocalInput("")).toBe("");
        expect(toLocalInput("nope")).toBe("");
    });
});
