/**
 * «Excel de hospedaje» of the admin (conference-manager 2.36.67) — pure, no React, no fetch; the page feeds the data.
 *
 * Who sleeps where, with the columns the admin picks and orders (any form field, the location, the hotel, its
 * address, the room…), in one of two layouts:
 *  - `location`: one table sorted by location, then hotel, room (numbers in order) and name; whoever still waits
 *    for a bed is listed last in their location with «Sin asignar» (optional);
 *  - `hotel`: grouped by hotel (a bold line with its people and address) › room (a bold line with beds taken /
 *    capacity), then the room's people.
 * Cancelled people and those who answered «No» to «Requiere hospedaje» (and hold no room) are never listed.
 * An infant without a bed («Bebés sin cama») sleeps in the room of the family it came with: its room reads
 * «Hab-2 (bebé sin cama)» and it does not count as a bed.
 */
import type { XlsxCell, XlsxSheet } from './xlsx';
import { availableColumns, columnValue, displayName, type ExportColumn, type ExportField, type ExportLocation, type ExportPerson, type ReportHotel } from './exports';

export type LodgingLayout = 'location' | 'hotel';

export type LodgingReportOptions = {
    layout: LodgingLayout;
    hotels: ReportHotel[];
    people: ExportPerson[];
    fields: ExportField[];
    locations: ExportLocation[];
    columnKeys: string[];
    /** Only this location's people (null = all). */
    locationId?: number | null;
    /** Only this hotel (null = all); the waiting people are then left out. */
    hotelId?: number | null;
    /** `location` layout: list whoever still waits for a bed (default true). */
    includeWaiting?: boolean;
    /** `hotel` layout: list the rooms nobody sleeps in too (default false). */
    includeEmptyRooms?: boolean;
};

const text = (v: unknown): string => (v == null ? '' : String(v).trim());
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
/** Room numbers in human order: «Hab-2» before «Hab-10». */
const roomKey = (v: unknown): string => text(v).toLowerCase().replace(/\d+/g, (n) => n.padStart(6, '0'));
const cmp = (a: string, b: string) => a.localeCompare(b, 'es', { sensitivity: 'base' });
const isInfant = (p: ExportPerson) => Number(p.no_bed) === 1;

/** The columns this report offers: the full name and the hotel's address, then every roster column. */
export function lodgingColumns(fields: ExportField[]): ExportColumn[] {
    const out: ExportColumn[] = [{ key: 'full_name', label: 'Nombre completo', width: 36 }];
    for (const c of availableColumns(fields)) {
        out.push(c.key === 'room_number' ? { ...c, width: 22 } : c);
        if (c.key === 'hotel_name') out.push({ key: 'hotel_address', label: 'Dirección del hotel', width: 40 });
    }
    return out;
}

const fieldByRole = (fields: ExportField[], role: string) => fields.find((f) => f && (f.role === role || f.name === role))?.name || null;

/** The default columns of each layout (the ones the owner asked for first). */
export function defaultLodgingKeys(fields: ExportField[], layout: LodgingLayout): string[] {
    const f = (role: string) => { const n = fieldByRole(fields, role); return n ? `field:${n}` : null; };
    const keys = layout === 'hotel'
        ? ['full_name', f('age'), f('gender'), 'location']
        : ['location', 'full_name', f('gender'), f('age'), f('family_group'), 'hotel_name', 'hotel_address', 'room_number'];
    return keys.filter((k): k is string => !!k);
}

/** Whoever the report may list: not cancelled, and holding a room or needing one. */
export function lodgingPeople(people: ExportPerson[]): ExportPerson[] {
    return people.filter((p) => p.status !== 'cancelled'
        && (p.room_id != null || (p.needs_lodging !== 'No' && !p.withdrawn_at)));
}

