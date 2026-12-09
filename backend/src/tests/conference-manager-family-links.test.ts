/**
 * conference-manager 2.36.57 — a child goes with their family, else with their location.
 *
 * The site owner: «está dividiendo familias y a niños menores los manda para otros hoteles con personas de otras
 * localidades, ni siquiera con gente de su misma localidad». «Grupo familiar» is free text: a child's often names
 * the mother («hace parte del grupo familiar de …») while hers says something else, or the two differ by accents or
 * case. Pinned:
 *   - server/family-links.js joins a location's people by the same text (accents, case, spacing and a «familia /
 *     grupo familiar de» lead-in ignored) or by a text naming someone's whole name — never across locations, never
 *     by a blank or meaningless text;
 *   - a «Requiere acompañante» child gets an adult of their family when the family has one, else an adult of their
 *     location when it has one, else any adult (as before).
 */
import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { bootPlugin, type Plugin } from './fixtures/conference-manager-harness';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { linkFamilies, coreText } = require(path.resolve(__dirname, '../../../marketplace/plugins/conference-manager/server/family-links.js'));

const T = (n: string) => `wjp_conference_manager_${n}`;
const ok = (r: any, what = '') => { assert.strictEqual(r.status, 200, `${what} ${JSON.stringify(r.body)}`); return r.body; };

const famOf = (links: Map<number, any>, id: number) => (links.get(id) || { key: null }).key;

test('family-links: the same text once accents, case, spacing and a lead-in are ignored', () => {
    const links = linkFamilies([
        { id: 1, first_name: 'Ana', last_name: 'Prieto', family_group: 'Familia Pérez  Gómez', location_id: 1 },
        { id: 2, first_name: 'Luis', last_name: 'Pérez', family_group: 'perez gomez', location_id: 1 },
        { id: 3, first_name: 'Eva', last_name: 'Pérez', family_group: 'GRUPO FAMILIAR DE PÉREZ GÓMEZ', location_id: 1 },
        { id: 4, first_name: 'Otro', last_name: 'Ruiz', family_group: 'Ruiz', location_id: 1 },
    ]);
    assert.strictEqual(famOf(links, 1), 'fam-1');
    assert.strictEqual(famOf(links, 2), 'fam-1');
    assert.strictEqual(famOf(links, 3), 'fam-1');
    assert.strictEqual(links.get(4), undefined, 'a family of one is no family');
    assert.strictEqual(coreText('Hace parte del grupo familiar de Dayana'), 'dayana');
});

test('family-links: a text naming someone by their whole name joins them; two common words in any order do not', () => {
    const links = linkFamilies([
        { id: 10, first_name: 'Dayana Paola', last_name: 'Prieto Palacios', family_group: 'Prieto', location_id: 2 },
        { id: 11, first_name: 'Sara', last_name: 'Prieto', family_group: 'HACE PARTE DEL GRUPO FAMILIAR DE DAYANA PAOLA PRIETO PALACIOS', location_id: 2 },
        { id: 12, first_name: 'Maria', last_name: 'Jose', family_group: 'x1', location_id: 2 },
        { id: 13, first_name: 'Juan', last_name: 'Ruiz', family_group: 'Jose Maria', location_id: 2 },
    ]);
    assert.strictEqual(famOf(links, 11), famOf(links, 10));
    assert.ok(famOf(links, 10));
    assert.strictEqual(links.get(12), undefined);
    assert.strictEqual(links.get(13), undefined, '«Jose Maria» is not «Maria Jose»');
});

test('family-links: never across locations, never by a blank or meaningless text', () => {
    const links = linkFamilies([
        { id: 20, first_name: 'A', last_name: 'Uno', family_group: 'Pérez', location_id: 1 },
        { id: 21, first_name: 'B', last_name: 'Dos', family_group: 'Pérez', location_id: 2 },
        { id: 22, first_name: 'C', last_name: 'Tres', family_group: 'Ninguno', location_id: 1 },
        { id: 23, first_name: 'D', last_name: 'Cuatro', family_group: 'ninguno', location_id: 1 },
        { id: 24, first_name: 'E', last_name: 'Cinco', family_group: '', location_id: 1 },
        { id: 25, first_name: 'F', last_name: 'Seis', family_group: '  ', location_id: 1 },
    ]);
    assert.strictEqual(links.size, 0, JSON.stringify([...links.keys()]));
});

