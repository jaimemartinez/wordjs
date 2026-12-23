"use client";

import React from "react";
import MSym from "../editor/MSym";
import { useEditorTr } from "@/lib/verso/useEditorTr";

/**
 * Per-block entrance animation (Webflow-style "scroll reveal"). The field stores
 * `{ type, duration, delay }`; the shared block wrapper (VisibilityField.withSharedBlockFields)
 * renders the classes and arms the IntersectionObserver.
 *
 * Safety model — the block is NEVER hidden by the server-rendered HTML:
 *  - The SSR markup ships fully visible; only live JS sets data-wjs-anim="armed" (opacity 0) right
 *    before observing, so no-JS visitors and crawlers always see content.
 *  - `prefers-reduced-motion: reduce` skips both the JS arming AND the CSS rules (belt + braces).
 *  - The editor canvas DOES animate, so authors judge the motion where they are working. It fires
 *    once per block on scroll-in (the observer disconnects), never on every re-render, so it can
 *    never flicker while typing; the toolbar's replay button re-arms everything on demand.
 * The JS-driven state lives in a data attribute, not className: React owns className and would
 * wipe classes added imperatively on any re-render; it never touches attributes it didn't render.
 */

// AnimSpec + animClasses live in blockShell.ts (pure, server-safe) — re-exported here so
// existing imports keep working. useEntranceAnimation below stays client-only.
import { animClasses } from "./blockShell";
import type { AnimSpec } from "./blockShell";
export { animClasses };
export type { AnimSpec };

// Runtime (hook + replay event) lives in entranceAnimation.ts so the public AnimatedShell
// island can use it without this module's editor UI. Re-exported for existing imports.
import { useEntranceAnimation, ANIM_REPLAY_EVENT, replayAnimations } from "./entranceAnimation";
import { Input, NativeSelect, UnstyledButton } from "@/components/ui";
export { useEntranceAnimation, ANIM_REPLAY_EVENT, replayAnimations };

const EFFECTS: { value: NonNullable<AnimSpec["type"]>; label: string }[] = [
    { value: "", label: "Ninguna" },
    { value: "fade", label: "Desvanecer" },
    { value: "fade-up", label: "Aparecer subiendo" },
    { value: "fade-down", label: "Aparecer bajando" },
    { value: "fade-left", label: "Desde la izquierda" },
    { value: "fade-right", label: "Desde la derecha" },
    { value: "zoom", label: "Zoom suave" },
    { value: "zoom-out", label: "Zoom hacia atrás" },
    { value: "blur", label: "Enfocar (desenfoque)" },
    { value: "rise", label: "Ascenso lento" },
    { value: "flip", label: "Giro 3D" },
    { value: "reveal", label: "Revelado (cortinilla)" },
    { value: "swing", label: "Balanceo" },
];

const DURATIONS: { value: number; label: string }[] = [
    { value: 300, label: "Rápida" },
    { value: 600, label: "Normal" },
    { value: 900, label: "Lenta" },
];

const DELAYS = [0, 100, 200, 300, 450, 600];

const SCROLL_EFFECTS: { value: NonNullable<AnimSpec["scroll"]>; label: string }[] = [
    { value: "", label: "Ninguno" },
    { value: "parallax", label: "Parallax" },
    { value: "fade", label: "Desvanecer" },
    { value: "scale", label: "Escalar" },
    { value: "rotate", label: "Rotar" },
];

