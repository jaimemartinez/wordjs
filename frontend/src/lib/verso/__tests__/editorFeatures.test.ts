/**
 * Group / ungroup, block lock and find & replace — the three editor features that ride on plain
 * transactions (one undo step each).
 */
import { describe, expect, it } from "vitest";
import { createEditor } from "../store";
import { createBlockRegistry, makeSlotResolver, type BlockDefinition } from "../registry";
import type { VersoData } from "../types";
import { item } from "./helpers";
import {
    actionBarModel,
    groupSelected,
    moveSelected,
    removeSelected,
    toggleLockSelected,
    ungroupSelected,
} from "@/components/verso/overlay/actionBarCommands";
import { keyboardMoveTarget } from "@/components/verso/dnd/driverCore";
import { findInDoc, replaceInDoc, searchRegExp } from "../findReplace";

const render = () => null;
const defs: BlockDefinition[] = [
    { type: "Heading", fields: { title: { type: "text" }, color: { type: "text" }, size: { type: "text" } }, defaultProps: { title: "" }, inline: { prop: "title", schema: "plain" }, render },
    { type: "Section", fields: { children: { type: "slot" }, maxWidth: { type: "text" } }, defaultProps: { maxWidth: "1200px" }, render },
    { type: "Columns", fields: { "col-0": { type: "slot" }, "col-1": { type: "slot" } }, defaultProps: {}, render },
    {
        type: "Pricing",
        fields: {
            plans: { type: "array", arrayFields: { name: { type: "text" }, features: { type: "textarea" }, href: { type: "text" } } },
            accent: { type: "text" },
        },
        defaultProps: {},
        render,
    },
] as unknown as BlockDefinition[];

function setup(content: VersoData["content"]) {
    const registry = createBlockRegistry();
    registry.register(defs);
    const handle = createEditor({ initialData: { content, root: { props: {} } }, isSlot: makeSlotResolver(registry) });
    return { registry, handle };
}

describe("group / ungroup", () => {
    it("wraps a block in a new Section in its place, and one undo restores the page", () => {
        const { registry, handle } = setup([item("Heading", "a", { title: "A" }), item("Heading", "b", { title: "B" })]);
        const before = handle.getData();
        expect(groupSelected(handle, registry, "b", "g1")).toBe(true);
        const doc = handle.getDoc();
        expect(doc.rootChildren).toEqual(["a", "g1"]);
        expect(doc.nodes.g1.type).toBe("Section");
        expect(doc.nodes.g1.slots.children).toEqual(["b"]);
        expect(doc.nodes.g1.props.maxWidth).toBe("1200px");
        expect(handle.getState().selection.nodeId).toBe("g1");
        handle.undo();
        expect(handle.getData()).toEqual(before);
    });

    it("ungroups a single-zone container: its blocks take its place, in order", () => {
        const { handle } = setup([
            item("Heading", "a"),
            { type: "Section", props: { id: "s", children: [item("Heading", "x"), item("Heading", "y")] } },
            item("Heading", "z"),
        ]);
        expect(ungroupSelected(handle, "s")).toBe(true);
        expect(handle.getDoc().rootChildren).toEqual(["a", "x", "y", "z"]);
        expect(handle.getDoc().nodes.s).toBeUndefined();
        expect(handle.getState().selection.nodeId).toBe("x");
        handle.undo();
        expect(handle.getDoc().rootChildren).toEqual(["a", "s", "z"]);
    });

    it("does not ungroup a multi-zone container, an empty one, or a leaf", () => {
        const { registry, handle } = setup([
            { type: "Columns", props: { id: "c", "col-0": [item("Heading", "x")], "col-1": [] } },
            { type: "Section", props: { id: "e", children: [] } },
            item("Heading", "h"),
        ]);
        const m = (id: string) => actionBarModel(handle.getDoc(), registry, id)!;
        expect(m("c").canUngroup).toBe(false);
        expect(m("e").canUngroup).toBe(false);
        expect(m("h").canUngroup).toBe(false);
        expect(ungroupSelected(handle, "c")).toBe(false);
    });
});

