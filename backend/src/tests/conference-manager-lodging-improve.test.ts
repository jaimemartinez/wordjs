/**
 * conference-manager 2.36.57 — the last step of «Sugerir reparto» (server/lodging-improve.js).
 *
 * On the live conference the plan left beds empty while people waited (20 without a bed for 771 beds and 779 people;
 * an exact solver showed 8 reachable with no rule broken). The last step improves the plan's arrangement with small
 * changes. Pinned here, on small cases the answer is known for:
 *   - a change never makes a room break a hard rule (the caller's `roomHard`), not even to mend another room;
 *   - someone waiting gets a free bed, also when it takes a chain (someone moves to free one of the right kind);
 *   - a family divided for no reason comes back together, and rooms of one location are preferred;
 *   - closed rooms and people who may not move stay where they are;
 *   - the same input gives the same answer (no clock without a budget).
 */
import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { improve } = require(path.resolve(__dirname, '../../../marketplace/plugins/conference-manager/server/lodging-improve.js'));

type Person = { id: number; sex: 'M' | 'F'; fam?: string; loc?: number; kid?: boolean };
// The usual rules: men and women apart unless all of the room is one family; a child needs an adult of their family.
const judge = (people: Person[]) => {
    const by = new Map(people.map(p => [p.id, p]));
    return (_rid: number, ids: number[]) => {
        const list = ids.map(i => by.get(i)!);
        let n = 0;
        const sexes = new Set(list.map(p => p.sex));
        const fams = new Set(list.map(p => p.fam ?? null));
        if (sexes.size > 1 && (fams.size > 1 || fams.has(null))) n++;
        for (const k of list) if (k.kid && !list.some(a => a !== k && !a.kid && a.fam != null && a.fam === k.fam)) { n++; break; }
        return n;
    };
};
const run = (people: Person[], rooms: { id: number; capacity: number; open?: boolean }[], at: Record<number, number | null>, extra: any = {}) => {
    const res = improve({
        rooms: rooms.map(r => ({ open: true, ...r })),
        people: people.map(p => ({ id: p.id, room: at[p.id] ?? null, movable: true, ...(extra.fixed && extra.fixed.includes(p.id) ? { movable: false } : {}) })),
        roomHard: judge(people),
        famOf: (id: number) => people.find(p => p.id === id)!.fam ?? null,
        locOf: (id: number) => people.find(p => p.id === id)!.loc ?? null,
        steps: extra.steps ?? 20000, seed: 7, keepFamilies: !!extra.keepFamilies,
        hotelOf: extra.hotelOf, prefHotelOf: extra.prefHotelOf, orderOf: extra.orderOf,
    });
    return res;
};
const roomsOf = (where: Map<number, number | null>) => {
    const m = new Map<number, number[]>();
    for (const [id, r] of where) if (r != null) { if (!m.has(r)) m.set(r, []); m.get(r)!.push(id); }
    return m;
};

test('lodging-improve: a chain frees the bed someone waiting may take', () => {
    // Room 10 (2 beds): a man and a free bed. Room 20 (1 bed): a man. A woman waits: the man of room 20 moves to
    // room 10's free bed and she takes his.
    const people: Person[] = [{ id: 1, sex: 'M' }, { id: 2, sex: 'M' }, { id: 3, sex: 'F' }];
    const res = run(people, [{ id: 10, capacity: 2 }, { id: 20, capacity: 1 }], { 1: 10, 2: 20 });
    assert.strictEqual(res.before.unplaced, 1);
    assert.strictEqual(res.after.unplaced, 0);
    assert.strictEqual(res.after.hard, 0);
    assert.deepStrictEqual(roomsOf(res.where).get(10)!.sort(), [1, 2]);
    assert.strictEqual(res.where.get(3), 20);
});

