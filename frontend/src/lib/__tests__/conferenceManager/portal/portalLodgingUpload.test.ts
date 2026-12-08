/**
 * conference-manager 2.36.68 — the coordinators' editable Excel and «Subir Excel con mi reparto»: a protected workbook where
 * only «Habitación» changes (a list of the location's rooms with their beds), a «Habitaciones» sheet with the beds left,
 * and the reading of the uploaded file back into moves (only the hidden «Código» and «Habitación» are read).
 */
import { describe, it, expect } from "vitest";
import { deflateRawSync } from "node:zlib";
import { buildXlsx, zipStore } from "../../../../../../marketplace/plugins/conference-manager/client/lib/xlsx";
import { readXlsx } from "../../../../../../marketplace/plugins/conference-manager/client/lib/xlsxRead";
import { lodgingWorkbook, readLodgingUpload, roomOptionLabel, REPARTO_HEADERS } from "../../../../../../marketplace/plugins/conference-manager/client/portal/lodgingExcel";
import type { LodgingData } from "../../../../../../marketplace/plugins/conference-manager/client/portal/lodging";

const rooms = [
    { id: 1, hotel_name: 'Hotel Sol', hotel_address: 'Calle 1', room_number: 'Hab-2', capacity: 2, sex: 'F' as const, occupants: [
        { id: 11, first_name: 'Ana', gender: 'F', age: '40', family_group: 'Familia A' },
        { id: 12, first_name: 'Bebé', gender: 'M', age: '1', family_group: 'Familia A', no_bed: 1 },
    ] },
    { id: 2, hotel_name: 'Hotel Sol', hotel_address: 'Calle 1', room_number: 'Hab-10', capacity: 3, sex: 'M' as const, occupants: [
        { id: 13, first_name: 'Carl', gender: 'M', age: '30', room_locked: 1 },
        { id: 14, first_name: 'Dan', gender: 'M', age: '20' },
    ] },
    { id: 3, hotel_name: 'Casa Rosa', hotel_address: '', room_number: 'HAB', capacity: 4, shared: { beds: 2, room_capacity: 4 }, occupants: [] },
];
const data: LodgingData = {
    location_name: 'Norte', status: 'draft',
    fields: [{ name: 'first_name', label: 'Nombre', role: 'first_name' }, { name: 'age', label: 'Edad', role: 'age' }],
    rooms,
    placed_elsewhere: [{ id: 15, first_name: 'Eli', gender: 'M', age: '50', hotel_name: 'Hotel Mar', hotel_address: null, room_number: 'M1' }],
    unassigned: [{ id: 16, first_name: 'Fer', gender: 'F', age: '22' }],
};

describe('lodgingWorkbook', () => {
    it('names each room with its beds and sex, and a shared room with the location\'s beds', () => {
        expect(roomOptionLabel(rooms[0], rooms)).toBe('Hotel Sol · Hab-2 · 2 camas · Mujeres');
        expect(roomOptionLabel(rooms[2], rooms)).toBe('Casa Rosa · HAB · 2 camas (compartida)');
    });

    it('«Reparto»: protected, the code hidden, only the room of whoever may move is editable, with the list of rooms', () => {
        const [rep, hab] = lodgingWorkbook(data, true);
        expect(rep.columns.map(c => c.header)).toEqual([...REPARTO_HEADERS]);
        expect(rep.protect).toBe(true);
        expect(rep.hiddenColumns).toEqual([0]);
        const byId = new Map(rep.rows.map((r, i) => [r[0], { r, i }]));
        const editable = new Set(rep.editable!.map(([row]) => rep.rows[row][0]));
        expect([...editable].sort()).toEqual([11, 14, 16]);          // not the infant, the fixed one or the one placed elsewhere
        expect(byId.get(12)!.r[6]).toBe('Hotel Sol · Hab-2 (bebé sin cama)');
        expect(byId.get(13)!.r[9]).toBe('Fijado por la administración');
        expect(byId.get(15)!.r[9]).toMatch(/fuera de las habitaciones/);
        expect(byId.get(16)!.r[6]).toBe('');
        expect(rep.validations).toEqual([expect.objectContaining({ col: 6, source: 'Habitaciones!$A$2:$A$4' })]);
        // «Habitaciones»: beds, how many the file puts there (a formula) and how many are left.
        expect(hab.rows.map(r => [r[0], r[4], (r[5] as any).value, (r[6] as any).value])).toEqual([
            ['Hotel Sol · Hab-2 · 2 camas · Mujeres', 2, 1, 1],
            ['Hotel Sol · Hab-10 · 3 camas · Hombres', 3, 2, 1],
            ['Casa Rosa · HAB · 2 camas (compartida)', 2, 0, 2],
        ]);
    });

    it('once submitted nothing is editable', () => {
        const [rep] = lodgingWorkbook(data, false);
        expect(rep.editable).toEqual([]);
        expect(rep.validations).toBeUndefined();
    });
});

