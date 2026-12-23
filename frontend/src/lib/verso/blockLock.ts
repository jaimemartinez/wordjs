/**
 * Verso — block lock (the `lock` prop, the same shape Gutenberg stores: `{ move, remove }`).
 *
 * A locked block keeps its place on the page while others edit around it: a header band, a legal
 * notice, a form a team must not lose. The lock is an EDITOR rule, not a security control — anyone
 * who can edit the page can unlock it again from the same toolbar — so it is enforced where the
 * editor offers a move or a delete (action bar, keyboard, drag, palette), never inside the command
 * layer, whose inverses (undo of an insert is a remove) must stay exact.
 *
 * The public renderer ignores the prop: a block renders the same locked or not.
 */
import type { VersoDoc, VersoNode } from "./types";

export interface BlockLockState {
    move: boolean;
    remove: boolean;
}

/** The lock of a node; anything that is not `true` reads as unlocked (hostile data never locks a node half-way). */
export function lockOf(node: Pick<VersoNode, "props"> | undefined): BlockLockState {
    const raw = node?.props && typeof node.props === "object" ? (node.props as Record<string, unknown>).lock : undefined;
    const lock = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    return { move: lock.move === true, remove: lock.remove === true };
}

export function isMoveLocked(doc: VersoDoc, nodeId: string): boolean {
    return lockOf(doc.nodes[nodeId]).move;
}

export function isRemoveLocked(doc: VersoDoc, nodeId: string): boolean {
    return lockOf(doc.nodes[nodeId]).remove;
}

/** True when the node, or any block inside it, cannot be removed — removing the container would remove it too. */
export function subtreeHasRemoveLock(doc: VersoDoc, nodeId: string): boolean {
    const stack = [nodeId];
    const seen = new Set<string>();
    while (stack.length) {
        const id = stack.pop() as string;
        if (seen.has(id)) continue;
        seen.add(id);
        const node = doc.nodes[id];
        if (!node) continue;
        if (lockOf(node).remove) return true;
        for (const children of Object.values(node.slots || {})) stack.push(...children);
    }
    return false;
}

/** The patch that locks (both move and remove) or unlocks a block; unlocking removes the prop. */
export function lockPatch(locked: boolean): Record<string, unknown> {
    return { lock: locked ? { move: true, remove: true } : undefined };
}