test('lodging-improve: nobody takes a bed against the rules', () => {
    // Room 10 (2 beds): a woman and a free bed; room 20 (2 beds): two men; room 30 (2 beds): a couple. A woman and a
    // man wait: she gets the bed, a man stays out — and the couple's mixed room never takes a stranger.
    const people: Person[] = [
        { id: 1, sex: 'F' }, { id: 2, sex: 'M' }, { id: 3, sex: 'M' }, { id: 4, sex: 'F' }, { id: 5, sex: 'M' },
        { id: 6, sex: 'M', fam: 'A' }, { id: 7, sex: 'F', fam: 'A' },
    ];
    const res = run(people, [{ id: 10, capacity: 2 }, { id: 20, capacity: 2 }, { id: 30, capacity: 2 }], { 1: 10, 2: 20, 3: 20, 6: 30, 7: 30 });
    assert.strictEqual(res.after.hard, 0);
    assert.strictEqual(res.after.unplaced, 1);
    const out = [...res.where].filter(([, r]) => r == null).map(([id]) => id);
    assert.ok([2, 3, 5].includes(out[0]), 'a man stays out: no bed he may take');
    assert.deepStrictEqual(roomsOf(res.where).get(res.where.get(1)!)!.sort(), [1, 4], 'the two women together');
    assert.deepStrictEqual(roomsOf(res.where).get(res.where.get(6)!)!.sort(), [6, 7], 'the couple alone in their room');
});

test('lodging-improve: a family divided for no reason comes back together, and rooms of one location are preferred', () => {
    const people: Person[] = [
        { id: 1, sex: 'F', fam: 'A', loc: 1 }, { id: 2, sex: 'F', fam: 'A', loc: 1 },
        { id: 3, sex: 'F', loc: 2 }, { id: 4, sex: 'F', loc: 2 },
    ];
    // Each room mixes locations and family A is in two rooms.
    const res = run(people, [{ id: 10, capacity: 2 }, { id: 20, capacity: 2 }], { 1: 10, 3: 10, 2: 20, 4: 20 });
    assert.strictEqual(res.before.families, 1);
    assert.strictEqual(res.after.families, 0);
    assert.strictEqual(res.after.mixed, 0);
    assert.strictEqual(res.where.get(1), res.where.get(2));
});

test('lodging-improve: a child stays with an adult of their family; closed rooms and fixed people stay', () => {
    const people: Person[] = [
        { id: 1, sex: 'F', fam: 'A' }, { id: 2, sex: 'F', fam: 'A', kid: true },
        { id: 3, sex: 'F' }, { id: 4, sex: 'F' }, { id: 5, sex: 'F' },
    ];
    const res = run(people, [{ id: 10, capacity: 2 }, { id: 20, capacity: 2 }, { id: 30, capacity: 1, open: false }],
        { 1: 10, 2: 10, 3: 20, 5: 30 }, { fixed: [3] });
    assert.strictEqual(res.after.hard, 0);
    assert.strictEqual(res.where.get(2), res.where.get(1), 'the child never leaves her mother for a bed');
    assert.strictEqual(res.where.get(5), 30, 'a closed room keeps whoever is in it');
    assert.strictEqual(res.where.get(3), 20, 'someone who may not move stays');
    assert.strictEqual(res.where.get(4), 20, 'the woman waiting takes the free bed of room 20');
});

test('lodging-improve: never mends one room by breaking another', () => {
    // Room 10 already breaks a rule (a man and a woman of no family; neither may move). Room 20 is fine. No change may
    // move the trouble to room 20, even if room 10 then mends.
    const people: Person[] = [{ id: 1, sex: 'M' }, { id: 2, sex: 'F' }, { id: 3, sex: 'F' }, { id: 4, sex: 'M' }];
    const res = run(people, [{ id: 10, capacity: 2 }, { id: 20, capacity: 2 }], { 1: 10, 2: 10, 3: 20 }, { fixed: [1] });
    const by = roomsOf(res.where);
    const j = judge(people);
    assert.strictEqual(j(20, by.get(20) || []), 0, 'room 20 never breaks a rule');
    assert.ok(res.after.hard <= res.before.hard);
});

test('lodging-improve: with families together, no family is divided for a bed; with «Dividir familias», it may be', () => {
    // Room 10 (2 beds): a couple. Room 20 (2 beds): a woman. A man waits: he gets a bed only if the couple is divided
    // (the husband with him, the wife with the woman).
    const people: Person[] = [{ id: 1, sex: 'M', fam: 'A' }, { id: 2, sex: 'F', fam: 'A' }, { id: 3, sex: 'F' }, { id: 4, sex: 'M' }];
    const at = { 1: 10, 2: 10, 3: 20 };
    const rooms = [{ id: 10, capacity: 2 }, { id: 20, capacity: 2 }];
    const kept = run(people, rooms, at, { keepFamilies: true });
    assert.strictEqual(kept.after.unplaced, 1);
    assert.strictEqual(kept.after.families, 0);
    const divided = run(people, rooms, at);
    assert.strictEqual(divided.after.unplaced, 0);
    assert.strictEqual(divided.after.families, 1);
    assert.strictEqual(divided.after.hard, 0);
});

