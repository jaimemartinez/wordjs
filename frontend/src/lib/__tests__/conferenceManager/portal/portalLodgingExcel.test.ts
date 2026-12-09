/**
 * conference-manager 2.36.66 — the coordinators' «Descargar Excel» (client/portal/lodgingExcel.ts): one table of the
 * location's people with Localidad, Nombre, Sexo, Edad, Grupo familiar, Hotel, Dirección and Habitación, built from
 * the `GET /portal/lodging` payload — the location's rooms, the people placed elsewhere, then whoever waits.
 */
import { describe, it, expect } from "vitest";
import { LODGING_EXCEL_HEADERS, lodgingExcelRows, lodgingExcelSheet, sexLetter } from "../../../../../../marketplace/plugins/conference-manager/client/portal/lodgingExcel";
import type { LodgingData } from "../../../../../../marketplace/plugins/conference-manager/client/portal/lodging";

const data: LodgingData = {
    location_name: 'Ubaté',
    fields: [{ name: 'first_name', label: 'Nombre', role: 'first_name' }, { name: 'age', label: 'Edad', role: 'age' }],
    rooms: [
        { id: 2, hotel_name: 'Hotel Caribe 79', hotel_address: 'Cra 79 # 10', room_number: 'Hab-10', occupants: [
            { id: 11, first_name: 'Zoe', gender: 'Femenino', age: '30', family_group: 'Familia Z' },
        ] },
        { id: 1, hotel_name: 'Hotel Caribe 79', hotel_address: 'Cra 79 # 10', room_number: 'Hab-2', occupants: [
            { id: 12, first_name: 'Ana', gender: 'F', age: '40', family_group: ' familia Marroquin villa ' },
            { id: 13, first_name: 'Bebé', gender: 'M', age: '1', family_group: 'familia Marroquin villa', no_bed: 1 },
        ] },
    ],
    placed_elsewhere: [{ id: 14, first_name: 'Ben', gender: 'Hombre', age: '41', family_group: '', hotel_name: 'Casa Hna Rosa', hotel_address: null, room_number: 'HAB' }],
    unassigned: [{ id: 15, first_name: 'Carla', gender: 'F', age: '10', family_group: '' }],
    no_lodging: [{ id: 16, first_name: 'Dora', gender: 'F', age: '50' }],
};

describe('lodgingExcelRows', () => {
    it('lists every person of the location with hotel, address and room; waiting last; nobody without «Requiere hospedaje»', () => {
        expect(lodgingExcelRows(data)).toEqual([
            ['Ubaté', 'Ben', 'M', 41, '', 'Casa Hna Rosa', '', 'HAB'],
            ['Ubaté', 'Ana', 'F', 40, 'familia Marroquin villa', 'Hotel Caribe 79', 'Cra 79 # 10', 'Hab-2'],
            ['Ubaté', 'Bebé', 'M', 1, 'familia Marroquin villa', 'Hotel Caribe 79', 'Cra 79 # 10', 'Hab-2 (bebé sin cama)'],
            ['Ubaté', 'Zoe', 'F', 30, 'Familia Z', 'Hotel Caribe 79', 'Cra 79 # 10', 'Hab-10'],
            ['Ubaté', 'Carla', 'F', 10, '', 'Sin asignar', '', ''],
        ]);
    });

    it('a form without «Edad» leaves the column blank; an empty or older payload gives no rows', () => {
        const noAge = { ...data, fields: [] };
        expect(lodgingExcelRows(noAge).every((r) => r[3] === '')).toBe(true);
        expect(lodgingExcelRows(null)).toEqual([]);
        expect(lodgingExcelRows({ status: 'draft' })).toEqual([]);
    });

    it('the sheet has the eight headers in order', () => {
        const sheet = lodgingExcelSheet(data);
        expect(sheet.columns.map((c) => c.header)).toEqual([...LODGING_EXCEL_HEADERS]);
        expect(LODGING_EXCEL_HEADERS).toEqual(['Localidad', 'Nombre', 'Sexo', 'Edad', 'Grupo familiar', 'Hotel', 'Dirección', 'Habitación']);
        expect(sheet.rows).toHaveLength(5);
    });

    it('sexLetter reads the usual spellings and keeps any other answer', () => {
        expect(['F', 'femenino', 'Mujer', 'M', 'Masculino', 'hombre', 'Otro', null].map(sexLetter)).toEqual(['F', 'F', 'F', 'M', 'M', 'M', 'Otro', '']);
    });
});
