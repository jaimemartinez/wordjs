import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { t, type Language } from "@/lib/i18n";
import { RECORD_RETENTION, retentionLabel, retentionOptions, retentionValue } from "@/components/RecordRetention";

vi.mock("@/lib/api", () => ({ settingsApi: {}, auditApi: {} }));

// QA X4R2-07: «Form submissions» said every site form lands there, while a plugin's form keeps its own inbox.
describe("core Form submissions says what it collects", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../forms/page.tsx"), "utf8");
    it("names the editor's Form block and points plugin forms to their own screen, in es, en and pt", () => {
        expect(src).toContain('"forms.subtitle": "Envíos del bloque «Formulario» del editor"');
        expect(src).toContain("Forms that come from a plugin keep their submissions on that plugin's screen.");
        expect(src).toContain("Los formularios de un plugin guardan sus envíos en la pantalla de ese plugin.");
        expect(src).toContain("Formulários de um plugin guardam os envios na tela desse plugin.");
        expect(src).not.toContain("When a visitor submits a form on the site");
    });
});

describe("how long form submissions and webhook deliveries are kept", () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), "utf8");

    it("each screen has its control, with the backend's setting and default", () => {
        expect(read("../forms/page.tsx")).toContain('<RecordRetention table="forms" />');
        expect(read("../webhooks/page.tsx")).toContain('<RecordRetention table="webhooks" />');
        const core = read("../../../../../backend/src/core/record-retention.ts");
        for (const { key, fallback } of Object.values(RECORD_RETENTION)) expect(core).toContain(`${key}: ${fallback}`);
    });

    it("shows the stored window, the default when unset, and a value set through the API", () => {
        expect(retentionValue("365", 730)).toBe(365);
        expect(retentionValue("0", 730)).toBe(0);
        for (const unset of [undefined, null, false, "", "abc"]) expect(retentionValue(unset, 730)).toBe(730);
        expect(retentionOptions([7, 30, 0], 30)).toEqual([7, 30, 0]);
        expect(retentionOptions([7, 30, 0], 45)).toEqual([7, 30, 45, 0]);
    });

    it("asks before keeping less, and speaks es, en and pt", () => {
        expect(read("../../../components/RecordRetention.tsx")).toMatch(/if \(retentionShortens\(days, next\)\) \{[\s\S]*?if \(!\(await confirm\(/);
        const keys = ["forms.label", "forms.help", "webhooks.label", "webhooks.help", "days", "y1", "y2", "y5", "forever", "confirmTitle", "confirm", "confirmButton", "saved", "failed"];
        for (const lang of ["es", "en", "pt"] as Language[]) {
            for (const k of keys) expect(t(`retention.${k}`, lang), `${lang} ${k}`).not.toBe(`retention.${k}`);
        }
        expect(retentionLabel(30, (k) => t(k, "es"))).toBe("30 días");
        expect(retentionLabel(0, (k) => t(k, "pt"))).toBe("Para sempre");
    });
});
