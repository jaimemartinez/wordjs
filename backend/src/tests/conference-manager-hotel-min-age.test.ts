/**
 * conference-manager 2.36.69 — «Edad mínima» per hotel.
 *
 * The site owner: «con respecto a la asignación automática: a casa hermanos solo podemos mandar a mayores de 18 años».
 * A hotel may carry a minimum age (hotels.min_age; none = anyone, as before). The automatic run, «Sugerir reparto» and
 * the coordinators put there only people whose age is known and at least that — never the carer of an infant without a
 * bed («Bebés sin cama»), who would bring the infant along. The administrator placing someone by hand decides.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { bootPlugin } from './fixtures/conference-manager-harness';

const T = (n: string) => `wjp_conference_manager_${n}`;
const ok = (r: any, what = '') => { assert.strictEqual(r.status, 200, `${what} ${JSON.stringify(r.body)}`); return r.body; };

let seq = 0;
/** «Casa Hno» (18+, filled first: priority 1) with one room of 4; «Hotel Sol» with one room of 3. */
async function world() {
    const p = await bootPlugin({ quiet: true });
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: `minage-${++seq}` } })).id as number;
    for (const template of ['first_name', 'gender', 'age', 'family_group']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }), template);
    ok(await p.call('post', '/publish', { body: { conference_id: cid, published: true } }));
    const norte = ok(await p.call('post', '/locations', { body: { conference_id: cid, name: 'Norte', capacity: 50 } })).id as number;
    const casa = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Casa Hno', priority: 1, min_age: 18 } })).id as number;
    const sol = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Hotel Sol' } })).id as number;
    const rCasa = ok(await p.call('post', '/rooms', { body: { hotel_id: casa, room_number: 'Casa', capacity: 4 } })).id as number;
    const rSol = ok(await p.call('post', '/rooms', { body: { hotel_id: sol, room_number: '101', capacity: 3 } })).id as number;
    const person = async (first_name: string, gender: string, age: number | null, family_group = '') =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender, ...(age == null ? {} : { age }), family_group, location_id: norte } }), first_name).id as number;
    const ana = await person('Ana', 'F', 30), beto = await person('Beto', 'M', 40);
    const teo = await person('Teo', 'M', 15), ugo = await person('Ugo', 'M', null);
    const mama = await person('Mamá', 'F', 28, 'Familia M'), bebe = await person('Bebé', 'M', 1, 'Familia M');
    ok(await p.call('put', '/assignment/infants', { body: { conference_id: cid, age: 3 } }), 'infants');
    const roomOf = (id: number) => (p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, id) || {}).room_id ?? null;
    return { p, cid, norte, casa, sol, rCasa, rSol, ana, beto, teo, ugo, mama, bebe, roomOf };
}

const expectOnlyAdults = (w: Awaited<ReturnType<typeof world>>) => {
    assert.deepStrictEqual([w.ana, w.beto].map(w.roomOf), [w.rCasa, w.rCasa], 'the adults fill the prioritized house');
    assert.deepStrictEqual([w.teo, w.ugo, w.mama].map(w.roomOf), [w.rSol, w.rSol, w.rSol], 'a minor, an unknown age and a mother with her baby go elsewhere');
    assert.strictEqual(w.roomOf(w.bebe), w.rSol, 'the baby sleeps with the mother');
};

test('the automatic run puts only adults (known age, no infant in their care) in an 18+ hotel', async () => {
    const w = await world();
    ok(await w.p.call('post', '/assignment/run', { body: { conference_id: w.cid } }), 'run');
    expectOnlyAdults(w);
});

test('«Sugerir reparto» and «Aplicar» keep it too', async () => {
    const w = await world();
    const plan = ok(await w.p.call('post', '/assignment/plan', { body: { conference_id: w.cid } }), 'plan').plan;
    assert.strictEqual(plan.outcome.hard, 0);
    ok(await w.p.call('post', '/assignment/plan/apply', { body: { conference_id: w.cid, token: plan.token } }), 'apply');
    expectOnlyAdults(w);
});

test('without a minimum age everything is as before; the hotel form saves, shows and clears it', async () => {
    const w = await world();
    assert.strictEqual((await w.p.call('put', `/hotels/${w.casa}`, { body: { min_age: 0 } })).status, 400);
    assert.strictEqual((await w.p.call('put', `/hotels/${w.casa}`, { body: { min_age: 'x' } })).status, 400);
    assert.strictEqual(Number(w.p.one(`SELECT min_age FROM ${T('hotels')} WHERE id = ?`, w.casa).min_age), 18);
    ok(await w.p.call('put', `/hotels/${w.casa}`, { body: { min_age: null } }), 'clear');
    assert.strictEqual(w.p.one(`SELECT min_age FROM ${T('hotels')} WHERE id = ?`, w.casa).min_age, null);
    ok(await w.p.call('post', '/assignment/run', { body: { conference_id: w.cid } }), 'run');
    // The house (priority 1, 4 beds) now fills first with anyone.
    assert.strictEqual(([w.ana, w.beto, w.teo, w.ugo, w.mama].map(w.roomOf) as any[]).filter(r => r === w.rCasa).length, 4);
});

test('a coordinator cannot put a minor or a mother with her baby in the location\'s 18+ room; an adult may go', async () => {
    const w = await world();
    ok(await w.p.call('post', `/hotels/${w.casa}/allot`, { body: { location_id: w.norte, room_ids: [w.rCasa] } }), 'allot');
    const code = w.p.one(`SELECT code FROM ${T('locations')} WHERE id = ?`, w.norte).code;
    const token = ok(await w.p.call('post', '/portal/login', { anonymous: true, body: { location_id: w.norte, code } })).token as string;
    const route = w.p.routes.find((x: any) => x.method === 'post' && x.path === '/portal/lodging/assign');
    const portal = async (body: any) => {
        const res: any = { statusCode: 200, _body: undefined, status(c: number) { this.statusCode = c; return this; }, json(x: any) { this._body = JSON.parse(JSON.stringify(x)); return this; }, cookie() { return this; }, clearCookie() { return this; }, setHeader() { return this; } };
        await route.handler({ params: {}, query: {}, body, headers: { 'x-portal-token': token }, cookies: {}, user: null }, res);
        return { status: res.statusCode, body: res._body };
    };
    const minor = await portal({ inscription_id: w.teo, room_id: w.rCasa });
    assert.strictEqual(minor.status, 409);
    assert.match(minor.body.error, /18 años o más/);
    const file = await portal({ moves: [{ inscription_id: w.mama, room_id: w.rCasa }, { inscription_id: w.ugo, room_id: w.rCasa }, { inscription_id: w.ana, room_id: w.rCasa }] });
    assert.strictEqual(file.status, 409);
    assert.deepStrictEqual(file.body.errors.map((e: any) => e.inscription_id).sort(), [w.mama, w.ugo].sort());
    ok(await portal({ inscription_id: w.ana, room_id: w.rCasa }), 'adult');
    assert.strictEqual(w.roomOf(w.ana), w.rCasa);
});
