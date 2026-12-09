/**
 * conference-manager 2.36.72 — the coordinator's lodging says whom each room is for.
 *
 * The site owner: «cuando un encargado quita a las personas de una habitación compartida no le dice si es solo hombres
 * o mujeres; igual para los de casa». A coordinator sees only their own people, so a room they share or emptied said
 * nothing. `GET /portal/lodging` now sends each room's `occupants_sex` — 'M' / 'F' when only men / only women sleep
 * there now, counting every location, 'mixed' for a family, null when empty — next to its set `sex`.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { bootPlugin } from './fixtures/conference-manager-harness';

const T = (n: string) => `wjp_conference_manager_${n}`;
const ok = (r: any, what = '') => { assert.strictEqual(r.status, 200, `${what} ${JSON.stringify(r.body)}`); return r.body; };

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

test('a shared room says who sleeps there (any location), an emptied house its set sex, a family «mixed», an empty room nothing', async () => {
    const p = await bootPlugin({ quiet: true });
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: 'room-sex' } })).id as number;
    for (const template of ['first_name', 'gender', 'age']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }), template);
    ok(await p.call('post', '/publish', { body: { conference_id: cid, published: true } }));
    const norte = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Norte', capacity: 50 } })).id as number;
    const sur = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Sur', capacity: 50 } })).id as number;
    const sol = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Sol' } })).id as number;
    const casa = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Casa Hna Ana' } })).id as number;
    const room = async (hotel_id: number, room_number: string, capacity: number, gender = 'Mixed') =>
        ok(await p.call('post', '/rooms', { body: { hotel_id, room_number, capacity, gender } })).id as number;
    const shared = await room(sol, 'S', 3), fam = await room(sol, 'F', 3), empty = await room(sol, 'E', 2), house = await room(casa, 'Hab', 2, 'F');
    ok(await p.call('post', `/hotels/${sol}/allot`, { body: { location_id: norte, room_ids: [fam, empty] } }));
    ok(await p.call('post', `/hotels/${casa}/allot`, { body: { location_id: norte, room_ids: [house] } }));
    ok(await p.call('put', `/rooms/${shared}/beds`, { body: { shares: [{ location_id: norte, beds: 1 }, { location_id: sur, beds: 2 }] } }), 'split');
    const person = async (first_name: string, gender: string, location_id: number, extra: any = {}) =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender, age: 30, location_id, ...extra } }), first_name).id as number;
    // Sur's two men in the shared room; Norte's bed there is free (its man was taken out).
    for (const n of ['Sam', 'Saul']) ok(await p.call('post', `/inscriptions/${await person(n, 'M', sur)}/assign`, { body: { room_id: shared } }));
    // A family (man and woman of one family group) in Norte's room F.
    for (const [n, g] of [['Fer', 'M'], ['Flor', 'F']]) ok(await p.call('post', `/inscriptions/${await person(n, g, norte, { family_group: 'Familia Paz' })}/assign`, { body: { room_id: fam } }));

    const code = p.one(`SELECT code FROM ${T('locations')} WHERE id = ?`, norte).code;
    const token = ok(await p.call('post', '/portal/login', { anonymous: true, body: { location_id: norte, code } })).token as string;
    const view = ok(await portal(p, 'get', '/portal/lodging', token));
    const byId = new Map(view.rooms.map((r: any) => [r.id, r]));
    const s: any = byId.get(shared), f: any = byId.get(fam), e: any = byId.get(empty), h: any = byId.get(house);
    assert.ok(s.shared, 'the room is shared');
    assert.deepStrictEqual(s.occupants, [], 'Norte does not see Sur\'s people');
    assert.strictEqual(s.occupants_sex, 'M', 'but knows its free bed is for a man');
    assert.strictEqual(s.sex, null);
    assert.strictEqual(f.occupants_sex, 'mixed');
    assert.strictEqual(e.occupants_sex, null);
    assert.strictEqual(e.sex, null);
    assert.strictEqual(h.sex, 'F', 'the emptied house keeps its set sex');
    assert.strictEqual(h.occupants_sex, null);
});