// ── the engine ──────────────────────────────────────────────────────────────────────────────────────────────────
let seq = 0;
async function world(rooms: [string, number][]) {
    const p: Plugin = await bootPlugin();
    const cid = ok(await p.call('post', '/create', { body: { name: 'Congreso', slug: `fam-${++seq}` } })).id as number;
    for (const template of ['first_name', 'gender', 'family_group']) ok(await p.call('post', '/fields', { body: { conference_id: cid, template } }));
    ok(await p.call('post', '/publish', { body: { conference_id: cid, published: true } }));
    const [M] = (p.one(`SELECT options FROM ${T('fields')} WHERE conference_id = ? AND name = 'gender'`, cid).options as string).split(',').map(s => s.trim());
    const hotel = ok(await p.call('post', '/hotels', { body: { conference_id: cid, name: 'Dorado' } })).id as number;
    for (const [n, c] of rooms) ok(await p.call('post', '/rooms', { body: { hotel_id: hotel, room_number: n, capacity: c } }));
    const loc = async (name: string) => ok(await p.call('post', '/locations', { body: { conference_id: cid, name, capacity: 50 } })).id as number;
    const person = async (first_name: string, location_id: number, family_group = '') =>
        ok(await p.call('post', '/inscriptions', { body: { conference_id: cid, first_name, gender: M, family_group, location_id } }), first_name).id as number;
    ok(await p.call('post', '/assignment/rules', { body: { conference_id: cid, enabled: 1, name: 'Niño con adulto', type: 'require_companion', hard: 1, priority: 5,
        params: { subject: [{ field: 'first_name', op: 'contains', value: 'Kid' }], needs: [{ field: 'first_name', op: 'contains', value: 'Adult' }], min: 1 } } }));
    const roomOf = (id: number) => (p.one(`SELECT room_id FROM ${T('inscriptions')} WHERE id = ?`, id) || {}).room_id ?? null;
    const run = async () => ok(await p.call('post', '/assignment/run', { body: { conference_id: cid } }), 'run');
    const planApply = async () => {
        const plan = ok(await p.call('post', '/assignment/plan', { body: { conference_id: cid, replan: true } }), 'plan').plan;
        ok(await p.call('post', '/assignment/plan/apply', { body: { conference_id: cid, token: plan.token, replan: true } }), 'apply');
        return plan;
    };
    const reset = () => p.exec(`UPDATE ${T('inscriptions')} SET room_id = NULL`);
    return { p, cid, loc, person, roomOf, run, planApply, reset };
}

test('a child goes with an adult of their own location — by the run and by «Sugerir reparto»', async () => {
    const w = await world([['A2', 2], ['B2', 2]]);
    const norte = await w.loc('Norte'), sur = await w.loc('Sur');
    // The children first and the adults the other way round: by order alone each child meets the other's adult.
    const kidN = await w.person('KidN', norte), kidS = await w.person('KidS', sur);
    const adultS = await w.person('AdultS', sur), adultN = await w.person('AdultN', norte);
    for (const how of ['run', 'plan']) {
        w.reset();
        if (how === 'run') await w.run(); else await w.planApply();
        assert.strictEqual(w.roomOf(kidN), w.roomOf(adultN), `${how}: KidN with AdultN`);
        assert.strictEqual(w.roomOf(kidS), w.roomOf(adultS), `${how}: KidS with AdultS`);
    }
});

test('a child goes with the adult of their family, linked by a text naming her', async () => {
    const w = await world([['A2', 2], ['B2', 2]]);
    const norte = await w.loc('Norte');
    const kid = await w.person('KidSara', norte, 'Hace parte del grupo familiar de AdultDayana Prieto Palacios');
    const other = await w.person('AdultOtro', norte, 'Ruiz');
    const mother = await w.person('AdultDayana Prieto Palacios', norte, 'Prieto');
    for (const how of ['run', 'plan']) {
        w.reset();
        if (how === 'run') await w.run(); else await w.planApply();
        assert.strictEqual(w.roomOf(kid), w.roomOf(mother), `${how}: the child with her mother`);
        assert.notStrictEqual(w.roomOf(other), null, `${how}: the other adult has a bed`);
    }
});

test('a location with no adult: the child still gets any adult (no child left without one)', async () => {
    const w = await world([['A2', 2]]);
    const norte = await w.loc('Norte'), sur = await w.loc('Sur');
    const kid = await w.person('KidN', norte);
    const adult = await w.person('AdultS', sur);
    await w.run();
    assert.strictEqual(w.roomOf(kid), w.roomOf(adult));
    assert.notStrictEqual(w.roomOf(kid), null);
});
