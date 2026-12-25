/**
 * conference-manager 2.36.55 — «Editar habitación» (the owner: «¿por qué no puedo editar la info de las habitaciones?
 * como número de camas, etc.»). The server always had PUT /rooms/:id (number, beds, sex, notes, with its checks); the
 * panel could only create and delete rooms. Source guards:
 *   - each room tile has a pencil (outside selection mode, for whoever manages lodging) that opens the room sheet
 *     filled in with the room;
 *   - the sheet in edit mode saves with updateRoom — never createRoom — and offers no «varias a la vez»;
 *   - closing the sheet forgets the room, so «Nueva habitación» opens empty;
 *   - every new string exists in es / en / pt.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { translations } from '../../../../../marketplace/plugins/conference-manager/client/lib/i18n';
import { filterReviewLocations, indexOccupants, searchLodging } from '../../../../../marketplace/plugins/conference-manager/client/lib/lodgingView';

const CM = path.resolve(__dirname, '../../../../../marketplace/plugins/conference-manager/client');
const PAGE = fs.readFileSync(path.join(CM, 'admin/page.tsx'), 'utf8');
const TILE = PAGE.slice(PAGE.indexOf('function LodgingRoomTile('), PAGE.indexOf('function RoomBedsSheet('));
const SUBMIT = PAGE.slice(PAGE.indexOf('const handleRoomSubmit = async'), PAGE.indexOf('const handleRoomSubmit = async') + 4000);

describe('«Editar habitación»', () => {
    it('a room tile has a pencil that opens the sheet with the room', () => {
        expect(TILE).toContain('onEdit?: () => void');
        expect(TILE).toMatch(/\{onEdit && <button[\s\S]*?onClick=\{onEdit\}[\s\S]*?data-room-edit=\{room\.id\}/);
        expect(PAGE).toContain('onEdit={canManage && !selecting ? () => openEditRoom(room, hotel.id) : undefined}');
        expect(PAGE).toMatch(/const openEditRoom = \(room: Room, hotelId: number\) => \{[\s\S]*?setEditRoomId\(Number\(room\.id\)\);[\s\S]*?setIsBulk\(false\);[\s\S]*?room_number: room\.room_number, capacity: room\.capacity/);
    });

    it('the tile buttons sit in the tile footer, under the beds bar: always shown, coloured, never over the content (2.36.56)', () => {
        const row = TILE.slice(TILE.indexOf('data-room-actions'), TILE.lastIndexOf('</div>}'));
        expect(TILE).toContain('<div className="relative z-10 flex items-center justify-end gap-1.5 px-3 py-2 border-t border-gray-100 bg-gray-50/60" data-room-actions="">');
        for (const b of ['onClick={onEdit}', 'onClick={onSplit}', 'onClick={onDelete}']) expect(row).toContain(b);
        // No hover-only buttons and no button placed over the tile.
        expect(row).not.toContain('opacity-0');
        expect(row).not.toMatch(/className=\{?[`"]absolute/);
        for (const tone of ['blue', 'violet', 'rose']) expect(row).toContain(`bg-${tone}-50 text-${tone}-600 hover:bg-${tone}-600 hover:text-white`);
        // The tile is a column: the body takes the room, the footer follows it.
        expect(TILE).toContain('relative overflow-hidden flex flex-col');
        expect(TILE).toContain("relative w-full flex-1 text-left p-4 sm:p-5 flex flex-col justify-between gap-3 min-h-[9rem] ${onSplit || onDelete || onEdit ? 'rounded-t-3xl' : 'rounded-3xl'} ");
        expect(TILE).not.toContain('pb-12 sm:pb-14');
    });

    it('editing saves with updateRoom, never creates, and shows no bulk mode', () => {
        const edit = SUBMIT.slice(SUBMIT.indexOf('if (editRoomId != null) {'), SUBMIT.indexOf('if (isBulk) {'));
        expect(edit).toContain('await conferenceApi.updateRoom(editRoomId, { room_number: roomForm.room_number, capacity: roomForm.capacity, gender: roomForm.gender');
        expect(edit).not.toContain('createRoom');
        expect(edit).toContain('return;');
        expect(PAGE).toContain("{editRoomId == null && <div className=\"px-10 pt-8\">");
    });

    it('closing forgets the room and «Nueva habitación» opens empty', () => {
        expect(PAGE).toMatch(/const closeRoomModal = \(\) => \{ setShowRoomModal\(null\); setEditRoomId\(null\); setRoomForm\(emptyRoomForm\(\)\); \};/);
        expect(PAGE).toContain('onClick={() => openNewRoom(hotel.id)}');
        expect(PAGE).not.toContain('onClick={() => setShowRoomModal(null)}');
    });

    it('every new string exists in es, en and pt', () => {
        for (const key of ['room.edit', 'room.edit.subtitle', 'room.add.subtitle', 'room.save', 'room.saving', 'room.updated']) {
            for (const lang of ['es', 'en', 'pt'] as const) expect((translations as any)[lang][key], `${lang} ${key}`).toBeTruthy();
        }
    });
});

/*
 * 2.36.56 — the owner: «en las acomodaciones no tengo filtro para hoteles o para buscar un participante ya asignado en
 * una habitación, igual para las localidades en la sección de asignación».
 */
