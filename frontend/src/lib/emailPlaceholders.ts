/**
 * The {placeholders} a template's subject or body uses that the email does not offer (QA M2-36): a typo
 * such as {nmae} was sent to people as literal text, with nothing on the screen saying so.
 */
export function unknownPlaceholders(texts: string[], known: string[]): string[] {
    const allowed = new Set(known);
    const found = new Set<string>();
    for (const text of texts) {
        for (const m of String(text || "").matchAll(/\{([A-Za-z][A-Za-z0-9_.]{0,63})\}/g)) {
            if (!allowed.has(m[1])) found.add(m[1]);
        }
    }
    return [...found].sort();
}
