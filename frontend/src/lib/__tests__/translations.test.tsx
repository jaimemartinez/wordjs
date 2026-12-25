/**
 * Languages and translations in the panel: the actions behind the editor's control (what goes on the wire
 * and what is refused before anything is written), the control's states, the content table's label and the
 * `lang` a translation carries on the public page.
 *
 * A small in-memory API answers `fetch`, so the assertions are about requests, not about intentions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
    TranslationError, advanceBaseModified, buildTranslationPayload, changeLanguage, createTranslation, languageName,
    languagesInUse, linkDraft, linkExisting, normalizeLanguage, repeatedLanguages, rowLanguage, searchLinkable,
    type TranslationInfo,
} from "@/lib/translations";
import { entryLanguageAttributes, sameLanguage } from "@/lib/documentLanguage";
import { translations as catalog } from "@/lib/i18n";
import { I18nProvider } from "@/contexts/I18nContext";
import { ModalProvider } from "@/contexts/ModalContext";
import TranslationsField, {
    TRANSLATIONS_FIELD_KEY, TranslationsPanel, TranslationsRecordProvider, translationErrorText, withTranslationsField,
} from "@/components/verso/fields/TranslationsField";
import { RowLanguageLabel } from "@/components/ContentTable";
import PostContent from "@/components/public/PostContent";
import type { Post } from "@/lib/api";

interface Entry {
    id: number; title: string; slug: string; type: string; status: string; language: string | null; group: string | null;
    canEdit: boolean; modified: string; meta?: Record<string, unknown>; content?: string; password?: string;
}
let entries: Entry[];
let writes: Array<{ method: string; path: string; body: any }>;
let failLink: boolean;

const entry = (id: number, over: Partial<Entry> = {}): Entry => ({
    id, title: `Entry ${id}`, slug: `entry-${id}`, type: "post", status: "publish", language: null, group: null,
    canEdit: true, modified: "2026-12-25 10:00:00", ...over,
});
const byId = (id: number) => entries.find((e) => e.id === id)!;
const infoOf = (e: Entry): TranslationInfo => ({
    language: e.language, group: e.group, canEdit: e.canEdit,
    translations: entries
        .filter((o) => o.id !== e.id && e.group && o.group === e.group && o.language)
        .map((o) => ({ id: o.id, language: o.language!, slug: o.slug, type: o.type, status: o.status, title: o.title })),
});

beforeEach(() => {
    entries = [];
    writes = [];
    failLink = false;
    vi.stubGlobal("fetch", async (url: unknown, init: { method?: string; body?: string } = {}) => {
        const method = String(init.method || "GET");
        const path = String(url).replace(/^.*\/api\/v1/, "");
        const body = init.body ? JSON.parse(init.body) : undefined;
        const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
        if (method !== "GET") writes.push({ method, path, body });
        const one = /^\/posts\/(\d+)(\/\w+)?$/.exec(path);
        if (one) {
            const e = byId(Number(one[1]));
            if (one[2] === "/translations" && method === "GET") return json(infoOf(e));
            if (one[2] === "/translations" && method === "POST") {
                if (failLink) return json({ code: "rest_link_failed", message: "Could not link these posts." }, 400);
                const other = byId(body.translationId);
                e.group = other.group = e.group || other.group || "g1";
                return json({ group: e.group, translations: infoOf(e).translations });
            }
            if (one[2] === "/language") {
                e.language = body.language;
                e.modified = "2026-12-25 11:00:00";
            }
            return json(e);
        }
        if (path === "/posts" && method === "POST") {
            const created = entry(100, { ...body, slug: "generated" });
            entries.push(created);
            return json(created, 201);
        }
        return json(entries.filter((e) => path.includes(`type=${e.type}`)));
    });
});
afterEach(() => { vi.unstubAllGlobals(); });

const refusal = async (work: Promise<unknown>) => {
    const error = await work.then(() => null, (e) => e);
    expect(error).toBeInstanceOf(TranslationError);
    return error as TranslationError;
};

describe("language tags", () => {
    it("canonicalizes what is typed and refuses what the server would refuse", () => {
        expect(normalizeLanguage(" pt_br ")).toBe("pt-BR");
        expect(normalizeLanguage("zh-hant")).toBe("zh-Hant");
        expect(normalizeLanguage("spanish")).toBeNull();
        expect(normalizeLanguage("")).toBeNull();
    });
    it("names a language in the panel's language", () => {
        expect(languageName("es", "en")).toBe("Spanish");
        expect(languageName("es", "es")).toBe("Español");
    });
    it("reads a tag without a region as covering its regions, but not another region or script", () => {
        expect(sameLanguage("es", "es_ES")).toBe(true);
        expect(sameLanguage("pt-BR", "pt-PT")).toBe(false);
        expect(sameLanguage("pa-Arab", "pa")).toBe(false);
        expect(sameLanguage("en", "es")).toBe(false);
    });
});

describe("the copy a translation starts from", () => {
    const blocks = [{ type: "Heading", props: { id: "a" } }, { type: "Text", props: { id: "b" } }];
    const full = {
        id: 1, title: "Hello", slug: "hello", type: "page", status: "publish", content: "<p>x</p>", excerpt: "",
        meta: { _puck_data: { content: blocks, root: { slug: "hello", props: { title: "Hello", slug: "hello" } } }, seo_title: "S" },
    } as unknown as Post;

    it("keeps the title and every block, is a draft in the new language and carries no slug", () => {
        const payload = buildTranslationPayload(full, "es");
        expect(payload).toMatchObject({ title: "Hello", language: "es", status: "draft", type: "page" });
        expect(payload).not.toHaveProperty("slug");
        const doc = payload.meta!._puck_data as { content: unknown; root: { slug?: string; props: Record<string, unknown> } };
        expect(doc.content).toEqual(blocks);
        expect(doc.root.slug).toBeUndefined();
        expect(doc.root.props).toEqual({ title: "Hello" });
        expect(payload).not.toHaveProperty("password");
    });
    it("a password-protected entry's copy keeps the password", () => {
        expect(buildTranslationPayload({ ...full, password: "s3" } as Post, "es")).toMatchObject({ password: "s3" });
    });
});

describe("creating a translation", () => {
    it("creates the draft, then links it", async () => {
        entries = [entry(1, { language: "en" })];
        const { draft, linkError } = await createTranslation(1, "es");
        expect(linkError).toBeUndefined();
        expect(draft).toEqual({ id: 100, language: "es", title: "Entry 1" });
        expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["POST /posts", "POST /posts/1/translations"]);
        expect(writes[1].body).toEqual({ translationId: 100 });
    });
    it("a failed link keeps the draft, and trying again links the same one", async () => {
        entries = [entry(1, { language: "en" })];
        failLink = true;
        const { draft, linkError } = await createTranslation(1, "es");
        expect(linkError).toBeTruthy();
        expect(byId(draft.id)).toBeTruthy();
        failLink = false;
        writes = [];
        await linkDraft(1, draft);
        expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["POST /posts/1/translations"]);
        expect(byId(1).group).toBe(byId(draft.id).group);
    });
    it("writes nothing when the language is taken, the entry has none, or the account may not edit it", async () => {
        entries = [entry(1, { language: "en", group: "g" }), entry(2, { language: "es", group: "g" }), entry(3), entry(4, { language: "en", canEdit: false })];
        expect(await refusal(createTranslation(1, "es"))).toMatchObject({ code: "taken", language: "es" });
        expect(await refusal(createTranslation(1, "en"))).toMatchObject({ code: "taken" });
        expect(await refusal(createTranslation(3, "es"))).toMatchObject({ code: "ownLanguage" });
        expect(await refusal(createTranslation(4, "es"))).toMatchObject({ code: "forbidden" });
        expect(writes).toEqual([]);
    });
    it("a translation in the trash does not block its language", async () => {
        entries = [entry(1, { language: "en", group: "g" }), entry(2, { language: "es", group: "g", status: "trash" })];
        expect((await createTranslation(1, "es")).draft.id).toBe(100);
    });
});

describe("linking an existing entry", () => {
    it("asks for the other entry's language when it has none, and sets it before linking", async () => {
        entries = [entry(1, { language: "en" }), entry(2)];
        expect(await refusal(linkExisting(1, 2))).toMatchObject({ code: "needsLanguage" });
        expect(writes).toEqual([]);
        await linkExisting(1, 2, "es");
        expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["PUT /posts/2/language", "POST /posts/1/translations"]);
    });
    it("refuses a language either whole set already has", async () => {
        entries = [
            entry(1, { language: "en", group: "a" }), entry(2, { language: "fr", group: "a" }),
            entry(3, { language: "es", group: "b" }), entry(4, { language: "fr", group: "b" }),
        ];
        expect(await refusal(linkExisting(1, 3))).toMatchObject({ code: "taken", language: "fr" });
        expect(writes).toEqual([]);
    });
    it("refuses an entry this account may not edit before writing its language", async () => {
        entries = [entry(1, { language: "en" }), entry(2, { canEdit: false })];
        expect(await refusal(linkExisting(1, 2, "es"))).toMatchObject({ code: "forbidden" });
        expect(writes).toEqual([]);
    });
    it("searches the same type and leaves out the entry and its set", async () => {
        entries = [
            entry(1, { language: "en", group: "a" }), entry(2, { language: "fr", group: "a" }), entry(3), entry(4, { type: "page" }),
        ];
        expect((await searchLinkable(infoOf(byId(1)), 1, "post", "entry")).map((p) => p.id)).toEqual([3]);
    });
});

describe("changing the entry's language", () => {
    it("refuses a translation's language, and clearing it while there are translations", async () => {
        entries = [entry(1, { language: "en", group: "g" }), entry(2, { language: "es", group: "g" })];
        expect(await refusal(changeLanguage(1, "es"))).toMatchObject({ code: "taken" });
        expect(await refusal(changeLanguage(1, null))).toMatchObject({ code: "linked" });
        expect(writes).toEqual([]);
    });
    it("does not make the editor's next save look like a conflict", async () => {
        entries = [entry(1)];
        const change = await changeLanguage(1, "es");
        expect(advanceBaseModified("2026-12-25 10:00:00", change)).toBe("2026-12-25 11:00:00");
    });
    it("still warns when somebody else saved in between", () => {
        const change = { before: "2026-12-25 10:30:00", after: "2026-12-25 11:00:00" };
        expect(advanceBaseModified("2026-12-25 10:00:00", change)).toBe("2026-12-25 10:00:00");
        expect(advanceBaseModified("", change)).toBe("");
    });
    it("spots two entries in one language", () => {
        const info = infoFor({ language: "en", translations: [ref(2, "es"), ref(3, "es"), ref(4, "fr", "trash")] });
        expect(repeatedLanguages(info)).toEqual(["es"]);
        expect(languagesInUse(info)).toEqual(["en", "es", "es"]);
    });
});

const ref = (id: number, language: string, status = "publish") => ({ id, language, status, slug: `s${id}`, type: "post", title: `Title ${id}` });
const infoFor = (over: Partial<TranslationInfo> = {}): TranslationInfo => ({ language: null, group: null, canEdit: true, translations: [], ...over });
const inPanel = (node: React.ReactNode, language: "es" | "en" | "pt" = "en") =>
    renderToStaticMarkup(<I18nProvider initialLanguage={language}><ModalProvider>{node}</ModalProvider></I18nProvider>);
const panel = (info: TranslationInfo, over: Partial<React.ComponentProps<typeof TranslationsPanel>> = {}) =>
    inPanel(<TranslationsPanel recordId={1} type="page" info={info} onReload={async () => { }} unlinked={null} onUnlinked={() => { }} {...over} />);

describe("the editor's control", () => {
    it("before the first save it only says to save", () => {
        const html = inPanel(<TranslationsRecordProvider recordId={null}><TranslationsField type="post" /></TranslationsRecordProvider>);
        expect(html).toContain("Save the entry first");
        expect(html).not.toContain("<select");
    });
    it("an entry with no language shows one select and nothing about translations", () => {
        const html = panel(infoFor());
        expect(html.match(/<select/g)).toHaveLength(1);
        expect(html).toContain("Only needed if your site is in more than one language.");
        expect(html).not.toContain("Create a translation");
        expect(html).not.toContain("Link an existing entry");
    });
    it("lists the translations with language, status, title and a link to edit each", () => {
        const html = panel(infoFor({ language: "en", translations: [ref(2, "es", "draft"), ref(3, "ar")] }));
        expect(html).toContain("Spanish · Draft");
        expect(html).toContain('href="/admin/pages/2"');
        expect(html).toContain("Title 2");
        expect(html).toContain('dir="rtl"');
        expect(html).toContain("Unlink this entry");
        // A language already in the set cannot be chosen for a new translation.
        const create = html.slice(html.indexOf("Create a translation"));
        expect(create).not.toContain('value="es"');
        expect(create).toContain('value="fr"');
    });
    it("without permission to edit it is read-only and says so", () => {
        const html = panel(infoFor({ language: "en", canEdit: false, translations: [ref(2, "es")] }));
        expect(html).toContain("but not change them");
        expect(html).toContain("Title 2");
        expect(html).not.toContain("Unlink this entry");
        expect(html).not.toContain("Create a translation");
        expect(html).toMatch(/<select[^>]*disabled/);
    });
    it("a draft that could not be linked stays reachable, with a way to try again", () => {
        const html = panel(infoFor({ language: "en" }), { unlinked: { id: 9, language: "es", title: "Copy" } });
        expect(html).toContain("could not be linked");
        expect(html).toContain('href="/admin/pages/9"');
        expect(html).toContain("Try again");
    });
    it("warns about two entries in one language", () => {
        expect(panel(infoFor({ language: "en", translations: [ref(2, "es"), ref(3, "es")] }))).toContain("More than one entry is in this language: Spanish");
    });
    it("starts from the entry the editor has open", () => {
        const html = inPanel(<TranslationsRecordProvider recordId={5}><TranslationsField type="post" /></TranslationsRecordProvider>);
        expect(html).toContain("Language and translations");
        expect(html).not.toContain("Save the entry first");
    });
    it("joins the root fields without a value to store, next to the excerpt", () => {
        const base = { slug: { type: "text" }, excerpt: { type: "textarea" }, seo_title: { type: "text" } } as never;
        const fields = withTranslationsField(base, "post");
        expect(Object.keys(fields)).toEqual(["slug", "excerpt", TRANSLATIONS_FIELD_KEY, "seo_title"]);
        const onChange = vi.fn();
        const field = fields[TRANSLATIONS_FIELD_KEY] as { render: (p: unknown) => React.ReactElement<Record<string, unknown>> };
        expect(Object.values(field.render({ onChange }).props)).not.toContain(onChange);
    });
    it("every text exists in the three languages, with the same placeholders", () => {
        const keys = Object.keys(catalog.en).filter((k) => k.startsWith("translations."));
        expect(keys.length).toBeGreaterThan(30);
        for (const lang of ["es", "pt"] as const) {
            for (const key of keys) {
                expect(catalog[lang][key], `${lang} ${key}`).toBeTruthy();
                expect(catalog[lang][key].includes("{language}"), `${lang} ${key}`).toBe(catalog.en[key].includes("{language}"));
            }
        }
        const t = (key: string) => catalog.en[key];
        for (const code of ["forbidden", "ownLanguage", "taken", "needsLanguage", "invalid", "linked"] as const) {
            expect(translationErrorText(new TranslationError(code, "es"), t, "en"), code).not.toMatch(/undefined|\{/);
        }
    });
});

describe("the content table's language label", () => {
    it("a site in one language shows none, whether or not its entries carry that language", () => {
        expect(rowLanguage({ language: null, translations: [] }, "es-ES")).toBeNull();
        expect(rowLanguage({ language: "es", translations: [] }, "es-ES")).toBeNull();
        expect(rowLanguage({ language: "es", translations: [] }, null)).toBeNull();
    });
    it("shows an entry in another language, and any entry with translations", () => {
        expect(rowLanguage({ language: "en", translations: [] }, "es-ES")).toBe("en");
        expect(rowLanguage({ language: "es", translations: [ref(2, "en")] }, "es-ES")).toBe("es");
    });
    it("reads the language's name to a screen reader", () => {
        const html = inPanel(<RowLanguageLabel tag="pt-BR" />);
        expect(html).toContain('<span aria-hidden="true">PT-BR</span>');
        expect(html).toContain("Language: Brazilian Portuguese");
        expect(inPanel(<RowLanguageLabel tag={null} />)).not.toContain("PT");
    });
});

describe("the public entry's own language", () => {
    const post = {
        id: 7, title: "T", slug: "t", content: "<p>body</p>", type: "post", status: "publish",
        date: "2026-08-13T10:00:00.000Z", commentStatus: "closed", author: { displayName: "Ada" },
    } as unknown as Post;
    const verso = { meta: { _puck_data: { root: { props: {} }, content: [{ type: "Heading", props: { id: "h", title: "H", level: "h2" } }] } } };
    const render = (over: object) => renderToStaticMarkup(<PostContent post={{ ...post, ...over } as Post} settings={{ WPLANG: "es_ES" }} />);

    it("tags a post in another language, and its meta row with the site's", () => {
        const html = render({ language: "ar" });
        expect(html).toMatch(/<article class="wjs-post[^"]*" lang="ar" dir="rtl">/);
        expect(html).toMatch(/class="wjs-post-meta [^"]*" lang="es-ES" dir="ltr"/);
    });
    it("tags a page on both body paths", () => {
        expect(render({ type: "page", language: "en" })).toMatch(/wjs-post-body[^>]* lang="en" dir="ltr"/);
        expect(render({ type: "page", language: "en", ...verso })).toMatch(/<div lang="en" dir="ltr"><div class="wjs-post-body/);
    });
    it("leaves the markup alone for no language or the site's own", () => {
        for (const over of [{}, { type: "page" }, { type: "page", ...verso }]) {
            const plain = render(over);
            expect(plain).not.toMatch(/ lang=| dir=/);
            expect(render({ ...over, language: "es" })).toBe(plain);
        }
        expect(entryLanguageAttributes('en" onload="x', { WPLANG: "es" })).toEqual({});
    });
});
