'use strict';
/**
 * The last step of «Sugerir reparto» (2.36.57): a local search over the plan's final arrangement.
 *
 * The plan places people group by group and never goes back; with beds short it left beds empty while people waited
 * (seen on the live conference: 20 without a bed for 771 beds and 779 people, where an exact solver showed 8 is
 * reachable with no rule broken). This takes the arrangement and improves it with small changes — move a person, swap
 * two, trade two rooms' people, move a family (or its men or its women), take a bed for someone waiting by moving its
 * occupant out, or a chain
 * (someone moves into a free bed and someone waiting takes theirs) — keeping a change only when:
 *   - no room it touches breaks more hard rules (`roomHard`, the plugin's own judgement of a room);
 *   - the arrangement is better, in the plan's order (see the weights below): fewer people without a bed; fewer
 *     rooms with one person beside two or more of another location; rooms kept to one location; who waits, by the
 *     locations' order; fewer people outside their location's «Hotel preferido»; each location in fewer hotels;
 *     fewer families divided. A worse step is sometimes taken (simulated annealing) to get out of a dead end: first
 *     hot, then cold from the best seen.
 * The same steps from the same seed give the same answer; with `budgetMs`, the number of steps is fitted to the time
 * after the first 20 000 (the plan keeps what it showed for «Aplicar», so it need not be found again).
 *
 * improve({ rooms, people, roomHard, famOf, locOf, hotelOf, prefHotelOf, orderOf, steps, seed, budgetMs, keepFamilies }):
 *   rooms:  [{ id, capacity, open }] — `open`: people may come in or go out (a closed room keeps whoever is in it);
 *   people: [{ id, room, movable }] — `room` null = without a bed (a room must be in `rooms`);
 *   roomHard(roomId, ids) → the hard rules broken in that room with those people in it (any number ≥ 0);
 *   famOf(id) → the person's family key or null; locOf(id) → their location or null;
 *   hotelOf(roomId) → the room's hotel; prefHotelOf(id) → the hotel the person's location prefers, or null;
 *   orderOf(id) → the place of the person's location in the order (0 = first), or null (after all of them);
 *   keepFamilies: never more families divided than at the start (a family with someone waiting counts as divided).
 * Returns { where: Map(id → room|null), before, after } (`before`/`after`: { unplaced, hard, families, mixed, away,
 * spread, cost } — `cost` weighs them all, as the search does; null
 * when nobody may move).
 */

