/**
 * Notice, Code, ProgressBars and Gallery — four static core blocks (server components: no state, no
 * effects, nothing crosses into the client). The Countdown block is the one with a clock and lives in
 * its own client island (CountdownBlock.tsx).
 *
 * Every author value is re-checked here even though the save path already cleans the stored tree
 * (backend sanitize-meta): the renderer is also fed by imports, the REST API and plugin painters.
 *  - text is rendered as React text (escaped), except `title`/`caption`, which are rich-text keys
 *    and go through sanitizeHTML like every other block's title;
 *  - an image src is a same-origin path or an http(s) URL, nothing else;
 *  - variants, ratios and column counts come from closed lists; numbers are clamped.
 */
import React from "react";
import { bc, blockVars, cx, safeClassToken, safeCss, unit } from "@/components/blocks/blockVars";
import { sanitizeHTML } from "@/lib/sanitize";

/* ------------------------------------------------------------------ */
/* Notice                                                              */
/* ------------------------------------------------------------------ */

export const NOTICE_VARIANTS = ["info", "success", "warning", "danger"] as const;
type NoticeVariant = (typeof NOTICE_VARIANTS)[number];

// Font Awesome glyph names (the public pages ship the FA subset), emitted through safeClassToken.
const NOTICE_ICON: Record<NoticeVariant, string> = {
    info: "circle-info",
    success: "circle-check",
    warning: "triangle-exclamation",
    danger: "circle-exclamation",
};

export function noticeVariant(raw: unknown): NoticeVariant {
    return (NOTICE_VARIANTS as readonly string[]).includes(String(raw)) ? (raw as NoticeVariant) : "info";
}

export function NoticeBlock({ variant, title, message, showIcon, css }: any) {
    const v = noticeVariant(variant);
    const hasTitle = typeof title === "string" && title.trim() !== "";
    const hasMessage = typeof message === "string" && message.trim() !== "";
    return (
        // role="note": a static callout. role="alert" would make a screen reader interrupt on page load.
        <div className={cx(bc("notice"), bc(`notice--${v}`))} role="note" style={safeCss(css)}>
            {showIcon !== false && (
                <span className={bc("notice__icon")} aria-hidden="true">
                    <i className={cx("fa-solid", safeClassToken("fa-", NOTICE_ICON[v]))}></i>
                </span>
            )}
            <div className={bc("notice__body")}>
                {hasTitle && (
                    <p className={bc("notice__title")} dangerouslySetInnerHTML={{ __html: sanitizeHTML(title) }} />
                )}
                {hasMessage && <p className={bc("notice__message")}>{message}</p>}
            </div>
        </div>
    );
}

/* ------------------------------------------------------------------ */
/* Code                                                                */
/* ------------------------------------------------------------------ */

export function CodeBlock({ code, language, wrap, css }: any) {
    const text = typeof code === "string" ? code : "";
    const lang = typeof language === "string" ? language.trim() : "";
    return (
        <figure className={cx(bc("code"), wrap === true && bc("code--wrap"))} style={safeCss(css)}>
            {lang && <figcaption className={bc("code__lang")}>{lang}</figcaption>}
            {/* tabIndex: a horizontally scrolling region must be reachable from the keyboard. */}
            <pre className={bc("code__pre")} tabIndex={0}>
                <code>{text}</code>
            </pre>
        </figure>
    );
}

/* ------------------------------------------------------------------ */
/* ProgressBars                                                        */
/* ------------------------------------------------------------------ */

/** "75", "75%", 75 → 75; anything else → 0; clamped to 0…100. */
export function progressValue(raw: unknown): number {
    const n = typeof raw === "number" ? raw : parseFloat(String(raw ?? "").replaceAll("%", "").replaceAll(",", "."));
    if (!Number.isFinite(n)) return 0;
    return Math.round(Math.min(100, Math.max(0, n)));
}

export function ProgressBarsBlock({ items, color, trackColor, showValue, css }: any) {
    const list: any[] = Array.isArray(items) ? items : [];
    return (
        <div
            className={bc("progress")}
            style={{ ...blockVars("progress", { color, track: trackColor }), ...safeCss(css) }}
        >
            {list.map((item, i) => {
                const value = progressValue(item?.value);
                const label = typeof item?.label === "string" ? item.label : "";
                return (
                    <div key={i} className={bc("progress__item")}>
                        <div className={bc("progress__head")}>
                            <span className={bc("progress__label")}>{label}</span>
                            {showValue !== false && <span className={bc("progress__value")}>{value}%</span>}
                        </div>
                        <div
                            className={bc("progress__track")}
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={value}
                            aria-label={label || undefined}
                        >
                            <div className={bc("progress__bar")} style={blockVars("progress", { value: `${value}%` })} />
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

/* ------------------------------------------------------------------ */
/* Gallery                                                             */
/* ------------------------------------------------------------------ */

/** Same-origin path or an absolute http(s) URL; anything else (javascript:, data:, //host) → undefined. */
export function safeImageSrc(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const value = raw.replace(/[\t\n\r]/g, "").trim();
    if (!value) return undefined;
    if (/^\/[/\\]/.test(value)) return undefined; // authority-relative → another host
    if (value.startsWith("/")) return value;
    try {
        const proto = new URL(value).protocol;
        if (proto === "http:" || proto === "https:") return value;
    } catch {
        /* neither a path nor an absolute URL */
    }
    return undefined;
}

const GALLERY_RATIO: Record<string, string> = {
    "1/1": "square",
    "4/3": "landscape",
    "16/9": "wide",
    "3/4": "portrait",
};

export function galleryColumns(raw: unknown): number {
    const n = parseInt(String(raw ?? ""), 10);
    return Number.isFinite(n) ? Math.min(6, Math.max(1, n)) : 3;
}

export function GalleryBlock({ images, columns, gap, ratio, radius, css }: any) {
    const list = (Array.isArray(images) ? images : [])
        .map((img: any) => ({ ...img, src: safeImageSrc(img?.src) }))
        .filter((img: any) => img.src);
    const ratioName = GALLERY_RATIO[String(ratio ?? "")];
    const cols = galleryColumns(columns);
    return (
        <div
            className={cx(bc("gallery"), ratioName && bc(`gallery--${ratioName}`))}
            style={{
                ...blockVars("gallery", {
                    columns: cols,
                    // phones: at most two per row (one stays one)
                    "columns-sm": Math.min(cols, 2),
                    gap: unit(gap),
                    radius: unit(radius),
                }),
                ...safeCss(css),
            }}
        >
            {list.map((img: any, i: number) => {
                const caption = typeof img.caption === "string" && img.caption.trim() !== "" ? img.caption : "";
                return (
                    <figure key={i} className={bc("gallery__item")}>
                        {/* eslint-disable-next-line @next/next/no-img-element -- author media, sizes unknown */}
                        <img
                            className={bc("gallery__img")}
                            src={img.src}
                            alt={typeof img.alt === "string" ? img.alt : ""}
                            loading="lazy"
                            decoding="async"
                        />
                        {caption && (
                            <figcaption
                                className={bc("gallery__caption")}
                                dangerouslySetInnerHTML={{ __html: sanitizeHTML(caption) }}
                            />
                        )}
                    </figure>
                );
            })}
        </div>
    );
}