describe('the file round trip', () => {
    it('writes a protected sheet with unlocked cells, a list and formulas, and reads its text back', async () => {
        const bytes = buildXlsx(lodgingWorkbook(data, true));
        const xml = new TextDecoder().decode(bytes);
        expect(xml).toContain('<sheetProtection sheet="1"');
        expect(xml).toContain('<protection locked="0"/>');
        expect(xml).toContain('<dataValidation type="list"');
        expect(xml).toContain('<f>COUNTIF(Reparto!$G:$G,A2)</f>');
        expect(xml).toContain('fullCalcOnLoad="1"');
        const sheets = await readXlsx(bytes);
        expect(sheets.map(s => s.name)).toEqual(['Reparto', 'Habitaciones']);
        expect(sheets[0].rows[0]).toEqual([...REPARTO_HEADERS]);
        expect(readLodgingUpload(sheets, data)).toEqual({ moves: [], changes: [], errors: [] });
    });

    it('reads a file saved by a spreadsheet: deflated, shared strings', async () => {
        const enc = (s: string) => new TextEncoder().encode(s);
        const files = [
            { name: 'xl/workbook.xml', xml: '<workbook><sheets><sheet name="Reparto" sheetId="1" r:id="rId1"/></sheets></workbook>' },
            { name: 'xl/_rels/workbook.xml.rels', xml: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
            { name: 'xl/sharedStrings.xml', xml: '<sst><si><t>Código</t></si><si><t>Habitación</t></si><si><r><t>Hotel Sol · </t></r><r><t>Hab-10 · 3 camas · Hombres</t></r></si><si><t>A &amp; B</t></si></sst>' },
            { name: 'xl/worksheets/sheet1.xml', xml: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="G1" t="s"><v>1</v></c></row>'
                + '<row r="2"><c r="A2"><v>11</v></c><c r="G2" t="s"><v>2</v></c></row><row r="3"><c r="A3"><v>16</v></c><c r="G3" t="s"><v>3</v></c></row></sheetData></worksheet>' },
        ];
        // A deflated ZIP: the same container as zipStore, with method 8 entries.
        const stored = zipStore(files.map(f => ({ name: f.name, data: new Uint8Array(deflateRawSync(enc(f.xml))) })));
        const dv = new DataView(stored.buffer);
        for (let i = 0; i + 4 <= stored.length; i++) {
            const sig = dv.getUint32(i, true);
            if (sig === 0x04034b50) dv.setUint16(i + 8, 8, true);
            if (sig === 0x02014b50) dv.setUint16(i + 10, 8, true);
        }
        const sheets = await readXlsx(stored);
        expect(sheets[0].rows[1][6]).toBe('Hotel Sol · Hab-10 · 3 camas · Hombres');
        expect(sheets[0].rows[2][6]).toBe('A & B');
    });
});

describe('readLodgingUpload', () => {
    const sheet = (rows: string[][]) => [{ name: 'Reparto', rows: [[...REPARTO_HEADERS], ...rows] }];
    const row = (id: string, room: string) => [id, '', '', '', '', '', room, '', '', ''];

    it('one move per person whose room changed; a blank room = without a room; the beds in the name may have changed', () => {
        const r = readLodgingUpload(sheet([
            row('11', ''),                                       // Ana leaves her room
            row('14', 'Hotel Sol · Hab-10 · 3 camas · Hombres'), // Dan stays
            row('16', 'hotel sol · hab-2 · 9 camas'),            // Fer → Hab-2 (old bed count, other case)
            row('13', 'Casa Rosa · HAB'),                        // Carl is fixed: ignored
            row('12', 'Casa Rosa · HAB'),                        // the infant follows its family: ignored
        ]), data);
        expect(r.errors).toEqual([]);
        expect(r.moves).toEqual([{ inscription_id: 11, room_id: null }, { inscription_id: 16, room_id: 1 }]);
        expect(r.changes.map(c => [c.row, c.name, c.from, c.to])).toEqual([
            [2, 'Ana', 'Hotel Sol · Hab-2 · 2 camas · Mujeres', 'Sin habitación'],
            [4, 'Fer', 'Sin habitación', 'Hotel Sol · Hab-2 · 2 camas · Mujeres'],
        ]);
    });

    it('no new people, no repeated people, no rooms outside the location', () => {
        const r = readLodgingUpload(sheet([
            row('', 'Hotel Sol · Hab-2'),
            ['', '', 'Nueva Persona', '', '', '', '', '', '', ''],
            row('999', 'Hotel Sol · Hab-2'),
            row('14', 'Hotel Mar · M1'),
            row('16', 'Hotel Sol · Hab-2'),
            row('16', 'Hotel Sol · Hab-2'),
        ]), data);
        expect(r.errors.map(e => e.row)).toEqual([2, 3, 4, 5, 7]);
        expect(r.errors[0].message).toMatch(/no puede añadir personas/);
        expect(r.errors[3].message).toMatch(/no es una habitación de tu localidad/);
        expect(r.errors[4].message).toMatch(/dos veces/);
    });

    it('another file is refused', () => {
        expect(readLodgingUpload([{ name: 'Hoja1', rows: [['Nombre', 'Hotel']] }], data).errors[0].message).toMatch(/no es el Excel de hospedaje/);
    });
});
