// @ts-nocheck — backend plugin client source; bundled by the plugin loader, not type-checked by the frontend.
"use client";

/**
 * «Excel de hospedaje» (2.36.67): who sleeps where, with the columns the admin picks and orders, in one of two
 * layouts — «Por localidad» (one table: location, name, sex, age, family, hotel, address, room…) or «Por hotel ›
 * habitación» (a bold line per hotel and per room, then its people). Filters by location and hotel; the choice
 * (columns per layout, options) is remembered per conference on this device. The sheet is built by
 * lib/lodgingReport (pure). Opened from «Asignación» and «Hoteles y habitaciones» (Reportes permission).
 */
import React, { useEffect, useMemo, useState } from "react";
import { useToast } from "../../../../../frontend/src/contexts/ToastContext";
import { conferenceApi } from "../lib/conference";
import { buildXlsx, downloadXlsx } from "../lib/xlsx";
import { exportFilename } from "../lib/exports";
import { buildLodgingReport, defaultLodgingKeys, lodgingColumns, lodgingPeople, type LodgingLayout } from "../lib/lodgingReport";
import { Overlay } from "./Overlay";
import { Select } from "../lib/Select";
import { usePerms } from "./perms";
import { useTx } from "./MealScanner";

const LAYOUTS: { key: LodgingLayout; icon: string; label: string; help: string }[] = [
    { key: 'location', icon: 'fa-table-list', label: 'Por localidad', help: 'Una sola tabla ordenada por localidad, hotel y habitación (con filtros en Excel).' },
    { key: 'hotel', icon: 'fa-hotel', label: 'Por hotel › habitación', help: 'Cada hotel y cada habitación en una línea en negrita, con sus personas debajo.' },
];

