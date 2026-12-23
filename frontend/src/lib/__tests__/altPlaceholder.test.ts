import { describe, it, expect } from "vitest";
import { translations } from "../i18n";

// QA M1-40: on a phone the alt-text placeholder was cut mid-sentence. It is now a short example; the
// explanation lives in the help line under the field, which wraps.
describe("media alt-text placeholder", () => {
    it("fits a phone-width field in every language", () => {
        for (const lang of ["es", "en", "pt"] as const) {
            const text = (translations as any)[lang]["media.field.altPlaceholder"] as string;
            expect(text, lang).toBeTruthy();
            expect(text.length, `${lang}: "${text}"`).toBeLessThanOrEqual(36);
            expect((translations as any)[lang]["media.field.altHelp"], lang).toBeTruthy();
        }
    });
});
