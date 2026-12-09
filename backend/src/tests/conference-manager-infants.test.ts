/**
 * conference-manager 2.36.44 — «Bebés sin cama».
 *
 * The site owner: «los niños de 0-2 años no ocupan habitación de hotel (cupo) pero sí deben ir con su madre en la
 * misma habitación». Pinned against the REAL plugin (fixtures/conference-manager-harness.ts):
 *   - off by default: an infant takes a bed like anyone;
 *   - PUT /assignment/infants { age: 3 }: people younger than 3 take no bed — the run never places them, no room
 *     counts them, and they sleep in their carer's room: a woman adult of their family group first (their mother),
 *     else any adult; under a hard «separate by sex» rule a baby boy still sleeps with his mother;
 *   - they follow their carer: moving the mother moves the baby; a baby fixed elsewhere by hand stays (and is listed
 *     as «apart»); a baby with no adult in their family group is listed as «no_carer»;
 *   - the coordinator cannot move an infant (409); turning the setting off frees the rooms they held as infants.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { bootPlugin } from './fixtures/conference-manager-harness';

const T = (n: string) => `wjp_conference_manager_${n}`;
const ok = (r: any, what = '') => { assert.strictEqual(r.status, 200, `${what} ${JSON.stringify(r.body)}`); return r.body; };

let seq = 0;
/** Two pool rooms of 2 beds (201, 202) and one of 1 bed (203); a hard «separate by sex» rule. */
async function world() {
    const p = await bootPlugin();
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: `inf-${++seq}` } })).id as number;
    for (const template of ['first_name', 'gender', 'age', 'family_group']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }), template);
    ok(await p.call('post', '/publish', { body: { conference_id: cid, published: true } }));
    const norte = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Norte', capacity: 50 } })).id as number;
    const sol = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Sol' } })).id as number;
    const room = async (room_number: string, capacity: number) => ok(await p.call('post', '/rooms', { body: { hotel_id: sol, room_number, capacity } })).id as number;
    const r201 = await room('201', 2), r202 = await room('202', 2), r203 = await room('203', 1);
    ok(await p.call('post', '/assignment/rules', { body: { conference_id: cid, name: 'Separar por sexo', type: 'separate_by', config: 'gender', hard: 1, priority: 20 } }), 'separate');
    const person = async (first_name: string, gender: string, age: number, family_group = '') =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender, age, family_group, location_id: norte } }), first_name).id as number;
    const roomOf = (id: number) => (p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, id) || {}).room_id ?? null;
    const inRoom = (rid: number) => p.q(`SELECT id FROM ${T('inscriptions')} WHERE room_id = ? ORDER BY id`, rid).map((r: any) => Number(r.id));
    return { p, cid, norte, sol, r201, r202, r203, person, roomOf, inRoom };
}

test('off by default: an infant takes a bed like anyone', async () => {
    const w = await world();
    const rep = ok(await w.p.call('get', `/assignment/infants?conference_id=${w.cid}`));
    assert.strictEqual(rep.age, 0);
    assert.deepStrictEqual(rep.infants, []);
    const mom = await w.person('Ana', 'F', 30, 'Familia A');
    const baby = await w.person('Bebé', 'M', 1, 'Familia A');
    ok(await w.p.call('post', '/assignment/run', { body: { conference_id: w.cid } }), 'run');
    assert.notStrictEqual(w.roomOf(mom), null);
    assert.notStrictEqual(w.roomOf(baby), null, 'a bed of his own (in a men\'s room)');
    assert.notStrictEqual(w.roomOf(baby), w.roomOf(mom), 'the hard sex rule separates them when infants take beds');
});

