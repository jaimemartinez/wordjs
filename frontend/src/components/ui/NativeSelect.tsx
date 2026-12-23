"use client";

import React, { forwardRef } from "react";
import { EDITOR_CONTROL_CLASS, EDITOR_CONTROL_ERROR_CLASS, Field, useFieldA11y, useNameCheck, type ControlTone, type FieldProps } from "./Field";
import type { SelectOption } from "./Select";

export interface NativeSelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "onChange" | "value" | "children">, FieldProps {
    options: readonly Omit<SelectOption, "description">[];
    value: string | number;
    onChange: (value: string) => void;
    /** "editor" (the default) or "bare" (only className). The admin's own select is `Select`. */
    tone?: Exclude<ControlTone, "admin">;
    containerClassName?: string;
}

type Run = { group?: string; start: number; items: NativeSelectProps["options"][number][] };

/** Consecutive options with the same `group`, as one run each: a run with a group is an <optgroup>. */
export function groupRuns(options: NativeSelectProps["options"]): Run[] {
    const runs: Run[] = [];
    options.forEach((option, i) => {
        const last = runs[runs.length - 1];
        if (last && last.group === option.group) last.items.push(option);
        else runs.push({ group: option.group, start: i, items: [option] });
    });
    return runs;
}

/**
 * NativeSelect: the browser's own <select>, for the Verso editor's narrow, dense panels, where its list
 * is the system's (a wheel on a phone) and may be wider than the panel. The same options and value-based
 * onChange as Select, and the shared field contract (components/ui/Field).
 */
export const NativeSelect = forwardRef<HTMLSelectElement, NativeSelectProps>(function NativeSelect(
    { label, help, error, required, options, value, onChange, tone = "editor", className = "", containerClassName = "", id, ...props },
    ref,
) {
    const { controlId, helpId, errorId, aria } = useFieldA11y({ id, help, error, required }, props["aria-describedby"]);
    useNameCheck("NativeSelect", !!label || !!props["aria-label"] || !!props["aria-labelledby"], controlId);
    const look = tone === "editor" ? `${EDITOR_CONTROL_CLASS} ${error ? EDITOR_CONTROL_ERROR_CLASS : ""} ` : "";
    return (
        <Field tone={tone} label={label} help={help} error={error} required={required} controlId={controlId} helpId={helpId} errorId={errorId} className={containerClassName}>
            <select
                ref={ref}
                id={controlId}
                required={required}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                {...props}
                {...aria}
                className={`${look}${className}`.trim()}
            >
                {groupRuns(options).map((run) => {
                    const items = run.items.map((o) => (
                        <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>
                    ));
                    return run.group
                        ? <optgroup key={`g${run.start}`} label={run.group}>{items}</optgroup>
                        : <React.Fragment key={`r${run.start}`}>{items}</React.Fragment>;
                })}
            </select>
        </Field>
    );
});

export default NativeSelect;
