/**
 * WordJS — the addresses an entry links to (core/link-check).
 *
 * Reads what the public page renders: the Verso tree (`_puck_data`) when the entry has one, else its stored
 * HTML. HTML goes through htmlparser2, never a pattern. Every walk is bounded (input size, depth, nodes,
 * addresses per entry); an entry that hits a bound is reported as `partial`, not silently cut.
 */

const { Parser } = require('htmlparser2');

export type LinkKind = 'link' | 'image' | 'media';
export interface FoundAddress { address: string; kind: LinkKind }
export interface Extracted { found: FoundAddress[]; partial: boolean }

const MAX_HTML_CHARS = 2 * 1024 * 1024;
const MAX_TREE_CHARS = 5 * 1024 * 1024;
const MAX_DEPTH = 128;
const MAX_NODES = 100_000;
const MAX_ADDRESSES_PER_ENTRY = 500;
/** Longer than any address a browser or server handles reliably; also what one stored problem may weigh. */
const MAX_ADDRESS_LENGTH = 2048;

const SRC_KIND: Record<string, LinkKind> = {
    img: 'image', video: 'media', audio: 'media', source: 'media', track: 'media', iframe: 'media', embed: 'media',
};

/** Block props that hold an address: `href`, `src`, `url`, `buttonLink`, `bgImage`, `og_image`, `imageUrl`… */
const ADDRESS_PROP_RE = /(?:href|src|url|link|image|poster)$/i;
const IMAGE_PROP_RE = /(?:image|poster)(?:_?url|_?src)?$|^src$/i;
const AUDIO_RE = /\.(?:mp3|ogg|oga|wav|m4a|aac|flac)(?:[?#]|$)/i;
/** In a block prop only an absolute or root-relative address counts: anything else may be plain text. */
const PROP_ADDRESS_RE = /^(?:https?:)?\/\/|^\/(?!\/)/i;

class Collector {
    private readonly seen = new Map<string, FoundAddress>();
    partial = false;

    add(raw: unknown, kind: LinkKind): void {
        if (typeof raw !== 'string') return;
        const address = raw.trim();
        if (!address || address.startsWith('#')) return;
        if (address.length > MAX_ADDRESS_LENGTH) { this.partial = true; return; }
        const key = `${kind}\n${address}`;
        if (this.seen.has(key)) return;
        if (this.seen.size >= MAX_ADDRESSES_PER_ENTRY) { this.partial = true; return; }
        this.seen.set(key, { address, kind });
    }

    result(): Extracted { return { found: Array.from(this.seen.values()), partial: this.partial }; }
}

function readHtml(html: string, out: Collector): void {
    if (html.length > MAX_HTML_CHARS) { out.partial = true; html = html.slice(0, MAX_HTML_CHARS); }
    const parser = new Parser({
        onopentag(name: string, attrs: Record<string, string>) {
            if (name === 'a' || name === 'area') out.add(attrs.href, 'link');
            else if (SRC_KIND[name]) {
                out.add(attrs.src, SRC_KIND[name]);
                if (name === 'video') out.add(attrs.poster, 'image');
            }
        },
    }, { decodeEntities: true });
    parser.write(html);
    parser.end();
}

/** Walk a Verso tree with an explicit stack: address props, and the HTML any text prop carries. */
function readTree(tree: unknown, out: Collector): void {
    const stack: Array<{ value: any; depth: number }> = [{ value: tree, depth: 0 }];
    let nodes = 0;
    while (stack.length) {
        const { value, depth } = stack.pop()!;
        if (!value || typeof value !== 'object') continue;
        if (depth > MAX_DEPTH) { out.partial = true; continue; }
        for (const [key, child] of Object.entries(value)) {
            if (++nodes > MAX_NODES) { out.partial = true; return; }
            if (typeof child === 'string') {
                if (child.includes('<')) readHtml(child, out);
                else if (ADDRESS_PROP_RE.test(key) && PROP_ADDRESS_RE.test(child.trim())) {
                    out.add(child, AUDIO_RE.test(child) ? 'media' : IMAGE_PROP_RE.test(key) ? 'image' : 'link');
                }
            } else if (child && typeof child === 'object') stack.push({ value: child, depth: depth + 1 });
        }
    }
}

/** `puck` is the stored `_puck_data` text (or null); `html` the stored `post_content`. */
function extractAddresses(html: unknown, puck: unknown): Extracted {
    const out = new Collector();
    if (typeof puck === 'string' && puck.trim()) {
        if (puck.length > MAX_TREE_CHARS) { out.partial = true; return out.result(); }
        let tree: unknown = null;
        try { tree = JSON.parse(puck); } catch { /* not a tree: the page shows the HTML */ }
        // A tree stored through a second JSON.stringify is still a tree.
        if (typeof tree === 'string') { try { tree = JSON.parse(tree); } catch { tree = null; } }
        if (tree && typeof tree === 'object') { readTree(tree, out); return out.result(); }
    }
    if (typeof html === 'string') readHtml(html, out);
    return out.result();
}

module.exports = { extractAddresses, MAX_ADDRESS_LENGTH, MAX_ADDRESSES_PER_ENTRY };
