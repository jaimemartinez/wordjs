import { describe, expect, it } from "vitest";
import { pickInsertZone } from "../insertZone";

/** A canvas stand-in: the slot wrappers the canvas paints, as `data-wjs-slot="<nodeId>:<slotKey>"`. */
function canvas(...painted: string[]) {
    return {
        querySelectorAll: () => painted.map((v) => ({ getAttribute: () => v })),
    } as unknown as Pick<Document, "querySelectorAll">;
}

describe("pickInsertZone", () => {
    it("never picks a zone the canvas does not paint (two-column Columns keeps col-2)", () => {
        const slots = { "col-2": [], "col-0": [], "col-1": [] };
        expect(pickInsertZone("c1", slots, canvas("c1:col-0", "c1:col-1"))).toBe("col-0");
    });

    it("follows the order the canvas shows, skipping filled zones", () => {
        const slots = { "col-0": ["a"], "col-1": [], "col-2": [] };
        expect(pickInsertZone("c1", slots, canvas("c1:col-0", "c1:col-1"))).toBe("col-1");
    });

    it("with every painted zone filled there is no zone (the block goes after the container)", () => {
        const slots = { "col-0": ["a"], "col-1": ["b"], "col-2": [] };
        expect(pickInsertZone("c1", slots, canvas("c1:col-0", "c1:col-1"))).toBeUndefined();
    });

    it("ignores the zones of other nodes", () => {
        const slots = { content: [] };
        expect(pickInsertZone("s1", slots, canvas("other:content", "s1:content"))).toBe("content");
    });

    it("without a canvas, or a canvas that shows none of the node's zones, uses the declared order", () => {
        const slots = { content: ["x"], aside: [] };
        expect(pickInsertZone("s1", slots, null)).toBe("aside");
        expect(pickInsertZone("s1", slots, canvas("other:content"))).toBe("aside");
    });
});
