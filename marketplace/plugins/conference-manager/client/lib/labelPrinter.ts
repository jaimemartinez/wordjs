// @ts-nocheck — backend plugin client source; bundled by the plugin loader, not type-checked by the frontend.
/**
 * Label printer (2.36.40): badges and stickers printed straight from the admin onto a thermal label printer, on a
 * label size chosen in the page (presets or any width × height in mm) — never hard-coded to the design's size.
 *
 * Two ways to the printer, chosen in the dialog and remembered by this browser (the printer sits next to it):
 *   'usb'    — DIRECT USB: on Windows through the print bridge (lib/printBridge — Windows lets no page open a USB
 *              printer, but a small program it downloads, with no install, administrator or driver, may); elsewhere
 *              (macOS, Android, ChromeOS, Linux) through WebUSB in Chrome / Edge: the page connects to the printer once (the browser asks which
 *              device) and sends TSPL — the command language of TSC-compatible thermal printers (Gainscha / DIG,
 *              Xprinter, TSC, many more) — one 1-bit bitmap per label at the printer's own resolution, with the
 *              label size, gap and darkness set by the job. No driver, no print dialog, a batch in one go.
 *   'dialog' — THE BROWSER'S PRINT WINDOW: any printer with a driver; each label is one page of exactly the
 *              label's size (CSS @page), so the driver's paper is the label.
 * Either way the badges come from the same PDF the admin downloads (POST /badges/ticket, then the portal's file
 * route), drawn page by page with pdf.js and placed on the label: fitted (or at real size when it fits),
 * centred, and turned 90° when the label's orientation is the other one.
 */
import { badgeFileUrl } from './badges';
import { loadPdfjs, PDF_OPEN } from './pdfRender';

export type LabelRoute = 'usb' | 'dialog';
export type LabelDesign = 'sticker' | 'single';
export type LabelSettings = {
    w: number; h: number;            // label, mm
    gap: number;                     // gap between labels, mm (0: continuous roll)
    dpi: 203 | 300;
    darkness: number;                // TSPL DENSITY 0..15
    speed: number;                   // TSPL SPEED, inches per second
    fit: 'fit' | 'actual';           // fit the label, or real size when it fits
    rotate: 'auto' | 0 | 90;
    flip: boolean;                   // print upside down (TSPL DIRECTION 0)
    dx: number;                      // mm the print moves right: a head wider than the label (4.25 in head, 100 mm label ≈ 4)
    dy: number;                      // mm the print moves down (negative: up)
    route: LabelRoute;
    design: LabelDesign;             // the sticker design, or the badge (escarapela) itself
};

export const LABEL_PRESETS: { id: string; w: number; h: number; label: string }[] = [
    { id: '100x100', w: 100, h: 100, label: '100 × 100 mm' },
    { id: '100x150', w: 100, h: 150, label: '100 × 150 mm' },
    { id: '100x50', w: 100, h: 50, label: '100 × 50 mm' },
    { id: '62x100', w: 62, h: 100, label: '62 × 100 mm' },
    { id: '90x60', w: 90, h: 60, label: '90 × 60 mm' },
    { id: '4x6', w: 101.6, h: 152.4, label: '4 × 6 in' },
    { id: '2x1', w: 50.8, h: 25.4, label: '2 × 1 in' },
];
export const LABEL_MM = { min: 15, max: 220 };
export const labelPresetOf = (s: { w: number; h: number }) => LABEL_PRESETS.find(p => p.w === s.w && p.h === s.h) || null;

const KEY = 'wjs.cm.labelPrinter.v1';
const clamp = (v: any, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const r2 = (n: number) => Math.round(n * 100) / 100;

export const usbSupported = (): boolean => typeof navigator !== 'undefined' && !!(navigator as any).usb;

/** The settings a value names, every field bounded; `size` (the sticker's own size) is the first label size. */
export function normalizeLabel(raw: any, size?: { w: number; h: number } | null): LabelSettings {
    const r = raw && typeof raw === 'object' ? raw : {};
    const base = size && size.w && size.h ? size : { w: 100, h: 100 };
    return {
        w: r2(clamp(r.w, LABEL_MM.min, LABEL_MM.max, base.w)),
        h: r2(clamp(r.h, LABEL_MM.min, LABEL_MM.max, base.h)),
        gap: r2(clamp(r.gap, 0, 20, 2)),
        dpi: Number(r.dpi) === 300 ? 300 : 203,
        darkness: Math.round(clamp(r.darkness, 0, 15, 8)),
        speed: Math.round(clamp(r.speed, 1, 8, 4)),
        fit: r.fit === 'actual' ? 'actual' : 'fit',
        rotate: r.rotate === 0 || r.rotate === 90 ? r.rotate : 'auto',
        flip: r.flip === true,
        dx: r2(clamp(r.dx, 0, 30, 0)),
        dy: r2(clamp(r.dy, -10, 10, 0)),
        route: r.route === 'dialog' || r.route === 'usb' ? r.route : (usbSupported() ? 'usb' : 'dialog'),
        design: r.design === 'single' ? 'single' : 'sticker',
    };
}
export function loadLabel(size?: { w: number; h: number } | null): LabelSettings {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { raw = null; }
    return normalizeLabel(raw, size);
}
export function saveLabel(s: LabelSettings): void {
    try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode: this session only */ }
}

