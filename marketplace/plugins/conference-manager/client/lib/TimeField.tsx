// @ts-nocheck — backend plugin client source; bundled by the plugin loader, not type-checked by the frontend.
"use client";

/**
 * TimeField (conference-manager 2.36.56) — an hours list and a minutes list (24 h, the plugin's own Select) in place
 * of the browser's time input. Same value strings as before (`HH:mm`, '' = not set), so nothing stored or sent changes.
 *
 * The admin's TimePicker is not one of the modules the host gives to plugin bundles; built on the plugin's Select,
 * this works on every WordJS the plugin supports.
 *
 * '' means «the default time»: while the value is empty the lists show `fallback` (the time that applies) with
 * «Por defecto» under them; once a time is chosen, a button goes back to the default. Nothing but a choice or that
 * button calls `onChange`.
 */
import React, { useRef } from "react";
import { Select } from "./Select";

const upTo = (n: number) => Array.from({ length: n }, (_, i) => String(i).padStart(2, '0'));
const HOURS = upTo(24);
const MINUTES = upTo(60);

export function TimeField({ id, label, labelClassName, inputClassName = '', value, fallback, onChange, hoursLabel, minutesLabel, defaultLabel, resetLabel, lang, disabled }: {
    id: string; label: string; labelClassName?: string; inputClassName?: string; value: string; fallback: string; onChange: (v: string) => void;
    hoursLabel: string; minutesLabel: string; defaultLabel: string; resetLabel: string; lang?: string; disabled?: boolean;
}) {
    const root = useRef<HTMLDivElement | null>(null);
    const [h, m] = (value || fallback).split(':');
    // The reset button leaves with the chosen time: the focus goes to the hours instead of being lost.
    const reset = () => { onChange(''); root.current?.querySelector<HTMLElement>('[aria-haspopup="listbox"]')?.focus(); };
    const list = (name: string, items: string[], current: string, pick: (v: string) => void) => (
        <div className="flex-1 min-w-0">
            <Select aria-label={name} lang={lang} className={inputClassName} value={current} disabled={disabled} onChange={(e) => pick(e.target.value)}>
                {items.map((v) => <option key={v} value={v}>{v}</option>)}
            </Select>
        </div>
    );
    return (
        <div ref={root} id={id} role="group" aria-labelledby={`${id}-label`} aria-describedby={value ? undefined : `${id}-state`} className="space-y-1.5 min-w-0" data-cm-time-field="">
            <span id={`${id}-label`} className={labelClassName}>{label}</span>
            <div className="flex items-center gap-2">
                {list(hoursLabel, HOURS, h, (v) => onChange(`${v}:${m}`))}
                <span className="text-gray-400 font-bold" aria-hidden="true">:</span>
                {list(minutesLabel, MINUTES, m, (v) => onChange(`${h}:${v}`))}
            </div>
            {value
                ? <button type="button" onClick={reset} disabled={disabled} className="min-h-[24px] text-xs font-bold text-blue-600 hover:underline disabled:opacity-50">{resetLabel}</button>
                : <p id={`${id}-state`} className="min-h-[24px] flex items-center text-xs font-semibold text-gray-500">{defaultLabel}</p>}
        </div>
    );
}

export default TimeField;
