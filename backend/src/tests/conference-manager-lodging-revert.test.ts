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

async function portal(p: any, method: string, url: string, token: string, body: any = {}) {
    const r = p.routes.find((x: any) => x.method === method && x.path === url);
    if (!r) throw new Error(`no portal route ${method} ${url}`);
    const res: any = {
        statusCode: 200, _body: undefined,
        status(c: number) { this.statusCode = c; return this; },
        json(x: any) { this._body = JSON.parse(JSON.stringify(x)); return this; },
        cookie() { return this; }, clearCookie() { return this; }, setHeader() { return this; },
    };
    await r.handler({ params: {}, query: {}, body, headers: { 'x-portal-token': token }, cookies: {}, user: null }, res);
    return { status: res.statusCode, body: res._body };
}

test('a coordinator never puts someone of the other sex in a shared room — with its people there, or after they left', async () => {
    const p = await bootPlugin({ quiet: true });
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: 'shared-sex' } })).id as number;
    for (const template of ['first_name', 'gender', 'age']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }), template);
    ok(await p.call('post', '/publish', { body: { conference_id: cid, published: true } }));
    p.exec(`INSERT INTO ${T('assignment_rules')} (conference_id, name, type, enabled, priority, config, params, hard) VALUES (?, 'Separar por género', 'separate_by', 1, 20, 'gender', '{}', 1)`, cid);
    const norte = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Norte', capacity: 50 } })).id as number;
    const sur = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Sur', capacity: 50 } })).id as number;
    const sol = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Sol' } })).id as number;
    const room = async (n: string) => ok(await p.call('post', '/rooms', { body: { hotel_id: sol, room_number: n, capacity: 4, gender: 'Mixed' } })).id as number;
    const s1 = await room('S1'), s2 = await room('S2');
    for (const r of [s1, s2]) ok(await p.call('put', `/rooms/${r}/beds`, { body: { shares: [{ location_id: norte, beds: 2 }, { location_id: sur, beds: 2 }] } }), 'split');
    const person = async (first_name: string, gender: string, location_id: number) =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender, age: 30, location_id } }), first_name).id as number;
    const leo = await person('Leo', 'M', norte), max = await person('Max', 'M', norte);
    const eva = await person('Eva', 'F', sur), sam = await person('Sam', 'M', sur);
    ok(await p.call('post', `/inscriptions/${leo}/assign`, { body: { room_id: s1 } }));
    ok(await p.call('post', `/inscriptions/${max}/assign`, { body: { room_id: s2 } }));
    ok(await p.call('put', `/${cid}`, { body: { lodging_suggest_save: true } }));
    assert.match(String(p.one(`SELECT share_lock FROM ${T('rooms')} WHERE id = ?`, s2).share_lock), /"value":"M"/, 'the suggestion gives the shared room its sex');

    const code = p.one(`SELECT code FROM ${T('locations')} WHERE id = ?`, sur).code;
    const token = ok(await p.call('post', '/portal/login', { anonymous: true, body: { location_id: sur, code } })).token as string;
    // Norte's man sleeps in S1: Sur cannot put a woman there, can put a man.
    const no = await portal(p, 'post', '/portal/lodging/assign', token, { inscription_id: eva, room_id: s1 });
    assert.strictEqual(no.status, 409, JSON.stringify(no.body));
    assert.match(no.body.error, /hombres/);
    ok(await portal(p, 'post', '/portal/lodging/assign', token, { inscription_id: sam, room_id: s1 }), 'a man fits');
    // Norte's man leaves S2 (the admin moves him): the room stays for men.
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = NULL WHERE id = ?`, max);
    const still = await portal(p, 'post', '/portal/lodging/assign', token, { inscription_id: eva, room_id: s2 });
    assert.strictEqual(still.status, 409, JSON.stringify(still.body));
    // The Excel upload is held the same way.
    const bulk = await portal(p, 'post', '/portal/lodging/assign', token, { moves: [{ inscription_id: eva, room_id: s1 }] });
    assert.strictEqual(bulk.status, 409, JSON.stringify(bulk.body));
    assert.match(JSON.stringify(bulk.body.errors), /hombres/);
    assert.strictEqual(p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, eva).room_id, null);
    // 2.36.75: a woman of Norte wrongly left in S2 (a room for men) does not stop Sur from putting a man there.
    const ana = await person('Ana', 'F', norte);
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id = ?`, s2, ana);
    const tom = await person('Tom', 'M', sur);
    ok(await portal(p, 'post', '/portal/lodging/assign', token, { inscription_id: tom, room_id: s2 }), 'the class decides');
    // A shared room without a class: whoever of the other location sleeps there decides.
    const s3 = await room('S3');
    ok(await p.call('put', `/rooms/${s3}/beds`, { body: { shares: [{ location_id: norte, beds: 2 }, { location_id: sur, beds: 2 }] } }), 'split');
    p.exec(`UPDATE ${T('inscriptions')} SET room_id = ? WHERE id = ?`, s3, max);
    const no3 = await portal(p, 'post', '/portal/lodging/assign', token, { inscription_id: eva, room_id: s3 });
    assert.strictEqual(no3.status, 409, JSON.stringify(no3.body));
    assert.match(no3.body.error, /duermen hombres/);
    // 2.36.76: the admin's review of a location shows each room shared or not and its sex, as the coordinator sees it.
    const review = ok(await p.call('get', `/locations/${sur}/lodging`));
    const r2: any = review.rooms.find((r: any) => r.id === s2);
    assert.deepStrictEqual(r2.shared && r2.shared.lock, [{ field: 'gender', value: 'M' }]);
    assert.strictEqual(r2.shared.beds, 2);
    assert.strictEqual(r2.occupants_sex, 'mixed');
    // 2.36.77: and where its free beds are — S1: Sur has 2, Sam takes 1; S3: both of Sur's free; a full room none.
    const freeOf = (id: number) => (review.rooms.find((r: any) => r.id === id) as any).free_beds;
    assert.strictEqual(freeOf(s1), 1);
    assert.strictEqual(freeOf(s2), 1);
    assert.strictEqual(freeOf(s3), 2);
    p.exec(`UPDATE ${T('rooms')} SET capacity = 2 WHERE id = ?`, s2);
    const again = ok(await p.call('get', `/locations/${sur}/lodging`));
    assert.strictEqual((again.rooms.find((r: any) => r.id === s2) as any).free_beds, 0, 'the room itself is full');
});
