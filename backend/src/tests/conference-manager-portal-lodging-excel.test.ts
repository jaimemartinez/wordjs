/**
 * conference-manager 2.36.66 — the coordinators' «Descargar Excel» in the portal's Hospedaje tab.
 *
 * The site owner: «que los encargados de las localidades también puedan descargar un excel así, además que
 * incluya la dirección del hotel». The portal builds the file from `GET /portal/lodging`, so the payload now
 * carries the location's name, each room's hotel address, and — for the people the administration placed
 * outside the location's rooms (`placed_elsewhere`) — the same projection as the other lists (gender, family,
 * form answers such as the age) plus their hotel, its address and the room. Still never a status, notes or
 * another location's people.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { bootPlugin, type Plugin } from './fixtures/conference-manager-harness';

const T = (n: string) => `wjp_conference_manager_${n}`;
const ok = (r: any, what = '') => { assert.strictEqual(r.status, 200, `${what} ${JSON.stringify(r.body)}`); return r.body; };

async function portal(p: Plugin, method: string, url: string, token: string) {
    const r = p.routes.find((x: any) => x.method === method && x.path === url);
    if (!r) throw new Error(`no portal route ${method} ${url}`);
    const res: any = {
        statusCode: 200, _body: undefined,
        status(c: number) { this.statusCode = c; return this; },
        json(x: any) { this._body = JSON.parse(JSON.stringify(x)); return this; },
        cookie() { return this; }, clearCookie() { return this; }, setHeader() { return this; },
    };
    await r.handler({ params: {}, query: {}, body: {}, headers: { 'x-portal-token': token }, cookies: {}, user: null }, res);
    return { status: res.statusCode, body: res._body };
}

test('GET /portal/lodging carries the location name, the hotels\' addresses and a full row for whoever sleeps outside the location\'s rooms (2.36.66)', async () => {
    const p = await bootPlugin({ quiet: true });
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: 'excel-portal' } })).id as number;
    for (const template of ['first_name', 'gender', 'age', 'family_group']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }), template);
    ok(await p.call('post', '/publish', { body: { conference_id: cid, published: true } }));
    const norte = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Norte', capacity: 50 } })).id as number;
    const sur = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Sur', capacity: 50 } })).id as number;
    const sol = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Sol', address: 'Calle 1 # 2-3' } })).id as number;
    const mar = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Mar' } })).id as number;
    const r101 = ok(await p.call('post', '/rooms', { body: { hotel_id: sol, room_number: '101', capacity: 2 } })).id as number;
    const m1 = ok(await p.call('post', '/rooms', { body: { hotel_id: mar, room_number: 'M1', capacity: 2 } })).id as number;
    ok(await p.call('post', `/hotels/${sol}/allot`, { body: { location_id: norte, room_ids: [r101] } }));
    const person = async (first_name: string, gender: string, age: number, family_group: string, location_id: number) =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender, age, family_group, location_id } }), first_name).id as number;
    const ana = await person('Ana', 'F', 40, 'Familia Pérez', norte);
    const ben = await person('Ben', 'M', 41, 'Familia Pérez', sur);
    const carl = await person('Carl', 'M', 30, '', sur);
    ok(await p.call('post', `/inscriptions/${ana}/assign`, { body: { room_id: r101 } }));
    ok(await p.call('post', `/inscriptions/${ben}/assign`, { body: { room_id: m1 } }));      // a pool bed, given to Sur
    ok(await p.call('post', `/inscriptions/${carl}/assign`, { body: { room_id: m1 } }));
    ok(await p.call('put', `/inscriptions/${ben}`, { body: { location_id: norte } }));      // Ben joins Norte, keeping that bed: placed elsewhere

    const code = p.one(`SELECT code FROM ${T('locations')} WHERE id = ?`, norte).code;
    const token = ok(await p.call('post', '/portal/login', { anonymous: true, body: { location_id: norte, code } })).token as string;
    const view = ok(await portal(p, 'get', '/portal/lodging', token));

    assert.strictEqual(view.location_name, 'Norte');
    const room = view.rooms.find((r: any) => r.id === r101);
    assert.strictEqual(room.hotel_address, 'Calle 1 # 2-3');
    assert.deepStrictEqual(room.occupants.map((o: any) => [o.first_name, o.gender, String(o.age), o.family_group]), [['Ana', 'F', '40', 'Familia Pérez']]);

    assert.strictEqual(view.placed_elsewhere.length, 1, 'only Norte\'s own');
    const b = view.placed_elsewhere[0];
    assert.deepStrictEqual([b.id, b.first_name, b.gender, String(b.age), b.family_group, b.hotel_name, b.hotel_address, b.room_number],
        [ben, 'Ben', 'M', '41', 'Familia Pérez', 'Hotel Mar', null, 'M1']);
    for (const hidden of ['status', 'notes', 'custom_data', 'amount_paid', 'reg_code']) assert.ok(!(hidden in b), `no ${hidden}`);
});