export function buildLodgingReport(o: LodgingReportOptions): XlsxSheet {
    const all = new Map(lodgingColumns(o.fields).map((c) => [c.key, c]));
    const cols = o.columnKeys.map((k) => all.get(k)).filter((c): c is ExportColumn => !!c);
    const locName = new Map(o.locations.map((l) => [Number(l.id), text(l.name)]));
    const hotelOf = new Map<number, ReportHotel>();
    const roomOf = new Map<number, { room: any; hotel: ReportHotel }>();
    for (const h of o.hotels) {
        hotelOf.set(Number(h.id), h);
        for (const r of h.rooms || []) roomOf.set(Number(r.id), { room: r, hotel: h });
    }
    const ageName = fieldByRole(o.fields, 'age');
    const locationOf = (p: ExportPerson) => locName.get(Number(p.location_id)) || text(p.location);

    const cell = (p: ExportPerson, key: string): XlsxCell => {
        const at = p.room_id != null ? roomOf.get(Number(p.room_id)) : undefined;
        switch (key) {
            case 'full_name': return displayName(p, o.fields);
            case 'location': return locationOf(p);
            case 'hotel_name': return at ? text(at.hotel.name) : (p.room_id != null ? text(p.hotel_name) : 'Sin asignar');
            case 'hotel_address': return at ? text(at.hotel.address) : '';
            case 'room_number': {
                const room = at ? text(at.room.room_number) : text(p.room_number);
                return room && isInfant(p) ? `${room} (bebé sin cama)` : room;
            }
        }
        const v = columnValue(p, key);
        // The age as a number (sorts and filters as one in the spreadsheet).
        if (ageName && key === `field:${ageName}` && typeof v === 'string' && /^\d{1,3}$/.test(v.trim())) return Number(v.trim());
        return v;
    };

    let people = lodgingPeople(o.people);
    if (o.locationId != null) people = people.filter((p) => Number(p.location_id) === Number(o.locationId));
    if (o.hotelId != null) people = people.filter((p) => p.room_id != null && Number(roomOf.get(Number(p.room_id))?.hotel.id) === Number(o.hotelId));
    const name = (p: ExportPerson) => displayName(p, o.fields);

    if (o.layout === 'location') {
        if (o.includeWaiting === false) people = people.filter((p) => p.room_id != null);
        const hotelName = (p: ExportPerson) => text(roomOf.get(Number(p.room_id))?.hotel.name ?? p.hotel_name);
        const roomNo = (p: ExportPerson) => text(roomOf.get(Number(p.room_id))?.room.room_number ?? p.room_number);
        const sorted = people.slice().sort((a, b) => cmp(locationOf(a), locationOf(b))
            || Number(a.room_id == null) - Number(b.room_id == null)
            || cmp(hotelName(a), hotelName(b))
            || roomKey(roomNo(a)).localeCompare(roomKey(roomNo(b)))
            || Number(isInfant(a)) - Number(isInfant(b))
            || cmp(name(a), name(b)));
        return {
            name: 'Hospedaje',
            columns: cols.map((c) => ({ header: c.label, width: c.width ?? 22 })),
            rows: sorted.map((p) => cols.map((c) => cell(p, c.key))),
        };
    }

    // layout 'hotel': Hotel › Habitación › people.
    const byRoom = new Map<number, ExportPerson[]>();
    for (const p of people) {
        if (p.room_id == null) continue;
        const k = Number(p.room_id);
        if (!byRoom.has(k)) byRoom.set(k, []);
        byRoom.get(k)!.push(p);
    }
    const width = cols.length + 1;
    const line = (first: string): XlsxCell[] => [first, ...Array(width - 1).fill('')];
    const sheet: XlsxSheet = {
        name: 'Por hotel',
        columns: [{ header: 'Hotel / Habitación', width: 32 }, ...cols.map((c) => ({ header: c.label, width: c.width ?? 22 }))],
        rows: [],
        boldRows: [],
    };
    const filtered = o.locationId != null || o.hotelId != null;
    const hotels = o.hotels.filter((h) => o.hotelId == null || Number(h.id) === Number(o.hotelId)).slice().sort((a, b) => cmp(text(a.name), text(b.name)));
    for (const h of hotels) {
        const rooms = (h.rooms || []).slice()
            .filter((r) => (byRoom.get(Number(r.id)) || []).length || (o.includeEmptyRooms && !(o.locationId != null)))
            .sort((a, b) => roomKey(a.room_number).localeCompare(roomKey(b.room_number)));
        if (!rooms.length) continue;
        const inHotel = rooms.reduce((n, r) => n + (byRoom.get(Number(r.id)) || []).filter((p) => !isInfant(p)).length, 0);
        const addr = text(h.address);
        sheet.boldRows!.push(sheet.rows.length);
        sheet.rows.push(line(`${text(h.name)} — ${inHotel} ${inHotel === 1 ? 'persona' : 'personas'}${addr ? ` · ${addr}` : ''}`));
        for (const r of rooms) {
            const occ = (byRoom.get(Number(r.id)) || []).slice().sort((a, b) => Number(isInfant(a)) - Number(isInfant(b)) || cmp(name(a), name(b)));
            const beds = occ.filter((p) => !isInfant(p)).length;
            sheet.boldRows!.push(sheet.rows.length);
            // Filtered by location, the room's count is of that location's people only: no «x/cap» that reads as full.
            sheet.rows.push(line(filtered && o.locationId != null ? `   ${text(r.room_number)} (${beds})` : `   ${text(r.room_number)} (${beds}/${num(r.capacity)})`));
            for (const p of occ) sheet.rows.push(['', ...cols.map((c) => cell(p, c.key))]);
        }
    }
    if (!sheet.rows.length) sheet.rows.push(line('(nadie en estas habitaciones)'));
    return sheet;
}
