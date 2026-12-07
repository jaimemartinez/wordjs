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