test('on: an infant takes no bed and sleeps in the mother\'s room, even a baby boy under «separate by sex»', async () => {
    const w = await world();
    const mom = await w.person('Ana', 'F', 30, 'Familia A');
    const dad = await w.person('Beto', 'M', 32, 'Familia A');
    const baby = await w.person('Bebé', 'M', 1, 'Familia A');
    const sis = await w.person('Carla', 'F', 25, 'Familia A');
    ok(await w.p.call('put', '/assignment/infants', { body: { conference_id: w.cid, age: 3 } }), 'setting');
    assert.strictEqual(Number(w.p.one(`SELECT no_bed FROM ${T('inscriptions')} WHERE id = ?`, baby).no_bed), 1);
    ok(await w.p.call('post', '/assignment/run', { body: { conference_id: w.cid } }), 'run');
    const momRoom = w.roomOf(mom);
    assert.notStrictEqual(momRoom, null);
    assert.strictEqual(w.roomOf(baby), momRoom, 'with his mother');
    assert.notStrictEqual(w.roomOf(dad), momRoom, 'the sex rule still separates the adults');
    // Mother and aunt fill a 2-bed room; the baby is there on no bed.
    assert.strictEqual(w.roomOf(sis), momRoom, 'the 2 beds go to the 2 women: the baby takes none');
    const rooms = ok(await w.p.call('get', `/hotels?conference_id=${w.cid}`));
    const room = rooms.flatMap((h: any) => h.rooms || []).find((r: any) => Number(r.id) === Number(momRoom));
    assert.strictEqual(Number(room.occupied), 2, 'the room counts its beds, not the baby');
    const rep = ok(await w.p.call('get', `/assignment/infants?conference_id=${w.cid}`));
    assert.strictEqual(rep.age, 3);
    assert.deepStrictEqual(rep.infants.map((x: any) => [x.id, x.state, x.carer && x.carer.id]), [[baby, 'with_carer', mom]]);
});

test('the infant follows the carer; one fixed elsewhere by hand stays; no adult in the group = no_carer', async () => {
    const w = await world();
    const mom = await w.person('Ana', 'F', 30, 'Familia A');
    const baby = await w.person('Bebé', 'F', 0, 'Familia A');
    const alone = await w.person('Solita', 'F', 2, '');
    ok(await w.p.call('put', '/assignment/infants', { body: { conference_id: w.cid, age: 3 } }), 'setting');
    // The mother placed by hand: the baby goes with her.
    ok(await w.p.call('post', `/inscriptions/${mom}/assign`, { body: { room_id: w.r203 } }), 'mom to 203');
    assert.strictEqual(w.roomOf(baby), w.r203, 'into a 1-bed room: the baby takes no bed');
    ok(await w.p.call('post', `/inscriptions/${mom}/assign`, { body: { room_id: w.r201 } }), 'mom to 201');
    assert.strictEqual(w.roomOf(baby), w.r201, 'and moves with her');
    ok(await w.p.call('post', `/inscriptions/${mom}/assign`, { body: { room_id: null } }), 'mom out');
    assert.strictEqual(w.roomOf(baby), null, 'and leaves with her');
    // Fixed by hand in another room: stays there, listed as apart.
    ok(await w.p.call('post', `/inscriptions/${mom}/assign`, { body: { room_id: w.r201 } }), 'mom back');
    ok(await w.p.call('post', `/inscriptions/${baby}/assign`, { body: { room_id: w.r202 } }), 'baby elsewhere');
    ok(await w.p.call('post', `/inscriptions/${mom}/assign`, { body: { room_id: w.r203 } }), 'mom moves');
    assert.strictEqual(w.roomOf(baby), w.r202, 'a baby fixed by hand stays');
    const rep = ok(await w.p.call('get', `/assignment/infants?conference_id=${w.cid}`));
    const st = Object.fromEntries(rep.infants.map((x: any) => [x.id, x.state]));
    assert.deepStrictEqual(st, { [baby]: 'apart', [alone]: 'no_carer' });
    // The run leaves infants alone (never places Solita on a bed).
    ok(await w.p.call('post', '/assignment/run', { body: { conference_id: w.cid } }), 'run');
    assert.strictEqual(w.roomOf(alone), null);
});