export function LodgingExcelModal({ conferenceId, slug, onClose }: { conferenceId: number; slug?: string; onClose: () => void }) {
    const tx = useTx();
    const { addToast } = useToast();
    // The registration codes reach the browser only with Inscripciones › ver.
    const canCodes = usePerms().can('inscriptions');
    const storeKey = `cm:lodgingexcel:${conferenceId}`;
    const [loading, setLoading] = useState(true);
    const [fields, setFields] = useState<any[]>([]);
    const [people, setPeople] = useState<any[]>([]);
    const [hotels, setHotels] = useState<any[]>([]);
    const [locations, setLocations] = useState<any[]>([]);
    const [layout, setLayout] = useState<LodgingLayout>('location');
    // The columns of each layout, kept apart: switching the layout never loses the other's choice.
    const [keys, setKeys] = useState<Record<LodgingLayout, string[]>>({ location: [], hotel: [] });
    const [locationId, setLocationId] = useState('');
    const [hotelId, setHotelId] = useState('');
    const [includeWaiting, setIncludeWaiting] = useState(true);
    const [includeEmptyRooms, setIncludeEmptyRooms] = useState(false);

    useEffect(() => {
        let alive = true;
        Promise.all([conferenceApi.getFields(conferenceId), conferenceApi.getInscriptions(conferenceId), conferenceApi.getHotels(conferenceId), conferenceApi.getLocations(conferenceId)])
            .then(([f, p, h, l]) => {
                if (!alive) return;
                setFields(f || []); setPeople(p || []); setHotels(h || []); setLocations((l && l.locations) || []);
                const offered = new Set(lodgingColumns(f || []).filter(c => canCodes || c.key !== 'reg_code').map(c => c.key));
                let saved: any = null;
                try { saved = JSON.parse(localStorage.getItem(storeKey) || 'null'); } catch { saved = null; }
                const pick = (lay: LodgingLayout) => {
                    const s = Array.isArray(saved?.keys?.[lay]) ? saved.keys[lay].filter((k: string) => offered.has(k)) : [];
                    return s.length ? s : defaultLodgingKeys(f || [], lay).filter(k => offered.has(k));
                };
                setKeys({ location: pick('location'), hotel: pick('hotel') });
                if (saved?.layout === 'hotel' || saved?.layout === 'location') setLayout(saved.layout);
                if (typeof saved?.includeWaiting === 'boolean') setIncludeWaiting(saved.includeWaiting);
                if (typeof saved?.includeEmptyRooms === 'boolean') setIncludeEmptyRooms(saved.includeEmptyRooms);
            })
            .catch((e: any) => addToast(e?.message || 'Error', 'error'))
            .finally(() => { if (alive) setLoading(false); });
        return () => { alive = false; };
    }, [conferenceId]);

    const columns = useMemo(() => lodgingColumns(fields).filter(c => canCodes || c.key !== 'reg_code'), [fields, canCodes]);
    const selected = keys[layout] || [];
    const label = (k: string) => columns.find(c => c.key === k)?.label || k;
    const setSelected = (fn: (s: string[]) => string[]) => setKeys(all => ({ ...all, [layout]: fn(all[layout] || []) }));
    const toggle = (k: string) => setSelected(s => s.includes(k) ? s.filter(x => x !== k) : [...s, k]);
    const move = (i: number, d: number) => setSelected(s => {
        const j = i + d;
        if (j < 0 || j >= s.length) return s;
        const n = [...s]; [n[i], n[j]] = [n[j], n[i]]; return n;
    });

    const options = () => ({
        layout, hotels, people, fields, locations, columnKeys: selected,
        locationId: locationId ? Number(locationId) : null,
        hotelId: hotelId ? Number(hotelId) : null,
        includeWaiting, includeEmptyRooms,
    });
    // How many people the file lists (infants without a bed included).
    const count = useMemo(() => {
        if (loading) return 0;
        const roomHotel = new Map<number, number>();
        for (const h of hotels) for (const r of h.rooms || []) roomHotel.set(Number(r.id), Number(h.id));
        return lodgingPeople(people).filter(p =>
            (!locationId || Number(p.location_id) === Number(locationId))
            && (!hotelId ? (p.room_id != null || (layout === 'location' && includeWaiting)) : roomHotel.get(Number(p.room_id)) === Number(hotelId))).length;
    }, [loading, people, hotels, locationId, hotelId, layout, includeWaiting]);

    const generate = () => {
        if (!selected.length) { addToast(tx('lodgingx.none', 'Elige al menos una columna.'), 'warning'); return; }
        try { localStorage.setItem(storeKey, JSON.stringify({ keys, layout, includeWaiting, includeEmptyRooms })); } catch { /* private mode */ }
        try {
            const sheet = buildLodgingReport(options());
            const loc = locationId ? locations.find(l => Number(l.id) === Number(locationId))?.name : null;
            const hotel = hotelId ? hotels.find(h => Number(h.id) === Number(hotelId))?.name : null;
            const prefix = ['hospedaje', layout === 'hotel' ? 'por-hotel' : 'por-localidad', loc, hotel].filter(Boolean).join('-').toLowerCase();
            downloadXlsx(buildXlsx([sheet]), exportFilename(prefix, slug));
            addToast(tx('lodgingx.done', 'Excel generado'), 'success');
        } catch (e: any) {
            addToast(e?.message || 'Error', 'error');
        }
    };

    const input = 'w-full border-2 border-gray-100 rounded-xl px-3 py-2.5 bg-gray-50/30 focus:bg-white focus:border-blue-500 transition-all outline-none text-sm font-medium text-gray-900';
    return (
        <Overlay layer={2}>
            <div className="bg-white rounded-[40px] shadow-2xl w-full max-w-4xl border border-gray-100 overflow-hidden animate-in zoom-in-95 duration-200 max-h-[92vh] flex flex-col" role="dialog" aria-modal="true" data-testid="lodging-excel-modal">
                <div className="bg-gray-50/50 px-8 sm:px-10 py-6 border-b border-gray-100 flex items-start justify-between gap-4 shrink-0">
                    <div>
                        <h3 className="font-black text-2xl text-gray-900 italic tracking-tighter"><i className="fa-solid fa-file-excel text-emerald-600 mr-2"></i>{tx('lodgingx.title', 'Excel de hospedaje')}</h3>
                        <p className="text-[10px] text-gray-400 font-bold uppercase tracking-widest mt-1">{tx('lodgingx.subtitle', 'Quién duerme dónde: elige el formato, las columnas y su orden')}</p>
                    </div>
                    <button onClick={onClose} className="text-gray-400 hover:text-gray-600 transition-colors p-2 hover:bg-gray-100 rounded-2xl" aria-label={tx('close', 'Cerrar')}>
                        <i className="fa-solid fa-xmark text-xl"></i>
                    </button>
                </div>
                {loading ? (
                    <div className="text-center py-20"><div className="inline-block w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin"></div></div>
                ) : (
                    <div className="p-6 sm:p-10 space-y-6 overflow-y-auto">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="radiogroup" aria-label={tx('lodgingx.layout', 'Formato')}>
                            {LAYOUTS.map(l => (
                                <button key={l.key} type="button" role="radio" aria-checked={layout === l.key} onClick={() => setLayout(l.key)} data-layout={l.key}
                                    className={`text-left px-5 py-4 rounded-2xl border-2 transition-all ${layout === l.key ? 'border-emerald-500 bg-emerald-50/50' : 'border-gray-100 hover:border-gray-300'}`}>
                                    <span className="block text-sm font-black text-gray-900"><i className={`fa-solid ${l.icon} mr-2 text-emerald-600`}></i>{tx(`lodgingx.layout.${l.key}`, l.label)}</span>
                                    <span className="block text-[11px] text-gray-500 mt-1">{tx(`lodgingx.layout.${l.key}.help`, l.help)}</span>
                                </button>
                            ))}
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                            <div className="space-y-1.5">
                                <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1" htmlFor="lodgingx-loc">{tx('lodgingx.location', 'Localidad')}</label>
                                <Select id="lodgingx-loc" value={locationId} onChange={e => setLocationId(e.target.value)} className={input}>
                                    <option value="">{tx('lodgingx.all', 'Todas')}</option>
                                    {locations.map(l => <option key={l.id} value={String(l.id)}>{l.name}</option>)}
                                </Select>
                            </div>
                            <div className="space-y-1.5">
                                <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1" htmlFor="lodgingx-hotel">{tx('lodgingx.hotel', 'Hotel')}</label>
                                <Select id="lodgingx-hotel" value={hotelId} onChange={e => setHotelId(e.target.value)} className={input}>
                                    <option value="">{tx('lodgingx.all.hotels', 'Todos')}</option>
                                    {hotels.map(h => <option key={h.id} value={String(h.id)}>{h.name}</option>)}
                                </Select>
                            </div>
                            {layout === 'location'
                                ? <label className="flex items-center gap-3 sm:mt-6 px-4 py-2.5 rounded-xl border-2 border-gray-100 cursor-pointer">
                                    <input type="checkbox" checked={includeWaiting} disabled={!!hotelId} onChange={e => setIncludeWaiting(e.target.checked)} className="accent-blue-600 w-4 h-4" />
                                    <span className="text-sm font-bold text-gray-700">{tx('lodgingx.waiting', 'Incluir quienes esperan cama')}</span>
                                </label>
                                : <label className="flex items-center gap-3 sm:mt-6 px-4 py-2.5 rounded-xl border-2 border-gray-100 cursor-pointer">
                                    <input type="checkbox" checked={includeEmptyRooms} disabled={!!locationId} onChange={e => setIncludeEmptyRooms(e.target.checked)} className="accent-blue-600 w-4 h-4" />
                                    <span className="text-sm font-bold text-gray-700">{tx('lodgingx.empty', 'Incluir habitaciones vacías')}</span>
                                </label>}
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                            <div>
                                <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1 mb-2">{tx('lodgingx.available', 'Columnas disponibles')}</div>
                                <div className="rounded-2xl border border-gray-100 divide-y divide-gray-50 max-h-80 overflow-y-auto">
                                    {columns.map(c => (
                                        <label key={c.key} className="flex items-center gap-3 px-4 py-2.5 hover:bg-blue-50/40 cursor-pointer">
                                            <input type="checkbox" checked={selected.includes(c.key)} onChange={() => toggle(c.key)} className="accent-blue-600 w-4 h-4" data-col={c.key} />
                                            <span className="text-sm font-medium text-gray-800">{c.label}</span>
                                            {c.key.startsWith('field:') && <span className="ml-auto text-[9px] font-black uppercase tracking-widest text-gray-300">{tx('lodgingx.form', 'formulario')}</span>}
                                        </label>
                                    ))}
                                </div>
                            </div>
                            <div>
                                <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1 mb-2">
                                    {layout === 'hotel' ? tx('lodgingx.selected.hotel', 'Columnas de cada persona (en orden)') : tx('lodgingx.selected', 'Columnas del Excel (en orden)')}
                                </div>
                                <div className="rounded-2xl border border-gray-100 divide-y divide-gray-50 max-h-80 overflow-y-auto" data-testid="lodgingx-selected">
                                    {layout === 'hotel' && <div className="px-4 py-2 text-[11px] text-gray-500 bg-gray-50/60">{tx('lodgingx.hotel.first', 'La primera columna es siempre «Hotel / Habitación».')}</div>}
                                    {selected.length === 0 && <div className="px-4 py-6 text-center text-xs text-gray-400 italic">{tx('lodgingx.none', 'Elige al menos una columna.')}</div>}
                                    {selected.map((k, i) => (
                                        <div key={k} className="flex items-center gap-2 px-4 py-2">
                                            <span className="w-6 text-[10px] font-black text-gray-300">{i + 1}</span>
                                            <span className="flex-1 min-w-0 truncate text-sm font-bold text-gray-800">{label(k)}</span>
                                            <button type="button" onClick={() => move(i, -1)} disabled={i === 0} title={tx('lodgingx.up', 'Subir')} aria-label={tx('lodgingx.up', 'Subir')} className="w-8 h-8 rounded-lg bg-gray-50 text-gray-400 hover:bg-blue-600 hover:text-white disabled:opacity-30"><i className="fa-solid fa-arrow-up text-[10px]"></i></button>
                                            <button type="button" onClick={() => move(i, 1)} disabled={i === selected.length - 1} title={tx('lodgingx.down', 'Bajar')} aria-label={tx('lodgingx.down', 'Bajar')} className="w-8 h-8 rounded-lg bg-gray-50 text-gray-400 hover:bg-blue-600 hover:text-white disabled:opacity-30"><i className="fa-solid fa-arrow-down text-[10px]"></i></button>
                                            <button type="button" onClick={() => toggle(k)} title={tx('lodgingx.remove', 'Quitar')} aria-label={tx('lodgingx.remove', 'Quitar')} className="w-8 h-8 rounded-lg bg-gray-50 text-gray-400 hover:bg-rose-600 hover:text-white"><i className="fa-solid fa-xmark text-[10px]"></i></button>
                                        </div>
                                    ))}
                                </div>
                                <button type="button" onClick={() => setSelected(() => defaultLodgingKeys(fields, layout).filter(k => columns.some(c => c.key === k)))} className="mt-3 text-xs font-bold text-blue-600 hover:underline">
                                    <i className="fa-solid fa-rotate-left mr-1"></i>{tx('lodgingx.reset', 'Volver a las columnas sugeridas')}
                                </button>
                            </div>
                        </div>
                    </div>
                )}
                <div className="px-6 sm:px-10 py-5 border-t border-gray-50 bg-gray-50/30 flex flex-wrap items-center justify-between gap-3 shrink-0">
                    <span className="text-xs font-bold text-gray-500" data-testid="lodgingx-count">{tx('lodgingx.count', '{n} personas en el Excel').replace('{n}', String(count))}</span>
                    <div className="flex gap-3">
                        <button onClick={onClose} className="px-6 py-3 text-gray-500 font-bold hover:bg-gray-100 rounded-xl transition-all">{tx('cancel', 'Cancelar')}</button>
                        <button onClick={generate} disabled={loading || !selected.length} data-testid="lodgingx-generate" className="px-8 py-3 bg-emerald-600 text-white rounded-2xl hover:bg-emerald-700 font-black text-[10px] uppercase tracking-widest shadow-lg shadow-emerald-500/30 transition-all disabled:opacity-50">
                            <i className="fa-solid fa-file-excel mr-1.5"></i>{tx('lodgingx.generate', 'Descargar Excel')}
                        </button>
                    </div>
                </div>
            </div>
        </Overlay>
    );
}
