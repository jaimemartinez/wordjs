"use client";
/**
 * Verso — «Buscar y reemplazar» (Ctrl/⌘+H, or the ⌘K palette).
 *
 * The logic is lib/verso/findReplace.ts (pure, tested): this dialog only lists what it finds — one row
 * per block text, in page order — and replaces all of them or one row, each a single undo step. A row
 * selects its block on the canvas, so the author sees the match in place before replacing it.
 * Non-modal on purpose (no scrim, the canvas stays live): replacing is checked by looking at the page.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import MSym from "@/components/editor/MSym";
import { Checkbox, Input, UnstyledButton } from "@/components/ui";
import { useEditorTr } from "@/lib/verso/useEditorTr";
import type { EditorHandle } from "@/lib/verso/store";
import type { BlockRegistry } from "@/lib/verso/registry";
import { findInDoc, replaceInDoc, type FindHit, type FindOptions } from "@/lib/verso/findReplace";

export interface FindReplaceDialogProps {
    open: boolean;
    onClose: () => void;
    handle: EditorHandle;
    registry: BlockRegistry;
    /** The canvas document: rich text is read through it (and through the parent document without it). */
    frameDocument: Document | null;
}


export default function FindReplaceDialog({ open, onClose, handle, registry, frameDocument }: FindReplaceDialogProps) {
    const { tr, trf } = useEditorTr();
    const [query, setQuery] = useState("");
    const [replacement, setReplacement] = useState("");
    const [opts, setOpts] = useState<FindOptions>({ matchCase: false, wholeWord: false });
    const [version, setVersion] = useState(0);
    const [status, setStatus] = useState("");
    const findRef = useRef<HTMLInputElement | null>(null);

    // Re-run the search whenever the page changes (an edit, an undo, a replacement).
    useEffect(() => {
        if (!open) return;
        return handle.subscribe(() => setVersion((v) => v + 1), (s) => s.doc);
    }, [open, handle]);

    useEffect(() => {
        if (!open) return;
        requestAnimationFrame(() => findRef.current?.select());
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            e.stopPropagation();
            onClose();
        };
        document.addEventListener("keydown", onKey, true);
        return () => document.removeEventListener("keydown", onKey, true);
    }, [open, onClose]);

    const dom = frameDocument ?? (typeof document !== "undefined" ? document : null);
    const hits: FindHit[] = useMemo(
        () => (open ? findInDoc(handle.getDoc(), registry, query, opts, dom) : []),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` re-runs it on every doc change
        [open, handle, registry, query, opts, dom, version],
    );
    const total = hits.reduce((n, h) => n + h.count, 0);

    if (!open) return null;

    const label = (type: string) => tr(registry.get(type)?.label ?? type);
    const replaceAll = () => {
        const n = replaceInDoc(handle, registry, query, replacement, opts, undefined, dom);
        setStatus(n ? trf("{n} reemplazos. Ctrl+Z los deshace todos.", { n }) : tr("Nada que reemplazar."));
    };
    const replaceOne = (hit: FindHit) => {
        const n = replaceInDoc(handle, registry, query, replacement, opts, [hit], dom);
        setStatus(n ? trf("{n} reemplazos. Ctrl+Z los deshace todos.", { n }) : tr("Nada que reemplazar."));
    };
    const toggle = (key: keyof FindOptions) => setOpts((o) => ({ ...o, [key]: !o[key] }));

    return (
        <div
            role="dialog"
            aria-labelledby="verso-find-title"
            data-verso-find-replace=""
            className="verso-panel fixed z-[95] right-4 top-16 w-[min(380px,calc(100vw-2rem))] max-h-[min(560px,calc(100dvh-5rem))] flex flex-col rounded-2xl border border-[var(--ed-outline-variant)] shadow-2xl overflow-hidden bg-[var(--ed-surface-container-lowest)]"
        >
            <div className="shrink-0 h-12 px-4 flex items-center justify-between border-b border-[var(--ed-outline-variant)]">
                <h2 id="verso-find-title" className="flex items-center gap-2 text-[13px] font-semibold text-[var(--ed-on-surface)]">
                    <MSym name="search" size={18} className="text-[var(--ed-primary)]" />
                    {tr("Buscar y reemplazar")}
                </h2>
                <UnstyledButton
                    type="button"
                    onClick={onClose}
                    aria-label={tr("Cerrar")}
                    className="verso-icon-button w-8 h-8 rounded-lg flex items-center justify-center text-[var(--ed-on-surface-variant)] hover:bg-[var(--ed-surface-container-high)]"
                >
                    <MSym name="close" size={18} />
                </UnstyledButton>
            </div>
            <div className="shrink-0 p-4 space-y-2 border-b border-[var(--ed-outline-variant)]">
                <Input
                    ref={findRef}
                    size="sm"
                    value={query}
                    onChange={(e) => { setQuery(e.target.value); setStatus(""); }}
                    placeholder={tr("Buscar en el texto de la página")}
                    aria-label={tr("Buscar")}
                    data-verso-find=""
                />
                <Input
                    size="sm"
                    value={replacement}
                    onChange={(e) => setReplacement(e.target.value)}
                    placeholder={tr("Reemplazar por")}
                    aria-label={tr("Reemplazar por")}
                    data-verso-replace=""
                    onKeyDown={(e) => { if (e.key === "Enter" && total > 0) replaceAll(); }}
                />
                <div className="flex items-center gap-4 text-[12px] text-[var(--ed-on-surface-variant)]">
                    <Checkbox
                        checked={!!opts.matchCase}
                        onChange={() => toggle("matchCase")}
                        label={tr("Mayúsculas y minúsculas")}
                    />
                    <Checkbox
                        checked={!!opts.wholeWord}
                        onChange={() => toggle("wholeWord")}
                        label={tr("Palabra completa")}
                    />
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-[12px] text-[var(--ed-on-surface-variant)]" aria-live="polite" data-verso-find-count="">
                        {query
                            ? `${trf(total === 1 ? "{n} coincidencia" : "{n} coincidencias", { n: total })} · ${trf(
                                  hits.length === 1 ? "{n} texto" : "{n} textos",
                                  { n: hits.length },
                              )}`
                            : ""}
                    </span>
                    <UnstyledButton
                        type="button"
                        disabled={total === 0}
                        onClick={replaceAll}
                        className="h-8 px-3 rounded-lg text-[12px] font-semibold bg-[var(--ed-primary)] text-[var(--ed-on-primary,#fff)] disabled:opacity-40"
                    >
                        {tr("Reemplazar todo")}
                    </UnstyledButton>
                </div>
                {status && <p className="text-[12px] text-[var(--ed-on-surface)]" role="status">{status}</p>}
            </div>
            <ul className="flex-1 min-h-0 overflow-y-auto custom-scrollbar divide-y divide-[var(--ed-outline-variant)]">
                {hits.map((hit) => (
                    <li key={`${hit.nodeId}:${hit.path.join(".")}`} className="flex items-start gap-2 px-4 py-2.5">
                        <UnstyledButton
                            type="button"
                            className="flex-1 min-w-0 text-left"
                            onClick={() => handle.select(hit.nodeId)}
                            title={tr("Seleccionar el bloque")}
                        >
                            <span className="block text-[11px] font-semibold text-[var(--ed-on-surface-variant)]">
                                {label(hit.type)}
                                {hit.count > 1 ? ` · ${hit.count}` : ""}
                            </span>
                            <span className="block text-[12px] text-[var(--ed-on-surface)] break-words">{hit.excerpt}</span>
                        </UnstyledButton>
                        <UnstyledButton
                            type="button"
                            onClick={() => replaceOne(hit)}
                            className="shrink-0 h-7 px-2 rounded-md text-[11px] font-medium border border-[var(--ed-outline-variant)] text-[var(--ed-on-surface)] hover:bg-[var(--ed-surface-container-high)]"
                        >
                            {tr("Reemplazar")}
                        </UnstyledButton>
                    </li>
                ))}
            </ul>
        </div>
    );
}