describe("block lock", () => {
    it("a locked block cannot move (bar, keyboard) nor be removed, and unlocks again", () => {
        const { registry, handle } = setup([item("Heading", "a"), item("Heading", "b"), item("Heading", "c")]);
        expect(toggleLockSelected(handle, "b")).toBe(true);
        expect(handle.getDoc().nodes.b.props.lock).toEqual({ move: true, remove: true });
        const model = actionBarModel(handle.getDoc(), registry, "b")!;
        expect(model).toMatchObject({ locked: true, canMoveUp: false, canMoveDown: false, canRemove: false, canGroup: false });
        expect(moveSelected(handle, "b", -1)).toBe(false);
        expect(keyboardMoveTarget(handle.getDoc(), registry, "b", "up")).toBeNull();
        expect(removeSelected(handle, "b")).toBe(false);
        expect(groupSelected(handle, registry, "b")).toBe(false);
        expect(handle.getDoc().rootChildren).toEqual(["a", "b", "c"]);
        expect(toggleLockSelected(handle, "b")).toBe(true);
        expect("lock" in handle.getDoc().nodes.b.props).toBe(false);
        expect(removeSelected(handle, "b")).toBe(true);
    });

    it("a container holding a locked block cannot be removed either", () => {
        const { registry, handle } = setup([{ type: "Section", props: { id: "s", children: [item("Heading", "x", { lock: { move: true, remove: true } })] } }]);
        expect(actionBarModel(handle.getDoc(), registry, "s")!.canRemove).toBe(false);
        expect(removeSelected(handle, "s")).toBe(false);
    });

    it("hostile lock values never half-lock a block", () => {
        const { registry, handle } = setup([item("Heading", "a", { lock: "yes" }), item("Heading", "b", { lock: { move: 1 } })]);
        expect(actionBarModel(handle.getDoc(), registry, "a")!.locked).toBe(false);
        expect(actionBarModel(handle.getDoc(), registry, "b")!.locked).toBe(false);
    });
});

describe("find & replace", () => {
    const page = () =>
        setup([
            item("Heading", "h1", { title: "Get started today", color: "#16a34a", size: "16" }),
            { type: "Section", props: { id: "s", maxWidth: "1200px", children: [item("Heading", "h2", { title: "Start here — get STARTED" })] } },
            item("Pricing", "p", { accent: "started", plans: [{ name: "Starter", features: "Get started fast", href: "/started" }] }),
        ]);

    it("finds words in block text — never in settings (colours, sizes, links)", () => {
        const { registry, handle } = page();
        const hits = findInDoc(handle.getDoc(), registry, "started", {}, null);
        expect(hits.map((h) => [h.nodeId, h.path.join(".")])).toEqual([
            ["h1", "title"],
            ["h2", "title"],
            ["p", "plans.0.features"],
        ]);
        expect(findInDoc(handle.getDoc(), registry, "16", {}, null)).toEqual([]);
        expect(findInDoc(handle.getDoc(), registry, "1200", {}, null)).toEqual([]);
    });

    it("match case and whole word narrow the search", () => {
        const { registry, handle } = page();
        expect(findInDoc(handle.getDoc(), registry, "STARTED", { matchCase: true }, null).map((h) => h.nodeId)).toEqual(["h2"]);
        expect(findInDoc(handle.getDoc(), registry, "start", { wholeWord: true }, null).map((h) => h.nodeId)).toEqual(["h2"]);
    });

    it("replace all is one transaction: one undo puts every block back", () => {
        const { registry, handle } = page();
        const before = handle.getData();
        expect(replaceInDoc(handle, registry, "started", "going", {}, undefined, null)).toBe(3);
        const doc = handle.getDoc();
        expect(doc.nodes.h1.props.title).toBe("Get going today");
        expect(doc.nodes.h2.props.title).toBe("Start here — get going");
        expect((doc.nodes.p.props.plans as { features: string; href: string }[])[0]).toMatchObject({ features: "Get going fast", href: "/started" });
        expect(doc.nodes.p.props.accent).toBe("started");
        handle.undo();
        expect(handle.getData()).toEqual(before);
    });

    it("replace only the chosen hits; the replacement is literal (no $& expansion)", () => {
        const { registry, handle } = page();
        const hits = findInDoc(handle.getDoc(), registry, "started", {}, null);
        expect(replaceInDoc(handle, registry, "started", "$&!", {}, [hits[1]], null)).toBe(1);
        expect(handle.getDoc().nodes.h2.props.title).toBe("Start here — get $&!");
        expect(handle.getDoc().nodes.h1.props.title).toBe("Get started today");
    });

    it("an empty query or no match changes nothing and adds no undo step", () => {
        const { registry, handle } = page();
        expect(replaceInDoc(handle, registry, "", "x", {}, undefined, null)).toBe(0);
        expect(replaceInDoc(handle, registry, "zzz", "x", {}, undefined, null)).toBe(0);
        expect(handle.canUndo()).toBe(false);
    });

    it("searchRegExp escapes the query", () => {
        expect(searchRegExp("a.b")!.test("axb")).toBe(false);
        expect(searchRegExp("a.b")!.test("a.b")).toBe(true);
    });

});
