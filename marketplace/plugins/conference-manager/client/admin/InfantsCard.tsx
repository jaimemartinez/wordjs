"use client";
/**
 * «Bebés sin cama» (conference-manager 2.36.44, the owner's rule) — Asignación's card for infants.
 *
 * The setting: people younger than N years take no hotel bed (0 = off). They still count as registered in their
 * locality; the automatic assignment never places them; they sleep in the room of their carer — an adult (18+) of
 * their family group, a woman first (their mother), else any adult — and follow them when the carer moves.
 * The list: every infant, where they sleep and with whom, the problems first (no adult in their family group, or
 * fixed in another room by hand). Nothing native: no alert/confirm/prompt.
 */
import React, { useEffect, useState } from "react";
import { conferenceApi } from "../lib/conference";
import type { InfantRow, InfantsReport } from "../lib/conference";
import { useToast } from "../../../../../frontend/src/contexts/ToastContext";
import { useTx } from "./MealScanner";

const roomText = (r: InfantRow['room']) => (r ? `${r.hotel} · ${r.room_number}` : '');

const STATE_META: Record<InfantRow['state'], { cls: string; icon: string; key: string; fallback: string }> = {
    with_carer: { cls: 'bg-emerald-50 text-emerald-800 border-emerald-100', icon: 'fa-circle-check', key: 'infants.state.with', fallback: 'Con {carer}' },
    carer_unlodged: { cls: 'bg-gray-50 text-gray-700 border-gray-200', icon: 'fa-hourglass-half', key: 'infants.state.wait', fallback: 'Irá con {carer} (aún sin habitación)' },
    apart: { cls: 'bg-amber-50 text-amber-900 border-amber-200', icon: 'fa-thumbtack', key: 'infants.state.apart', fallback: 'Fijado en otra habitación que {carer}' },
    no_carer: { cls: 'bg-rose-50 text-rose-800 border-rose-200', icon: 'fa-triangle-exclamation', key: 'infants.state.none', fallback: 'Sin un adulto en su grupo familiar' },
    no_lodging: { cls: 'bg-gray-50 text-gray-500 border-gray-200', icon: 'fa-house', key: 'infants.state.nolodging', fallback: 'No requiere hospedaje' },
};

