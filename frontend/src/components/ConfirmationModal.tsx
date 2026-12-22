"use client";

import { useEffect, useId, useRef, useState } from "react";
import DialogLayer from "./DialogLayer";
import { useDialogFocus } from "./useDialogFocus";
import { getStoredLanguage, t } from "@/lib/i18n";

interface ConfirmationModalProps {
    isOpen: boolean;
    onClose: () => void;
    /** Called with the text box's value when the dialog has one (a prompt). */
    onConfirm: (value?: string) => void;
    title: string;
    message: string;
    confirmText?: string;
    cancelText?: string;
    isDanger?: boolean;
    /** A text box under the message: the dialog is then a prompt, and Enter confirms. */
    input?: { defaultValue: string; placeholder?: string; inputType?: "text" | "email" | "url" | "number" };
    /** An informative notice (alert): one button, nothing to cancel. */
    hideCancel?: boolean;
}

export default function ConfirmationModal({
    isOpen,
    onClose,
    onConfirm,
    title,
    message,
    confirmText,
    cancelText,
    isDanger = false,
    input,
    hideCancel = false,
}: ConfirmationModalProps) {
    const titleId = useId();
    const cancelRef = useRef<HTMLButtonElement>(null);
    const confirmRef = useRef<HTMLButtonElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const [value, setValue] = useState(input?.defaultValue ?? "");
    // A new prompt starts from its own default (the dialog stays mounted between requests).
    const [shownFor, setShownFor] = useState(input);
    if (shownFor !== input) { setShownFor(input); setValue(input?.defaultValue ?? ""); }

    // Escape closes, focus starts on Cancel (the non-destructive default) or in a prompt's text box,
    // Tab stays inside, and closing hands focus back to whatever opened it (it used to land on <body>).
    useDialogFocus(panelRef, { open: isOpen, onClose, initialFocus: input ? inputRef : hideCancel ? confirmRef : cancelRef });

    const confirmNow = () => {
        onConfirm(input ? value : undefined);
        onClose();
    };

    // Lock body scroll while open; restore the prior value on close/unmount.
    useEffect(() => {
        if (!isOpen) return;
        const prev = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        return () => { document.body.style.overflow = prev; };
    }, [isOpen]);

    if (!isOpen) return null;

    // Default labels in the stored admin language: this dialog also renders outside any I18nProvider
    // (useModal()'s, mounted in app/_root/RootDocument.tsx), so it reads what I18nProvider reads ('wordjs-lang').
    const lang = getStoredLanguage();

    // dialogOver: a confirmation opens over whatever asked for it — a page dialog, the media lightbox, a
    // plugin's own overlay (6010-6090) — and used to sit at z-50, UNDER all of them and under the admin
    // shell (components/DialogLayer.tsx).
    return (
        <DialogLayer
            layer="dialogOver"
            // Host UI: a plugin admin stylesheet is scoped to stop short of it (backend core/plugin-admin-css).
            data-wjs-host-ui=""
            className="flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onClick={onClose}
        >
            <div
                className="bg-white rounded-xl shadow-2xl max-w-md w-full overflow-hidden animate-in fade-in zoom-in duration-200"
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                onClick={(e) => e.stopPropagation()}
            >
                <div className="p-6">
                    <div className="flex items-center gap-3 mb-4">
                        <div className={`w-10 h-10 shrink-0 rounded-full flex items-center justify-center ${isDanger ? "bg-red-100 text-red-600" : "bg-blue-100 text-blue-600"}`}>
                            <i className={`fa-solid ${isDanger ? "fa-triangle-exclamation" : "fa-circle-info"} text-lg`}></i>
                        </div>
                        <h3 id={titleId} className="text-xl font-bold text-gray-900">{title}</h3>
                    </div>
                    {/* pre-line: callers pass multi-paragraph disclosures (\n\n) — collapsing them into one
                        run-on paragraph buries safety-critical lines (e.g. the port-25 "CAREFUL" warning). */}
                    <p className={`text-gray-600 ${input ? "mb-3" : "mb-6"} leading-relaxed whitespace-pre-line break-words`}>
                        {message}
                    </p>
                    {input && (
                        <input
                            ref={inputRef}
                            type={input.inputType ?? "text"}
                            value={value}
                            placeholder={input.placeholder}
                            aria-labelledby={titleId}
                            onChange={(e) => setValue(e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); confirmNow(); } }}
                            className="w-full mb-6 px-3 py-2.5 rounded-lg border border-gray-300 text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                            data-testid="dialog-prompt-input"
                        />
                    )}
                    <div className="flex justify-end gap-3">
                        {!hideCancel && (
                            <button
                                ref={cancelRef}
                                onClick={onClose}
                                className="px-5 py-2.5 rounded-lg border border-gray-300 text-gray-700 font-medium hover:bg-gray-50 transition-colors"
                            >
                                {cancelText ?? t("dialog.cancel", lang)}
                            </button>
                        )}
                        <button
                            ref={confirmRef}
                            onClick={confirmNow}
                            className={`px-5 py-2.5 rounded-lg text-white font-medium shadow-sm transition-colors ${isDanger
                                    ? "bg-red-600 hover:bg-red-700"
                                    : "bg-blue-600 hover:bg-blue-700"
                                }`}
                        >
                            {confirmText ?? t("dialog.confirm", lang)}
                        </button>
                    </div>
                </div>
            </div>
        </DialogLayer>
    );
}
