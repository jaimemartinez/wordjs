/**
 * conference-manager 2.36.67 — the admin's «Excel de hospedaje» (client/lib/lodgingReport.ts): who sleeps where with
 * the columns the admin picks and orders, «Por localidad» (one table) or «Por hotel › habitación» (bold group lines).
 */
import { describe, it, expect } from "vitest";
import { buildLodgingReport, defaultLodgingKeys, lodgingColumns, lodgingPeople } from "../../../../../marketplace/plugins/conference-manager/client/lib/lodgingReport";

const fields = [
    { name: 'first_name', label: 'Nombre', role: 'first_name' },
    { name: 'last_name', label: 'Apellido', role: 'last_name' },
    { name: 'gender', label: 'Sexo', role: 'gender' },
    { name: 'age', label: 'Edad', role: 'age' },
    { name: 'family_group', label: 'Grupo familiar', role: 'family_group' },
    { name: 'shirt', label: 'Talla', role: null },
];
const locations = [{ id: 1, name: 'Ubaté' }, { id: 2, name: 'Plato' }];
const hotels = [
    { id: 10, name: 'Hotel Sol', address: 'Calle 1 # 2-3', rooms: [
        { id: 101, room_number: 'Hab-10', capacity: 2 },
        { id: 102, room_number: 'Hab-2', capacity: 3 },
        { id: 103, room_number: 'Hab-3', capacity: 2 },
    ] },
    { id: 20, name: 'Casa Ana', address: '', rooms: [{ id: 201, room_number: 'HAB', capacity: 2 }] },
];
const P = (id: number, first_name: string, last_name: string, gender: string, age: string, location_id: number, room_id: number | null, extra: any = {}) =>
    ({ id, first_name, last_name, gender, age, location_id, room_id, status: 'active', family_group: '', shirt: 'M', ...extra });
const people = [
    P(1, 'Ana', 'Pérez', 'F', '40', 1, 102, { family_group: 'Familia Pérez' }),
    P(2, 'Bebé', 'Pérez', 'M', '1', 1, 102, { family_group: 'Familia Pérez', no_bed: 1 }),
    P(3, 'Zoe', 'Ruiz', 'F', '30', 1, 101),
    P(4, 'Carl', 'Díaz', 'M', '50', 2, 201),
    P(5, 'Dora', 'Gil', 'F', '20', 1, null),                        // waits for a bed
    P(6, 'Eva', 'Paz', 'F', '33', 1, null, { needs_lodging: 'No' }), // no lodging: never listed
    P(7, 'Fer', 'Lo', 'M', '22', 2, 103, { status: 'cancelled' }),  // cancelled: never listed
];
const base = { hotels, people, fields, locations };

describe('lodgingReport', () => {
    it('offers the full name and the hotel address next to the roster columns', () => {
        const keys = lodgingColumns(fields).map(c => c.key);
        expect(keys[0]).toBe('full_name');
        expect(keys.indexOf('hotel_address')).toBe(keys.indexOf('hotel_name') + 1);
        expect(keys).toContain('field:shirt');
        expect(defaultLodgingKeys(fields, 'location')).toEqual(['location', 'full_name', 'field:gender', 'field:age', 'field:family_group', 'hotel_name', 'hotel_address', 'room_number']);
        expect(defaultLodgingKeys(fields, 'hotel')).toEqual(['full_name', 'field:age', 'field:gender', 'location']);
        expect(lodgingPeople(people).map(p => p.id)).toEqual([1, 2, 3, 4, 5]);
    });

    it('«Por localidad»: one table by location, hotel, room in number order, waiting last; ages as numbers', () => {
        const sheet = buildLodgingReport({ ...base, layout: 'location', columnKeys: defaultLodgingKeys(fields, 'location') });
        expect(sheet.columns.map(c => c.header)).toEqual(['Localidad', 'Nombre completo', 'Sexo', 'Edad', 'Grupo familiar', 'Hotel', 'Dirección del hotel', 'Habitación']);
        expect(sheet.rows).toEqual([
            ['Plato', 'Carl Díaz', 'M', 50, '', 'Casa Ana', '', 'HAB'],
            ['Ubaté', 'Ana Pérez', 'F', 40, 'Familia Pérez', 'Hotel Sol', 'Calle 1 # 2-3', 'Hab-2'],
            ['Ubaté', 'Bebé Pérez', 'M', 1, 'Familia Pérez', 'Hotel Sol', 'Calle 1 # 2-3', 'Hab-2 (bebé sin cama)'],
            ['Ubaté', 'Zoe Ruiz', 'F', 30, '', 'Hotel Sol', 'Calle 1 # 2-3', 'Hab-10'],
            ['Ubaté', 'Dora Gil', 'F', 20, '', 'Sin asignar', '', ''],
        ]);
    });

    it('the admin picks and orders the columns, filters a location, and may leave the waiting out', () => {
        const sheet = buildLodgingReport({ ...base, layout: 'location', columnKeys: ['room_number', 'field:shirt', 'full_name'], locationId: 1, includeWaiting: false });
        expect(sheet.columns.map(c => c.header)).toEqual(['Habitación', 'Talla', 'Nombre completo']);
        expect(sheet.rows.map(r => r[2])).toEqual(['Ana Pérez', 'Bebé Pérez', 'Zoe Ruiz']);
    });

    it('«Por hotel › habitación»: a bold line per hotel (people without the infant, address) and per room (beds/capacity)', () => {
        const sheet = buildLodgingReport({ ...base, layout: 'hotel', columnKeys: defaultLodgingKeys(fields, 'hotel') });
        expect(sheet.columns.map(c => c.header)).toEqual(['Hotel / Habitación', 'Nombre completo', 'Edad', 'Sexo', 'Localidad']);
        expect(sheet.rows).toEqual([
            ['Casa Ana — 1 persona', '', '', '', ''],
            ['   HAB (1/2)', '', '', '', ''],
            ['', 'Carl Díaz', 50, 'M', 'Plato'],
            ['Hotel Sol — 2 personas · Calle 1 # 2-3', '', '', '', ''],
            ['   Hab-2 (1/3)', '', '', '', ''],
            ['', 'Ana Pérez', 40, 'F', 'Ubaté'],
            ['', 'Bebé Pérez', 1, 'M', 'Ubaté'],
            ['   Hab-10 (1/2)', '', '', '', ''],
            ['', 'Zoe Ruiz', 30, 'F', 'Ubaté'],
        ]);
        expect(sheet.boldRows).toEqual([0, 1, 3, 4, 7]);
    });

    it('«Por hotel»: one hotel, with its empty rooms when asked', () => {
        const sheet = buildLodgingReport({ ...base, layout: 'hotel', columnKeys: ['full_name'], hotelId: 10, includeEmptyRooms: true });
        expect(sheet.rows.map(r => r[0]).filter(Boolean)).toEqual(['Hotel Sol — 2 personas · Calle 1 # 2-3', '   Hab-2 (1/3)', '   Hab-3 (0/2)', '   Hab-10 (1/2)']);
    });
});