test('a woman adult first, else any adult; turning it off frees the rooms the infants held', async () => {
    const w = await world();
    const dad = await w.person('Beto', 'M', 32, 'Familia B');
    const teen = await w.person('Tere', 'F', 15, 'Familia B');
    const baby = await w.person('Bebé', 'M', 1, 'Familia B');
    ok(await w.p.call('put', '/assignment/infants', { body: { conference_id: w.cid, age: 3 } }), 'setting');
    ok(await w.p.call('post', '/assignment/run', { body: { conference_id: w.cid } }), 'run');
    assert.strictEqual(w.roomOf(baby), w.roomOf(dad), 'no adult woman in the group (the 15-year-old is no carer): with the father');
    assert.notStrictEqual(w.roomOf(teen), null);
    // Out of range values are refused.
    assert.strictEqual((await w.p.call('put', '/assignment/infants', { body: { conference_id: w.cid, age: 9 } })).status, 400);
    // Off: the baby needs a bed of his own now — out of the room he had on no bed.
    ok(await w.p.call('put', '/assignment/infants', { body: { conference_id: w.cid, age: 0 } }), 'off');
    assert.strictEqual(w.roomOf(baby), null);
    assert.strictEqual(Number(w.p.one(`SELECT no_bed FROM ${T('inscriptions')} WHERE id = ?`, baby).no_bed), 0);
});

test('the coordinator cannot move an infant: they go with their carer', async () => {
    const w = await world();
    const sol2 = ok(await w.p.call('post', '/hotels', { body: { conference_id: w.cid, name: 'Hotel Luna' } })).id as number;
    const r1 = ok(await w.p.call('post', '/rooms', { body: { hotel_id: sol2, room_number: '1', capacity: 2 } })).id as number;
    ok(await w.p.call('post', `/hotels/${sol2}/allot`, { body: { location_id: w.norte, room_ids: [r1] } }));
    await w.person('Ana', 'F', 30, 'Familia A');
    const baby = await w.person('Bebé', 'F', 1, 'Familia A');
    ok(await w.p.call('put', '/assignment/infants', { body: { conference_id: w.cid, age: 3 } }), 'setting');
    const code = w.p.one(`SELECT code FROM ${T('locations')} WHERE id = ?`, w.norte).code;
    const token = ok(await w.p.call('post', '/portal/login', { anonymous: true, body: { location_id: w.norte, code } })).token as string;
    let route: any = null;
    for (const r of w.p.routes) if (r.method === 'post' && r.path === '/portal/lodging/assign') route = r;
    const res: any = { statusCode: 200, _body: undefined, status(c: number) { this.statusCode = c; return this; }, json(x: any) { this._body = x; return this; }, cookie() { return this; }, clearCookie() { return this; }, setHeader() { return this; } };
    await route.handler({ params: {}, query: {}, body: { inscription_id: baby, room_id: r1 }, headers: { 'x-portal-token': token }, cookies: {}, user: null }, res);
    assert.strictEqual(res.statusCode, 409, JSON.stringify(res._body));
});

test('a location\'s view of a SHARED room counts no bed for an infant: mother + baby in its share of 1 is 1 / 1 (2.36.61)', async () => {
    const w = await world();
    const luna = ok(await w.p.call('post', '/hotels', { body: { conference_id: w.cid, name: 'Hotel Luna' } })).id as number;
    const r1 = ok(await w.p.call('post', '/rooms', { body: { hotel_id: luna, room_number: '1', capacity: 3 } })).id as number;
    w.p.exec(`INSERT INTO ${T('room_beds')} (room_id, location_id, beds, allot_source) VALUES (?, ?, 1, 'manual')`, r1, w.norte);
    const mom = await w.person('Ana', 'F', 30, 'Familia A');
    const baby = await w.person('Bebé', 'F', 1, 'Familia A');
    ok(await w.p.call('put', '/assignment/infants', { body: { conference_id: w.cid, age: 3 } }), 'setting');
    w.p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id IN (?, ?)`, r1, mom, baby);
    ok(await w.p.call('get', '/assignment/infants?conference_id=' + w.cid), 'sync');
    assert.strictEqual(w.p.one(`SELECT no_bed FROM ${T('inscriptions')} WHERE id = ?`, baby).no_bed, 1);
    const view = ok(await w.p.call('get', `/locations/${w.norte}/lodging`), 'lodging');
    const room = view.rooms.find((r: any) => r.id === r1);
    assert.strictEqual(room.occupied, 1, 'the baby takes no bed of the share');
    assert.strictEqual(room.capacity, 1);
    assert.deepStrictEqual(room.occupants.map((o: any) => [o.id, Number(o.no_bed)]).sort(), [[mom, 0], [baby, 1]].sort());
});
