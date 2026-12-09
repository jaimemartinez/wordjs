"use client";
/**
 * «Menores sin familia enlazada» (conference-manager 2.36.57) — Asignación's card for the children a «Requiere
 * acompañante» rule covers whose «Grupo familiar» links them to no adult of their family (server/family-links.js:
 * the same text once accents and case are ignored, or a text naming the adult's full name). The engine gives them an
 * adult of their location; the list is there so the administration completes the family's text. Read-only: the
 * person is edited in Inscritos. Nothing native: no alert/confirm/prompt.
 */
import React, { useEffect, useMemo, useState } from "react";
import { conferenceApi } from "../lib/conference";
import type { UnlinkedMinor } from "../lib/conference";
import { Select } from "../lib/Select";
import { useTx } from "./MealScanner";

export default function UnlinkedMinorsCard({ conferenceId, refreshKey }: { conferenceId: number; refreshKey?: unknown }) {
    const tx = useTx();
    const [rows, setRows] = useState<UnlinkedMinor[] | null>(null);
    const [loc, setLoc] = useState('');
    const [open, setOpen] = useState(false);

    useEffect(() => {
        let alive = true;
        conferenceApi.getInfants(conferenceId)
            .then((r) => { if (alive) setRows(Array.isArray(r.unlinked_minors) ? r.unlinked_minors : null); })
            .catch(() => { if (alive) setRows(null); });
        return () => { alive = false; };
    }, [conferenceId, refreshKey]);

    const locations = useMemo(() => {
        const seen = new Map<number, string>();
        for (const r of rows || []) if (r.location_id != null && !seen.has(r.location_id)) seen.set(r.location_id, r.location || `#${r.location_id}`);
        return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]));
    }, [rows]);

    if (!rows) return null;
    const filtered = loc ? rows.filter((r) => String(r.location_id) === loc) : rows;
    const shown = open ? filtered : filtered.slice(0, 8);
    const why = (r: UnlinkedMinor) => (!r.family_group.trim() ? tx('unlinked.family.none', 'Sin grupo familiar')
        : r.linked > 0 ? tx('unlinked.family.noadult', 'Su grupo familiar no tiene un adulto')
            : tx('unlinked.family.alone', 'Nadie más de su localidad tiene ese grupo familiar'));

    return (
        <section className="bg-white rounded-3xl border border-gray-100 shadow-xl shadow-gray-100/30 overflow-hidden" data-unlinked-minors="">
            <div className="bg-gray-50/50 border-b border-gray-100 px-8 py-6 flex flex-col md:flex-row md:items-end gap-4 md:justify-between">
                <div className="min-w-0">
                    <h3 className="text-sm font-black text-gray-900 uppercase tracking-widest leading-none flex items-center gap-2">
                        <i className="fa-solid fa-children text-amber-600" aria-hidden="true"></i>{tx('unlinked.title', 'Menores sin familia enlazada')}
                    </h3>
                    <p className="text-[11px] text-gray-500 mt-2 max-w-2xl">
                        {tx('unlinked.help', 'Menores que piden acompañante y cuyo «Grupo familiar» no coincide con el de ningún adulto de su localidad. El motor los pone con un adulto de su localidad; para que vayan con su familia, escribe en su «Grupo familiar» el mismo texto que el de su mamá o papá, o el nombre completo de ella o él.')}
                    </p>
                </div>
                {locations.length > 1 && (
                    <label className="block shrink-0">
                        <span className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1">{tx('unlinked.location.label', 'Localidad')}</span>
                        <Select value={loc} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => setLoc(e.target.value)} className="w-56 px-3 py-2.5 rounded-xl border border-gray-200 text-sm font-bold" data-unlinked-location="">
                            <option value="">{tx('unlinked.location.all', 'Todas las localidades')}</option>
                            {locations.map(([id, name]) => <option key={id} value={String(id)}>{name}</option>)}
                        </Select>
                    </label>
                )}
            </div>
            <div className="px-8 py-5 space-y-3">
                {rows.length === 0 ? (
                    <p className="text-sm text-gray-500" data-unlinked-none="">{tx('unlinked.none', 'Todos los menores que piden acompañante tienen un adulto de su familia enlazado.')}</p>
                ) : (
                    <>
                        <p className="text-xs font-bold text-amber-800" data-unlinked-summary="">{tx('unlinked.summary', '{n} menores sin un adulto de su familia enlazado', { n: filtered.length })}</p>
                        <ul className="divide-y divide-gray-50">
                            {shown.map((r) => (
                                <li key={r.id} className="py-3 flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-4" data-unlinked-row={r.id}>
                                    <div className="min-w-0 flex-1">
                                        <p className="text-sm font-black text-gray-900 break-words">{r.name} <span className="font-medium text-gray-500">{r.age != null ? `· ${r.age} ${r.age === 1 ? tx('infants.year', 'año') : tx('infants.years', 'años')}` : ''}{r.location ? ` · ${r.location}` : ''}</span></p>
                                        <p className="text-[11px] text-gray-500 break-words">{r.family_group ? `${tx('infants.family', 'Grupo')}: ${r.family_group}` : ''}</p>
                                    </div>
                                    <span className="self-start sm:self-center shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-bold bg-amber-50 text-amber-900 border-amber-200">
                                        <i className="fa-solid fa-link-slash" aria-hidden="true"></i>{why(r)}
                                    </span>
                                </li>
                            ))}
                        </ul>
                        {filtered.length > 8 && (
                            <button type="button" onClick={() => setOpen((v) => !v)} className="text-[11px] font-black uppercase tracking-widest text-indigo-600 hover:text-indigo-800">
                                {open ? tx('infants.less', 'Ver menos') : tx('infants.more', 'Ver los {n}', { n: filtered.length })}
                            </button>
                        )}
                    </>
                )}
            </div>
        </section>
    );
}
