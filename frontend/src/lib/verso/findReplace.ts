/**
 * Verso — find & replace across the page (the «Buscar y reemplazar» dialog).
 *
 * WHERE IT LOOKS: the block's own words, not its settings. A block's searchable props are its inline
 * text prop (the registry `inline` declaration: a Heading's title, a Text's rich content) plus its
 * `text` / `textarea` fields — at any depth of `array` / `object` fields (a Pricing plan's
 * features, an Accordion's items) — minus the fields that hold a setting rather than words (colours,
 * sizes, ids, links, icons: by key, and by a value that reads as a CSS value or a URL). A search for
 * "16" must never rewrite a padding.
 *
 * RICH TEXT is replaced in its TEXT NODES only, through the DOM (never a regex over HTML): a search
 * for "strong" or "href" can not touch markup, and the serialiser escapes whatever the replacement
 * contains. Without a DOM (server, tests in node) rich props are skipped, never edited blindly.
 *
 * Every replacement is ONE transaction: one undo restores the whole page.
 */
import type { BlockRegistry, VersoField } from "./registry";
import type { VersoDoc, VersoNode } from "./types";
import type { EditorHandle } from "./store";

export interface FindOptions {
    matchCase?: boolean;
    wholeWord?: boolean;
}

export type PropPath = (string | number)[];

export interface FindHit {
    nodeId: string;
    type: string;
    path: PropPath;
    /** Matches in this prop. */
    count: number;
    /** Plain-text excerpt around the first match. */
    excerpt: string;
    rich: boolean;
}

/** Keys that hold a setting, not words. */
const SETTING_KEY_RE =
    /(^|[A-Z_-])(color|colour|bg|background|size|leading|measure|tracking|accent|radius|gap|height|width|padding|margin|border|shadow|icon|href|url|src|image|img|poster|class|font|weight|opacity|align|anchor|target|rel|css|style|lang|locale|slug|email|phone|tel)s?([A-Z_-]|$)|^(id|elementId|name|value|key|variant|theme|layout|level)$/i;
