/**
 * conference-manager 2.36.68 — «Subir Excel con mi reparto»: `POST /portal/lodging/assign` with `moves` applies a coordinator's whole
 * arrangement at once ([{ inscription_id, room_id | null }]), all or nothing, with the same checks as one assign.
 *
 * The site owner: «que los encargados de localidad el excel que descargan solo puedan modificar quién va en cada
 * habitación pero no puedan modificar más nada ni añadir personas, suban su excel a la plataforma con su reparto y se
 * aplique a la plataforma».
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { bootPlugin, type Plugin } from './fixtures/conference-manager-harness';

const T = (n: string) => `wjp_conference_manager_${n}`;
const ok = (r: any, what = '') => { assert.strictEqual(r.status, 200, `${what} ${JSON.stringify(r.body)}`); return r.body; };

async function portal(p: Plugin, method: string, url: string, token: string, body: any = {}) {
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

async function setup() {
    const p = await bootPlugin({ quiet: true });
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: 'apply-portal' } })).id as number;
    for (const template of ['first_name', 'gender', 'age']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }), template);
    ok(await p.call('post', '/publish', { body: { conference_id: cid, published: true } }));
    const norte = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Norte', capacity: 50 } })).id as number;
    const sur = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Sur', capacity: 50 } })).id as number;
    const sol = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Sol' } })).id as number;
    const room = async (room_number: string, capacity: number, gender = 'Mixed') => ok(await p.call('post', '/rooms', { body: { hotel_id: sol, room_number, capacity, gender } })).id as number;
    const a = await room('A', 2), b = await room('B', 2), m = await room('M', 2, 'M');
    ok(await p.call('post', `/hotels/${sol}/allot`, { body: { location_id: norte, room_ids: [a, b, m] } }));
    const person = async (first_name: string, gender: string, location_id = norte) =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender, age: 30, location_id } }), first_name).id as number;
    const ana = await person('Ana', 'F'), bea = await person('Bea', 'F'), carl = await person('Carl', 'M'), dan = await person('Dan', 'M');
    const eva = await person('Eva', 'F'), zed = await person('Zed', 'M', sur);
    for (const [id, r] of [[ana, a], [bea, a], [carl, b], [dan, b]] as [number, number][]) ok(await p.call('post', `/inscriptions/${id}/assign`, { body: { room_id: r } }));
    const code = p.one(`SELECT code FROM ${T('locations')} WHERE id = ?`, norte).code;
    const token = ok(await p.call('post', '/portal/login', { anonymous: true, body: { location_id: norte, code } })).token as string;
    const roomOf = (id: number) => p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, id).room_id as number | null;
    return { p, token, norte, a, b, m, ana, bea, carl, dan, eva, zed, roomOf };
}

test('a swap between two full rooms applies at once (one move at a time could not do it); a blank room leaves the person without one', async () => {
    const s = await setup();
    // Mixed rooms: Bea ↔ Carl swap; the free M room takes Dan; Ana is left without a room, and Eva takes her bed.
    const r = await portal(s.p, 'post', '/portal/lodging/assign', s.token, { moves: [
        { inscription_id: s.bea, room_id: s.b }, { inscription_id: s.carl, room_id: s.a },
        { inscription_id: s.dan, room_id: s.m }, { inscription_id: s.ana, room_id: null }, { inscription_id: s.eva, room_id: s.a },
    ] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.applied, 5);
    assert.deepStrictEqual([s.ana, s.bea, s.carl, s.dan, s.eva].map(s.roomOf), [null, s.b, s.a, s.m, s.a]);
});

test('all or nothing: one refused row and nobody moves — no new people, no room of another location, the room\'s sex, a bed per person', async () => {
    const s = await setup();
    const before = [s.ana, s.bea, s.carl, s.dan, s.eva].map(s.roomOf);
    const r = await portal(s.p, 'post', '/portal/lodging/assign', s.token, { moves: [
        { inscription_id: s.carl, room_id: s.m },     // fine on its own
        { inscription_id: s.zed, room_id: s.m },      // another location's person
        { inscription_id: s.eva, room_id: s.m },      // a woman in a men's room
    ] });
    assert.strictEqual(r.status, 409);
    const why = new Map(r.body.errors.map((e: any) => [e.inscription_id, e.error]));
    assert.match(String(why.get(s.zed)), /no es de tu localidad/);
    assert.match(String(why.get(s.eva)), /solo para hombres/);
    assert.ok(!why.has(s.carl));
    assert.deepStrictEqual([s.ana, s.bea, s.carl, s.dan, s.eva].map(s.roomOf), before, 'nothing moved');

    const full = await portal(s.p, 'post', '/portal/lodging/assign', s.token, { moves: [{ inscription_id: s.eva, room_id: s.a }] });
    assert.strictEqual(full.status, 409);
    assert.match(full.body.errors[0].error, /quedaría con 3 personas y tiene 2 camas/);
    assert.strictEqual(s.roomOf(s.eva), null);

    const twice = await portal(s.p, 'post', '/portal/lodging/assign', s.token, { moves: [{ inscription_id: s.eva, room_id: s.m }, { inscription_id: s.eva, room_id: null }] });
    assert.strictEqual(twice.status, 400);
});

test('only while the arrangement is a draft: once submitted the file is refused', async () => {
    const s = await setup();
    ok(await portal(s.p, 'post', '/portal/lodging/submit', s.token, { confirm_unassigned: true }), 'submit');
    const r = await portal(s.p, 'post', '/portal/lodging/assign', s.token, { moves: [{ inscription_id: s.eva, room_id: s.m }] });
    assert.strictEqual(r.status, 409);
    assert.strictEqual(s.roomOf(s.eva), null);
});
