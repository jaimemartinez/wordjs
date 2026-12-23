/**
 * Verso — mapa puro de atajos del editor (F3). El componente de hotkeys (dentro de
 * VersoEditor.tsx) solo enruta eventos por aquí; la decisión es testeable en node.
 *
 * Contrato (paridad con EditorHotkeys del PuckEditor legacy (retirado), checklist W03 — COMPLETO):
 *   Ctrl/Cmd+S → save          (funciona TAMBIÉN mientras se escribe)
 *   Ctrl/Cmd+K → palette       (ídem — abre desde cualquier foco, incluso el iframe)
 *   Ctrl/Cmd+Z → undo          · Ctrl/Cmd+Shift+Z o Ctrl/Cmd+Y → redo
 *   Delete / Backspace → delete (el «delete» de un teclado Mac ES Backspace) · Ctrl/Cmd+D → duplicate
 *   Escape     → escape (selecciona el contenedor; desde un bloque raíz, deselecciona)
 *   ?          → shortcuts (diálogo de ayuda con esta misma lista)
 *   Ctrl/Cmd+C → copy          · Ctrl/Cmd+V → paste (clipboard de bloques, localStorage
 *                                wjs_block_clipboard — cross-página y cross-editor con el legacy)
 * Todo salvo save/palette se ignora mientras se escribe (input/textarea/select/contenteditable/
 * .ProseMirror) o hay edición inline activa — ese guard lo aplica el llamador con
 * `bypassesTypingGuard`. copy además cede ante una selección de texto real (guard del llamador,
 * como el legacy: no secuestrar un copy de texto). Las flechas de mover son del DnDDriver (M /
 * Ctrl+Shift+Flecha).
 */

export type HotkeyAction =
    | "save"
    | "palette"
    | "undo"
    | "redo"
    | "delete"
    | "duplicate"
    | "copy"
    | "paste"
    | "escape"
    | "shortcuts"
    | "group"
    | "ungroup"
    | "findReplace";

export interface HotkeyEventLike {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
}

/** Acción del atajo, o null si el evento no es un atajo del editor. */
export function hotkeyActionOf(e: HotkeyEventLike): HotkeyAction | null {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === "s") return "save";
    if (mod && key === "k") return "palette";
    if (mod && key === "z" && !e.shiftKey) return "undo";
    if ((mod && key === "z" && e.shiftKey) || (mod && key === "y")) return "redo";
    if ((e.key === "Delete" || e.key === "Backspace") && !mod) return "delete";
    if (e.key === "Escape" && !mod) return "escape";
    if (e.key === "?" && !mod) return "shortcuts";
    if (mod && key === "d") return "duplicate";
    if (mod && key === "c") return "copy";
    if (mod && key === "v") return "paste";
    if (mod && key === "g") return e.shiftKey ? "ungroup" : "group";
    if (mod && key === "h" && !e.shiftKey) return "findReplace";
    return null;
}

/** save y palette actúan incluso con el foco en un campo (mismo orden de guardas que hoy). */
export function bypassesTypingGuard(action: HotkeyAction): boolean {
    return action === "save" || action === "palette";
}

/**
 * Ctrl/⌘+K dentro de un texto en edición inline es el ENLACE, no la paleta: VersoTextSurface abre su
 * popover de enlace con la selección, pero el listener de captura de EditorHotkeys corre antes en la
 * ventana del iframe y abría la paleta (FALLOS 140). Cede solo con la edición inline activa Y el foco
 * en su editable; desde un campo del inspector la paleta sigue abriéndose.
 */
export function yieldsToInlineText(action: HotkeyAction, inlineEditing: boolean, targetInEditable: boolean): boolean {
    return action === "palette" && inlineEditing && targetInEditable;
}

/** El editable de la edición inline (VersoTextSurface). */
export const INLINE_EDITABLE_SELECTOR = '[contenteditable="true"]';

/** Selector de "está escribiendo" — el mismo del EditorHotkeys actual. */
export const TYPING_TARGET_SELECTOR =
    'input, textarea, select, [contenteditable="true"], .ProseMirror';
