"use client";
/**
 * «Hotel preferido» (conference-manager 2.36.53; the owner: «quiero asignar a una localidad para que tenga preferencia
 * en un hotel sin asignarle manualmente habitaciones») — Asignación's card.
 *
 * A location may name a hotel: «Sugerir reparto» and the automatic assignment put its people there first. It is a
 * preference, not a reservation: no room is given to the location, other locations may still use the hotel, and
 * whoever does not fit there goes elsewhere as usual. Saving recalculates nothing. Nothing native: no alert/confirm.
 */
import React, { useState } from "react";
import { conferenceApi } from "../lib/conference";
import type { Hotel, Location } from "../lib/conference";
import { useToast } from "../../../../../frontend/src/contexts/ToastContext";
import { useTx } from "./MealScanner";
import { Select } from "../lib/Select";

export default function PreferredHotelsCard({ conferenceId, canManage, hotels, locations, onChanged }: {
    conferenceId: number; canManage: boolean; hotels: Hotel[]; locations: Location[];
    onChanged: (locationId: number, hotelId: number | null) => void;
}) {
    const tx = useTx();
    const { addToast } = useToast();
    const [loc, setLoc] = useState('');
    const [hotel, setHotel] = useState('');
    const [busy, setBusy] = useState<number | 'add' | null>(null);

    const data = {
        hotels: [...(hotels || [])].map((h) => ({ id: Number(h.id), name: h.name })).sort((a, b) => a.name.localeCompare(b.name)),
        locations: [...(locations || [])].map((l) => ({ id: Number(l.id), name: l.name, preferred_hotel_id: l.preferred_hotel_id == null ? null : Number(l.preferred_hotel_id) }))
            .sort((a, b) => a.name.localeCompare(b.name)),
    };
    // A preference only for a hotel that still exists.
    for (const l of data.locations) if (l.preferred_hotel_id != null && !data.hotels.some((h) => h.id === l.preferred_hotel_id)) l.preferred_hotel_id = null;
    if (data.hotels.length < 2 || !data.locations.length) return null;
    const hotelName = (id: number | null) => data.hotels.find((h) => h.id === id)?.name || '';
    const chosen = data.locations.filter((l) => l.preferred_hotel_id != null);
    const free = data.locations.filter((l) => l.preferred_hotel_id == null);

    const save = async (locationId: number, hotelId: number | null, key: number | 'add') => {
        setBusy(key);
        try {
            await conferenceApi.setPreferredHotel(conferenceId, locationId, hotelId);
            onChanged(locationId, hotelId);
            const name = data.locations.find((l) => l.id === locationId)?.name || '';
            addToast(hotelId
                ? tx('prefhotel.saved', '{loc}: hotel preferido {hotel}. Se usará en el próximo cálculo.', { loc: name, hotel: hotelName(hotelId) })
                : tx('prefhotel.removed', '{loc}: sin hotel preferido.', { loc: name }), 'success');
            if (key === 'add') { setLoc(''); setHotel(''); }
        } catch (e: any) {
            addToast(e?.message || tx('prefhotel.error', 'No se pudo guardar.'), 'error');
        } finally { setBusy(null); }
    };

    const field = "border-2 border-gray-100 rounded-xl px-3 py-2 bg-gray-50/30 focus:bg-white focus:border-indigo-500 transition-all outline-none text-gray-900 font-medium text-xs";
    return (
        <section className="bg-white rounded-3xl border border-gray-100 shadow-xl shadow-gray-100/30 overflow-hidden" data-prefhotel-card="">
            <div className="bg-gray-50/50 border-b border-gray-100 px-8 py-6">
                <h3 className="text-sm font-black text-gray-900 uppercase tracking-widest leading-none flex items-center gap-2">
                    <i className="fa-solid fa-hotel text-indigo-600" aria-hidden="true"></i>{tx('prefhotel.title', 'Hotel preferido')}
                </h3>
                <p className="text-[11px] text-gray-500 mt-2 max-w-2xl">
                    {tx('prefhotel.help', '«Sugerir reparto» y la asignación automática ponen primero a la localidad en su hotel preferido. No le reserva habitaciones: otras localidades pueden usar las camas que sobren, y quien no quepa va a otro hotel.')}
                </p>
            </div>
            <div className="px-8 py-5 space-y-4">
                {chosen.length === 0
                    ? <p className="text-sm text-gray-500" data-prefhotel-none="">{tx('prefhotel.none', 'Ninguna localidad tiene hotel preferido.')}</p>
                    : (
                        <ul className="divide-y divide-gray-50" data-prefhotel-list="">
                            {chosen.map((l) => (
                                <li key={l.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3" data-prefhotel-row={l.id}>
                                    <span className="text-sm font-black text-gray-900 min-w-0 flex-1 break-words">{l.name}</span>
                                    {canManage ? (
                                        <div className="flex items-center gap-2">
                                            <Select value={String(l.preferred_hotel_id)} disabled={busy !== null} className={field}
                                                aria-label={tx('prefhotel.for', 'Hotel preferido de {loc}', { loc: l.name })}
                                                onChange={(e: { target: { value: string } }) => save(l.id, Number(e.target.value), l.id)} data-prefhotel-select={l.id}>
                                                {data.hotels.map((h) => <option key={h.id} value={String(h.id)}>{h.name}</option>)}
                                            </Select>
                                            <button type="button" onClick={() => save(l.id, null, l.id)} disabled={busy !== null}
                                                className="min-h-[36px] px-3 rounded-lg text-xs font-bold text-rose-600 hover:bg-rose-50 disabled:opacity-50" data-prefhotel-remove={l.id}>
                                                {busy === l.id ? <i className="fa-solid fa-spinner animate-spin" aria-hidden="true"></i> : tx('prefhotel.remove', 'Quitar')}
                                            </button>
                                        </div>
                                    ) : <span className="text-xs font-bold text-gray-600">{hotelName(l.preferred_hotel_id)}</span>}
                                </li>
                            ))}
                        </ul>
                    )}
                {canManage && free.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 pt-1" data-prefhotel-add="">
                        <Select value={loc} onChange={(e: { target: { value: string } }) => setLoc(e.target.value)} disabled={busy !== null} className={field}
                            aria-label={tx('prefhotel.loc', 'Localidad')} data-prefhotel-add-loc="">
                            <option value="">{tx('prefhotel.loc.pick', 'Elige una localidad')}</option>
                            {free.map((l) => <option key={l.id} value={String(l.id)}>{l.name}</option>)}
                        </Select>
                        <Select value={hotel} onChange={(e: { target: { value: string } }) => setHotel(e.target.value)} disabled={busy !== null} className={field}
                            aria-label={tx('prefhotel.hotel', 'Hotel')} data-prefhotel-add-hotel="">
                            <option value="">{tx('prefhotel.hotel.pick', 'Elige un hotel')}</option>
                            {data.hotels.map((h) => <option key={h.id} value={String(h.id)}>{h.name}</option>)}
                        </Select>
                        <button type="button" onClick={() => save(Number(loc), Number(hotel), 'add')} disabled={!loc || !hotel || busy !== null}
                            className="px-5 py-2.5 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-indigo-700 disabled:opacity-50"
                            data-prefhotel-add-save="">
                            {busy === 'add' ? tx('saving', 'Guardando…') : tx('prefhotel.add', 'Dar preferencia')}
                        </button>
                    </div>
                )}
            </div>
        </section>
    );
}
