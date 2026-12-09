// @ts-nocheck — backend plugin client source; bundled by the plugin loader, not type-checked by the frontend.
"use client";

/**
 * «Al cerrar el plazo, volver a la acomodación sugerida» (conference-manager 2.36.73), in Localidades under the lodging
 * dates. «Guardar acomodación sugerida» keeps where everyone sleeps now; with the switch on, when a location's window
 * closes and it has not sent its lodging for validation, the system puts its people back there by itself (see LODGING
 * REVERT in index.js). Lists the locations it already reverted.
 */
import React, { useState } from "react";
import { conferenceApi } from "../lib/conference";

type Tx = (key: string, fallback: string, vars?: Record<string, unknown>) => string;

/** «2026-12-08 19:56:00» (UTC) → local «08/12/2026 14:56». */
const shown = (v: string) => {
    const d = new Date(String(v || '').replace(' ', 'T') + 'Z');
    if (Number.isNaN(d.getTime())) return v;
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

export function LodgingRevertSetting({ conferenceId, conference, locations, canEdit, tx, addToast, onSaved }: {
    conferenceId: number; conference: any; locations: any[]; canEdit: boolean; tx: Tx;
    addToast: (text: string, tone: string) => void; onSaved: () => void;
}) {
    const on = Number(conference?.lodging_revert) === 1;
    const savedAt = conference?.lodging_suggested_at || '';
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const reverted = (locations || []).filter((l) => l.lodging_reverted_at);
    const send = async (body: any, ok: string) => {
        setBusy(true); setError('');
        try {
            await conferenceApi.updateConference(conferenceId, body);
            addToast(ok, 'success');
            onSaved();
        } catch (e: any) { setError(e?.message || 'Error'); }
        finally { setBusy(false); }
    };
    return (
        <div className={`flex flex-col gap-4 xl:flex-row xl:items-center justify-between p-6 sm:p-8 rounded-[32px] border-2 shadow-sm ${on ? 'bg-blue-50/40 border-blue-100' : 'bg-gray-50/50 border-white'}`} data-testid="lodging-revert">
            <div className="flex items-start gap-4 flex-1">
                <div className="w-12 h-12 rounded-2xl flex items-center justify-center text-lg shadow-inner shrink-0 bg-blue-100 text-blue-600"><i className="fa-solid fa-rotate-left" aria-hidden="true"></i></div>
                <div>
                    <h3 className="text-xl font-black text-gray-900 italic tracking-tighter">{tx('revert.title', 'Si no envían a validación, vuelve la acomodación sugerida')}</h3>
                    <p className={`text-xs font-bold mt-1 ${on ? 'text-blue-700' : 'text-gray-500'}`} data-testid="revert-state">
                        {on
                            ? tx('revert.state.on', 'Activo: al cerrar su plazo, cada localidad que no haya enviado a validación vuelve a la acomodación sugerida.')
                            : tx('revert.state.off', 'Apagado: al cerrar el plazo queda la acomodación que haya en ese momento.')}
                    </p>
                    <p className="text-[11px] text-gray-500 mt-1" data-testid="revert-saved">
                        {savedAt
                            ? tx('revert.saved.at', 'Acomodación sugerida guardada el {date}.', { date: shown(savedAt) })
                            : tx('revert.saved.none', 'Aún no hay acomodación sugerida guardada.')}
                    </p>
                    <p className="text-[11px] text-gray-400 mt-1 leading-relaxed max-w-xl">
                        {tx('revert.help', '«Guardar acomodación sugerida» guarda dónde duerme cada persona ahora. Las localidades que envíen o tengan validado su hospedaje conservan su reparto. Nadie fijado por la administración se mueve, nadie queda sin cama y la localidad no pierde camas.')}
                    </p>
                    {reverted.length > 0 && (
                        <ul className="text-[11px] font-bold text-violet-700 mt-2 space-y-0.5" data-testid="revert-done">
                            {reverted.map((l) => (
                                <li key={l.id}><i className="fa-solid fa-rotate-left mr-1" aria-hidden="true"></i>
                                    {tx('revert.done.item', '{name}: volvió a la sugerida el {date} ({n} movidos)', { name: l.name, date: shown(l.lodging_reverted_at), n: Number(l.lodging_reverted_moves) || 0 })}</li>
                            ))}
                        </ul>
                    )}
                    {error && <p className="text-xs font-bold text-rose-700 mt-1" role="alert">{error}</p>}
                </div>
            </div>
            {canEdit && (
                <div className="flex flex-wrap items-center gap-2">
                    <button type="button" disabled={busy}
                        onClick={() => send({ lodging_suggest_save: true }, tx('revert.saved.toast', 'Acomodación sugerida guardada'))}
                        className="px-5 py-3 rounded-2xl bg-white border-2 border-gray-100 text-gray-700 hover:border-blue-300 font-black text-[10px] uppercase tracking-widest disabled:opacity-50" data-action="revert-save">
                        {tx('revert.save', 'Guardar acomodación sugerida')}
                    </button>
                    <button type="button" disabled={busy} aria-pressed={on}
                        onClick={() => send({ lodging_revert: !on }, on ? tx('revert.off.toast', 'Desactivado') : tx('revert.on.toast', 'Activado'))}
                        className={`px-5 py-3 rounded-2xl font-black text-[10px] uppercase tracking-widest shadow-lg disabled:opacity-50 ${on ? 'bg-rose-600 text-white hover:bg-rose-700 shadow-rose-500/30' : 'bg-blue-600 text-white hover:bg-blue-700 shadow-blue-500/30'}`} data-action="revert-toggle">
                        {busy ? <i className="fa-solid fa-spinner animate-spin" aria-hidden="true"></i> : on ? tx('revert.off', 'Desactivar') : tx('revert.on', 'Activar')}
                    </button>
                </div>
            )}
        </div>
    );
}

export default LodgingRevertSetting;