export function AnimationControl({ value, onChange }: { value: AnimSpec; onChange: (v: AnimSpec) => void }) {
    const { tr } = useEditorTr();
    const anim = value || {};
    const active = !!anim.type;
    const scrollActive = !!anim.scroll;
    const scrollAmt = Math.min(100, Math.max(10, Math.round((Number(anim.scrollAmount ?? 30) || 0) / 10) * 10));
    return (
        // wjs-f-anim — marker for the properties panel's AVANZADO tab filter (see editor-theme.css).
        <div className="wjs-f-anim">
            <NativeSelect
                tone="bare"
                aria-label={tr("Animación de entrada")}
                value={anim.type || ""}
                onChange={(v) => onChange({ ...anim, type: v as AnimSpec["type"] })}
                className="w-full px-2 py-1.5 bg-[var(--ed-surface-container-lowest,#fff)] border border-[var(--ed-outline-variant)] rounded text-[13px] text-[var(--ed-on-surface)] focus:outline-none focus:border-[var(--ed-primary)] focus:ring-1 focus:ring-[var(--ed-primary)]"
                options={EFFECTS.map((e) => ({ value: e.value, label: tr(e.label) }))}
            />
            {active && (
                <>
                    <div className="flex gap-0.5 mt-2 bg-[var(--ed-surface-container-high)] p-0.5 rounded border border-[var(--ed-outline-variant)]">
                        {DURATIONS.map((d) => {
                            const selected = (anim.duration || 600) === d.value;
                            return (
                                <UnstyledButton
                                    key={d.value}
                                    type="button"
                                    onClick={() => onChange({ ...anim, duration: d.value })}
                                    className={`flex-1 py-1 rounded text-[11px] font-medium transition ${
                                        selected
                                            ? "bg-[var(--ed-primary-solid)] text-white shadow-sm"
                                            : "text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container)]"
                                    }`}
                                >
                                    {tr(d.label)}
                                </UnstyledButton>
                            );
                        })}
                    </div>
                    <div className="flex items-center gap-2 mt-2">
                        <label className="text-[11px] font-medium text-[var(--ed-on-surface-variant)] shrink-0">{tr("Retardo")}</label>
                        <NativeSelect
                            tone="bare"
                            aria-label={tr("Retardo")}
                            value={String(anim.delay || 0)}
                            onChange={(v) => onChange({ ...anim, delay: parseInt(v, 10) || 0 })}
                            className="flex-1 px-2 py-1 bg-[var(--ed-surface-container-lowest,#fff)] border border-[var(--ed-outline-variant)] rounded text-xs text-[var(--ed-on-surface)] focus:outline-none focus:border-[var(--ed-primary)] focus:ring-1 focus:ring-[var(--ed-primary)]"
                            options={DELAYS.map((d) => ({ value: String(d), label: d === 0 ? tr("Sin retardo") : `${d} ms` }))}
                        />
                    </div>
                    <p className="text-[10px] text-[var(--ed-outline)] mt-1.5">
                        {tr("Se reproduce al entrar en pantalla, tanto aquí en el editor como en el sitio publicado. Usa el botón")}{" "}
                        <MSym name="play_arrow" size={11} className="align-[-2px]" />{" "}
                        {tr("de la barra superior para volver a verlas, y el retardo para escalonar bloques contiguos.")}
                    </p>
                </>
            )}

            {/* ── Al hacer scroll — scroll-driven effect, independent of the entrance ── */}
            <div className="mt-3 pt-3 border-t border-[var(--ed-outline-variant)]">
                <label className="block text-[11px] font-medium text-[var(--ed-on-surface-variant)] mb-1.5">
                    {tr("Al hacer scroll")}
                </label>
                <NativeSelect
                    tone="bare"
                    aria-label={tr("Al hacer scroll")}
                    value={anim.scroll || ""}
                    onChange={(v) => onChange({ ...anim, scroll: v as AnimSpec["scroll"] })}
                    className="w-full px-2 py-1.5 bg-[var(--ed-surface-container-lowest,#fff)] border border-[var(--ed-outline-variant)] rounded text-[13px] text-[var(--ed-on-surface)] focus:outline-none focus:border-[var(--ed-primary)] focus:ring-1 focus:ring-[var(--ed-primary)]"
                    options={SCROLL_EFFECTS.map((e) => ({ value: e.value, label: tr(e.label) }))}
                />
                {scrollActive && (
                    <>
                        <div className="flex items-center gap-2 mt-2">
                            <label className="text-[11px] font-medium text-[var(--ed-on-surface-variant)] shrink-0">
                                {tr("Intensidad")}
                            </label>
                            <Input tone="bare"
                                type="range"
                                aria-label={tr("Intensidad")}
                                min={10}
                                max={100}
                                step={10}
                                value={scrollAmt}
                                onChange={(e) => onChange({ ...anim, scrollAmount: Number(e.target.value) })}
                                className="flex-1 h-1 accent-[#1f108e] bg-[var(--ed-surface-container-highest)] rounded-full"
                            />
                            <span
                                className="text-[11px] text-[var(--ed-primary)] w-8 text-right tabular-nums"
                                style={{ fontFamily: "var(--ed-font-family-monospaced)" }}
                            >
                                {scrollAmt}
                            </span>
                        </div>
                        <p className="text-[10px] text-[var(--ed-outline)] mt-1.5">
                            {tr("El efecto avanza y retrocede con el scroll, sin JavaScript. En navegadores sin animaciones por scroll no ocurre nada; si además hay animación de entrada, el efecto de scroll tiene prioridad y la entrada se omite.")}
                        </p>
                    </>
                )}
            </div>
        </div>
    );
}

