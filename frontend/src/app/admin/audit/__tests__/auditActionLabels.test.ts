import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { AUDIT_ACTION_LABELS } from "../auditActionLabels";
import { auditActionKey, auditTone, KNOWN_AUDIT_ACTIONS } from "../auditLogic";

// QA M2-43: only eight actions had a name, so the Action column mixed labels with raw identifiers.
const core = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", "..", "..", "backend", "src", "core", "audit.ts"), "utf8");
const block = core.slice(core.indexOf("const AUDIT_ACTIONS = Object.freeze({"), core.indexOf("});", core.indexOf("const AUDIT_ACTIONS = Object.freeze({")));
const backendActions = [...new Set([...block.matchAll(/^\s+[A-Z_0-9]+: '([a-z_.]+)'/gm)].map((m) => m[1]))].sort();

describe("audit action names", () => {
    it("every action the backend writes has a name in es, en and pt", () => {
        expect(backendActions.length, "positive control").toBeGreaterThan(100);
        for (const lang of ["es", "en", "pt"] as const) {
            const labels = AUDIT_ACTION_LABELS[lang];
            const missing = backendActions.filter((a) => !labels[a]?.trim());
            expect(missing, `${lang} has no name for`).toEqual([]);
            expect(Object.keys(labels).sort()).toEqual(Object.keys(AUDIT_ACTION_LABELS.en).sort());
        }
        expect([...KNOWN_AUDIT_ACTIONS].sort()).toEqual(Object.keys(AUDIT_ACTION_LABELS.en).sort());
    });

    it("a known action gets its key; an unknown one still shows as raw text", () => {
        expect(auditActionKey("plugin.discard_previous_data")).toBe("audit.action.plugin.discard_previous_data");
        expect(auditActionKey("someplugin.custom")).toBeNull();
        expect(auditActionKey("constructor")).toBeNull();
    });

    it("tones come from a closed list", () => {
        expect(auditTone("user.delete")).toBe("danger");
        expect(auditTone("auth.login.failure")).toBe("danger");
        expect(auditTone("auth.token.revoke")).toBe("warn");
        expect(auditTone("media.upload")).toBe("info");
        expect(auditTone("someplugin.delete")).toBe("neutral");
        expect(auditTone("__proto__")).toBe("neutral");
    });
});
