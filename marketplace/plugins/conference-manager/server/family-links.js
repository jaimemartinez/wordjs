'use strict';
/**
 * Family links (2.36.57) — the owner: «está dividiendo familias y a niños menores los manda para otros hoteles con
 * personas de otras localidades, ni siquiera con gente de su misma localidad».
 *
 * «Grupo familiar» is free text. On the live conference 96 of 176 placed children were linked to no adult: the
 * child's text named the mother («HACE PARTE DEL GRUPO FAMILIAR DE DAYANA PAOLA PRIETO PALACIOS») while the
 * mother's said something else, or the two texts differed only by accents, case or spacing. The engine grouped by
 * the exact text, so it never knew who the child's family was.
 *
 * linkFamilies(people) joins, WITHIN ONE LOCATION (never across locations — the same «3» in two places is two
 * families):
 *   - people whose family text is the same once accents, case, punctuation and spacing are ignored;
 *   - a person whose family text names another person (their whole name: first and last name, every word of it);
 *   - a person whose family text is another person's family text plus or minus a «familia / grupo familiar de»
 *     lead-in.
 * Blank or meaningless texts («no», «ninguno», «n/a», «-») link nobody by themselves.
 *
 * Returns Map(personId → { key, display, members }) for every person in a family of two or more: `key` is the
 * family's id (unique, stable: the smallest member id), `display` the text shown in notes (the first member's own
 * text, or the name they were linked through), `members` the family's people (the objects given).
 */

const fold = (s) => String(s == null ? '' : s)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9ñ]+/g, ' ').replace(/\s+/g, ' ').trim();

const MEANINGLESS = new Set(['', 'no', 'n', 'na', 'n a', 'ninguno', 'ninguna', 'nada', 'si', 'sí', '0', 'no aplica', 'no tengo', 'sin grupo', 'solo', 'sola', 'ninguno familiar']);
const LEAD_INS = [/^(hace parte del|hago parte del|pertenece al|pertenezco al|parte del|del)?\s*grupo familiar (de|del)\s+/, /^(familia|flia|fam)\s+(de\s+)?/, /^(hijo|hija|hijos|esposo|esposa|mama|mamá|papa|papá|madre|padre|hermano|hermana|hermanos)\s+(de\s+)?/];

/** The family text without its lead-in («grupo familiar de», «familia», «hijo de»…), folded. */
function coreText(raw) {
    let t = fold(raw);
    for (let changed = true; changed;) {
        changed = false;
        for (const re of LEAD_INS) { const n = t.replace(re, ''); if (n !== t && n) { t = n; changed = true; } }
    }
    return t;
}

const nameOf = (p) => fold(`${p.first_name || ''} ${p.last_name || ''}`);

function linkFamilies(people) {
    const list = (people || []).filter((p) => p && p.id != null);
    const parent = new Map(list.map((p) => [Number(p.id), Number(p.id)]));
    const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb)); };
    const via = new Map(); // personId → the name their text named (for the display)

    const byLoc = new Map();
    for (const p of list) {
        const k = p.location_id == null ? '' : String(Number(p.location_id));
        if (!byLoc.has(k)) byLoc.set(k, []);
        byLoc.get(k).push(p);
    }
    for (const group of byLoc.values()) {
        // 1. The same text (folded), or the same text once its lead-in is gone.
        const byText = new Map();
        for (const p of group) {
            const full = fold(p.family_group), core = coreText(p.family_group);
            for (const t of new Set([full, core])) {
                if (MEANINGLESS.has(t) || t.length < 1) continue;
                if (!byText.has(t)) byText.set(t, []);
                byText.get(t).push(p);
            }
        }
        for (const members of byText.values()) for (let i = 1; i < members.length; i++) union(Number(members[0].id), Number(members[i].id));
        // 2. A text that names someone of the location by their whole name (at least two words, every word present).
        const named = group.map((p) => ({ p, words: nameOf(p).split(' ').filter((w) => w.length > 1) })).filter((x) => x.words.length >= 2);
        for (const p of group) {
            const text = ` ${fold(p.family_group)} `;
            if (MEANINGLESS.has(text.trim())) continue;
            const words = new Set(text.trim().split(' '));
            for (const { p: q, words: qw } of named) {
                if (q.id === p.id) continue;
                const whole = text.includes(` ${qw.join(' ')} `);
                // Every word of the other's name, in any order — only for names of three words or more (two common
                // words like «maria jose» would link strangers).
                const allWords = qw.length >= 3 && qw.every((w) => words.has(w));
                if (whole || allWords) { union(Number(p.id), Number(q.id)); if (!via.has(Number(p.id))) via.set(Number(p.id), `${q.first_name || ''} ${q.last_name || ''}`.trim()); }
            }
        }
    }

    const families = new Map(); // root → members
    for (const p of list) {
        const r = find(Number(p.id));
        if (!families.has(r)) families.set(r, []);
        families.get(r).push(p);
    }
    const out = new Map();
    for (const [root, members] of families) {
        if (members.length < 2) continue;
        members.sort((a, b) => Number(a.id) - Number(b.id));
        const first = members.find((m) => !MEANINGLESS.has(fold(m.family_group)));
        const base = first ? String(first.family_group).trim() : (via.get(Number(members[0].id)) || `${members[0].first_name || ''} ${members[0].last_name || ''}`.trim());
        const fam = { key: `fam-${root}`, display: base || `#${root}`, members };
        for (const m of members) out.set(Number(m.id), fam);
    }
    return out;
}

module.exports = { linkFamilies, fold, coreText };
