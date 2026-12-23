import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEach } from "@/lib/bulkRun";

// QA X2R-04: a bulk role change from an alias showed «No se pudo cambiar el rol de 1 cuenta(s): Accounts, roles…».
describe("Users bulk actions explain failures in the panel's language", () => {
    it("runEach keeps the thrown error so the screen can translate it", async () => {
        const err = Object.assign(new Error("Accounts ... main address."), { code: "rest_account_bound_session" });
        const r = await runEach([1], async () => { throw err; });
        expect(r.failed[0].error).toBe(err);
        expect(r.failed[0].reason).toBe("Accounts ... main address.");
    });

    it("the role bar and the delete dialog translate the reason", () => {
        for (const f of ["../page.tsx", "../DeleteUserDialog.tsx"]) {
            const src = fs.readFileSync(path.resolve(__dirname, f), "utf8");
            expect(src, f).toMatch(/accountBoundSessionAddress\(f\.error\) !== null\) return userSaveErrorText\(f\.error, t\)/);
            expect(src, f).toMatch(/apiErrorText\(t, f\.error\)/);
            expect(src, f).not.toMatch(/\$\{result\.failed\[0\]\.reason\}/);
        }
    });
});