test('lodging-improve (2.36.58): a location gets its «Hotel preferido» — two rooms trade their people', () => {
    // Hotel A: room 10 (2 beds) holds location 2's women; hotel B: room 20 (2 beds) holds location 1's, who prefer A.
    const people: Person[] = [{ id: 1, sex: 'F', loc: 1 }, { id: 2, sex: 'F', loc: 1 }, { id: 3, sex: 'F', loc: 2 }, { id: 4, sex: 'F', loc: 2 }, { id: 5, sex: 'M', loc: 2 }];
    const hotel: Record<number, string> = { 10: 'A', 20: 'B' };
    const res = run(people, [{ id: 10, capacity: 2 }, { id: 20, capacity: 2 }], { 1: 20, 2: 20, 3: 10, 4: 10 }, {
        hotelOf: (rid: number) => hotel[rid], prefHotelOf: (id: number) => (id <= 2 ? 'A' : null), orderOf: () => 0,
    });
    assert.strictEqual(res.before.away, 2);
    assert.strictEqual(res.after.away, 0);
    assert.deepStrictEqual(roomsOf(res.where).get(10)!.sort(), [1, 2]);
    assert.strictEqual(res.after.hard, 0);
});

test('lodging-improve (2.36.58): with beds short, the first locations in the order get the beds', () => {
    // One free bed; a woman of the first location and one of the last wait: the first one takes it.
    const people: Person[] = [{ id: 1, sex: 'F', loc: 1 }, { id: 2, sex: 'F', loc: 1 }, { id: 3, sex: 'F', loc: 9 }];
    const res = run(people, [{ id: 10, capacity: 2 }], { 1: 10 }, { orderOf: (id: number) => (id === 3 ? 5 : 0) });
    assert.strictEqual(res.after.unplaced, 1);
    assert.strictEqual(res.where.get(2), 10);
    assert.strictEqual(res.where.get(3), null);
    // … even when the last one had the bed first.
    const again = run(people, [{ id: 10, capacity: 2 }], { 1: 10, 3: 10 }, { orderOf: (id: number) => (id === 3 ? 5 : 0) });
    assert.strictEqual(again.where.get(2), 10);
    assert.strictEqual(again.where.get(3), null);
});

test('lodging-improve (2.36.59): a child the room gives no companion leaves the bed — a rule outweighs a bed', () => {
    // Two siblings with no adult in their family, in a room of their own: «Requiere acompañante» is broken there and
    // no bed elsewhere keeps it. The step takes them out rather than keep the rule broken.
    const people: Person[] = [{ id: 1, sex: 'F', fam: 'K', kid: true }, { id: 2, sex: 'M', fam: 'K', kid: true }, { id: 3, sex: 'F' }, { id: 4, sex: 'F' }];
    const res = run(people, [{ id: 10, capacity: 3 }, { id: 20, capacity: 2 }], { 1: 10, 2: 10, 3: 20, 4: 20 });
    assert.strictEqual(res.before.hard, 1);
    assert.strictEqual(res.after.hard, 0);
    assert.strictEqual(res.where.get(1), null, 'the children without a companion wait');
    assert.strictEqual(res.where.get(2), null);
    assert.strictEqual(res.where.get(3), 20);
    assert.strictEqual(res.where.get(4), 20);
});

test('lodging-improve: the same input gives the same answer', () => {
    const people: Person[] = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, sex: i % 3 ? 'F' : 'M', fam: i % 5 === 0 ? `F${i % 7}` : undefined, loc: i % 4 }) as Person);
    const rooms = Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, capacity: 2 + (i % 3) }));
    const a = run(people, rooms, {}), b = run(people, rooms, {});
    assert.deepStrictEqual([...a.where], [...b.where]);
    assert.deepStrictEqual(a.after, b.after);
    assert.strictEqual(a.after.hard, 0);
});
