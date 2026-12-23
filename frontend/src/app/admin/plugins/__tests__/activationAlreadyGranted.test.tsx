import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { translations } from "@/lib/i18n";
import { activationAsksNothing } from "../grantState";

/**
 * THE SAME PERMISSIONS ARE NOT APPROVED TWICE IN A ROW.
 *
 * QA: updating a plugin from another catalog source opens the reinstall dialog, which lists and grants its
 * permissions; pressing "Activate" right after opened the full permissions dialog again with the same 16
 * permissions. When every requested permission is already granted, activation now asks a one-line
 * confirmation instead; anything still to decide (a permission off, a first activation that seeds grants)
 * keeps the full dialog.
 */
describe("activation when every requested permission is already granted", () => {
    const tokens = ["database:own", "network", "users:read"];

    it("asks nothing when every token is kept", () => {
        expect(activationAsksNothing({ grantedPermissions: tokens, activationSeedsGrants: false }, tokens)).toBe(true);
    });

    it("still asks when one permission stays off, on a first activation, or with nothing requested", () => {
        expect(activationAsksNothing({ grantedPermissions: tokens.slice(0, 2), activationSeedsGrants: false }, tokens)).toBe(false);
        expect(activationAsksNothing({ grantedPermissions: [], activationSeedsGrants: true }, tokens)).toBe(false);
        expect(activationAsksNothing({ grantedPermissions: [], activationSeedsGrants: false }, [])).toBe(false);
    });

    it("the page activates through the short confirmation, and the reinstall button names the version", () => {
        const page = fs.readFileSync(path.join(__dirname, "..", "page.tsx"), "utf8");
        expect(page).toMatch(/if \(activationAsksNothing\(plugin, declaredTokens\(plugin\)\)\) \{[\s\S]*?await confirm\([\s\S]*?await confirmActivate\(plugin\);/);
        const tab = fs.readFileSync(path.join(__dirname, "..", "MarketplaceTab.tsx"), "utf8");
        expect(tab).toMatch(/e\.applyMode === "reinstall" \? fill\(t\("plugins\.marketplace\.updateFromSource"\), \{ version: e\.version \}\)/);
        for (const lang of ["es", "en", "pt"] as const) {
            const tr = translations[lang] as Record<string, string>;
            expect(tr["plugins.activate.alreadyGranted"], lang).toMatch(/\{count\}/);
            expect(tr["plugins.activate.alreadyGrantedTitle"], lang).toMatch(/\{name\}/);
            expect(tr["plugins.marketplace.updateFromSource"], lang).toMatch(/\{version\}/);
        }
    });
});