/**
 * Where a page of `pw` × `ph` mm goes on the label: turned or not, its scale, and its top-left corner (mm) once
 * turned. Fitted (both ways) or real size when it fits; always centred.
 */
export function placeOnLabel(pw: number, ph: number, s: Pick<LabelSettings, 'w' | 'h' | 'fit' | 'rotate'>) {
    const portrait = (a: number, b: number) => b > a;
    const turn = s.rotate === 90 || (s.rotate === 'auto' && pw !== ph && s.w !== s.h && portrait(pw, ph) !== portrait(s.w, s.h));
    const cw = turn ? ph : pw, ch = turn ? pw : ph;
    const fitK = Math.min(s.w / cw, s.h / ch);
    const k = s.fit === 'actual' ? Math.min(1, fitK) : fitK;
    return { turn, k, x: (s.w - cw * k) / 2, y: (s.h - ch * k) / 2, w: cw * k, h: ch * k };
}

/** The PDF bytes of a ticket (the portal's file route answers the bytes). */
export async function fetchTicketPdf(d: string): Promise<Uint8Array> {
    const r = await fetch(badgeFileUrl(d), { credentials: 'same-origin', cache: 'no-store' });
    if (!r.ok) throw new Error(r.status === 410 ? 'El enlace de descarga venció. Vuelve a intentarlo.' : `PDF: ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
}

const MM_PER_PT = 25.4 / 72;

/**
 * Each page of a PDF drawn on a label canvas (white, `dpi`), in order: `onLabel(index, total, canvas)` may be async
 * (the USB route sends each label before the next is drawn, so a 500-badge batch never sits in memory).
 */
export async function renderLabels(bytes: Uint8Array, s: LabelSettings, onLabel: (i: number, total: number, c: HTMLCanvasElement) => any): Promise<number> {
    const lib = await loadPdfjs();
    const doc = await lib.getDocument({ data: bytes, ...PDF_OPEN }).promise;
    const dpmm = s.dpi / 25.4;
    try {
        const total = doc.numPages;
        for (let n = 1; n <= total; n++) {
            const page = await doc.getPage(n);
            const base = page.getViewport({ scale: 1 });
            const pw = base.width * MM_PER_PT, ph = base.height * MM_PER_PT;
            const at = placeOnLabel(pw, ph, s);
            // The page at the label's resolution, then onto the label (turned when needed).
            const vp = page.getViewport({ scale: at.k * MM_PER_PT * dpmm });
            const src = document.createElement('canvas');
            src.width = Math.max(1, Math.round(vp.width)); src.height = Math.max(1, Math.round(vp.height));
            const sctx = src.getContext('2d');
            sctx.fillStyle = '#fff'; sctx.fillRect(0, 0, src.width, src.height);
            await page.render({ canvasContext: sctx, viewport: vp }).promise;
            page.cleanup();
            const c = document.createElement('canvas');
            c.width = Math.round(s.w * dpmm); c.height = Math.round(s.h * dpmm);
            const ctx = c.getContext('2d');
            ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
            ctx.save();
            ctx.translate(Math.round(at.x * dpmm), Math.round(at.y * dpmm));
            if (at.turn) { ctx.translate(src.height, 0); ctx.rotate(Math.PI / 2); }
            ctx.drawImage(src, 0, 0);
            ctx.restore();
            await onLabel(n - 1, total, c);
        }
        return total;
    } finally { doc.destroy(); }
}

/**
 * A label canvas as 1-bit rows for a thermal head: Atkinson dithering (text stays crisp, photos keep their
 * tones), TSPL's polarity — a 1 bit is paper, a 0 bit is a printed dot. { bytes, wb (bytes per row), h }.
 */
export function monoBitmap(c: HTMLCanvasElement): { bytes: Uint8Array; wb: number; h: number } {
    const w = c.width, h = c.height, wb = Math.ceil(w / 8);
    const px = c.getContext('2d').getImageData(0, 0, w, h).data;
    const lum = new Float32Array(w * h);
    for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
        const a = px[p + 3] / 255;
        lum[i] = (0.299 * px[p] + 0.587 * px[p + 1] + 0.114 * px[p + 2]) * a + 255 * (1 - a);
    }
    const out = new Uint8Array(wb * h).fill(0xFF);
    const spread = (x: number, y: number, e: number) => { if (x >= 0 && x < w && y < h) lum[y * w + x] += e; };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const old = lum[y * w + x];
            const ink = old < 128;
            const err = (old - (ink ? 0 : 255)) / 8;
            if (ink) out[y * wb + (x >> 3)] &= ~(0x80 >> (x & 7));
            if (err) {
                spread(x + 1, y, err); spread(x + 2, y, err);
                spread(x - 1, y + 1, err); spread(x, y + 1, err); spread(x + 1, y + 1, err);
                spread(x, y + 2, err);
            }
        }
    }
    return { bytes: out, wb, h };
}

const enc = (t: string) => new TextEncoder().encode(t);
const num = (n: number) => String(r2(n));

/** The TSPL that sets the job up (label size, gap, darkness, speed, direction). */
export function tsplSetup(s: LabelSettings): Uint8Array {
    return enc([
        `SIZE ${num(s.w)} mm,${num(s.h)} mm`,
        s.gap > 0 ? `GAP ${num(s.gap)} mm,0 mm` : 'GAP 0,0',
        `DIRECTION ${s.flip ? 0 : 1},0`,
        `REFERENCE ${Math.round(s.dx * s.dpi / 25.4)},0`,
        `SHIFT ${Math.round(s.dy * s.dpi / 25.4)}`,
        'OFFSET 0 mm',
        'SET TEAR ON',
        `DENSITY ${s.darkness}`,
        `SPEED ${s.speed}`,
        '',
    ].join('\r\n'));
}

/** Calibrate the gap sensor on the loaded labels (the printer feeds a few labels and learns their length and gap). */
export function tsplCalibrate(s: LabelSettings): Uint8Array {
    return enc([`SIZE ${num(s.w)} mm,${num(s.h)} mm`, s.gap > 0 ? `GAP ${num(s.gap)} mm,0 mm` : 'GAP 0,0', 'GAPDETECT', 'HOME', ''].join('\r\n'));
}

/** The TSPL of one label: clear, the bitmap at the top-left corner, print one. */
export function tsplLabel(c: HTMLCanvasElement): Uint8Array {
    const { bytes, wb, h } = monoBitmap(c);
    const head = enc(`CLS\r\nBITMAP 0,0,${wb},${h},0,`);
    const tail = enc('\r\nPRINT 1,1\r\n');
    const out = new Uint8Array(head.length + bytes.length + tail.length);
    out.set(head, 0); out.set(bytes, head.length); out.set(tail, head.length + bytes.length);
    return out;
}

// ── WebUSB ──────────────────────────────────────────────────────────────────────────────────────────────
const PRINTER_CLASS = 7;
export type UsbPrinter = { device: any; iface: number; ep: number; name: string };

/** The printer interface and its bulk OUT endpoint (the printer class first, else any bulk OUT). */
function outOf(device: any): { iface: number; alt: number; ep: number } | null {
    const cfg = device.configuration;
    if (!cfg) return null;
    let found = null;
    for (const itf of cfg.interfaces) {
        for (const alt of itf.alternates) {
            const ep = alt.endpoints.find((e: any) => e.direction === 'out' && e.type === 'bulk');
            if (!ep) continue;
            const hit = { iface: itf.interfaceNumber, alt: alt.alternateSetting, ep: ep.endpointNumber };
            if (alt.interfaceClass === PRINTER_CLASS) return hit;
            if (!found) found = hit;
        }
    }
    return found;
}

export class UsbBlocked extends Error { code = 'usb-blocked'; }

async function openPrinter(device: any): Promise<UsbPrinter> {
    try {
        if (!device.opened) await device.open();
        if (!device.configuration) await device.selectConfiguration(1);
        const o = outOf(device);
        if (!o) throw new Error('Este dispositivo USB no recibe datos de impresión.');
        await device.claimInterface(o.iface);
        if (o.alt) await device.selectAlternateInterface(o.iface, o.alt);
        return { device, iface: o.iface, ep: o.ep, name: [device.manufacturerName, device.productName].filter(Boolean).join(' ') || 'Impresora USB' };
    } catch (e) {
        // Windows: the printer is held by its print driver (usbprint), which a web page may not open.
        if (e && (e.name === 'SecurityError' || e.name === 'NetworkError' || /access denied|unable to claim/i.test(String(e.message)))) throw new UsbBlocked(String(e.message || e));
        throw e;
    }
}

let current: UsbPrinter | null = null;
export const usbPrinter = () => current;

/** Ask the browser for a printer (its own device picker, inside the click) and open it. */
export async function connectUsb(): Promise<UsbPrinter> {
    const device = await (navigator as any).usb.requestDevice({ filters: [{ classCode: PRINTER_CLASS }] });
    current = await openPrinter(device);
    return current;
}

/** The printer this site was already allowed to use, opened (null when none is plugged in). */
export async function reconnectUsb(): Promise<UsbPrinter | null> {
    if (!usbSupported()) return null;
    if (current && current.device.opened) return current;
    const list = await (navigator as any).usb.getDevices();
    for (const d of list) {
        const printer = d.configuration ? d.configuration.interfaces.some((i: any) => i.alternates.some((a: any) => a.interfaceClass === PRINTER_CLASS)) : true;
        if (!printer) continue;
        try { current = await openPrinter(d); return current; } catch { /* the next one */ }
    }
    return null;
}

export async function forgetUsb(): Promise<void> {
    const p = current; current = null;
    if (!p) return;
    try { await p.device.close(); } catch { /* gone */ }
    try { if (p.device.forget) await p.device.forget(); } catch { /* older browser */ }
}

/** Bytes to the printer, in chunks the USB stack takes in one transfer. */
export async function sendUsb(p: UsbPrinter, data: Uint8Array): Promise<void> {
    const CHUNK = 16384;
    for (let i = 0; i < data.length; i += CHUNK) {
        const r = await p.device.transferOut(p.ep, data.subarray(i, i + CHUNK));
        if (r.status !== 'ok') throw new Error(`USB: ${r.status}`);
    }
}

if (typeof navigator !== 'undefined' && (navigator as any).usb && (navigator as any).usb.addEventListener) {
    (navigator as any).usb.addEventListener('disconnect', (e: any) => { if (current && e.device === current.device) current = null; });
}

// ── the browser's print window ──────────────────────────────────────────────────────────────────────────
/**
 * Labels (PNG blob: URLs) printed through the browser's print window: a hidden frame whose every page is exactly
 * one label (CSS @page), margins none. Resolves once the window has been shown (or closed).
 */
export function printViaDialog(urls: string[], s: LabelSettings, title = 'Etiquetas'): Promise<void> {
    return new Promise((resolve, reject) => {
        const frame = document.createElement('iframe');
        frame.setAttribute('aria-hidden', 'true');
        frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
        document.body.appendChild(frame);
        const done = () => { setTimeout(() => { frame.remove(); for (const u of urls) URL.revokeObjectURL(u); }, 1000); resolve(); };
        try {
            const doc = frame.contentDocument;
            doc.open();
            doc.write('<!doctype html><html><head><meta charset="utf-8"><title></title><style></style></head><body></body></html>');
            doc.close();
            doc.title = title;
            doc.querySelector('style').textContent =
                `@page{size:${num(s.w)}mm ${num(s.h)}mm;margin:0}html,body{margin:0;padding:0}` +
                `img{display:block;width:${num(s.w)}mm;height:${num(s.h)}mm;break-after:page;page-break-after:always}img:last-child{break-after:auto;page-break-after:auto}`;
            const loads = urls.map((u) => new Promise((ok) => { const img = doc.createElement('img'); img.onload = ok; img.onerror = ok; img.src = u; doc.body.appendChild(img); }));
            Promise.all(loads).then(() => {
                const w = frame.contentWindow;
                w.addEventListener('afterprint', done, { once: true });
                w.focus();
                w.print();
                // Chrome's print() blocks until the window closes; others return at once — afterprint ends it.
                setTimeout(done, 60000);
            });
        } catch (e) { frame.remove(); reject(e); }
    });
}

/** A label canvas as a PNG blob: URL. */
export const canvasUrl = (c: HTMLCanvasElement): Promise<string> =>
    new Promise((ok) => c.toBlob((b) => ok(b ? URL.createObjectURL(b) : ''), 'image/png'));
