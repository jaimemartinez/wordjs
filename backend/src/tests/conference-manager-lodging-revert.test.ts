/**
 * conference-manager 2.36.73 — at the closing, a location that did not send goes back to the suggested arrangement.
 *
 * The site owner: «si al cerrar el plazo el encargado no envía a validación se aplica la acomodación que nosotros le
 * dimos… que el sistema lo haga automático». The admin saves the arrangement («Guardar acomodación sugerida») and turns
 * the switch on; once a location's window has closed with its lodging still a draft, its people go back to their
 * suggested rooms — once. A location that sent keeps its own; nobody fixed by the administration moves; nobody is left
 * without a bed; the location keeps its beds.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { bootPlugin } from './fixtures/conference-manager-harness';

const T = (n: string) => `wjp_conference_manager_${n}`;
const ok = (r: any, what = '') => { assert.strictEqual(r.status, 200, `${what} ${JSON.stringify(r.body)}`); return r.body; };

test('a draft location goes back to the suggested arrangement when its window closes; a sent one keeps its own', async () => {
    const p = await bootPlugin({ quiet: true });
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: 'revert' } })).id as number;
    for (const template of ['first_name', 'gender', 'age']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }), template);
    const norte = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Norte', capacity: 50 } })).id as number;
    const sur = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Sur', capacity: 50 } })).id as number;
    const sol = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Sol' } })).id as number;
    const room = async (n: string, capacity: number) => ok(await p.call('post', '/rooms', { body: { hotel_id: sol, room_number: n, capacity, gender: 'Mixed' } })).id as number;
    const a = await room('A', 2), b = await room('B', 2), c = await room('C', 2), d = await room('D', 2);
    ok(await p.call('post', `/hotels/${sol}/allot`, { body: { location_id: norte, room_ids: [a, b] } }));
    ok(await p.call('post', `/hotels/${sol}/allot`, { body: { location_id: sur, room_ids: [c, d] } }));
    const person = async (first_name: string, gender: string, location_id: number) =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender, age: 30, location_id } }), first_name).id as number;
    const assign = async (id: number, room_id: number) => ok(await p.call('post', `/inscriptions/${id}/assign`, { body: { room_id } }), `assign ${id}`);
    const ana = await person('Ana', 'F', norte), eva = await person('Eva', 'F', norte), leo = await person('Leo', 'M', norte);
    const sam = await person('Sam', 'M', sur);
    await assign(ana, a); await assign(eva, a); await assign(leo, b); await assign(sam, c);

    // The suggestion, then the switch.
    const saved = ok(await p.call('put', `/${cid}`, { body: { lodging_suggest_save: true } }));
    assert.strictEqual(saved.lodging_suggested.placed, 4);
    ok(await p.call('put', `/${cid}`, { body: { lodging_revert: true } }));

    // The coordinators change things: Norte moves Eva to B and Leo to D, takes Ana out; Sur (which sends) moves Sam to D.
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id = ?`, b, eva);
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id = ?`, d, leo);
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = NULL WHERE id = ?`, ana);
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id = ?`, d, sam);
    p.exec(`UPDATE ${T('locations')} SET lodging_status = 'submitted' WHERE id = ?`, sur);

    // Still open: nothing happens.
    p.exec(`UPDATE ${T('conferences')} SET lodging_deadline = '2999-12-31' WHERE id = ?`, cid);
    ok(await p.call('get', `/locations?conference_id=${cid}`));
    assert.strictEqual(p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, eva).room_id, b);

    // Closed: Norte (draft) goes back; Sur (sent) keeps Sam in D.
    p.exec(`UPDATE ${T('conferences')} SET lodging_deadline = '2000-01-01' WHERE id = ?`, cid);
    const view = ok(await p.call('get', `/locations?conference_id=${cid}`));
    const roomOf = (id: number) => p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, id).room_id;
    assert.strictEqual(roomOf(ana), a);
    assert.strictEqual(roomOf(eva), a);
    assert.strictEqual(roomOf(leo), b);
    assert.strictEqual(roomOf(sam), d, 'a location that sent keeps its own');
    const n = view.locations.find((l: any) => l.id === norte);
    assert.ok(n.lodging_reverted_at, 'Norte is marked reverted');
    assert.strictEqual(Number(n.lodging_reverted_moves), 3);
    assert.ok(!view.locations.find((l: any) => l.id === sur).lodging_reverted_at);
    // Sur still holds both its rooms (beds are never taken away).
    assert.strictEqual(p.one(`SELECT location_id FROM ${T('rooms')} WHERE id = ?`, d).location_id, sur);

    // Once: a later change by the admin stays.
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = NULL WHERE id = ?`, leo);
    ok(await p.call('get', `/locations?conference_id=${cid}`));
    assert.strictEqual(roomOf(leo), null);
});

test('going back never overfills a room, never moves someone fixed by the administration, and is off by default', async () => {
    const p = await bootPlugin({ quiet: true });
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: 'revert-2' } })).id as number;
    for (const template of ['first_name', 'gender', 'age']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }), template);
    const norte = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Norte', capacity: 50 } })).id as number;
    const sur = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Sur', capacity: 50 } })).id as number;
    const sol = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Sol' } })).id as number;
    const room = async (n: string, capacity: number) => ok(await p.call('post', '/rooms', { body: { hotel_id: sol, room_number: n, capacity, gender: 'Mixed' } })).id as number;
    const a = await room('A', 1), b = await room('B', 2);
    ok(await p.call('post', `/hotels/${sol}/allot`, { body: { location_id: norte, room_ids: [a, b] } }));
    const person = async (first_name: string, gender: string, location_id: number) =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender, age: 30, location_id } }), first_name).id as number;
    const ana = await person('Ana', 'F', norte), bea = await person('Bea', 'F', norte);
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id = ?`, a, ana);
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id = ?`, b, bea);
    ok(await p.call('put', `/${cid}`, { body: { lodging_suggest_save: true } }));
    // Later: Ana to B; Bea fixed by the admin in A.
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id = ?`, b, ana);
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ?, room_locked = ? WHERE id = ?`, a, a, bea);
    p.exec(`UPDATE ${T('conferences')} SET lodging_deadline = '2000-01-01' WHERE id = ?`, cid);
    // Off by default.
    ok(await p.call('get', `/locations?conference_id=${cid}`));
    assert.strictEqual(p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, ana).room_id, b);
    ok(await p.call('put', `/${cid}`, { body: { lodging_revert: true } }));
    ok(await p.call('get', `/locations?conference_id=${cid}`));
    // A (1 bed) holds Bea, fixed: Ana cannot go back and keeps her bed in B; Bea does not move.
    assert.strictEqual(p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, ana).room_id, b);
    assert.strictEqual(p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, bea).room_id, a);
    void sur;
});
