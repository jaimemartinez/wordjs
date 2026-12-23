import fs from "node:fs";
import path from "node:path";
import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { secretLines } from "@/components/SecretRevealModal";
import { translations } from "@/lib/i18n";

describe("account texts and backup codes (QA X2R-05/06/07)", () => {
    it("backup codes break only between codes", () => {
        const html = renderToStaticMarkup(<code>{secretLines("AB3CD-EF4GH JK5LM-NP6QR")}</code>);
        expect(html).toContain('<span class="whitespace-nowrap">AB3CD-EF4GH</span>');
        expect(html).toContain('<span class="whitespace-nowrap">JK5LM-NP6QR</span>');
        const token = "x".repeat(40);
        expect(renderToStaticMarkup(<code>{secretLines(token)}</code>)).toBe(`<code>${token}</code>`);
    });

    it("the login screen says the account was deleted", () => {
        const account = fs.readFileSync(path.resolve(__dirname, "../../app/admin/account/page.tsx"), "utf8");
        expect(account).toContain('router.replace("/login?deleted=1")');
        const login = fs.readFileSync(path.resolve(__dirname, "../../app/login/page.tsx"), "utf8");
        expect(login).toContain("t('login.accountDeleted')");
        for (const l of ["es", "en", "pt"] as const) expect(translations[l]["login.accountDeleted"], l).toBeTruthy();
    });

    it("the link expires «en 24 horas», not «a las 24 horas»", () => {
        expect(translations.es["register.verifyExpiry"]).toBe("El enlace caduca en 24 horas.");
    });
});
