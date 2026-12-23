/**
 * Verso — where a block inserted from the library goes when a CONTAINER is selected.
 *
 * A selected container with an empty zone receives the block inside it (QA M1-08: on a phone or tablet,
 * dragging is the one gesture nothing offers). But a container can hold zones it does not show: Columns
 * keeps `col-2` while it is set to two columns, Tabs and MegaMenu keep panels for tabs that do not exist.
 * Picking the first empty key of the node put the block in a zone the canvas never paints, so it vanished
 * from the page while the Structure panel listed it. Only zones the canvas actually renders count, in the
 * order the canvas shows them. Without a canvas to ask (tests, a canvas not mounted yet) the declared
 * order is used, as before.
 */
export function pickInsertZone(
    nodeId: string,
    slots: Record<string, readonly unknown[]>,
    frameDoc: Pick<Document, "querySelectorAll"> | null,
): string | undefined {
    const empty = (k: string) => Array.isArray(slots[k]) && slots[k].length === 0;
    if (frameDoc) {
        const prefix = `${nodeId}:`;
        const shown: string[] = [];
        for (const el of Array.from(frameDoc.querySelectorAll("[data-wjs-slot]"))) {
            const v = (el as Element).getAttribute("data-wjs-slot") || "";
            if (v.startsWith(prefix)) shown.push(v.slice(prefix.length));
        }
        if (shown.length > 0) return shown.find((k) => Object.hasOwn(slots, k) && empty(k));
    }
    return Object.keys(slots).find(empty);
}
