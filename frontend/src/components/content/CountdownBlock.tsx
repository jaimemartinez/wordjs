"use client";

/**
 * Countdown — days / hours / minutes / seconds to a fixed moment, then an optional message.
 *
 * The target is stored as an absolute instant (ISO 8601 with its offset, written by the editor from
 * the author's local time), so every visitor counts down to the same moment whatever their zone.
 *
 * The server render and the first client render show "--": the remaining time depends on the clock
 * at the moment of rendering, so computing it on the server would make the HTML and the first client
 * paint disagree (a hydration mismatch). The real values arrive on the first effect tick.
 */
import { useEffect, useState } from "react";
import { bc, cx, safeCss } from "@/components/blocks/blockVars";
import type { PublicUiStrings } from "@/lib/public/uiStrings";

type CountdownUi = Pick<PublicUiStrings, "countdownDays" | "countdownHours" | "countdownMinutes" | "countdownSeconds">;

const FALLBACK_UI: CountdownUi = {
    countdownDays: "Days",
    countdownHours: "Hours",
    countdownMinutes: "Minutes",
    countdownSeconds: "Seconds",
};

/** Milliseconds since the epoch, or null when the value is not a date. */
export function countdownTarget(raw: unknown): number | null {
    if (typeof raw !== "string" || raw.trim() === "") return null;
    const t = Date.parse(raw.trim());
    return Number.isFinite(t) ? t : null;
}

/** Whole days/hours/minutes/seconds left (never negative). */
export function countdownParts(msLeft: number) {
    const s = Math.max(0, Math.floor(msLeft / 1000));
    return {
        days: Math.floor(s / 86400),
        hours: Math.floor((s % 86400) / 3600),
        minutes: Math.floor((s % 3600) / 60),
        seconds: s % 60,
    };
}

const pad = (n: number) => String(n).padStart(2, "0");

export default function CountdownBlock({
    target,
    endMessage,
    showSeconds = true,
    css,
    ui,
}: {
    target?: string;
    endMessage?: string;
    showSeconds?: boolean;
    css?: React.CSSProperties;
    ui?: Partial<CountdownUi>;
}) {
    const at = countdownTarget(target);
    const [now, setNow] = useState<number | null>(null);

    useEffect(() => {
        if (at === null) return;
        const tick = () => setNow(Date.now());
        const first = window.setTimeout(tick, 0); // first value right after mount, then every second
        const id = window.setInterval(tick, 1000);
        return () => {
            window.clearTimeout(first);
            window.clearInterval(id);
        };
    }, [at]);

    const strings = { ...FALLBACK_UI, ...(ui || {}) };
    const done = at !== null && now !== null && now >= at;
    const parts = at !== null && now !== null ? countdownParts(at - now) : null;
    const message = typeof endMessage === "string" ? endMessage.trim() : "";

    if (done && message) {
        return (
            <div className={cx(bc("countdown"), bc("countdown--done"))} style={safeCss(css)}>
                <p className={bc("countdown__message")}>{message}</p>
            </div>
        );
    }

    const units: Array<[string, number | undefined]> = [
        [strings.countdownDays, parts?.days],
        [strings.countdownHours, parts?.hours],
        [strings.countdownMinutes, parts?.minutes],
    ];
    if (showSeconds !== false) units.push([strings.countdownSeconds, parts?.seconds]);

    return (
        // role="timer" (implicit aria-live off): readers can query it, it does not announce every second.
        <div className={bc("countdown")} role="timer" style={safeCss(css)}>
            {units.map(([label, value], i) => (
                <div key={i} className={bc("countdown__unit")}>
                    <span className={bc("countdown__value")}>
                        {value === undefined ? "--" : i === 0 ? String(value) : pad(value)}
                    </span>
                    <span className={bc("countdown__label")}>{label}</span>
                </div>
            ))}
        </div>
    );
}
