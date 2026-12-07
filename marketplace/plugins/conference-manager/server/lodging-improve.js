'use strict';
/**
 * The last step of «Sugerir reparto» (2.36.57): a local search over the plan's final arrangement.
 *
 * The plan places people group by group and never goes back; with beds short it left beds empty while people waited
 * (seen on the live conference: 20 without a bed for 771 beds and 779 people, where an exact solver showed 8 is
 * reachable with no rule broken). This takes the arrangement and improves it with small changes — move a person, swap
 * two, move a family (or its men or its women), take a bed for someone waiting by moving its occupant out, or a chain
 * (someone moves into a free bed and someone waiting takes theirs) — keeping a change only when:
 *   - no room it touches breaks more hard rules (`roomHard`, the plugin's own judgement of a room);
 *   - the arrangement is better: fewer people without a bed, then fewer families divided, then fewer rooms mixing
 *     locations (a worse step is sometimes taken, simulated annealing, to get out of a dead end: first hot, then cold
 *     from the best seen).
 * The same steps from the same seed give the same answer; with `budgetMs`, the number of steps is fitted to the time
 * after the first 20 000 (the plan keeps what it showed for «Aplicar», so it need not be found again).
 *
 * improve({ rooms, people, roomHard, famOf, locOf, steps, seed, budgetMs, keepFamilies }):
 *   rooms:  [{ id, capacity, open }] — `open`: people may come in or go out (a closed room keeps whoever is in it);
 *   people: [{ id, room, movable }] — `room` null = without a bed (a room must be in `rooms`);
 *   roomHard(roomId, ids) → the hard rules broken in that room with those people in it (any number ≥ 0);
 *   famOf(id) → the person's family key or null; locOf(id) → their location or null;
 *   keepFamilies: never more families divided than at the start (a family with someone waiting counts as divided).
 * Returns { where: Map(id → room|null), before, after } (`before`/`after`: { unplaced, hard, families, mixed }; null
 * when nobody may move).
 */

function rng(seed) {
    let s = (seed >>> 0) || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

const W_UNPLACED = 1000, W_FAMILY = 10, W_MIXED = 1;

function improve({ rooms, people, roomHard, famOf, locOf, steps = 200000, seed = 7, budgetMs = 0, now = Date.now, keepFamilies = false }) {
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
    const roomHardNow = new Int32Array(R), roomMixNow = new Int32Array(R), famNow = new Int32Array(members.length);
    let hardSum = 0, mixSum = 0, famSum = 0;
    const recount = () => {
        hardSum = 0; mixSum = 0; famSum = 0;
        for (let k = 0; k < R; k++) { roomHardNow[k] = hardOf(k); roomMixNow[k] = mixedOf(k); hardSum += roomHardNow[k]; mixSum += roomMixNow[k]; }
        for (let f = 0; f < members.length; f++) { famNow[f] = famCost(f); famSum += famNow[f]; }
    };
    recount();
    const totals = () => ({ unplaced, hard: hardSum, families: famSum, mixed: mixSum });
    const before = totals();
    // Families together: never more of them divided than at the start.
    const famCap = keepFamilies ? famSum : Infinity;

    const setRoom = (i, to) => {
        const from = where[i];
        if (from === to) return;
        if (from !== NONE) { const a = occ[from]; a.splice(a.indexOf(i), 1); roomA[from] ^= zA[i]; roomB[from] ^= zB[i]; } else { unplaced--; waitDel(i); }
        if (to !== NONE) { occ[to].push(i); roomA[to] ^= zA[i]; roomB[to] ^= zB[i]; } else { unplaced++; waitAdd(i); }
        where[i] = to;
    };
    const touchedRooms = [], touchedFams = [], undoId = [], undoTo = [], newHard = [], newMix = [], newFam = [];
    const rollback = () => { for (let k = undoId.length - 1; k >= 0; k--) setRoom(undoId[k], undoTo[k]); };
    // Apply the moves (people `mv`, rooms `mt`, `n` of them); measure; keep or undo.
    const mv = [], mt = [];
    const tryMoves = (n, T) => {
        undoId.length = 0; undoTo.length = 0; touchedRooms.length = 0; touchedFams.length = 0;
        const un0 = unplaced;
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
        let dHard = 0, dMix = 0, dFam = 0;
        newHard.length = 0; newMix.length = 0; newFam.length = 0;
        // No room may break a hard rule more — not even to mend another one (the audit does not weigh every room alike).
        for (const r of touchedRooms) { const h = hardOf(r); if (h > roomHardNow[r]) { rollback(); return false; } newHard.push(h); dHard += h - roomHardNow[r]; }
        for (const r of touchedRooms) { const m = mixedOf(r); newMix.push(m); dMix += m - roomMixNow[r]; }
        for (const f of touchedFams) { const c = famCost(f); newFam.push(c); dFam += c - famNow[f]; }
        if (famSum + dFam > famCap) { rollback(); return false; }
        const delta = W_UNPLACED * (unplaced - un0) + W_FAMILY * dFam + W_MIXED * dMix;
        if (dHard < 0 || delta <= 0 || rand() < Math.exp(-delta / T)) {
            for (let k = 0; k < touchedRooms.length; k++) { roomHardNow[touchedRooms[k]] = newHard[k]; roomMixNow[touchedRooms[k]] = newMix[k]; }
            for (let k = 0; k < touchedFams.length; k++) famNow[touchedFams[k]] = newFam[k];
            hardSum += dHard; mixSum += dMix; famSum += dFam;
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
    const better = () => hardSum !== bestKey[0] ? hardSum < bestKey[0] : unplaced !== bestKey[1] ? unplaced < bestKey[1]
        : famSum !== bestKey[2] ? famSum < bestKey[2] : mixSum < bestKey[3];
    const bestKey = [hardSum, unplaced, famSum, mixSum];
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
        } else if (r < 0.62) {
            const a = pick(movable), b = pick(movable);
            if (where[a] === where[b]) continue;
            mv[n] = a; mt[n++] = where[b];
            mv[n] = b; mt[n++] = where[a];
        } else if (r < 0.85) {
            // A family (all of its movable people in one room, or of one sex: those with the same room now).
            const a = pick(movable), f = fam[a];
            if (f === -1) continue;
            const from = where[a], to = pick(open);
            for (const m of members[f]) if (isMovable[m] && (rand() < 0.5 || where[m] === from)) { mv[n] = m; mt[n++] = to; }
        } else {
            mv[n] = pick(movable); mt[n++] = pick(open);
        }
        if (tryMoves(n, T) && better()) { bestKey[0] = hardSum; bestKey[1] = unplaced; bestKey[2] = famSum; bestKey[3] = mixSum; best = where.slice(); }
    }
    // The best arrangement seen.
    for (let i = 0; i < P; i++) if (where[i] !== best[i]) setRoom(i, best[i]);
    recount();
    return { where: result(), before, after: totals() };
}

module.exports = { improve };