export default function InfantsCard({ conferenceId, canManage, refreshKey, onChanged }: {
    conferenceId: number; canManage: boolean; refreshKey?: unknown; onChanged?: () => void;
}) {
    const tx = useTx();
    const { addToast } = useToast();
    const [report, setReport] = useState<InfantsReport | null>(null);
    const [age, setAge] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [open, setOpen] = useState(false);

    useEffect(() => {
        let alive = true;
        conferenceApi.getInfants(conferenceId).then((r) => {
            if (!alive) return;
            setReport(r);
            setAge((cur) => (cur === '' || !saving ? String(r.age || '') : cur));
        }).catch(() => { if (alive) setReport(null); });
        return () => { alive = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [conferenceId, refreshKey]);

    const save = async () => {
        const n = age.trim() === '' ? 0 : Number(age);
        const max = report?.max_age || 6;
        if (!Number.isInteger(n) || n < 0 || n > max) { setError(tx('infants.age.invalid', 'Escribe un número entero entre 1 y {max} (o 0 para apagarlo).', { max })); return; }
        setSaving(true); setError(null);
        try {
            const r = await conferenceApi.setInfantsAge(conferenceId, n);
            setReport(r); setAge(String(r.age || ''));
            addToast(n ? tx('infants.saved.on', 'Bebés sin cama: menores de {n} años. Ya van en la habitación de su mamá.', { n }) : tx('infants.saved.off', 'Bebés sin cama: apagado.'), 'success');
            onChanged?.();
        } catch (e: any) {
            setError(e?.message || tx('infants.save.error', 'No se pudo guardar.'));
        } finally { setSaving(false); }
    };

    if (!report) return null;
    const on = report.age > 0;
    const problems = report.infants.filter((x) => x.state === 'no_carer' || x.state === 'apart').length;
    const shown = open ? report.infants : report.infants.slice(0, 6);

    return (
        <section className="bg-white rounded-3xl border border-gray-100 shadow-xl shadow-gray-100/30 overflow-hidden" data-infants-card="">
            <div className="bg-gray-50/50 border-b border-gray-100 px-8 py-6 flex flex-col md:flex-row md:items-end gap-4 md:justify-between">
                <div className="min-w-0">
                    <h3 className="text-sm font-black text-gray-900 uppercase tracking-widest leading-none flex items-center gap-2">
                        <i className="fa-solid fa-baby text-sky-600" aria-hidden="true"></i>{tx('infants.title', 'Bebés sin cama')}
                    </h3>
                    <p className="text-[11px] text-gray-500 mt-2 max-w-2xl">
                        {tx('infants.help', 'Los menores de esta edad no ocupan cama de hotel: van en la habitación de su mamá (o, si no está, de un adulto de su grupo familiar) y se mueven con ella. Siguen contando como inscritos de su localidad.')}
                    </p>
                </div>
                <div className="flex items-end gap-2 shrink-0">
                    <label className="block">
                        <span className="block text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1">{tx('infants.age.label', 'Menores de (años)')}</span>
                        <input
                            type="number" min={0} max={report.max_age} inputMode="numeric"
                            value={age} onChange={(e) => { setAge(e.target.value); setError(null); }}
                            disabled={!canManage || saving}
                            placeholder={tx('infants.age.off', 'Apagado')}
                            aria-invalid={error ? true : undefined} aria-describedby={error ? 'infants-age-error' : undefined}
                            className="w-28 px-3 py-2.5 rounded-xl border border-gray-200 text-sm font-bold focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none disabled:bg-gray-50"
                            data-infants-age=""
                        />
                    </label>
                    {canManage && (
                        <button type="button" onClick={save} disabled={saving}
                            className="px-5 py-2.5 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-indigo-700 disabled:opacity-50"
                            data-infants-save="">
                            {saving ? tx('saving', 'Guardando…') : tx('save', 'Guardar')}
                        </button>
                    )}
                </div>
            </div>
            {error && <p id="infants-age-error" role="alert" className="px-8 pt-4 text-xs font-bold text-rose-700">{error}</p>}
            <div className="px-8 py-5 space-y-3">
                {!on ? (
                    <p className="text-sm text-gray-500" data-infants-off="">{tx('infants.off', 'Apagado: los bebés ocupan una cama como cualquier participante.')}</p>
                ) : report.infants.length === 0 ? (
                    <p className="text-sm text-gray-500">{tx('infants.none', 'No hay inscritos menores de {n} años.', { n: report.age })}</p>
                ) : (
                    <>
                        <p className="text-xs font-bold text-gray-600" data-infants-summary="">
                            {tx('infants.summary', '{n} bebés sin cama', { n: report.infants.length })}
                            {problems > 0 && <span className="text-rose-700"> · {tx('infants.problems', '{n} para revisar', { n: problems })}</span>}
                        </p>
                        <ul className="divide-y divide-gray-50">
                            {shown.map((x) => {
                                const m = STATE_META[x.state];
                                const carer = x.carer ? x.carer.name : '';
                                return (
                                    <li key={x.id} className="py-3 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4" data-infant-row={x.id} data-infant-state={x.state}>
                                        <div className="min-w-0 flex-1">
                                            <p className="text-sm font-black text-gray-900 break-words">{x.name} <span className="font-medium text-gray-500">· {x.age} {x.age === 1 ? tx('infants.year', 'año') : tx('infants.years', 'años')}{x.location ? ` · ${x.location}` : ''}</span></p>
                                            <p className="text-[11px] text-gray-500 break-words">
                                                {x.family_group ? `${tx('infants.family', 'Grupo')}: ${x.family_group}` : tx('infants.family.none', 'Sin grupo familiar')}
                                                {x.room ? ` · ${roomText(x.room)}` : ''}
                                            </p>
                                        </div>
                                        <span className={`self-start sm:self-center shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-bold ${m.cls}`}>
                                            <i className={`fa-solid ${m.icon}`} aria-hidden="true"></i>{tx(m.key, m.fallback, { carer })}
                                        </span>
                                    </li>
                                );
                            })}
                        </ul>
                        {report.infants.length > 6 && (
                            <button type="button" onClick={() => setOpen((v) => !v)} className="text-[11px] font-black uppercase tracking-widest text-indigo-600 hover:text-indigo-800">
                                {open ? tx('infants.less', 'Ver menos') : tx('infants.more', 'Ver los {n}', { n: report.infants.length })}
                            </button>
                        )}
                    </>
                )}
            </div>
        </section>
    );
}
