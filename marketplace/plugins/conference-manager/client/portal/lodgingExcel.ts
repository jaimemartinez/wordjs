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
import { attendeeName, type LodgingAttendee, type LodgingData, type LodgingRoom } from './lodging';
import { roomSexHint } from './lodgingView';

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

// ── «Excel con mi reparto» (2.36.68) ─────────────────────────────────────────────────────────────────
// The owner: «que los encargados de localidad el Excel que descargan solo puedan modificar quién va en cada
// habitación pero no puedan modificar más nada ni añadir personas, suban su Excel a la plataforma con su reparto y
// se aplique», and «que las habitaciones tengan lo del cupo». The download is a protected workbook: sheet
// «Reparto» (one row per person; only «Habitación» can be changed, from a list of the location's rooms with
// their beds) and sheet «Habitaciones» (each room with its beds, how many the file puts there and how many are
// left — formulas, so they follow the edits). The upload reads back only the hidden «Código» and «Habitación»
// of each row; the server checks the whole arrangement again and applies it all or nothing.

export const REPARTO_SHEET = 'Reparto';
export const ROOMS_SHEET = 'Habitaciones';
export const REPARTO_HEADERS = ['Código', 'Localidad', 'Nombre', 'Sexo', 'Edad', 'Grupo familiar', 'Habitación', 'Hotel', 'Dirección', 'Nota'] as const;
const COL = { code: 0, room: 6, hotel: 7, address: 8, note: 9 };

const bedsWord = (n: number) => `${n} ${n === 1 ? 'cama' : 'camas'}`;
const sexWord = (sx: unknown) => (sx === 'M' ? 'Hombres' : sx === 'F' ? 'Mujeres' : 'Mixta');

