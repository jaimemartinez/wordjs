// @ts-nocheck — backend plugin client source; bundled by the plugin loader, not type-checked by the frontend.
"use client";

/**
 * «Imprimir stickers» (2.36.3) — one dialog for the printable stickers, where whoever prints chooses what: everyone,
 * one locality, or the people they tick (a search and a box per person; «one person» is one tick). The count is
 * shown before printing, and the button says it. Printing is one PDF with one label per page at the label's
 * size (POST /badges/ticket, sheet 'sticker', then the core portal's file route). Opened from «Personas»; it starts
 * on what the list shows: the search's people ticked, else the chosen locality, else everyone.
 *
 * 2.36.40: printed from here onto a label printer (lib/labelPrinter): the label size is chosen here (presets or
 * any width × height, remembered by this browser) and each sticker — or the badge itself — is fitted onto it.
 * «USB directo» connects to the printer from the page and sends TSPL (no driver, no print window); «Ventana de
 * impresión» prints through the browser, one label per page. «Abrir PDF» keeps the file as before.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { LAYER } from "../lib/overlay";
import { badgesApi, openBadgeFileFrom } from "../lib/badges";
import {
    LABEL_MM, LABEL_PRESETS, UsbBlocked, canvasUrl, connectUsb, fetchTicketPdf, forgetUsb, labelPresetOf, loadLabel, normalizeLabel,
    placeOnLabel, printViaDialog, reconnectUsb, renderLabels, saveLabel, sendUsb, tsplCalibrate, tsplLabel, tsplSetup, usbPrinter, usbSupported,
} from "../lib/labelPrinter";
import { bridgeSend, bridgeStatus, downloadBridge, isWindows } from "../lib/printBridge";
import { Select } from "../lib/Select";
import { Overlay } from "./Overlay";

export type StickerScope = 'all' | 'loc' | 'pick';
export type StickerPerson = { id: number; name: string; place: string; loc: string; code?: string };

const fold = (s: any) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const btn = 'min-h-[44px] px-4 rounded-2xl font-black text-[11px] uppercase tracking-widest inline-flex items-center justify-center gap-2 disabled:opacity-50';
const ghost = `${btn} bg-white border-2 border-gray-100 text-gray-700 hover:border-blue-400`;
const primary = `${btn} bg-gray-900 text-white hover:bg-blue-600`;
const input = 'w-full border-2 border-gray-100 rounded-xl px-3 py-2.5 bg-gray-50/40 focus:bg-white focus:border-blue-500 outline-none text-sm text-gray-900 font-medium';
const label = 'block text-[10px] font-black uppercase tracking-widest text-gray-500 mb-1.5';
const seg = (on: boolean) => `flex-1 min-h-[40px] px-2 rounded-xl text-[11px] font-black uppercase tracking-widest border-2 ${on ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-gray-100 text-gray-500 hover:border-gray-300'}`;

/** Who a scope prints, in the list's order: everyone, a locality's people, or the ticked ones. */
export function stickerIdsOf(people: StickerPerson[], scope: StickerScope, loc: string, picked: Set<number>): number[] {
    if (scope === 'loc') return loc ? people.filter((p) => p.loc === loc).map((p) => p.id) : [];
    if (scope === 'pick') return people.filter((p) => picked.has(p.id)).map((p) => p.id);
    return people.map((p) => p.id);
}

/** The request for a scope: the server's own scopes where they fit (everyone, a locality), else the ids. */
export function stickerRequestOf(scope: StickerScope, loc: string, ids: number[]) {
    if (scope === 'all') return { all: true };
    if (scope === 'loc') return { location_id: Number(loc) };
    return ids.length === 1 ? { inscription_id: ids[0] } : { inscription_ids: ids };
}

