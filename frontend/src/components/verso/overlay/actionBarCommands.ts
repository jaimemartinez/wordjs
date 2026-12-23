/**
 * Verso — lógica PURA del ActionBar (sin React, sin DOM): qué acciones están
 * disponibles para el bloque seleccionado y qué comandos emiten. La UI
 * (ActionBar.tsx) solo pinta y delega aquí — invariante del diseño Verso: la
 * capa de chrome JAMÁS muta el documento, solo emite comandos vía transact.
 *
 * Semántica de moveNode (commands.ts): el índice de destino es POST-remoción
 * (extraer primero, insertar después). Dentro del mismo slot: subir = index-1,
 * bajar = index+1; fuera de rango = no-op aquí (el botón va deshabilitado por
 * el modelo, y ni siquiera se abre transacción).
 */
import { ROOT_ID, type VersoDoc, type VersoNode } from "@/lib/verso/types";
import type { EditorHandle } from "@/lib/verso/store";
import type { BlockRegistry } from "@/lib/verso/registry";
import type { VersoItem } from "@/lib/verso/types";
import { isMoveLocked, lockOf, lockPatch, subtreeHasRemoveLock } from "@/lib/verso/blockLock";

export interface ActionBarModel {
    nodeId: string;
    type: string;
    /** Etiqueta legible (label del registry o el type). */
    label: string;
    canMoveUp: boolean;
    canMoveDown: boolean;
    /** true si el registry declara edición inline para este type. */
    canEditInline: boolean;
    /** Contenedor del bloque, o null si vive en la raíz (no hay "padre" que seleccionar). */
    parentId: string | null;
    /** The block is locked (lock prop): no move, no delete until unlocked. */
    locked: boolean;
    /** False when the block, or a block inside it, is locked against removal. */
    canRemove: boolean;
    /** «Agrupar en sección» — a Section is registered and the block may move. */
    canGroup: boolean;
    /** «Desagrupar» — a single-zone container with blocks inside, itself removable. */
    canUngroup: boolean;
}

/** The block type «Agrupar» wraps a selection in, and the zone the selection goes into. */
export const GROUP_BLOCK_TYPE = "Section";
export const GROUP_BLOCK_SLOT = "children";

/** Hermanos del nodo en su slot actual (rootChildren para los de primer nivel). */
export function siblingIdsOf(doc: VersoDoc, node: VersoNode): string[] {
    if (node.parentId === ROOT_ID) return doc.rootChildren;
    return doc.nodes[node.parentId]?.slots[node.slotKey] ?? [];
}

/** Modelo del ActionBar para un nodo, o null si el nodo no existe. */
export function actionBarModel(
    doc: VersoDoc,
    registry: BlockRegistry,
    nodeId: string,
): ActionBarModel | null {
    const node = doc.nodes[nodeId];
    if (!node) return null;
    const siblings = siblingIdsOf(doc, node);
    const index = siblings.indexOf(nodeId);
    const def = registry.get(node.type);
    const lock = lockOf(node);
    const moveLocked = lock.move;
    return {
        nodeId,
        type: node.type,
        label: def?.label ?? node.type,
        canMoveUp: !moveLocked && index > 0,
        canMoveDown: !moveLocked && index !== -1 && index < siblings.length - 1,
        canEditInline: !!def?.inline,
        parentId: node.parentId === ROOT_ID ? null : node.parentId,
        locked: lock.move || lock.remove,
        canRemove: !subtreeHasRemoveLock(doc, nodeId),
        canGroup: !moveLocked && !!registry.get(GROUP_BLOCK_TYPE),
        canUngroup: canUngroupNode(doc, nodeId),
    };
}

/**
 * Sube la selección un nivel: al contenedor del bloque o, desde un bloque de la raíz, a nada
 * (el inspector cae a los ajustes de página). false si el nodo no existe.
 */
export function selectParent(handle: EditorHandle, nodeId: string): boolean {
    const node = handle.getDoc().nodes[nodeId];
    if (!node) return false;
    handle.select(node.parentId === ROOT_ID ? null : node.parentId);
    return true;
}

/**
 * Mueve el bloque un puesto dentro de su slot (dir: -1 subir, +1 bajar).
 * Clamp: fuera de rango → false sin abrir transacción.
 */
export function moveSelected(handle: EditorHandle, nodeId: string, dir: -1 | 1): boolean {
    const doc = handle.getDoc();
    const node = doc.nodes[nodeId];
    if (!node) return false;
    const siblings = siblingIdsOf(doc, node);
    const index = siblings.indexOf(nodeId);
    if (index === -1) return false;
    const toIndex = index + dir;
    if (toIndex < 0 || toIndex > siblings.length - 1) return false;
    if (isMoveLocked(doc, nodeId)) return false;
    return handle.transact((tx) => tx.moveNode(nodeId, node.parentId, node.slotKey, toIndex), {
        label: dir === -1 ? "Subir bloque" : "Bajar bloque",
    });
}