/** Values that read as a setting: a CSS value, a number, a URL, a colour. */
const SETTING_VALUE_RE =
    /^\s*(#[0-9a-f]{3,8}|rgba?\(|hsla?\(|var\(|calc\(|-?\d+(\.\d+)?(px|rem|em|%|vh|vw|ms|s|deg)?|https?:\/\/\S*|mailto:\S*|tel:\S*|\/\S*|fa-[\w-]+)\s*$/i;

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The search as a global RegExp, or null for an empty query. */
export function searchRegExp(query: string, opts: FindOptions = {}): RegExp | null {
    if (!query) return null;
    const body = escapeRegExp(query);
    const bounded = opts.wholeWord ? `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])` : body;
    return new RegExp(bounded, opts.matchCase ? "gu" : "giu");
}

interface SearchableProp {
    path: PropPath;
    value: string;
    rich: boolean;
}

function isTextField(field: VersoField | undefined): boolean {
    return !!field && (field.type === "text" || field.type === "textarea");
}

function collect(
    value: unknown,
    field: VersoField | undefined,
    key: string,
    path: PropPath,
    out: SearchableProp[],
): void {
    if (!field) return;
    if (field.type === "array") {
        if (!Array.isArray(value)) return;
        value.forEach((item, i) => {
            if (!item || typeof item !== "object") return;
            for (const [k, f] of Object.entries(field.arrayFields || {})) {
                collect((item as Record<string, unknown>)[k], f, k, [...path, i, k], out);
            }
        });
        return;
    }
    if (field.type === "object") {
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        const objectFields = (field as { objectFields?: Record<string, VersoField> }).objectFields || {};
        for (const [k, f] of Object.entries(objectFields)) {
            collect((value as Record<string, unknown>)[k], f, k, [...path, k], out);
        }
        return;
    }
    if (!isTextField(field) || typeof value !== "string" || !value) return;
    if (SETTING_KEY_RE.test(key) || SETTING_VALUE_RE.test(value)) return;
    out.push({ path, value, rich: false });
}

/** The props of one block that find & replace may read and rewrite. */
export function searchableProps(node: VersoNode, registry: BlockRegistry): SearchableProp[] {
    const def = registry.get(node.type);
    if (!def) return [];
    const props = (node.props || {}) as Record<string, unknown>;
    const out: SearchableProp[] = [];
    const inline = def.inline as { prop?: string; schema?: string } | undefined;
    if (inline?.prop && typeof props[inline.prop] === "string" && props[inline.prop]) {
        out.push({ path: [inline.prop], value: props[inline.prop] as string, rich: inline.schema === "rich" });
    }
    for (const [key, field] of Object.entries(def.fields || {})) {
        if (inline?.prop === key) continue;
        collect(props[key], field as VersoField, key, [key], out);
    }
    return out;
}

/** The visible text of a rich prop (its text nodes, joined), or null without a DOM. */
function richText(html: string, doc: Document | null): string | null {
    if (!doc) return null;
    const tpl = doc.createElement("template");
    tpl.innerHTML = html;
    return tpl.content.textContent ?? "";
}

function excerptAround(text: string, re: RegExp): string {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (!m) return text.slice(0, 80);
    const start = Math.max(0, m.index - 30);
    const end = Math.min(text.length, m.index + m[0].length + 30);
    return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`.replace(/\s+/g, " ");
}

function countMatches(text: string, re: RegExp): number {
    re.lastIndex = 0;
    let n = 0;
    while (re.exec(text)) n++;
    return n;
}

/** Blocks in page order (depth first, slots in their declared order). */
function nodesInOrder(doc: VersoDoc): VersoNode[] {
    const out: VersoNode[] = [];
    const seen = new Set<string>();
    const visit = (id: string) => {
        if (seen.has(id)) return;
        seen.add(id);
        const node = doc.nodes[id];
        if (!node) return;
        out.push(node);
        for (const children of Object.values(node.slots || {})) children.forEach(visit);
    };
    doc.rootChildren.forEach(visit);
    return out;
}

export function findInDoc(
    doc: VersoDoc,
    registry: BlockRegistry,
    query: string,
    opts: FindOptions = {},
    dom: Document | null = typeof document !== "undefined" ? document : null,
): FindHit[] {
    const re = searchRegExp(query, opts);
    if (!re) return [];
    const hits: FindHit[] = [];
    for (const node of nodesInOrder(doc)) {
        for (const prop of searchableProps(node, registry)) {
            const text = prop.rich ? richText(prop.value, dom) : prop.value;
            if (text === null) continue;
            const count = countMatches(text, re);
            if (!count) continue;
            hits.push({ nodeId: node.id, type: node.type, path: prop.path, count, excerpt: excerptAround(text, re), rich: prop.rich });
        }
    }
    return hits;
}

function replaceInRich(html: string, re: RegExp, replacement: string, dom: Document): string {
    const tpl = dom.createElement("template");
    tpl.innerHTML = html;
    const walker = dom.createTreeWalker(tpl.content, 4 /* NodeFilter.SHOW_TEXT */);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n as Text;
        re.lastIndex = 0;
        if (re.test(t.data)) {
            re.lastIndex = 0;
            t.data = t.data.replace(re, () => replacement);
        }
    }
    return tpl.innerHTML;
}

function setAtPath(root: Record<string, unknown>, path: PropPath, value: string): Record<string, unknown> {
    const [head, ...rest] = path;
    const copy: Record<string, unknown> | unknown[] = Array.isArray(root) ? [...root] : { ...root };
    if (rest.length === 0) {
        (copy as Record<string | number, unknown>)[head] = value;
        return copy as Record<string, unknown>;
    }
    const child = (root as Record<string | number, unknown>)[head];
    (copy as Record<string | number, unknown>)[head] = setAtPath((child ?? {}) as Record<string, unknown>, rest, value);
    return copy as Record<string, unknown>;
}

function getAtPath(root: unknown, path: PropPath): unknown {
    let cur: unknown = root;
    for (const p of path) {
        if (cur == null || typeof cur !== "object") return undefined;
        cur = (cur as Record<string | number, unknown>)[p];
    }
    return cur;
}

/**
 * Replaces every match — or only those of `only` (hits from findInDoc) — in one transaction.
 * Returns how many matches were replaced (0: nothing changed, no undo step).
 */
export function replaceInDoc(
    handle: Pick<EditorHandle, "getDoc" | "transact">,
    registry: BlockRegistry,
    query: string,
    replacement: string,
    opts: FindOptions = {},
    only?: readonly Pick<FindHit, "nodeId" | "path">[],
    dom: Document | null = typeof document !== "undefined" ? document : null,
): number {
    const re = searchRegExp(query, opts);
    if (!re) return 0;
    const doc = handle.getDoc();
    const wanted = only ? new Set(only.map((h) => `${h.nodeId}\u0000${JSON.stringify(h.path)}`)) : null;
    const patches = new Map<string, Record<string, unknown>>();
    let replaced = 0;
    for (const node of nodesInOrder(doc)) {
        let props = (node.props || {}) as Record<string, unknown>;
        let touched = false;
        for (const prop of searchableProps(node, registry)) {
            if (wanted && !wanted.has(`${node.id}\u0000${JSON.stringify(prop.path)}`)) continue;
            const current = getAtPath(props, prop.path);
            if (typeof current !== "string") continue;
            let next: string;
            let n: number;
            if (prop.rich) {
                if (!dom) continue;
                const text = richText(current, dom) ?? "";
                n = countMatches(text, re);
                if (!n) continue;
                next = replaceInRich(current, re, replacement, dom);
            } else {
                n = countMatches(current, re);
                if (!n) continue;
                re.lastIndex = 0;
                next = current.replace(re, () => replacement);
            }
            if (next === current) continue;
            props = setAtPath(props, prop.path, next);
            touched = true;
            replaced += n;
        }
        if (touched) {
            const patch: Record<string, unknown> = {};
            for (const key of new Set(searchableProps(node, registry).map((p) => String(p.path[0])))) {
                if (props[key] !== (node.props as Record<string, unknown>)[key]) patch[key] = props[key];
            }
            patches.set(node.id, patch);
        }
    }
    if (!patches.size) return 0;
    const ok = handle.transact(
        (tx) => {
            for (const [nodeId, patch] of patches) tx.setProps(nodeId, patch);
        },
        { label: "Reemplazar texto" },
    );
    return ok ? replaced : 0;
}
