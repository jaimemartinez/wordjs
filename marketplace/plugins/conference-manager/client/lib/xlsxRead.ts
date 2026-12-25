/**
 * Minimal XLSX reader (conference-manager 2.36.68) — no dependency, runs in the browser: the coordinators' «Subir
 * Excel con mi reparto» reads back the file they downloaded (and edited in Excel, LibreOffice or Google Sheets,
 * which save it ZIP-deflated with shared strings).
 *
 * Only cell TEXT is read (the value a cell shows: a string, a number, a formula's cached result). Nothing of the
 * file is executed or trusted: whoever uses the values must check them again (the server does).
 */

export type XlsxReadSheet = { name: string; rows: string[][] };

const MAX_ENTRIES = 2000;
const MAX_UNPACKED = 64 * 1024 * 1024;

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
    const DS: any = (globalThis as any).DecompressionStream;
    if (!DS) throw new Error('Este navegador no puede leer archivos Excel. Prueba con otro navegador.');
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DS('deflate-raw'));
    const reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_UNPACKED) throw new Error('El archivo es demasiado grande.');
        parts.push(value);
    }
    const out = new Uint8Array(size);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
}

/** The files of a ZIP (by the central directory), unpacked on demand. */
export async function unzip(bytes: Uint8Array): Promise<Map<string, () => Promise<Uint8Array>>> {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
        if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('El archivo no es un Excel (.xlsx) válido.');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    if (count > MAX_ENTRIES) throw new Error('El archivo no es un Excel (.xlsx) válido.');
    const files = new Map<string, () => Promise<Uint8Array>>();
    const dec = new TextDecoder();
    for (let n = 0; n < count; n++) {
        if (p + 46 > bytes.length || dv.getUint32(p, true) !== 0x02014b50) throw new Error('El archivo no es un Excel (.xlsx) válido.');
        const method = dv.getUint16(p + 10, true);
        const csize = dv.getUint32(p + 20, true);
        const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
        const local = dv.getUint32(p + 42, true);
        const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
        p += 46 + nameLen + extraLen + commentLen;
        files.set(name, async () => {
            if (local + 30 > bytes.length || dv.getUint32(local, true) !== 0x04034b50) throw new Error('El archivo no es un Excel (.xlsx) válido.');
            const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
            const raw = bytes.subarray(start, start + csize);
            if (method === 0) return raw;
            if (method === 8) return inflateRaw(raw);
            throw new Error('El archivo usa una compresión que no se puede leer.');
        });
    }
    return files;
}

/** XML text → plain text (the five entities and numeric references; `&amp;` last, so nothing is decoded twice). */
export function xmlText(s: string): string {
    return s
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

/** The text runs of a string item (`<si>` / `<is>`): every `<t>`, phonetic runs (`<rPh>`) left out. */
const runsText = (xml: string) => {
    const clean = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
    let out = '';
    for (const m of clean.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g)) out += m[1] ? xmlText(m[1]) : '';
    return out;
};

const attr = (tag: string, name: string) => {
    const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
    return m ? xmlText(m[1]) : null;
};

/** «B12» → 1 (0-based column). */
const colIndex = (ref: string) => {
    const letters = (ref.match(/^[A-Z]+/) || [''])[0];
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
};

export async function readXlsx(bytes: Uint8Array): Promise<XlsxReadSheet[]> {
    const files = await unzip(bytes);
    const text = async (name: string) => { const f = files.get(name); return f ? new TextDecoder().decode(await f()) : null; };
    const workbook = await text('xl/workbook.xml');
    if (!workbook) throw new Error('El archivo no es un Excel (.xlsx) válido.');
    const rels = (await text('xl/_rels/workbook.xml.rels')) || '';
    const target = new Map<string, string>();
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
        const id = attr(m[0], 'Id'), t = attr(m[0], 'Target');
        if (id && t) target.set(id, t.startsWith('/') ? t.slice(1) : `xl/${t.replace(/^\.\//, '')}`);
    }
    const shared: string[] = [];
    const sst = await text('xl/sharedStrings.xml');
    if (sst) for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) shared.push(m[1] ? runsText(m[1]) : '');
    const sheets: XlsxReadSheet[] = [];
    for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
        const name = attr(m[0], 'name') || '';
        const rid = attr(m[0], 'r:id');
        const path = rid ? target.get(rid) : null;
        const xml = path ? await text(path) : null;
        const rows: string[][] = [];
        if (xml) {
            for (const rm of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
                const r = Number(attr(`<row${rm[1]}>`, 'r')) || rows.length + 1;
                if (r > 100000) break;
                const row: string[] = [];
                for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
                    const tag = `<c${cm[1]}>`;
                    const ref = attr(tag, 'r');
                    const ci = ref ? colIndex(ref) : row.length;
                    const t = attr(tag, 't');
                    const body = cm[2] || '';
                    const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
                    let val = '';
                    if (t === 's') val = shared[Number(v)] ?? '';
                    else if (t === 'inlineStr') val = runsText((body.match(/<is>([\s\S]*?)<\/is>/) || [])[1] || '');
                    else if (v != null) val = xmlText(v);
                    if (ci >= 0 && ci < 16384) row[ci] = val;
                }
                rows[r - 1] = Array.from(row, x => x ?? '');
            }
        }
        sheets.push({ name, rows: Array.from(rows, x => x ?? []) });
    }
    return sheets;
}