/** Duplica el subárbol del bloque (se inserta justo después del original). */
export function duplicateSelected(handle: EditorHandle, nodeId: string): boolean {
    if (!handle.getDoc().nodes[nodeId]) return false;
    return handle.transact((tx) => tx.duplicateSubtree(nodeId), { label: "Duplicar bloque" });
}

/** Elimina el bloque (la selección colgante la limpia el propio store). */
export function removeSelected(handle: EditorHandle, nodeId: string): boolean {
    const doc = handle.getDoc();
    if (!doc.nodes[nodeId]) return false;
    // A locked block (or a container holding one) is not deleted — not by the bar, not by Supr.
    if (subtreeHasRemoveLock(doc, nodeId)) return false;
    return handle.transact((tx) => tx.removeNode(nodeId), { label: "Eliminar bloque" });
}

/**
 * Abre la edición inline si el registry la declara para el type del nodo
 * (BlockDefinition.inline). false = sin declaración o nodo inexistente.
 */
export function editSelectedInline(
    handle: EditorHandle,
    registry: BlockRegistry,
    nodeId: string,
): boolean {
    const node = handle.getDoc().nodes[nodeId];
    if (!node) return false;
    if (!registry.get(node.type)?.inline) return false;
    handle.setInlineEditing(nodeId);
    return true;
}

/** Locks the block against move and delete, or unlocks it (one undo step either way). */
export function toggleLockSelected(handle: EditorHandle, nodeId: string): boolean {
    const node = handle.getDoc().nodes[nodeId];
    if (!node) return false;
    const lock = lockOf(node);
    const locked = lock.move || lock.remove;
    return handle.transact((tx) => tx.setProps(nodeId, lockPatch(!locked)), {
        label: locked ? "Desbloquear bloque" : "Bloquear bloque",
    });
}

/**
 * «Agrupar en sección»: a new Section takes the block's place and the block moves inside it — one
 * transaction, so one undo puts everything back. The block keeps its id (selection, comments and
 * interactions that point at it stay valid); the new Section is selected so it can be styled next.
 */
export function groupSelected(
    handle: EditorHandle,
    registry: BlockRegistry,
    nodeId: string,
    newId: string = crypto.randomUUID(),
): boolean {
    const doc = handle.getDoc();
    const node = doc.nodes[nodeId];
    const def = registry.get(GROUP_BLOCK_TYPE);
    if (!node || !def || isMoveLocked(doc, nodeId)) return false;
    const index = siblingIdsOf(doc, node).indexOf(nodeId);
    if (index === -1) return false;
    const defaults = JSON.parse(JSON.stringify(def.defaultProps ?? {})) as Record<string, unknown>;
    const item: VersoItem = { type: GROUP_BLOCK_TYPE, props: { ...defaults, id: newId, [GROUP_BLOCK_SLOT]: [] } };
    const ok = handle.transact(
        (tx) => {
            tx.insertNode(item, node.parentId, node.slotKey, index);
            tx.moveNode(nodeId, newId, GROUP_BLOCK_SLOT, 0);
        },
        { label: "Agrupar en sección" },
    );
    if (ok) handle.select(newId);
    return ok;
}

/** A container with exactly one zone (Section, Flex Row, Grid…) that holds blocks and may be removed. */
export function canUngroupNode(doc: VersoDoc, nodeId: string): boolean {
    const node = doc.nodes[nodeId];
    if (!node) return false;
    const zones = Object.keys(node.slots || {});
    if (zones.length !== 1) return false;
    if ((node.slots[zones[0]] || []).length === 0) return false;
    if (lockOf(node).remove || isMoveLocked(doc, nodeId)) return false;
    return true;
}

/**
 * «Desagrupar»: the container's blocks take its place, in order, and the container goes — one
 * transaction. The container's own styling goes with it (that is what ungrouping means); its
 * blocks keep theirs and their ids. The first block is selected.
 */
export function ungroupSelected(handle: EditorHandle, nodeId: string): boolean {
    const doc = handle.getDoc();
    if (!canUngroupNode(doc, nodeId)) return false;
    const node = doc.nodes[nodeId];
    const zone = Object.keys(node.slots)[0];
    const children = [...node.slots[zone]];
    const index = siblingIdsOf(doc, node).indexOf(nodeId);
    if (index === -1) return false;
    const ok = handle.transact(
        (tx) => {
            children.forEach((childId, i) => tx.moveNode(childId, node.parentId, node.slotKey, index + 1 + i));
            tx.removeNode(nodeId);
        },
        { label: "Desagrupar" },
    );
    if (ok) handle.select(children[0] ?? null);
    return ok;
}