/** «Hotel Caribe 79 · Hab-05-2» — one room of the location, as the file names it (unique within the location). */
export function roomBaseLabel(r: LodgingRoom, rooms: LodgingRoom[]): string {
    const base = `${text(r.hotel_name) || 'Hotel'} · ${text(r.room_number) || `#${r.id}`}`;
    const same = rooms.filter((x) => `${text(x.hotel_name) || 'Hotel'} · ${text(x.room_number) || `#${x.id}`}` === base);
    return same.length > 1 ? `${base} #${r.id}` : base;
}

/** The location's beds in the room: the whole room's, or its share of a shared one. */
export const roomBeds = (r: LodgingRoom): number => Math.max(0, Number(r.shared ? r.shared.beds : r.capacity) || 0);

/** «Hotel Caribe 79 · Hab-05-2 · 3 camas · Hombres» — the room as the list offers it, with its beds («el cupo»). */
export function roomOptionLabel(r: LodgingRoom, rooms: LodgingRoom[]): string {
    // 2.36.72: a room without a set sex says who sleeps there now (any location), so its free beds say whom they are for.
    const h = roomSexHint(r);
    const sx = h && h.sex !== 'mixed' ? ` · ${sexWord(h.sex)}` : '';
    const shared = r.shared ? ' (compartida)' : '';
    return `${roomBaseLabel(r, rooms)} · ${bedsWord(roomBeds(r))}${shared}${sx}`;
}

type Person = { p: LodgingAttendee; roomId: number | null; label: string; hotel: string; address: string; note: string; editable: boolean };

/** Everyone of the location the file lists, where they sleep now and whether the file may move them. */
function people(d: LodgingData, editable: boolean): Person[] {
    const rooms = d.rooms || [];
    const out: Person[] = [];
    for (const r of rooms) {
        const label = roomOptionLabel(r, rooms);
        for (const p of r.occupants || []) {
            const infant = Number(p.no_bed) === 1;
            const pinned = Number(p.room_locked) > 0;
            const note = infant ? 'Bebé sin cama: va con su familia' : pinned ? 'Fijado por la administración' : r.blocked ? 'Habitación bloqueada por la administración' : '';
            out.push({ p, roomId: Number(r.id), label: infant ? `${roomBaseLabel(r, rooms)} (bebé sin cama)` : label, hotel: text(r.hotel_name), address: text(r.hotel_address), note, editable: editable && !note });
        }
    }
    for (const p of d.placed_elsewhere || []) {
        out.push({ p, roomId: null, label: `${text(p.hotel_name)} · ${text(p.room_number)}`, hotel: text(p.hotel_name), address: text(p.hotel_address), note: 'Ubicado por la administración fuera de las habitaciones de tu localidad', editable: false });
    }
    for (const p of d.unassigned || []) out.push({ p, roomId: null, label: '', hotel: '', address: '', note: Number(p.no_bed) === 1 ? 'Bebé sin cama: va con su familia' : '', editable: editable && Number(p.no_bed) !== 1 });
    return out;
}

/** The two sheets of the coordinators' file. `editable`: the arrangement may be changed now (a draft, the window open). */
export function lodgingWorkbook(d: LodgingData | null | undefined, editable: boolean): XlsxSheet[] {
    const data: LodgingData = d || {};
    const location = text(data.location_name);
    const ageCol = (data.fields || []).find((f) => f && (f.role === 'age' || f.name === 'age'))?.name || null;
    const rooms = (data.rooms || []).filter((r) => !r.blocked);
    const list = people(data, editable).sort((a, b) => Number(!a.label) - Number(!b.label)
        || a.hotel.localeCompare(b.hotel, 'es', { sensitivity: 'base' })
        || roomKey(a.label).localeCompare(roomKey(b.label))
        || attendeeName(a.p).localeCompare(attendeeName(b.p), 'es', { sensitivity: 'base' }));
    const count = new Map<string, number>();
    for (const x of list) if (x.label) count.set(x.label, (count.get(x.label) || 0) + 1);
    const lastRoomRow = rooms.length + 1;
    const lookup = (r: number, col: number, fallback: string) => ({ formula: `IFERROR(VLOOKUP(G${r},${ROOMS_SHEET}!$A$2:$C$${lastRoomRow},${col},FALSE),"")`, value: fallback });
    const reparto: XlsxSheet = {
        name: REPARTO_SHEET,
        columns: REPARTO_HEADERS.map((header, i) => ({ header, width: [8, 20, 34, 7, 7, 30, 46, 28, 36, 40][i] })),
        rows: [],
        editable: [],
        hiddenColumns: [COL.code],
        protect: true,
    };
    list.forEach((x, i) => {
        const r = i + 2;
        const live = x.editable && rooms.length > 0;
        reparto.rows.push([
            Number(x.p.id),
            location,
            attendeeName(x.p),
            sexLetter(x.p.gender),
            ageCol ? ageCell(x.p[ageCol]) : '',
            text(x.p.family_group),
            x.label,
            live ? lookup(r, 2, x.hotel) : x.hotel,
            live ? lookup(r, 3, x.address) : x.address,
            x.note,
        ]);
        if (live) reparto.editable!.push([i, COL.room]);
    });
    const editableRows = reparto.editable!.map(([row]) => row);
    if (editableRows.length && rooms.length) {
        // One list for all the editable cells (the rows between are locked anyway: the list never reaches them).
        reparto.validations = [{
            col: COL.room, fromRow: Math.min(...editableRows), toRow: Math.max(...editableRows),
            source: `${ROOMS_SHEET}!$A$2:$A$${lastRoomRow}`,
            title: 'Habitación', message: 'Elige una habitación de la lista, o borra la celda para dejar a la persona sin habitación.',
        }];
    }
    const roomSheet: XlsxSheet = {
        name: ROOMS_SHEET,
        columns: [{ header: 'Habitación', width: 52 }, { header: 'Hotel', width: 28 }, { header: 'Dirección', width: 36 }, { header: 'Sexo', width: 10 }, { header: 'Camas', width: 8 }, { header: 'Asignados', width: 11 }, { header: 'Libres', width: 8 }],
        rows: rooms.map((r, i) => {
            const label = roomOptionLabel(r, data.rooms || []);
            const beds = roomBeds(r), used = count.get(label) || 0;
            const row = i + 2;
            return [label, text(r.hotel_name), text(r.hotel_address), sexWord(r.sex), beds,
                { formula: `COUNTIF(${REPARTO_SHEET}!$G:$G,A${row})`, value: used },
                { formula: `E${row}-F${row}`, value: beds - used }];
        }),
        protect: true,
    };
    return [reparto, roomSheet];
}

export type UploadMove = { inscription_id: number; room_id: number | null };
export type UploadChange = { row: number; id: number; name: string; from: string; to: string };
export type UploadReading = { moves: UploadMove[]; changes: UploadChange[]; errors: { row: number; message: string }[] };

/**
 * What an uploaded file changes, against the arrangement on screen: one move per person whose «Habitación» is not
 * the one they have. Rows the file may not change (fixed, infants, placed by the administration) are ignored;
 * a row without a code of the location, a repeated code or an unknown room is an error (nothing is sent then).
 */
export function readLodgingUpload(sheets: { name: string; rows: string[][] }[], d: LodgingData | null | undefined): UploadReading {
    const data: LodgingData = d || {};
    const out: UploadReading = { moves: [], changes: [], errors: [] };
    const sheet = sheets.find((s) => s.name.trim().toLowerCase() === REPARTO_SHEET.toLowerCase()) || sheets[0];
    const head = (sheet?.rows[0] || []).map((h) => text(h).toLowerCase());
    const codeCol = head.indexOf('código'), roomCol = head.indexOf('habitación');
    if (!sheet || codeCol < 0 || roomCol < 0) {
        out.errors.push({ row: 1, message: 'Este no es el Excel de hospedaje de la plataforma: descárgalo con «Descargar Excel» y edita la columna «Habitación».' });
        return out;
    }
    const rooms = data.rooms || [];
    const byLabel = new Map<string, LodgingRoom>();
    for (const r of rooms) {
        if (r.blocked) continue;
        byLabel.set(roomOptionLabel(r, rooms).toLowerCase(), r);
        byLabel.set(roomBaseLabel(r, rooms).toLowerCase(), r);
    }
    const who = new Map(people(data, true).map((x) => [Number(x.p.id), x]));
    const seen = new Set<number>();
    sheet.rows.slice(1).forEach((cells, i) => {
        const row = i + 2;
        const raw = text(cells?.[codeCol]);
        if (!raw) {
            if ((cells || []).some((c) => text(c))) out.errors.push({ row, message: 'Fila sin código: el archivo no puede añadir personas.' });
            return;
        }
        const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
        const x = who.get(id);
        if (!x) { out.errors.push({ row, message: 'Esta persona no es de tu localidad: el archivo no puede añadir personas.' }); return; }
        if (seen.has(id)) { out.errors.push({ row, message: `${attendeeName(x.p)} aparece dos veces.` }); return; }
        seen.add(id);
        if (!x.editable) return;
        const want = text(cells?.[roomCol]);
        let to: LodgingRoom | null = null;
        if (want) {
            const key = want.toLowerCase();
            // The beds in the name may have changed since the download: the hotel · room part is enough.
            to = byLabel.get(key) || byLabel.get(key.replace(/ · \d+ camas?\b.*$/, '')) || null;
            if (!to) { out.errors.push({ row, message: `«${want}» no es una habitación de tu localidad: elígela de la lista.` }); return; }
        }
        const toId = to ? Number(to.id) : null;
        if (toId === x.roomId) return;
        out.moves.push({ inscription_id: id, room_id: toId });
        out.changes.push({ row, id, name: attendeeName(x.p), from: x.label || 'Sin habitación', to: to ? roomOptionLabel(to, rooms) : 'Sin habitación' });
    });
    return out;
}