function rng(seed) {
    let s = (seed >>> 0) || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

// What matters when beds are short, in the plan's order (planOnSnapshot's score and its rules): a bed; no room where one
// person of a location sleeps beside two or more of another (`strayOf`, 2.36.49); a room's beds kept to one location —
// a bed of a location's room is that location's before the order (2.36.48), so nobody takes it for an earlier one;
// who waits, by the locations' order (the first ones get beds first — W_ORDER per place, fitted to the number of
// locations); the location's «Hotel preferido»; each location in the fewest hotels; families together.
const W_UNPLACED = 100000000, W_STRAY = 1000000, W_MIXED = 100000, W_AWAY = 30, W_SPREAD = 20, W_FAMILY = 10;

function improve({ rooms, people, roomHard, famOf, locOf, hotelOf = () => null, prefHotelOf = () => null, orderOf = () => null,
    steps = 200000, seed = 7, budgetMs = 0, now = Date.now, keepFamilies = false }) {
    const hardCache = new Map();
    const rand = rng(seed);
    // Dense numbering: people 0..P-1, rooms 0..R-1 (R = "no bed"); arrays instead of maps in the loop.
    const P = people.length, R = rooms.length, NONE = R;
    const roomIx = new Map(rooms.map((r, k) => [r.id, k]));
    const where = new Int32Array(P);
    const cap = new Int32Array(R + 1);
    rooms.forEach((r, k) => { cap[k] = Math.max(0, Number(r.capacity) || 0); });
    const occ = rooms.map(() => []);
    people.forEach((p, i) => {
        const k = p.room == null ? NONE : roomIx.has(p.room) ? roomIx.get(p.room) : -1;
        if (k === -1) throw new Error(`improve: room ${p.room} of ${p.id} is not in the list`);
        where[i] = k;
        if (k !== NONE) occ[k].push(i);
    });
    const result = () => new Map(people.map((p, i) => [p.id, where[i] === NONE ? null : rooms[where[i]].id]));
    const movable = []; const isMovable = new Uint8Array(P);
    people.forEach((p, i) => { if (p.movable) { movable.push(i); isMovable[i] = 1; } });
    const open = []; rooms.forEach((r, k) => { if (r.open) open.push(k); });
    if (!movable.length || !open.length) return { where: result(), before: null, after: null };
    const famKeys = new Map(), fam = new Int32Array(P).fill(-1), members = [];
    people.forEach((p, i) => {
        const f = famOf(p.id);
        if (f == null) return;
        if (!famKeys.has(f)) { famKeys.set(f, members.length); members.push([]); }
        fam[i] = famKeys.get(f); members[fam[i]].push(i);
    });
    const locKeys = new Map(), loc = new Int32Array(P);
    people.forEach((p, i) => { const l = locOf(p.id); const k = l == null ? 'null' : String(l); if (!locKeys.has(k)) locKeys.set(k, locKeys.size); loc[i] = locKeys.get(k); });
    const pid = people.map((p) => p.id);
    // Hotels: each room's, each person's preferred one (-1 none); who waits costs more the earlier their location.
    const hotelKeys = new Map(), hotel = new Int32Array(R + 1).fill(-1);
    rooms.forEach((r, k) => { const h = hotelOf(r.id); if (h == null) return; const key = String(h); if (!hotelKeys.has(key)) hotelKeys.set(key, hotelKeys.size); hotel[k] = hotelKeys.get(key); });
    const pref = new Int32Array(P).fill(-1), waitCost = new Float64Array(P), hasLoc = new Uint8Array(P);
    const ranks = people.map((p) => orderOf(p.id)), G = 1 + Math.max(0, ...ranks.filter((x) => x != null));
    const W_ORDER = Math.max(W_AWAY + 1, Math.floor((W_MIXED - 1) / (G + 1)));
    people.forEach((p, i) => {
        const h = prefHotelOf(p.id);
        if (h != null && hotelKeys.has(String(h))) pref[i] = hotelKeys.get(String(h));
        waitCost[i] = W_UNPLACED + W_ORDER * (G - (ranks[i] == null ? G : ranks[i]));
        hasLoc[i] = locOf(p.id) == null ? 0 : 1;
    });
    const H = Math.max(1, hotelKeys.size), L = locKeys.size;
    const locHotel = new Int32Array(L * H), locHotels = new Int32Array(L);
    // `extra`: the people's part of the cost (waiting, away from the preferred hotel, a location's hotel more), kept
    // up to date as people move — and undone with them.
    let extra = 0, away = 0, spread = 0;
    const enter = (i, k, sign) => {
        if (k === NONE) { extra += sign * waitCost[i]; return; }
        const h = hotel[k];
        if (h < 0) return;
        if (pref[i] >= 0 && pref[i] !== h) { extra += sign * W_AWAY; away += sign; }
        if (!hasLoc[i]) return;
        const c = loc[i] * H + h, was = locHotels[loc[i]];
        locHotel[c] += sign;
        if (sign > 0 && locHotel[c] === 1) locHotels[loc[i]]++;
        if (sign < 0 && locHotel[c] === 0) locHotels[loc[i]]--;
        const d = Math.max(0, locHotels[loc[i]] - 1) - Math.max(0, was - 1);
        extra += W_SPREAD * d; spread += d;
    };
    for (let i = 0; i < P; i++) if (isMovable[i] || where[i] !== NONE) enter(i, where[i], 1);

    // A room's people as a number (two 26-bit XOR hashes, Zobrist), kept up to date as people come and go: the key of
    // the cache of its hard rules.
    const zr = rng(0x5bd1e995);
    const z26 = () => Math.floor(zr() * 67108864);
    const zA = new Float64Array(P), zB = new Float64Array(P);
    for (let i = 0; i < P; i++) { zA[i] = z26(); zB[i] = z26(); }
    const roomA = new Float64Array(R), roomB = new Float64Array(R);
    for (let k = 0; k < R; k++) { let a = z26(), b = z26(); for (const i of occ[k]) { a ^= zA[i]; b ^= zB[i]; } roomA[k] = a; roomB[k] = b; }
    const hardOf = (k) => {
        const ids = occ[k];
        if (!ids.length) return 0;
        const key = roomA[k] * 67108864 + roomB[k];
        let v = hardCache.get(key);
        if (v === undefined) { v = roomHard(rooms[k].id, ids.map((i) => pid[i])); hardCache.set(key, v); if (hardCache.size > 300000) hardCache.clear(); }
        return v;
    };
    const seen = [];
    const mixedOf = (k) => {
        const ids = occ[k];
        if (ids.length < 2) return 0;
        seen.length = 0;
        for (const i of ids) if (!seen.includes(loc[i])) seen.push(loc[i]);
        return seen.length - 1;
    };
    // One person of a location beside two or more of one other (people of no location count as none).
    const strayOf = (k) => {
        const ids = occ[k];
        if (ids.length < 3) return 0;
        let a = -1, b = -1, na = 0, nb = 0;
        for (const i of ids) {
            if (!hasLoc[i]) continue;
            const l = loc[i];
            if (a === -1 || l === a) { a = l; na++; } else if (b === -1 || l === b) { b = l; nb++; } else return 0;
        }
        return b !== -1 && Math.min(na, nb) === 1 && Math.max(na, nb) >= 2 ? 1 : 0;
    };
    const famCost = (f) => {
        const ms = members[f]; let r0 = -1, many = false, out = 0;
        for (const m of ms) { const r = where[m]; if (r === NONE) out++; else if (r0 === -1) r0 = r; else if (r !== r0) many = true; }
        if (r0 === -1) return 0;
        let rs = 1;
        if (many) { seen.length = 0; for (const m of ms) { const r = where[m]; if (r !== NONE && !seen.includes(r)) seen.push(r); } rs = seen.length; }
        return rs - 1 + (out ? 1 : 0);
    };
    // Who waits, as a list with positions (add / remove in O(1)).
    const waitList = [], waitPos = new Int32Array(P).fill(-1);
    const waitAdd = (i) => { if (!isMovable[i] || waitPos[i] !== -1) return; waitPos[i] = waitList.length; waitList.push(i); };
    const waitDel = (i) => { const k = waitPos[i]; if (k === -1) return; const last = waitList.pop(); if (last !== i) { waitList[k] = last; waitPos[last] = k; } waitPos[i] = -1; };
    let unplaced = 0;
    for (const i of movable) if (where[i] === NONE) { unplaced++; waitAdd(i); }
    const roomHardNow = new Int32Array(R), roomMixNow = new Int32Array(R), roomStrayNow = new Int32Array(R), famNow = new Int32Array(members.length);
    let hardSum = 0, mixSum = 0, famSum = 0, straySum = 0;
    const recount = () => {
        hardSum = 0; mixSum = 0; famSum = 0; straySum = 0;
        for (let k = 0; k < R; k++) { roomHardNow[k] = hardOf(k); roomMixNow[k] = mixedOf(k); roomStrayNow[k] = strayOf(k); hardSum += roomHardNow[k]; mixSum += roomMixNow[k]; straySum += roomStrayNow[k]; }
        for (let f = 0; f < members.length; f++) { famNow[f] = famCost(f); famSum += famNow[f]; }
    };
    recount();
    const totals = () => ({ unplaced, hard: hardSum, families: famSum, mixed: mixSum, away, spread, cost: extra + W_STRAY * straySum + W_FAMILY * famSum + W_MIXED * mixSum, stray: straySum });
    const before = totals();
    // Families together: never more of them divided than at the start.
    const famCap = keepFamilies ? famSum : Infinity;

    const setRoom = (i, to) => {
        const from = where[i];
        if (from === to) return;
        enter(i, from, -1); enter(i, to, 1);
        if (from !== NONE) { const a = occ[from]; a.splice(a.indexOf(i), 1); roomA[from] ^= zA[i]; roomB[from] ^= zB[i]; } else { unplaced--; waitDel(i); }
        if (to !== NONE) { occ[to].push(i); roomA[to] ^= zA[i]; roomB[to] ^= zB[i]; } else { unplaced++; waitAdd(i); }
        where[i] = to;
    };
    const touchedRooms = [], touchedFams = [], undoId = [], undoTo = [], newHard = [], newMix = [], newStray = [], newFam = [];
    const rollback = () => { for (let k = undoId.length - 1; k >= 0; k--) setRoom(undoId[k], undoTo[k]); };
    // Apply the moves (people `mv`, rooms `mt`, `n` of them); measure; keep or undo.
    const mv = [], mt = [];
    const tryMoves = (n, T) => {
        undoId.length = 0; undoTo.length = 0; touchedRooms.length = 0; touchedFams.length = 0;
        const x0 = extra;
        for (let k = 0; k < n; k++) {
            const i = mv[k], to = mt[k], from = where[i];
            if (from === to) continue;
            undoId.push(i); undoTo.push(from);
            if (from !== NONE && !touchedRooms.includes(from)) touchedRooms.push(from);
            if (to !== NONE && !touchedRooms.includes(to)) touchedRooms.push(to);
            if (fam[i] !== -1 && !touchedFams.includes(fam[i])) touchedFams.push(fam[i]);
            setRoom(i, to);
        }
        if (!undoId.length) return false;
        for (const r of touchedRooms) if (occ[r].length > cap[r]) { rollback(); return false; }
        let dHard = 0, dMix = 0, dFam = 0, dStray = 0;
        newHard.length = 0; newMix.length = 0; newStray.length = 0; newFam.length = 0;
        // No room may break a hard rule more — not even to mend another one (the audit does not weigh every room alike).
        for (const r of touchedRooms) { const h = hardOf(r); if (h > roomHardNow[r]) { rollback(); return false; } newHard.push(h); dHard += h - roomHardNow[r]; }
        for (const r of touchedRooms) { const m = mixedOf(r), st = strayOf(r); newMix.push(m); newStray.push(st); dMix += m - roomMixNow[r]; dStray += st - roomStrayNow[r]; }
        for (const f of touchedFams) { const c = famCost(f); newFam.push(c); dFam += c - famNow[f]; }
        if (famSum + dFam > famCap) { rollback(); return false; }
        const delta = (extra - x0) + W_STRAY * dStray + W_FAMILY * dFam + W_MIXED * dMix;
        if (dHard < 0 || delta <= 0 || rand() < Math.exp(-delta / T)) {
            for (let k = 0; k < touchedRooms.length; k++) { roomHardNow[touchedRooms[k]] = newHard[k]; roomMixNow[touchedRooms[k]] = newMix[k]; roomStrayNow[touchedRooms[k]] = newStray[k]; }
            for (let k = 0; k < touchedFams.length; k++) famNow[touchedFams[k]] = newFam[k];
            hardSum += dHard; mixSum += dMix; famSum += dFam; straySum += dStray;
            return true;
        }
        rollback();
        return false;
    };

    const pick = (a) => a[Math.floor(rand() * a.length)];
    const movableIn = (r) => { const o = occ[r]; let n = 0; for (const x of o) if (isMovable[x]) n++; if (!n) return -1; let k = Math.floor(rand() * n); for (const x of o) if (isMovable[x] && k-- === 0) return x; return -1; };
    // Two phases: hot (beds first — dividing a family is cheap next to a bed), then cold from the best seen (families
    // and locations back together; a bed outweighs everything else, so the cold phase never trades one away).
    const HOT = 0.5, T0 = 20, T1 = 0.05, C0 = 1, C1 = 0.01;
    const cost = () => extra + W_STRAY * straySum + W_FAMILY * famSum + W_MIXED * mixSum;
    const better = () => hardSum !== bestKey[0] ? hardSum < bestKey[0] : unplaced !== bestKey[1] ? unplaced < bestKey[1] : cost() < bestKey[2];
    const bestKey = [hardSum, unplaced, cost()];
    let best = where.slice();
    let hotSteps, kHot, kCold;
    const schedule = () => {
        hotSteps = Math.floor(steps * HOT);
        kHot = Math.log(T1 / T0) / Math.max(1, hotSteps); kCold = Math.log(C1 / C0) / Math.max(1, steps - hotSteps);
    };
    schedule();
    // With a time budget: after the first steps, as many steps as fit (never more than asked) — one long search does
    // better than several short ones.
    const CAL = 20000, t0 = budgetMs > 0 ? now() : 0;
    for (let it = 0; it < steps; it++) {
        if (budgetMs > 0 && it === CAL && steps > CAL) { const ms = Math.max(1, now() - t0); steps = Math.max(CAL + 1, Math.min(steps, Math.floor(CAL * budgetMs / ms))); schedule(); }
        if (it === hotSteps) { for (let i = 0; i < P; i++) if (where[i] !== best[i]) setRoom(i, best[i]); recount(); }
        const T = it < hotSteps ? T0 * Math.exp(kHot * it) : C0 * Math.exp(kCold * (it - hotSteps));
        const r = rand();
        let n = 0;
        if (r < 0.25) {
            // Someone waiting (or anyone) into a room; if it is full, one of its people leaves (to the mover's old place
            // or out).
            const w = unplaced > 0 && waitList.length && rand() < 0.7 ? pick(waitList) : pick(movable);
            const to = pick(open);
            mv[n] = w; mt[n++] = to;
            if (occ[to].length >= cap[to]) {
                const out = movableIn(to);
                if (out === -1) continue;
                mv[n] = out; mt[n++] = rand() < 0.5 ? where[w] : NONE;
            }
        } else if (r < 0.4) {
            // A chain for a bed nobody waiting may take: someone moves into a room with a free bed, and someone waiting
            // takes theirs.
            if (!waitList.length) continue;
            const to = pick(open);
            if (occ[to].length >= cap[to]) continue;
            const a = pick(movable), from = where[a];
            if (from === NONE || from === to) continue;
            mv[n] = a; mt[n++] = to;
            mv[n] = pick(waitList); mt[n++] = from;
        } else if (r < 0.5) {
            // Two rooms trade everyone in them (a location's room for another's in the hotel it prefers).
            const a = pick(open), b = pick(open);
            if (a === b || occ[a].length > cap[b] || occ[b].length > cap[a]) continue;
            let all = true;
            for (const x of occ[a]) if (!isMovable[x]) { all = false; break; }
            for (const x of occ[b]) if (!isMovable[x]) { all = false; break; }
            if (!all || n + occ[a].length + occ[b].length === 0) continue;
            for (const x of occ[a]) { mv[n] = x; mt[n++] = b; }
            for (const x of occ[b]) { mv[n] = x; mt[n++] = a; }
        } else if (r < 0.65) {
            const a = pick(movable), b = pick(movable);
            if (where[a] === where[b]) continue;
            mv[n] = a; mt[n++] = where[b];
            mv[n] = b; mt[n++] = where[a];
        } else if (r < 0.85) {
            // A family (all of its movable people in one room, or of one sex: those with the same room now).
            const a = pick(movable), f = fam[a];
            if (f === -1) continue;
            // Now and then out of their beds altogether: kept only when that mends a hard rule (a child the room gives no
            // companion — a rule broken weighs more than a bed).
            const from = where[a], to = rand() < 0.03 ? NONE : pick(open);
            for (const m of members[f]) if (isMovable[m] && (rand() < 0.5 || where[m] === from)) { mv[n] = m; mt[n++] = to; }
        } else {
            mv[n] = pick(movable); mt[n++] = rand() < 0.03 ? NONE : pick(open);
        }
        if (tryMoves(n, T) && better()) { bestKey[0] = hardSum; bestKey[1] = unplaced; bestKey[2] = cost(); best = where.slice(); }
    }
    // The best arrangement seen.
    for (let i = 0; i < P; i++) if (where[i] !== best[i]) setRoom(i, best[i]);
    recount();
    return { where: result(), before, after: totals() };
}

module.exports = { improve };
