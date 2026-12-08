/**
 * «Descargar Excel» of the coordinator portal's Hospedaje tab (conference-manager 2.36.66) — pure, no React, no fetch.
 *
 * One table of the location's people with where they sleep: Localidad, Nombre, Sexo, Edad, Grupo familiar,
 * Hotel, Dirección, Habitación. Built from the `GET /portal/lodging` payload the tab already holds: the people
 * of the location's rooms (a shared room lists only the location's own), the ones the administration placed in
 * other rooms (`placed_elsewhere`), then whoever still waits for a bed («Sin asignar»). Nobody who answered «No»
 * to «Requiere hospedaje» is listed. Sorted by hotel, room (numbers in order) and name.
 */
import type { XlsxCell, XlsxSheet } from '../lib/xlsx';
import { attendeeName, type LodgingAttendee, type LodgingData } from './lodging';

export const LODGING_EXCEL_HEADERS = ['Localidad', 'Nombre', 'Sexo', 'Edad', 'Grupo familiar', 'Hotel', 'Dirección', 'Habitación'] as const;

const text = (v: unknown): string => (v == null ? '' : String(v).trim());

/** «F» / «M» from the form's answer (F, Femenino, Mujer…); any other answer as written. */
export const sexLetter = (v: unknown): string => {
    const t = text(v);
    if (/^(f|fem|femenin[oa]|female|mujer)$/i.test(t)) return 'F';
    if (/^(m|masc|masculin[oa]|male|hombre|var[oó]n)$/i.test(t)) return 'M';
    return t;
};

/** The age as a number when it is one, else the answer as written (blank when none). */
const ageCell = (v: unknown): XlsxCell => {
    const t = text(v);
    return /^\d{1,3}$/.test(t) ? Number(t) : t;
};

/** Room numbers in human order: «Hab-2» before «Hab-10». */
const roomKey = (v: unknown): string => text(v).toLowerCase().replace(/\d+/g, (n) => n.padStart(6, '0'));

type Row = { person: LodgingAttendee; hotel: string; address: string; room: string; waiting: boolean };

export function lodgingExcelRows(d: LodgingData | null | undefined): XlsxCell[][] {
    if (!d) return [];
    const location = text(d.location_name);
    // The form's «Edad» column (role 'age'); a form without one leaves the column blank.
    const ageCol = (d.fields || []).find((f) => f && (f.role === 'age' || f.name === 'age'))?.name || null;
    const rows: Row[] = [];
    for (const r of d.rooms || []) {
        for (const p of r.occupants || []) rows.push({ person: p, hotel: text(r.hotel_name), address: text(r.hotel_address), room: text(r.room_number), waiting: false });
    }
    for (const p of d.placed_elsewhere || []) {
        rows.push({ person: p, hotel: text(p.hotel_name), address: text(p.hotel_address), room: text(p.room_number), waiting: false });
    }
    for (const p of d.unassigned || []) rows.push({ person: p, hotel: '', address: '', room: '', waiting: true });
    rows.sort((a, b) => Number(a.waiting) - Number(b.waiting)
        || a.hotel.localeCompare(b.hotel, 'es', { sensitivity: 'base' })
        || roomKey(a.room).localeCompare(roomKey(b.room))
        || attendeeName(a.person).localeCompare(attendeeName(b.person), 'es', { sensitivity: 'base' }));
    return rows.map(({ person: p, hotel, address, room, waiting }) => [
        location,
        attendeeName(p),
        sexLetter(p.gender),
        ageCol ? ageCell(p[ageCol]) : '',
        text(p.family_group),
        waiting ? 'Sin asignar' : hotel,
        address,
        // An infant without a bed («Bebés sin cama») sleeps in the room of the family it came with.
        room && Number(p.no_bed) ? `${room} (bebé sin cama)` : room,
    ]);
}

export function lodgingExcelSheet(d: LodgingData | null | undefined): XlsxSheet {
    const widths = [22, 36, 7, 7, 36, 30, 40, 22];
    return {
        name: 'Hospedaje',
        columns: LODGING_EXCEL_HEADERS.map((header, i) => ({ header, width: widths[i] })),
        rows: lodgingExcelRows(d),
    };
}