describe('«Hospedaje» search and the review board filter', () => {
    const hotels = [
        { id: 1, name: 'Prisma Plaza', rooms: [{ id: 11, room_number: '101' }, { id: 12, room_number: '102' }] },
        { id: 2, name: 'Casa de Campo', rooms: [{ id: 21, room_number: '201', location_id: 5 }, { id: 22, room_number: '202', shares: [{ location_id: 6 }] }] },
    ];
    const people = [
        { id: 7, room_id: 22, first_name: 'José', last_name: 'Pérez', location_id: 6 },
        { id: 8, room_id: 11, first_name: 'Ana', last_name: 'Gómez', location_id: 5 },
        { id: 9, room_id: null, first_name: 'Josefa', last_name: 'Ruiz' },
    ];
    const occ = indexOccupants(people as any);
    const nameOf = (p: any) => `${p.first_name} ${p.last_name}`;

    it('finds an attendee by name, accent- and case-blind, with hotel and room; only that room shows', () => {
        const r = searchLodging(hotels, occ, nameOf, 'jose');
        expect(r.active).toBe(true);
        expect(r.people).toEqual([{ id: 7, name: 'José Pérez', hotelId: 2, hotelName: 'Casa de Campo', roomId: 22, roomNumber: '202' }]);
        expect([...r.hotelIds]).toEqual([2]);
        expect([...(r.roomIds.get(2) as Set<number>)]).toEqual([22]);
    });

    it('a hotel name keeps all its rooms; a room number finds the room; no query filters nothing', () => {
        const byHotel = searchLodging(hotels, occ, nameOf, 'prisma');
        expect([...byHotel.hotelIds]).toEqual([1]);
        expect(byHotel.roomIds.get(1)).toBeNull();
        const byRoom = searchLodging(hotels, occ, nameOf, '201');
        expect([...(byRoom.roomIds.get(2) as Set<number>)]).toEqual([21]);
        expect(searchLodging(hotels, occ, nameOf, '  ').active).toBe(false);
        expect(searchLodging(hotels, occ, nameOf, 'zzz').hotelIds.size).toBe(0);
    });

    it('the location filter keeps the rooms given to it, sharing beds with it or with its people; alone or with a query', () => {
        const five = searchLodging(hotels, occ, nameOf, '', 50, 5);
        expect(five.active).toBe(true);
        expect([...five.hotelIds].sort()).toEqual([1, 2]);
        expect([...(five.roomIds.get(1) as Set<number>)]).toEqual([11]);   // Ana (of 5) sleeps there
        expect([...(five.roomIds.get(2) as Set<number>)]).toEqual([21]);   // given whole to 5
        expect(five.people).toEqual([]);                                    // no query: nobody listed
        const six = searchLodging(hotels, occ, nameOf, '', 50, 6);
        expect([...six.hotelIds]).toEqual([2]);
        expect([...(six.roomIds.get(2) as Set<number>)]).toEqual([22]);    // beds shared with 6
        // A hotel name under a location filter shows only that location's rooms, never all of them.
        expect([...(searchLodging(hotels, occ, nameOf, 'campo', 50, 5).roomIds.get(2) as Set<number>)]).toEqual([21]);
        // A name query under a location filter finds only that location's people.
        expect(searchLodging(hotels, occ, nameOf, 'jose', 50, 5).people).toEqual([]);
        expect(searchLodging(hotels, occ, nameOf, 'jose', 50, 6).people.map((p) => p.id)).toEqual([7]);
    });

    it('the review board filters locations by name and lodging status (none = draft)', () => {
        const locs = [{ name: 'Córdoba', lodging_status: 'submitted' }, { name: 'Centro', lodging_status: null }, { name: 'Cádiz', lodging_status: 'validated' }];
        expect(filterReviewLocations(locs, 'cordoba', '').map((l) => l.name)).toEqual(['Córdoba']);
        expect(filterReviewLocations(locs, '', 'draft').map((l) => l.name)).toEqual(['Centro']);
        expect(filterReviewLocations(locs, 'c', 'validated').map((l) => l.name)).toEqual(['Cádiz']);
        expect(filterReviewLocations(locs, '', '')).toHaveLength(3);
    });

    it('the page wires both: the search box above the hotels, hotels and rooms filtered, the board filtered', () => {
        expect(PAGE).toContain('data-lodging-search-input=""');
        expect(PAGE).toContain('hotels.filter(h => !found.active || found.hotelIds.has(Number(h.id)))');
        expect(PAGE).toContain('{shownRooms(hotel).map(room => {');
        expect(PAGE).toContain('onClick={() => enterHotel(hit.hotelId)}');
        expect(PAGE).toContain('{filterReviewLocations(locations, boardQuery, boardStatus).map(loc => (');
        expect(PAGE).toContain("lodgingQuery, 50, lodgingLoc ? Number(lodgingLoc) : null)");
        expect(PAGE).toContain('data-lodging-search-location=""');
        expect(PAGE).toContain('onClick={clearLodgingSearch}');
        for (const key of ['lodging.search', 'lodging.search.clear', 'lodging.search.none', 'lodging.search.count', 'lodging.search.room', 'lodging.search.more', 'lodging.search.rooms', 'lodging.search.all', 'lodging.search.location', 'lodging.search.location.any', 'lodging.review.search', 'lodging.review.status.filter', 'lodging.review.status.any', 'lodging.review.search.none']) {
            for (const lang of ['es', 'en', 'pt'] as const) expect((translations as any)[lang][key], `${lang} ${key}`).toBeTruthy();
        }
    });

    it('«Acomodación» (Asignación): search placed attendees from the hotels list, honouring the location filter, which hides hotels without its rooms', () => {
        const EX = fs.readFileSync(path.join(CM, 'admin/LodgingExplorer.tsx'), 'utf8');
        expect(EX).toContain('const placed = useMemo(() => searchLodging(hotelList, idx, nameOf, placedQ, 50, placedLoc), [hotelList, idx, nameOf, placedQ, placedLoc]);');
        expect(EX).toContain('data-explorer-placed-input=""');
        expect(EX).toContain('onClick={() => openRoom(hit.roomId)} data-explorer-placed-hit={hit.id}');
        expect(EX).toContain('{hotelList.filter(h => !viewFilters.location || (h.rooms || []).some(r => roomMatches(r, locationOnly, deps) && hasPeopleOf(r))).map(h => (');
        // «Solo con personas de esta localidad»: on by default; the rooms inside a hotel follow it too.
        expect(EX).toContain('const [onlyPeople, setOnlyPeople] = useState(true);');
        expect(EX).toContain('filterRooms(hotel.rooms, viewFilters, deps).filter(hasPeopleOf)');
        expect(EX).toContain('data-explorer-only-people=""');
        for (const key of ['explorer.placed.search', 'explorer.placed.none', 'explorer.filter.only.people']) {
            for (const lang of ['es', 'en', 'pt'] as const) expect((translations as any)[lang][key], `${lang} ${key}`).toBeTruthy();
        }
    });

    it('the review board folds (remembered on the device) and shows a one-line summary while folded', () => {
        expect(PAGE).toContain("const BOARD_FOLD_KEY = 'cm.reviewBoard.collapsed';");
        expect(PAGE).toContain('onClick={toggleBoardFolded} aria-expanded={!boardFolded} data-review-board-toggle=""');
        expect(PAGE).toContain('{!boardFolded && <>');
        expect(PAGE).toContain('data-review-board-folded=""');
        for (const key of ['lodging.review.board.folded', 'lodging.review.board.expand', 'lodging.review.board.collapse']) {
            for (const lang of ['es', 'en', 'pt'] as const) expect((translations as any)[lang][key], `${lang} ${key}`).toBeTruthy();
        }
    });
});

describe('«Volver a la acomodación sugerida» (Localidades)', () => {
    it('every string of the card exists in es / en / pt, and the Spanish one is the text in the code', () => {
        const src = fs.readFileSync(path.join(CM, 'admin/LodgingRevert.tsx'), 'utf8');
        const strings = [...src.matchAll(/tx\('(revert\.[a-z.]+)', '([^']*)'/g)];
        expect(strings).toHaveLength(13);
        for (const [, key, text] of strings) {
            for (const lang of ['es', 'en', 'pt'] as const) expect((translations as any)[lang][key], `${lang} ${key}`).toBeTruthy();
            expect((translations as any).es[key]).toBe(text);
        }
    });
});