/** A test label: its outline 1 mm in, a cross at the centre and its size — to check size, gap and darkness. */
function testLabel(s: any): HTMLCanvasElement {
    const k = s.dpi / 25.4;
    const c = document.createElement('canvas');
    c.width = Math.round(s.w * k); c.height = Math.round(s.h * k);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = '#000'; ctx.lineWidth = Math.max(2, Math.round(0.5 * k));
    ctx.strokeRect(k, k, c.width - 2 * k, c.height - 2 * k);
    ctx.beginPath();
    ctx.moveTo(c.width / 2 - 8 * k, c.height / 2); ctx.lineTo(c.width / 2 + 8 * k, c.height / 2);
    ctx.moveTo(c.width / 2, c.height / 2 - 8 * k); ctx.lineTo(c.width / 2, c.height / 2 + 8 * k);
    ctx.stroke();
    ctx.fillStyle = '#000'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.font = `bold ${Math.round(5 * k)}px sans-serif`;
    ctx.fillText(`${s.w} × ${s.h} mm`, c.width / 2, 4 * k);
    ctx.font = `${Math.round(3 * k)}px sans-serif`;
    ctx.fillText(`${s.dpi} dpi · ${s.darkness}`, c.width / 2, 10.5 * k);
    return c;
}

export function StickerPrint({ conferenceId, people, locations, tx, addToast, size, badgeSize, max = 1000, initial, layer = LAYER.modal, onClose }: {
    conferenceId: number; people: StickerPerson[]; locations: any[]; tx: (k: string, f: string) => string; addToast: (m: string, t?: string) => void;
    size?: { w: number; h: number } | null; badgeSize?: { w: number; h: number } | null; max?: number;
    initial?: { scope?: StickerScope; loc?: string; picked?: number[] }; layer?: number; onClose: () => void;
}) {
    const [scope, setScope] = useState<StickerScope>(initial?.scope || 'all');
    const [loc, setLoc] = useState<string>(initial?.loc || '');
    const [picked, setPicked] = useState<Set<number>>(() => new Set(initial?.picked || []));
    const [q, setQ] = useState('');
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState('');
    // 2.36.40: the label printer — settings remembered by this browser, the USB printer it is connected to.
    const [ls, setLs] = useState(() => loadLabel(size));
    const set = (patch: any) => setLs((cur) => { const next = normalizeLabel({ ...cur, ...patch }, size); saveLabel(next); return next; });
    const [printer, setPrinter] = useState<string>(() => (usbPrinter() ? usbPrinter().name : ''));
    const [progress, setProgress] = useState<{ i: number; n: number } | null>(null);
    const [custom, setCustom] = useState(() => !labelPresetOf(ls));
    const cancelRef = useRef(false);
    // Windows: the print bridge (lib/printBridge) — looked for while the dialog is open, so opening it is enough.
    const win = useMemo(() => isWindows(), []);
    const [bridge, setBridge] = useState<{ id: string; name: string }[] | null>(null);
    const [bridgeId, setBridgeId] = useState('');
    useEffect(() => {
        let alive = true;
        if (ls.route === 'usb' && usbSupported() && !usbPrinter()) reconnectUsb().then((p) => { if (alive && p) setPrinter(p.name); }).catch(() => { /* not allowed yet */ });
        if (ls.route !== 'usb' || !win) return () => { alive = false; };
        let timer: any = null;
        const look = async () => {
            const list = await bridgeStatus();
            if (!alive) return;
            setBridge(list);
            setBridgeId((cur) => (list && list.some((x) => x.id === cur) ? cur : (list && list[0] ? list[0].id : '')));
            timer = setTimeout(look, list && list.length ? 10000 : 3000);
        };
        look();
        return () => { alive = false; if (timer) clearTimeout(timer); };
    }, [ls.route, win]);
    const viaBridge = !!(win && bridge && bridge.some((x) => x.id === bridgeId));
    const bridgeName = viaBridge ? bridge.find((x) => x.id === bridgeId).name : '';

    const ids = useMemo(() => stickerIdsOf(people, scope, loc, picked), [people, scope, loc, picked]);
    const found = useMemo(() => {
        const needle = fold(q.trim());
        return needle ? people.filter((p) => fold(`${p.name} ${p.place} ${p.code || ''}`).includes(needle)) : people;
    }, [people, q]);
    const countOf = (id: string) => people.filter((p) => p.loc === id).length;
    const n = ids.length;
    const t = (k: string, f: string, v: Record<string, any> = {}) => Object.entries(v).reduce((s, [a, b]) => s.split(`{${a}}`).join(String(b)), tx(k, f));
    const toggle = (id: number, on: boolean) => setPicked((cur) => { const s = new Set(cur); if (on) s.add(id); else s.delete(id); return s; });
    const allFound = found.length > 0 && found.every((p) => picked.has(p.id));

    const check = (): boolean => {
        if (busy) return false;
        if (!n) { setErr(scope === 'loc' ? tx('badges.print.noloc', 'Escoge una localidad.') : tx('badges.print.empty', 'Escoge al menos una persona.')); return false; }
        if (n > max) { setErr(t('badges.print.max', 'Máximo {n} stickers por PDF: escoge una localidad o menos personas.', { n: max })); return false; }
        return true;
    };
    // «Abrir PDF»: the file, as before 2.36.40 (the new tab is opened inside the tap, before the ticket is asked for).
    const openPdf = () => {
        if (!check()) return;
        setBusy(true); setErr('');
        openBadgeFileFrom(async () => (await badgesApi.ticket(conferenceId, stickerRequestOf(scope, loc, ids), ls.design)).d)
            .then(() => { addToast(t('badges.print.done', '{n} stickers listos para imprimir.', { n }), 'success'); onClose(); })
            .catch((e: any) => { setErr(e?.message || 'Error'); setBusy(false); });
    };

    const usbFailed = (e: any) => {
        if (e instanceof UsbBlocked) { setErr(tx('badges.label.usb.blocked', 'El sistema no deja que la página use esta impresora por USB. Usa «Ventana de impresión».')); return; }
        if (e && e.name === 'NotFoundError') return; // the picker was closed without choosing
        setErr(e?.message || 'Error');
    };
    const connect = async () => {
        setErr('');
        try { const p = await connectUsb(); setPrinter(p.name); } catch (e) { usbFailed(e); }
    };
    const disconnect = async () => { await forgetUsb(); setPrinter(''); };
    // Where the bytes go: the Windows bridge's printer, else the WebUSB printer.
    const needPrinter = async (): Promise<(data: Uint8Array) => Promise<void>> => {
        if (viaBridge) { const id = bridgeId; return (data) => bridgeSend(id, data); }
        const p = usbPrinter() || await reconnectUsb();
        if (!p) throw new Error(win ? tx('badges.label.bridge.none', 'Abre el puente de impresión y conecta la impresora.') : tx('badges.label.usb.none', 'Conecta la impresora primero («Conectar impresora»).'));
        setPrinter(p.name);
        return (data) => sendUsb(p, data);
    };
    const printTest = async () => {
        if (busy) return;
        setBusy(true); setErr('');
        try {
            if (ls.route === 'usb') { const send = await needPrinter(); await send(tsplSetup(ls)); await send(tsplLabel(testLabel(ls))); }
            else await printViaDialog([await canvasUrl(testLabel(ls))], ls, tx('badges.label.test', 'Etiqueta de prueba'));
        } catch (e) { usbFailed(e); } finally { setBusy(false); }
    };

    const calibrate = async () => {
        if (busy) return;
        setBusy(true); setErr('');
        try { const send = await needPrinter(); await send(tsplCalibrate(ls)); addToast(tx('badges.label.calibrated', 'Calibrando: la impresora avanza unas etiquetas y aprende su tamaño.'), 'success'); }
        catch (e) { usbFailed(e); } finally { setBusy(false); }
    };

    // «Imprimir»: the PDF of the scope, each page fitted onto the label, then to the printer (USB) or the print window.
    const print = async () => {
        if (!check()) return;
        setBusy(true); setErr(''); cancelRef.current = false;
        try {
            const send = ls.route === 'usb' ? await needPrinter() : null;
            const d = (await badgesApi.ticket(conferenceId, stickerRequestOf(scope, loc, ids), ls.design)).d;
            const bytes = await fetchTicketPdf(d);
            setProgress({ i: 0, n });
            let sent = 0;
            if (send) {
                await send(tsplSetup(ls));
                await renderLabels(bytes, ls, async (i, total, c) => {
                    if (cancelRef.current) throw new Error(tx('badges.label.cancelled', 'Impresión detenida.'));
                    await send(tsplLabel(c));
                    sent = i + 1; setProgress({ i: sent, n: total });
                });
                addToast(sent === 1 ? tx('badges.label.sent.one', '1 etiqueta enviada a la impresora.') : t('badges.label.sent', '{n} etiquetas enviadas a la impresora.', { n: sent }), 'success');
            } else {
                const urls: string[] = [];
                await renderLabels(bytes, ls, async (i, total, c) => { urls.push(await canvasUrl(c)); sent = i + 1; setProgress({ i: sent, n: total }); });
                await printViaDialog(urls, ls, tx('badges.print.title', 'Imprimir stickers'));
            }
            onClose();
        } catch (e) { usbFailed(e); setBusy(false); } finally { setProgress(null); }
    };

    const design = ls.design === 'sticker' ? (size || { w: 62, h: 100 }) : (badgeSize || { w: 85.6, h: 54 });
    const at = placeOnLabel(design.w, design.h, ls);
    const pk = Math.min(140 / ls.w, 150 / ls.h), pw = ls.w * pk, ph = ls.h * pk;
    const preset = custom ? 'custom' : (labelPresetOf(ls)?.id || 'custom');
    const usbOk = usbSupported();
    const ready = viaBridge || !!printer;

    return (
        <Overlay layer={layer} onBackdrop={busy ? undefined : onClose} onEscape={busy ? undefined : onClose}>
            <div role="dialog" aria-modal="true" aria-labelledby="sticker-print-title" data-sticker-print=""
                className="bg-white rounded-[32px] shadow-2xl w-full max-w-lg border border-gray-100 overflow-hidden flex flex-col max-h-[92dvh]">
                <div className="bg-gray-50/50 px-5 sm:px-7 py-4 border-b border-gray-100 flex items-center justify-between gap-3">
                    <h2 id="sticker-print-title" className="font-black text-xl text-gray-900 italic tracking-tighter">
                        <i className="fa-solid fa-note-sticky mr-2 text-gray-400" aria-hidden="true"></i>{tx('badges.print.title', 'Imprimir stickers')}
                    </h2>
                    <button type="button" onClick={onClose} aria-label={tx('close', 'Cerrar')} className="inline-flex w-10 h-10 shrink-0 items-center justify-center rounded-full text-gray-400 hover:bg-gray-100 hover:text-gray-700">
                        <i className="fa-solid fa-xmark" aria-hidden="true"></i>
                    </button>
                </div>
                <div className="px-5 sm:px-7 py-5 space-y-4 overflow-y-auto">
                    <div>
                        <span className={label} id="sticker-scope-label">{tx('badges.print.scope', 'Qué imprimir')}</span>
                        <div className="flex gap-2" role="radiogroup" aria-labelledby="sticker-scope-label">
                            {(['all', 'loc', 'pick'] as StickerScope[]).map((k) => (
                                <button key={k} type="button" role="radio" aria-checked={scope === k} className={seg(scope === k)} data-sticker-scope={k}
                                    onClick={() => { setScope(k); setErr(''); }}>
                                    {k === 'all' ? t('badges.print.all', 'Todos ({n})', { n: people.length }) : k === 'loc' ? tx('badges.print.loc', 'Una localidad') : tx('badges.print.pick', 'Escoger personas')}
                                </button>
                            ))}
                        </div>
                    </div>

                    {scope === 'loc' && (
                        <div>
                            <label className={label} htmlFor="sticker-loc">{tx('badges.print.loc.label', 'Localidad')}</label>
                            <Select id="sticker-loc" className={input} value={loc} onChange={(e) => { setLoc(e.target.value); setErr(''); }}>
                                <option value="">{tx('badges.print.loc.choose', 'Escoge una localidad…')}</option>
                                {locations.map((l) => <option key={l.id} value={String(l.id)}>{`${l.name} (${countOf(String(l.id))})`}</option>)}
                            </Select>
                        </div>
                    )}

                    {scope === 'pick' && (
                        <div className="space-y-2" data-sticker-pick="">
                            <label className="sr-only" htmlFor="sticker-q">{tx('badges.print.search', 'Buscar por nombre, localidad o código')}</label>
                            <input id="sticker-q" type="search" className={input} value={q} placeholder={tx('badges.print.search', 'Buscar por nombre, localidad o código')}
                                onChange={(e) => setQ(e.target.value)} autoComplete="off" />
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-bold">
                                <span className="text-gray-600" data-sticker-picked={picked.size}>{t('badges.print.selected', '{n} escogidas', { n: picked.size })}</span>
                                <span className="flex gap-3">
                                    <button type="button" className="text-blue-700 underline disabled:opacity-50 disabled:no-underline" disabled={!found.length || allFound}
                                        onClick={() => setPicked((cur) => { const s = new Set(cur); for (const p of found) s.add(p.id); return s; })} data-sticker-pick-shown="">
                                        {t('badges.print.selectShown', 'Marcar los que se ven ({n})', { n: found.length })}
                                    </button>
                                    <button type="button" className="text-gray-600 underline disabled:opacity-50 disabled:no-underline" disabled={!picked.size} onClick={() => setPicked(new Set())} data-sticker-pick-clear="">
                                        {tx('badges.print.clear', 'Quitar todas')}
                                    </button>
                                </span>
                            </div>
                            <ul className="border-2 border-gray-100 rounded-2xl divide-y divide-gray-100 max-h-[40dvh] overflow-y-auto" aria-label={tx('badges.print.pick', 'Escoger personas')}>
                                {found.length === 0 && <li className="px-4 py-3 text-sm text-gray-500">{tx('badges.print.nomatch', 'Nadie coincide con la búsqueda.')}</li>}
                                {found.map((p) => (
                                    <li key={p.id}>
                                        <label className="flex items-center gap-3 px-4 py-2.5 cursor-pointer hover:bg-gray-50" data-sticker-person={p.id}>
                                            <input type="checkbox" className="w-5 h-5 shrink-0 accent-blue-600" checked={picked.has(p.id)} onChange={(e) => { toggle(p.id, e.target.checked); setErr(''); }} />
                                            <span className="min-w-0">
                                                <span className="block text-sm font-bold text-gray-900 truncate">{p.name}</span>
                                                {p.place && <span className="block text-[11px] text-gray-500 truncate">{p.place}</span>}
                                            </span>
                                        </label>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    {/* 2.36.40: the label printer. */}
                    <div className="space-y-3 border-2 border-gray-100 rounded-2xl p-4" data-label-printer="">
                        <div>
                            <span className={label} id="label-design-label">{tx('badges.label.design', 'Diseño')}</span>
                            <div className="flex gap-2" role="radiogroup" aria-labelledby="label-design-label">
                                {(['sticker', 'single'] as const).map((k) => (
                                    <button key={k} type="button" role="radio" aria-checked={ls.design === k} className={seg(ls.design === k)} data-label-design={k} onClick={() => set({ design: k })}>
                                        {k === 'sticker' ? tx('badges.label.design.sticker', 'Sticker') : tx('badges.label.design.badge', 'Escarapela')}
                                    </button>
                                ))}
                            </div>
                        </div>
                        <div className="flex gap-4 items-start">
                            <div className="flex-1 min-w-0 space-y-3">
                                <div>
                                    <label className={label} htmlFor="label-size">{tx('badges.label.size', 'Tamaño de la etiqueta')}</label>
                                    <Select id="label-size" className={input} value={preset} data-label-size=""
                                        onChange={(e) => {
                                            const p = LABEL_PRESETS.find((x) => x.id === e.target.value);
                                            if (p) { setCustom(false); set({ w: p.w, h: p.h }); } else setCustom(true);
                                        }}>
                                        {LABEL_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                                        <option value="custom">{tx('badges.label.size.custom', 'Otro tamaño…')}</option>
                                    </Select>
                                </div>
                                {preset === 'custom' && (
                                    <div className="grid grid-cols-2 gap-2" data-label-custom="">
                                        <div>
                                            <label className={label} htmlFor="label-w">{tx('badges.label.w', 'Ancho (mm)')}</label>
                                            <input id="label-w" type="number" inputMode="decimal" min={LABEL_MM.min} max={LABEL_MM.max} step="0.5" className={input}
                                                defaultValue={ls.w} key={`w${ls.w}`} onBlur={(e) => set({ w: e.target.value })} />
                                        </div>
                                        <div>
                                            <label className={label} htmlFor="label-h">{tx('badges.label.h', 'Alto (mm)')}</label>
                                            <input id="label-h" type="number" inputMode="decimal" min={LABEL_MM.min} max={LABEL_MM.max} step="0.5" className={input}
                                                defaultValue={ls.h} key={`h${ls.h}`} onBlur={(e) => set({ h: e.target.value })} />
                                        </div>
                                    </div>
                                )}
                            </div>
                            {/* What lands on the label: the design's box, fitted and turned as it will print. */}
                            <div className="shrink-0 flex flex-col items-center gap-1 pt-5" aria-hidden="true">
                                <div className="relative bg-white border-2 border-gray-300 rounded-md" style={{ width: pw, height: ph }} data-label-preview="">
                                    <div className="absolute bg-blue-100 border border-blue-400 rounded-sm" style={{ left: at.x * pk, top: at.y * pk, width: at.w * pk, height: at.h * pk }}></div>
                                </div>
                                <span className="text-[10px] font-bold text-gray-500">{`${ls.w} × ${ls.h} mm`}</span>
                            </div>
                        </div>

                        <div>
                            <span className={label} id="label-route-label">{tx('badges.label.route', 'Impresora')}</span>
                            <div className="flex gap-2" role="radiogroup" aria-labelledby="label-route-label">
                                <button type="button" role="radio" aria-checked={ls.route === 'usb'} className={seg(ls.route === 'usb')} data-label-route="usb" onClick={() => set({ route: 'usb' })}>
                                    <i className="fa-brands fa-usb mr-1" aria-hidden="true"></i>{tx('badges.label.route.usb', 'USB directo')}
                                </button>
                                <button type="button" role="radio" aria-checked={ls.route === 'dialog'} className={seg(ls.route === 'dialog')} data-label-route="dialog" onClick={() => set({ route: 'dialog' })}>
                                    <i className="fa-solid fa-print mr-1" aria-hidden="true"></i>{tx('badges.label.route.dialog', 'Ventana de impresión')}
                                </button>
                            </div>
                        </div>
                        {ls.route === 'usb' && win && (
                            viaBridge ? (
                                <div className="flex flex-wrap items-center gap-2" data-label-bridge="on">
                                    <span className="text-xs font-bold text-emerald-700" data-label-printer-name={bridgeName}>
                                        <i className="fa-solid fa-circle-check mr-1" aria-hidden="true"></i>{bridgeName}
                                    </span>
                                    {bridge.length > 1 && (
                                        <Select className={`${input} !w-auto`} value={bridgeId} onChange={(e) => setBridgeId(e.target.value)} aria-label={tx('badges.label.route', 'Impresora')}>
                                            {bridge.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                                        </Select>
                                    )}
                                    <span className="text-[10px] font-bold text-gray-500">{tx('badges.label.bridge.on', 'por el puente de impresión')}</span>
                                </div>
                            ) : (
                                <div className="text-[11px] text-gray-700 bg-gray-50 border border-gray-100 rounded-2xl px-4 py-3 space-y-2" data-label-bridge={bridge ? 'empty' : 'off'}>
                                    <p className="font-black">{tx('badges.label.bridge.title', 'Puente de impresión para Windows')}</p>
                                    <p>{bridge
                                        ? tx('badges.label.bridge.empty', 'El puente está abierto pero no ve ninguna impresora USB: conéctala y enciéndela.')
                                        : tx('badges.label.bridge.help', 'Windows no deja que una página use una impresora USB. Descarga el puente, ábrelo con doble clic y déjalo abierto mientras imprimes: no se instala, no pide administrador ni el controlador de la impresora. Esta ventana lo encuentra sola.')}</p>
                                    {!bridge && (
                                        <button type="button" className={ghost} onClick={() => { try { downloadBridge(); } catch (e) { setErr(e?.message || 'Error'); } }} data-label-bridge-download="">
                                            <i className="fa-solid fa-download" aria-hidden="true"></i>{tx('badges.label.bridge.download', 'Descargar puente (Windows)')}
                                        </button>
                                    )}
                                </div>
                            )
                        )}
                        {ls.route === 'usb' && !win && !usbOk && (
                            <p className="text-[11px] font-bold text-amber-800 bg-amber-50 border border-amber-100 rounded-2xl px-4 py-3" data-label-usb-unsupported="">
                                {tx('badges.label.usb.unsupported', 'Este navegador no conecta impresoras por USB: usa Chrome o Edge en un computador, o «Ventana de impresión».')}
                            </p>
                        )}
                        {ls.route === 'usb' && !win && usbOk && (
                            <div className="flex flex-wrap items-center gap-2" data-label-usb="">
                                <span className={`text-xs font-bold ${printer ? 'text-emerald-700' : 'text-gray-500'}`} data-label-printer-name={printer}>
                                    <i className={`fa-solid ${printer ? 'fa-circle-check' : 'fa-plug'} mr-1`} aria-hidden="true"></i>
                                    {printer || tx('badges.label.usb.off', 'Sin impresora conectada')}
                                </span>
                                <span className="flex-1"></span>
                                {printer
                                    ? <button type="button" className={ghost} disabled={busy} onClick={disconnect} data-label-disconnect="">{tx('badges.label.usb.disconnect', 'Desconectar')}</button>
                                    : <button type="button" className={ghost} disabled={busy} onClick={connect} data-label-connect=""><i className="fa-brands fa-usb" aria-hidden="true"></i>{tx('badges.label.usb.connect', 'Conectar impresora')}</button>}
                            </div>
                        )}
                        {ls.route === 'dialog' && (
                            <p className="text-[11px] text-gray-600 bg-gray-50 border border-gray-100 rounded-2xl px-4 py-3">{tx('badges.label.dialog.hint', 'Necesita el controlador de la impresora. En la ventana escoge la impresora de etiquetas, el papel del mismo tamaño, «Márgenes: ninguno» y «Escala: 100 %».')}</p>
                        )}

                        <details className="text-xs" data-label-advanced="">
                            <summary className="cursor-pointer font-black uppercase tracking-widest text-[10px] text-gray-500">{tx('badges.label.advanced', 'Ajustes de la impresora')}</summary>
                            <div className="grid grid-cols-2 gap-2 pt-3">
                                <div>
                                    <label className={label} htmlFor="label-fit">{tx('badges.label.fit', 'Tamaño del diseño')}</label>
                                    <Select id="label-fit" className={input} value={ls.fit} onChange={(e) => set({ fit: e.target.value })}>
                                        <option value="fit">{tx('badges.label.fit.fit', 'Ajustar a la etiqueta')}</option>
                                        <option value="actual">{tx('badges.label.fit.actual', 'Tamaño real')}</option>
                                    </Select>
                                </div>
                                <div>
                                    <label className={label} htmlFor="label-rotate">{tx('badges.label.rotate', 'Girar')}</label>
                                    <Select id="label-rotate" className={input} value={String(ls.rotate)} onChange={(e) => set({ rotate: e.target.value === 'auto' ? 'auto' : Number(e.target.value) })}>
                                        <option value="auto">{tx('badges.label.rotate.auto', 'Automático')}</option>
                                        <option value="0">0°</option>
                                        <option value="90">90°</option>
                                    </Select>
                                </div>
                                {ls.route === 'usb' && (<>
                                    <div>
                                        <label className={label} htmlFor="label-gap">{tx('badges.label.gap', 'Separación (mm)')}</label>
                                        <input id="label-gap" type="number" inputMode="decimal" min={0} max={20} step="0.5" className={input} defaultValue={ls.gap} key={`g${ls.gap}`} onBlur={(e) => set({ gap: e.target.value })} />
                                    </div>
                                    <div>
                                        <label className={label} htmlFor="label-dpi">{tx('badges.label.dpi', 'Resolución')}</label>
                                        <Select id="label-dpi" className={input} value={String(ls.dpi)} onChange={(e) => set({ dpi: Number(e.target.value) })}>
                                            <option value="203">203 dpi</option>
                                            <option value="300">300 dpi</option>
                                        </Select>
                                    </div>
                                    <div>
                                        <label className={label} htmlFor="label-dark">{tx('badges.label.darkness', 'Oscuridad (0–15)')}</label>
                                        <input id="label-dark" type="number" min={0} max={15} step="1" className={input} defaultValue={ls.darkness} key={`d${ls.darkness}`} onBlur={(e) => set({ darkness: e.target.value })} />
                                    </div>
                                    <div>
                                        <label className={label} htmlFor="label-speed">{tx('badges.label.speed', 'Velocidad (pulg/s)')}</label>
                                        <input id="label-speed" type="number" min={1} max={8} step="1" className={input} defaultValue={ls.speed} key={`s${ls.speed}`} onBlur={(e) => set({ speed: e.target.value })} />
                                    </div>
                                    <div>
                                        <label className={label} htmlFor="label-dx">{tx('badges.label.dx', 'Mover a la derecha (mm)')}</label>
                                        <input id="label-dx" type="number" inputMode="decimal" min={0} max={30} step="0.5" className={input} defaultValue={ls.dx} key={`x${ls.dx}`} onBlur={(e) => set({ dx: e.target.value })} />
                                    </div>
                                    <div>
                                        <label className={label} htmlFor="label-dy">{tx('badges.label.dy', 'Mover hacia abajo (mm)')}</label>
                                        <input id="label-dy" type="number" inputMode="decimal" min={-10} max={10} step="0.5" className={input} defaultValue={ls.dy} key={`y${ls.dy}`} onBlur={(e) => set({ dy: e.target.value })} />
                                    </div>
                                    <p className="col-span-2 text-[11px] text-gray-500">{tx('badges.label.offset.hint', 'Si la etiqueta de prueba sale corrida, muévela aquí. Un rollo nuevo: «Calibrar» primero.')}</p>
                                    <label className="col-span-2 flex items-center gap-2 font-bold text-gray-700">
                                        <input type="checkbox" className="w-5 h-5 accent-blue-600" checked={ls.flip} onChange={(e) => set({ flip: e.target.checked })} />
                                        {tx('badges.label.flip', 'Imprimir al revés (180°)')}
                                    </label>
                                </>)}
                            </div>
                            <div className="mt-3 flex gap-2">
                                {ls.route === 'usb' && (
                                    <button type="button" className={`${ghost} flex-1`} disabled={busy || !ready} onClick={calibrate} data-label-calibrate="">
                                        <i className="fa-solid fa-ruler-vertical" aria-hidden="true"></i>{tx('badges.label.calibrate', 'Calibrar')}
                                    </button>
                                )}
                                <button type="button" className={`${ghost} flex-1`} disabled={busy || (ls.route === 'usb' && !ready)} onClick={printTest} data-label-test="">
                                    <i className="fa-solid fa-vial" aria-hidden="true"></i>{tx('badges.label.test', 'Etiqueta de prueba')}
                                </button>
                            </div>
                        </details>
                    </div>
                    {err && <p className="text-xs font-bold text-rose-700" role="alert" data-sticker-error="">{err}</p>}
                </div>
                <div className="px-5 sm:px-7 py-4 border-t border-gray-100 bg-gray-50/50 space-y-3">
                    <p className="text-xs font-bold text-gray-700" data-sticker-count={n} aria-live="polite">
                        {progress
                            ? t('badges.label.progress', 'Imprimiendo {i} de {n}…', { i: progress.i, n: progress.n })
                            : n === 1 ? t('badges.print.count.one', 'Se imprimirá 1 sticker en una etiqueta de {w} × {h} mm.', { w: ls.w, h: ls.h })
                            : t('badges.print.count', 'Se imprimirán {n} stickers, uno por página de {w} × {h} mm.', { n, w: ls.w, h: ls.h })}
                    </p>
                    <div className="flex flex-wrap justify-end gap-2">
                        {progress && ls.route === 'usb'
                            ? <button type="button" className={ghost} onClick={() => { cancelRef.current = true; }} data-label-stop="">{tx('badges.label.stop', 'Detener')}</button>
                            : <button type="button" className={ghost} onClick={onClose}>{tx('cancel', 'Cancelar')}</button>}
                        <button type="button" className={ghost} disabled={busy || !n} onClick={openPdf} data-sticker-pdf="">
                            <i className="fa-solid fa-file-pdf" aria-hidden="true"></i>{tx('badges.label.pdf', 'Abrir PDF')}
                        </button>
                        <button type="button" className={primary} disabled={busy || !n || (ls.route === 'usb' && !ready)} onClick={print} data-sticker-go="">
                            <i className={`fa-solid ${busy ? 'fa-spinner animate-spin' : 'fa-print'}`} aria-hidden="true"></i>
                            {n === 1 ? tx('badges.print.go.one', 'Imprimir 1 sticker') : t('badges.print.go', 'Imprimir {n} stickers', { n })}
                        </button>
                    </div>
                </div>
            </div>
        </Overlay>
    );
}

export default StickerPrint;
