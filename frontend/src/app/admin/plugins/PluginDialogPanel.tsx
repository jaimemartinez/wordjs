"use client";

import { useRef, type ReactNode, type RefObject } from "react";
import { useDialogFocus } from "@/components/useDialogFocus";

/**
 * The card of a dialog on Admin → Plugins: a named modal dialog with the shared keyboard contract
 * (components/useDialogFocus) — focus moves in, Tab stays inside, Escape closes, focus returns to the
 * button that opened it. `titleId` is the id of the heading that names it. While `busy`, Escape does
 * nothing, like the dialog's own disabled Cancel.
 */
export default function PluginDialogPanel({ titleId, onClose, busy = false, initialFocus, className, children }: {
    titleId: string;
    onClose: () => void;
    busy?: boolean;
    initialFocus?: RefObject<HTMLElement | null>;
    className: string;
    children: ReactNode;
}) {
    const ref = useRef<HTMLDivElement>(null);
    useDialogFocus(ref, { onClose: () => { if (!busy) onClose(); }, initialFocus });
    return <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className={className}>{children}</div>;
}
