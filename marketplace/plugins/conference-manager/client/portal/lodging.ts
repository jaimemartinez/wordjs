/**
 * Pure helpers for the coordinator portal's Hospedajes (lodging) tab — no React, no fetch.
 *
 * THE CONTRACT WITH THE PLUGIN (conference-manager ≥ 2.5.0). `GET /portal/lodging` carries everything the
 * tab shows in ONE payload (rooms allotted to the coordinator's location with their occupants, the
 * unassigned attendees, the admin's rules, the location's own rules, the form fields, the audit) so the
 * UI never fans out — the portal's login throttle counts in-flight verifications per location, so the
 * tab must never hold more than two portal requests at once. Rules are stored with `params` as JSON:
 * `keep_together` reads `params.min_size`, `require_companion` reads `params.subject[]`, `params.needs[]`
 * (ARRAYS of `{ field, op, value }` predicates, AND-ed) and `params.min`. The portal edits ONE subject
 * predicate and ONE needs predicate, so `formToRuleParams` serialises them as one-element arrays and
 * `ruleParamsToForm` reads the first element back (a legacy single predicate OBJECT is accepted too —
 * the server wraps it the same way). Numbers travel as integers; a blank number is omitted (the server
 * defaults `min`/`min_size` to 1).
 */

export type LodgingStatus = 'draft' | 'submitted' | 'validated';

export const RULE_TYPE_VALUES = ['keep_together', 'separate_by', 'split_by', 'require_companion'] as const;
export type RuleType = typeof RULE_TYPE_VALUES[number];

/** A rule predicate as the engine reads it (`attrMatches`): `op` defaults to `eq` server-side. */
export type RulePredicate = { field: string; op: string; value: string };

export type LodgingAttendee = {
    id: number;
    first_name?: string | null;
    last_name?: string | null;
    /** conference-manager 2.16.0: the name the admin screens show (the form may have no Nombre / Apellido). */
    display_name?: string | null;
    gender?: string | null;
    family_group?: string | null;
    /** The conference's dynamic field columns travel flat on the row (same projection as /portal/inscriptions). */
    [column: string]: unknown;
};

export type LodgingRoom = {
    id: number;
    hotel_name?: string | null;
    /** conference-manager 2.36.66: the hotel's address (the coordinators' «Descargar Excel»). */
    hotel_address?: string | null;
    room_number?: string | number | null;
    capacity?: number | null;
    is_family?: number | null;
    family_name?: string | null;
    /** Beds taken as counted by the server (status-agnostic; a foreign stray counts but is never listed). */
    occupied?: number | null;
    occupants?: LodgingAttendee[];
    /**
     * A room the location SHARES with other locations (conference-manager 2.18.0): `capacity` / `occupied`
     * above are already the location's own beds; `beds` = how many the administration gave it there and
     * `room_capacity` = the whole room. Absent for a room that is entirely the location's.
     */
    shared?: {
        beds: number;
        room_capacity: number;
        /** conference-manager 2.21.0: the value «Sugerir reparto» fixed for the whole room (the gender, usually) — see lockRefuses. */
        lock?: { field: string; value: string }[] | null;
    } | null;
    /** conference-manager 2.36.68: the room's sex — 'M' / 'F', or null when anyone may sleep there. */
    sex?: 'M' | 'F' | null;
    /**
     * conference-manager 2.36.72: who sleeps there now, counting every location — 'M' / 'F' when only men / only
     * women, 'mixed' (a family), null when nobody. A shared room's other people are not listed, so this is the
     * only way the coordinator knows whom its free beds are for.
     */
    occupants_sex?: 'M' | 'F' | 'mixed' | null;
    /** conference-manager 2.21.0: blocked by the administration — nobody goes in or out from the portal (see heldBy). */
    blocked?: boolean | null;
};

export type PlacedElsewhere = LodgingAttendee & {
    hotel_name?: string | null;
    /** conference-manager 2.36.66: the hotel's address (the coordinators' «Descargar Excel»). */
    hotel_address?: string | null;
    room_number?: string | number | null;
};

export type LodgingRule = {
    id: number;
    name: string;
    type: RuleType | string;
    config?: string | null;
    params?: Record<string, unknown> | null;
    hard?: number | boolean | null;
    priority?: number | null;
    enabled?: number | boolean | null;
};

export type LodgingViolation = { rule: string; detail: string; hard: boolean };

export type LodgingCounts = {
    placed?: number | null;
    unassigned?: number | null;
    hard_violations?: number | null;
    soft_violations?: number | null;
    placed_elsewhere?: number | null;
};

export type LodgingField = { name: string; label: string; type?: string; role?: string | null };

/** The payload of `GET /portal/lodging`. Every collection is optional so an older plugin never crashes the tab. */
export type LodgingData = {
    status?: string | null;
    /** conference-manager 2.36.66: the location's name (the «Descargar Excel» file and its «Localidad» column). */
    location_name?: string | null;
    note?: string | null;
    submitted_at?: string | null;
    reviewed_at?: string | null;
    /**
     * conference-manager 2.17.0: when the administration last changed the arrangement while it was submitted /
     * validated (the admin may adjust it without reopening it), and how many such changes since the last
     * submission. Null / 0 = none; the next submission resets them.
     */
    admin_changed_at?: string | null;
    admin_changes?: number | null;
    can_edit?: boolean | null;
    /**
     * The opening of this location's arranging ('YYYY-MM-DD' or a datetime; conference-manager 2.21.0: the general
     * one, or the location's own); null = right away. Older plugins send none.
     */
    opens?: string | null;
    /** Server-computed: before the opening — every portal write answers 403 until then. */
    not_yet_open?: boolean | null;
    /** The closing that applies to this location ('YYYY-MM-DD' or a datetime: the general one or its own); null = none. */
    deadline?: string | null;
    /** Server-computed: the deadline is over, every portal write answers 403. */
    deadline_passed?: boolean | null;
    /** The admin's exception for this location (2.8.0–2.20.0; since 2.21.0 a location's own closing is its `deadline`). */
    permission?: LodgingPermission | null;
    /** Server verdict: after the opening and before the closing (or, before 2.21.0, the location holds an active permission). */
    window_open?: boolean | null;
    rooms?: LodgingRoom[];
    unassigned?: LodgingAttendee[];
    /**
     * conference-manager 2.31.0: the location's attendees who answered «No» to «Requiere hospedaje». They are
     * never in `unassigned` and the server refuses to place them (400). Older plugins send none.
     */
    no_lodging?: LodgingAttendee[];
    placed_elsewhere?: PlacedElsewhere[];
    /** conference-manager 2.36.57: the location's children a «Requiere acompañante» rule covers, linked to no adult of their family. */
    unlinked_minors?: { id: number; name: string; age: number | null; family_group: string }[];
    rules?: { conference?: LodgingRule[]; location?: LodgingRule[] } | null;
    fields?: LodgingField[];
    violations?: LodgingViolation[];
    counts?: LodgingCounts | null;
};

/** The engine's result for `POST /portal/lodging/run`. */
export type AssignmentRunResult = { assignedCount?: number; remaining?: number; violations?: unknown[] };

// ---------------------------------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------------------------------

/** A non-negative integer from whatever the server sent; garbage/missing → `fallback`. */
const count = (v: unknown, fallback = 0): number => {
    if (v == null || v === '') return fallback;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

/**
 * Beds still free in a room: `capacity − occupied`, never negative. A missing `occupied` falls back to
 * the listed occupants (a foreign stray would then be invisible — the server always sends the count).
 */
export const freeBeds = (room: LodgingRoom | null | undefined): number => {
    if (!room) return 0;
    const cap = count(room.capacity);
    // An infant without a bed («Bebés sin cama») takes none (2.36.61).
    const occ = count(room.occupied, Array.isArray(room.occupants) ? room.occupants.filter((a) => Number(a?.no_bed) !== 1).length : 0);
    return Math.max(0, cap - occ);
};

/** The rooms an attendee can still be placed into (at least one free bed), in the server's order. */
export const roomsWithSpace = (rooms: LodgingRoom[] | null | undefined): LodgingRoom[] =>
    (Array.isArray(rooms) ? rooms : []).filter((r) => freeBeds(r) > 0);

// ---------------------------------------------------------------------------------------------------
// Drag & drop (the decisions behind LodgingExplorer's native HTML5 DnD and its pickers — see
// lodgingView.ts assignCandidates / moveTargets; the server re-validates every drop)
// ---------------------------------------------------------------------------------------------------

/** Why a drop is refused client-side: `same` = the attendee is already there (no-op), `full` = no free bed, `unknown` = an id not in the payload. */
export type DragRefusal = 'same' | 'full' | 'unknown' | 'locked' | 'blocked';

/**
 * Held by the administration (conference-manager 2.21.0): a blocked room takes nobody in and lets nobody out from the
 * portal, and a person the administration fixed in their room stays there (the server answers 409).
 */
export const isPinned = (a: LodgingAttendee | null | undefined): boolean => !!(a && Number(a.room_locked));
export const isHeldRoom = (room: LodgingRoom | null | undefined): boolean => !!(room && room.blocked);

/**
 * A shared room's class (conference-manager 2.21.0; «la habitación compartida se queda con el género que le dio el
 * reparto»): the plan that shared the room fixed the value of a hard «Separar por» field for all of it, and someone
 * with another value never takes a bed there (the server answers 409). A blank value is no value.
 */
export const lockRefuses = (room: LodgingRoom | null | undefined, a: LodgingAttendee | null | undefined): boolean => {
    const lock = room?.shared?.lock;
    if (!a || !Array.isArray(lock) || !lock.length) return false;
    return lock.some((x) => {
        const v = String(a[x.field] ?? '').trim().toLowerCase();
        return v !== '' && v !== String(x.value ?? '').trim().toLowerCase();
    });
};

export type DragDecision = { ok: true; reason?: undefined } | { ok: false; reason: DragRefusal };

/**
 * The attendee id carried by a drag (`dataTransfer.setData('text/plain', String(id))`): a positive
 * integer, or null for anything else (text dragged in from outside the tab, blanks, floats, garbage).
 */
export const parseDragId = (text: unknown): number | null => {
    const s = String(text == null ? '' : text).trim();
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * Whether a dragged attendee may be dropped on a room (`toRoomId`) or on the "Sin habitación" panel
 * (`toRoomId` null). `fromRoomId` is where the drag started (null = the unassigned list). The attendee
 * must exist in the payload (a room's occupants or `unassigned`) AND still be where the drag started —
 * a drag begun over a payload that has since been reloaded is `unknown`, never acted on. The target
 * room must exist, and a room accepts only with a free bed — except that dropping on the room the
 * attendee already occupies is a `same` no-op, never `full` (so is unassigned → unassigned).
 */
export const dragDecision = ({ attendeeId, fromRoomId, toRoomId, rooms, unassigned }: {
    attendeeId: number;
    fromRoomId: number | null;
    toRoomId: number | null;
    rooms: LodgingRoom[] | null | undefined;
    unassigned?: LodgingAttendee[] | null;
}): DragDecision => {
    // Ids are compared coerced, as everywhere else in the tab (and as the server does): a driver or
    // projection that ships them as strings must not make the hover ring and the drop disagree.
    const list = Array.isArray(rooms) ? rooms : [];
    const inRoom = list.find((r) => Array.isArray(r.occupants) && r.occupants.some((a) => a && Number(a.id) === attendeeId));
    const inUnassigned = Array.isArray(unassigned) && unassigned.some((a) => a && Number(a.id) === attendeeId);
    if (!inRoom && !inUnassigned) return { ok: false, reason: 'unknown' };
    const from = inRoom ? Number(inRoom.id) : null;
    if (from !== fromRoomId) return { ok: false, reason: 'unknown' };
    const who = inRoom ? inRoom.occupants!.find((a) => a && Number(a.id) === attendeeId) : unassigned!.find((a) => a && Number(a.id) === attendeeId);
    if (toRoomId == null) return from == null ? { ok: false, reason: 'same' } : isHeldRoom(inRoom) || isPinned(who) ? { ok: false, reason: 'blocked' } : { ok: true };
    const target = list.find((r) => Number(r.id) === toRoomId);
    if (!target) return { ok: false, reason: 'unknown' };
    if (from === toRoomId) return { ok: false, reason: 'same' };
    if (isHeldRoom(target) || (from != null && (isHeldRoom(inRoom) || isPinned(who)))) return { ok: false, reason: 'blocked' };
    if (freeBeds(target) <= 0) return { ok: false, reason: 'full' };
    if (lockRefuses(target, who)) return { ok: false, reason: 'locked' };
    return { ok: true };
};

export type LodgingSummary = {
    rooms: number;
    beds: number;
    free: number;
    placed: number;
    unplaced: number;
    placedElsewhere: number;
    hardViolations: number;
    softViolations: number;
};

/**
 * The numbers on top of the tab. `counts` (the server's audit) wins when present; otherwise the
 * collections are counted client-side so a partial payload still renders something honest.
 */
export const lodgingSummary = (data: LodgingData | null | undefined): LodgingSummary => {
    const rooms = Array.isArray(data?.rooms) ? data.rooms : [];
    const counts = data?.counts || {};
    const listedOccupants = rooms.reduce((n, r) => n + (Array.isArray(r.occupants) ? r.occupants.length : 0), 0);
    return {
        rooms: rooms.length,
        beds: rooms.reduce((n, r) => n + count(r.capacity), 0),
        free: rooms.reduce((n, r) => n + freeBeds(r), 0),
        placed: count(counts.placed, listedOccupants),
        unplaced: count(counts.unassigned, Array.isArray(data?.unassigned) ? data.unassigned.length : 0),
        placedElsewhere: count(counts.placed_elsewhere, Array.isArray(data?.placed_elsewhere) ? data.placed_elsewhere.length : 0),
        hardViolations: count(counts.hard_violations, (data?.violations || []).filter((v) => v && v.hard).length),
        softViolations: count(counts.soft_violations, (data?.violations || []).filter((v) => v && !v.hard).length),
    };
};

// ---------------------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------------------

/** Mirrors the server's `COALESCE(lodging_status, 'draft')`: anything but the two frozen states is a draft. */
export const normalizeLodgingStatus = (status: unknown): LodgingStatus => {
    const s = String(status == null ? '' : status).trim().toLowerCase();
    return s === 'submitted' || s === 'validated' ? s : 'draft';
};

/** The coordinator may touch the arrangement only while it is a draft (submitted/validated are frozen). */
export const canEditLodging = (status: unknown): boolean => normalizeLodgingStatus(status) === 'draft';

/** True while the arrangement sits with the admin (submitted or validated). */
export const isLodgingFrozen = (status: unknown): boolean => !canEditLodging(status);

const STATUS_LABELS: Record<LodgingStatus, string> = {
    draft: 'Borrador',
    submitted: 'Enviado — esperando validación',
    validated: 'Validado por el administrador',
};

export const statusLabel = (status: unknown): string => STATUS_LABELS[normalizeLodgingStatus(status)];

/** The hint shown under "N participantes sin habitación" while the arrangement is frozen; '' for a draft. */
export const unassignedHint = (status: unknown): string => {
    const s = normalizeLodgingStatus(status);
    if (s === 'submitted') return 'Retira el envío para acomodarlos.';
    if (s === 'validated') return 'El administrador puede acomodarlos; para hacerlo tú, pídele reabrir el hospedaje.';
    return '';
};

/** `3 participantes sin habitación` / `1 participante sin habitación`. */
export const unassignedLabel = (n: number): string =>
    `${count(n)} ${count(n) === 1 ? 'participante' : 'participantes'} sin habitación`;

/**
 * The «Enviar a validación» confirmation. Since conference-manager 2.17.0 the administration may adjust a
 * submitted or validated arrangement without reopening it: the coordinator is told so BEFORE sending, not
 * only by the «Ajustado por la administración» notice afterwards.
 */
export const submitConfirmText = (unplaced: number): string => {
    const lead = count(unplaced) > 0
        ? `Hay ${unassignedLabel(unplaced)}. El administrador revisará la acomodación tal como está y no podrás modificarla hasta que la devuelva o retires el envío.`
        : 'El administrador revisará la acomodación y no podrás modificarla hasta que la devuelva o retires el envío.';
    return `${lead} La administración puede ajustarla mientras la revisa o después de validarla; si lo hace, verás aquí un aviso. ¿Enviar?`;
};

/** The portal's message for a 401 (an expired/rotated token, or the login throttle's in-flight cap). */
export const SESSION_EXPIRED_MSG = 'Tu sesión del portal caducó; vuelve a entrar.';

/**
 * The Spanish message for a failed portal response: a 401 is never the server's English 'No token';
 * otherwise the server's `error` string, or `fallback`.
 */
export const portalErrorMessage = (status: number, body: unknown, fallback: string): string => {
    if (status === 401) return SESSION_EXPIRED_MSG;
    const err = body && typeof body === 'object' ? (body as { error?: unknown }).error : null;
    return typeof err === 'string' && err.trim() ? err : fallback;
};

/**
 * A server timestamp for display. The plugin stamps `CURRENT_TIMESTAMP`, which SQLite returns as
 * `YYYY-MM-DD HH:MM:SS` in UTC with no zone marker — `new Date()` would read that as LOCAL time in
 * Chrome and as an invalid date in Safari — so the SQL form is parsed as UTC explicitly. ISO strings
 * (other drivers) parse as they are; anything unparseable is shown verbatim.
 */
/** 'YYYY-MM-DD' → 'DD/MM/YYYY'; a datetime keeps its clock ('DD/MM/YYYY HH:mm'); anything else verbatim. */
export const fmtDeadline = (v: unknown): string => {
    const m = String(v ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
    return m ? `${m[3]}/${m[2]}/${m[1]}${m[4] ? ` ${m[4]}:${m[5]}` : ''}` : String(v ?? '');
};

/**
 * 'not_yet' = before the opening (2.21.0); 'none' = no deadline; 'open' = before it; 'extended' = after it, but
 * the admin gave THIS location a permission that is still active (a plugin older than 2.21.0); 'passed' = after
 * it and no active permission.
 */
export type DeadlineState = 'not_yet' | 'none' | 'open' | 'extended' | 'passed';

/** The admin's per-location exception, as GET /portal/lodging reports it (`until` null = until revoked). */
export type LodgingPermission = { granted?: boolean | null; until?: string | null; active?: boolean | null; expired?: boolean | null };

type DeadlineFields = Pick<LodgingData, 'opens' | 'not_yet_open' | 'deadline' | 'deadline_passed' | 'permission'>;

/**
 * The server decides (`not_yet_open`, `deadline_passed`, `permission.active`); a payload from an older plugin
 * has no deadline → 'none'.
 */
export const deadlineState = (d: DeadlineFields | null | undefined): DeadlineState => {
    if (d?.not_yet_open && d.opens != null && d.opens !== '') return 'not_yet';
    if (!d || d.deadline == null || d.deadline === '') return 'none';
    if (!d.deadline_passed) return 'open';
    return d.permission?.active ? 'extended' : 'passed';
};

const isBareDate = (v: unknown): boolean => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '').trim());

/** The banner line for the dates (and the location's permission), or null when there is no date to tell. */
export const deadlineMessage = (d: DeadlineFields | null | undefined): string | null => {
    const state = deadlineState(d);
    if (state === 'none') return null;
    if (state === 'not_yet') {
        const until = d!.deadline != null && d!.deadline !== '' ? ` hasta el ${fmtDeadline(d!.deadline)}${isBareDate(d!.deadline) ? ' (inclusive)' : ''}` : '';
        return `Los hospedajes se habilitan el ${fmtDeadline(d!.opens)}. Desde ese día podrás acomodarlos y enviarlos${until}.`;
    }
    const date = fmtDeadline(d!.deadline);
    if (state === 'open') return `Puedes acomodar y enviar los hospedajes hasta el ${date} (inclusive).`;
    const until = d!.permission?.until;
    if (state === 'extended') {
        return until
            ? `El plazo general venció el ${date}, pero el administrador le dio permiso a tu localidad para seguir acomodando hasta el ${fmtDeadline(until)}${isBareDate(until) ? ' (inclusive)' : ''}.`
            : `El plazo general venció el ${date}, pero el administrador le dio permiso a tu localidad para seguir acomodando hasta que lo retire.`;
    }
    if (d!.permission?.expired && until) {
        return `El plazo para acomodar los hospedajes venció el ${date} y el permiso de tu localidad venció el ${fmtDeadline(until)}. Solo el administrador puede modificarlos.`;
    }
    return `El plazo para acomodar los hospedajes venció el ${date}. Solo el administrador puede modificarlos.`;
};

export const fmtTimestamp = (v: unknown, locale = 'es'): string => {
    if (v == null || v === '') return '';
    const s = String(v).trim();
    const sql = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)$/.exec(s);
    const d = new Date(sql ? `${sql[1]}T${sql[2]}Z` : s);
    return isNaN(d.getTime()) ? s : d.toLocaleString(locale);
};

/**
 * «Ajustado por la administración el 08/10/2026, 10:30 (2 cambios desde tu envío).» — the line the tab shows
 * when the administration changed the arrangement while it was submitted / validated (conference-manager
 * 2.17.0: the admin adjusts it without reopening it); null without such a change (or from an older plugin).
 * The portal never says who: only that the administration did, and when.
 */
export const adminAdjustLine = (d: Pick<LodgingData, 'admin_changed_at' | 'admin_changes'> | null | undefined, locale = 'es'): string | null => {
    if (!d || d.admin_changed_at == null || d.admin_changed_at === '') return null;
    const n = Math.max(1, count(d.admin_changes, 1));
    return `Ajustado por la administración el ${fmtTimestamp(d.admin_changed_at, locale)} (${n} ${n === 1 ? 'cambio' : 'cambios'} desde tu envío).`;
};

// ---------------------------------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------------------------------

/**
 * `Nombre Apellido`; else the server's `display_name` (conference-manager 2.16.0: a form may have no
 * Nombre / Apellido — the server names such an attendee from other form fields, as the admin screens do);
 * else `#id`. Every card, picker, search and confirmation of the portal names people through this.
 */
export const attendeeName = (a: { id?: number; first_name?: unknown; last_name?: unknown; display_name?: unknown } | null | undefined): string => {
    const name = [a?.first_name, a?.last_name].map((v) => (v == null ? '' : String(v).trim())).filter(Boolean).join(' ');
    const shown = a?.display_name == null ? '' : String(a.display_name).trim();
    return name || shown || `#${a?.id ?? ''}`;
};

/**
 * Does the conference collect gender? Its form has a field named `gender` — or, from a server older than
 * conference-manager 2.16.0 (whose fields list may not say), some attendee carries one. A 2.16.0 server
 * sends no gender at all when the form has no «Género» field, so then the portal shows none.
 */
export const formHasGender = (
    fields: ReadonlyArray<{ name?: unknown }> | null | undefined,
    people: ReadonlyArray<{ gender?: unknown } | null | undefined> = [],
): boolean =>
    (Array.isArray(fields) ? fields : []).some((f) => f && f.name === 'gender')
    || people.some((p) => !!p && p.gender != null && String(p.gender).trim() !== '');

/** `Hotel Sol · 101`, or just the room number when the hotel is unknown. */
export const roomLabel = (room: { hotel_name?: unknown; room_number?: unknown } | null | undefined): string => {
    const hotel = room?.hotel_name == null ? '' : String(room.hotel_name).trim();
    const num = room?.room_number == null ? '' : String(room.room_number).trim();
    return [hotel, num].filter(Boolean).join(' · ') || '—';
};

// ---------------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------------

export const RULE_TYPE_OPTIONS: ReadonlyArray<{ v: RuleType; label: string; desc: string }> = [
    { v: 'keep_together', label: 'Mantener juntos', desc: 'Los participantes con el mismo valor del campo van a la misma habitación (con tamaño mínimo).' },
    { v: 'separate_by', label: 'Separar por', desc: 'Una habitación admite un solo valor de este campo (p. ej. género). Excepción: una familia que una regla «Mantener juntos» de más prioridad deja junta puede estar en una habitación mixta, pero esa habitación es solo para ella.' },
    { v: 'split_by', label: 'Al dividir, agrupar por', desc: 'Cuando un grupo no cabe entero, se divide siguiendo este campo.' },
    { v: 'require_companion', label: 'Requiere acompañante', desc: 'Una habitación con alguien que cumple una condición exige N que cumplen otra (p. ej. un niño necesita un adulto).' },
];

export const isRuleType = (v: unknown): v is RuleType => (RULE_TYPE_VALUES as readonly string[]).includes(String(v));

export const ruleTypeLabel = (type: unknown): string =>
    RULE_TYPE_OPTIONS.find((o) => o.v === type)?.label || String(type ?? '');

/** Predicate operators the engine understands (`any` is the server's "no condition" and is not offered). */
export const PRED_OPS: ReadonlyArray<{ v: string; label: string }> = [
    { v: 'eq', label: '=' }, { v: 'neq', label: '≠' }, { v: 'gt', label: '>' }, { v: 'gte', label: '≥' },
    { v: 'lt', label: '<' }, { v: 'lte', label: '≤' }, { v: 'contains', label: 'contiene' },
    { v: 'filled', label: 'tiene valor' }, { v: 'empty', label: 'vacío' },
];

export const opNeedsNoValue = (op: string): boolean => op === 'filled' || op === 'empty' || op === 'any';

/**
 * Labels of the attendee columns a rule may name (server: BASE_RULE_FIELDS). Offered for a NEW rule only when
 * the conference's form has that field — conference-manager 2.16.0 lets the admin delete any of them, and a
 * rule on a field the form lacks has no effect (the server refuses it, the engine skips it) — except the
 * location, which the server always fills. Every one of them still labels an existing rule's summary.
 */
export const BASE_RULE_FIELDS: ReadonlyArray<LodgingField> = [
    { name: 'first_name', label: 'Nombre' },
    { name: 'last_name', label: 'Apellido' },
    { name: 'gender', label: 'Género' },
    { name: 'email', label: 'Correo' },
    { name: 'phone', label: 'Teléfono' },
    { name: 'document_number', label: 'Documento' },
    { name: 'family_group', label: 'Grupo familiar' },
    { name: 'location', label: 'Localidad' },
];

/** Columns the server fills itself: a rule may read them whatever the form has. */
const ALWAYS_FILLED_RULE_FIELDS = new Set(['location']);

/** What a NEW rule may read: the conference's fields first, then the location (always filled). */
export const ruleFieldOptions = (fields: LodgingField[] | null | undefined): LodgingField[] => {
    const own = (Array.isArray(fields) ? fields : []).filter((f) => f && typeof f.name === 'string' && f.name.trim() !== '');
    const seen = new Set(own.map((f) => f.name));
    return [...own.map((f) => ({ name: f.name, label: f.label || f.name })), ...BASE_RULE_FIELDS.filter((b) => ALWAYS_FILLED_RULE_FIELDS.has(b.name) && !seen.has(b.name))];
};

/** The label of a field name, for read-only rule summaries (a base column the form lost keeps its name). */
export const fieldLabelOf = (name: unknown, fields: LodgingField[] | null | undefined): string => {
    const n = name == null ? '' : String(name);
    if (!n) return '';
    return ruleFieldOptions(fields).find((f) => f.name === n)?.label || BASE_RULE_FIELDS.find((b) => b.name === n)?.label || n;
};

export type RuleForm = {
    name: string;
    type: RuleType;
    /** The field the rule groups/separates by ('' = none, only meaningful for require_companion). */
    config: string;
    hard: boolean;
    enabled: boolean;
    /** Kept as the input string; `ruleFormToBody` parses it (blank → 0). */
    priority: string;
    /** keep_together: minimum group size (input string; blank → omitted). */
    min_size: string;
    /** require_companion: the ONE subject predicate (who triggers the rule). */
    subject: RulePredicate;
    /** require_companion: the ONE needs predicate (who must accompany). */
    needs: RulePredicate;
    /** require_companion: how many `needs` matches a room with a subject requires (blank → omitted). */
    min: string;
};

export type RuleParamsForm = Pick<RuleForm, 'min_size' | 'subject' | 'needs' | 'min'>;

export const emptyPredicate = (): RulePredicate => ({ field: '', op: 'eq', value: '' });

/**
 * Rule priorities (conference-manager 2.21.0): the HIGHER number applies first — the engine's order, the
 * administrator's rules and the location's own together — ties by age (older first). Each rule's place in it, 1-based.
 */
export const ruleRanks = (rules: LodgingRule[]): Map<number, number> => {
    const sorted = [...rules].sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || Number(a.id) - Number(b.id));
    return new Map(sorted.map((r, i) => [Number(r.id), i + 1]));
};

/** A number no rule uses, below the others (a new rule goes last); 1…100 when none is left below. */
export const freeRulePriority = (rules: LodgingRule[]): number => {
    const used = new Set(rules.map((r) => Number(r.priority)));
    let p = (rules.length ? Math.min(...rules.map((r) => Number(r.priority) || 0)) : 60) - 10;
    while (p >= 1 && used.has(p)) p--;
    if (p < 1) { p = 1; while (used.has(p) && p < 100) p++; }
    return p;
};

/** The rule (other than `editingId`) that already uses the priority typed, or null — two may not share one. */
export const priorityClash = (rules: LodgingRule[], priority: string, editingId: number | null): LodgingRule | null => {
    if (String(priority).trim() === '') return null;
    const n = Number(priority);
    if (!Number.isFinite(n)) return null;
    return rules.find((r) => Number(r.id) !== Number(editingId) && Number(r.priority) === n) || null;
};

export const emptyRuleForm = (type: RuleType = 'keep_together'): RuleForm => ({
    name: '',
    type,
    config: '',
    hard: false,
    enabled: true,
    priority: '0',
    min_size: '',
    subject: emptyPredicate(),
    needs: emptyPredicate(),
    min: '',
});

/** A positive integer from an input string, or null when blank/garbage/< 1 (the server then defaults to 1). */
const positiveInt = (v: unknown): number | null => {
    if (v == null || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
};

const normalizePredicate = (p: unknown): RulePredicate => {
    const src = (p && typeof p === 'object') ? p as Record<string, unknown> : {};
    const op = src.op == null || String(src.op).trim() === '' ? 'eq' : String(src.op).trim();
    return {
        field: src.field == null ? '' : String(src.field).trim(),
        op,
        value: opNeedsNoValue(op) || src.value == null ? '' : String(src.value).trim(),
    };
};

/** The first predicate of `params.subject`/`params.needs`: an array (the contract) or a legacy single object. */
const firstPredicate = (v: unknown): RulePredicate => {
    if (Array.isArray(v)) return v.length ? normalizePredicate(v[0]) : emptyPredicate();
    if (v && typeof v === 'object') return normalizePredicate(v);
    return emptyPredicate();
};

/** A predicate the server would accept: a field is required; a value-less op drops its value. */
const serializePredicate = (p: RulePredicate): RulePredicate | null => {
    const n = normalizePredicate(p);
    if (!n.field) return null;
    return opNeedsNoValue(n.op) ? { field: n.field, op: n.op, value: '' } : n;
};

/**
 * The stored `params` JSON for a rule form. Only the keys the rule's type reads are written (the server
 * caps `params` at 4 KB and validates every predicate): keep_together → `{ min_size }`; require_companion
 * → `{ subject: [pred], needs: [pred], min }` — ARRAYS even though the portal edits one predicate, because
 * that is what the engine's `cond()` iterates. A blank number or a predicate without a field is omitted.
 */
export const formToRuleParams = (form: Pick<RuleForm, 'type'> & Partial<RuleParamsForm>): Record<string, unknown> => {
    const params: Record<string, unknown> = {};
    if (form.type === 'keep_together') {
        const minSize = positiveInt(form.min_size);
        if (minSize != null) params.min_size = minSize;
    } else if (form.type === 'require_companion') {
        const subject = form.subject ? serializePredicate(form.subject) : null;
        const needs = form.needs ? serializePredicate(form.needs) : null;
        if (subject) params.subject = [subject];
        if (needs) params.needs = [needs];
        const min = positiveInt(form.min);
        if (min != null) params.min = min;
    }
    return params;
};

/** The editable form fields for a stored rule's `params` (inverse of `formToRuleParams`, tolerant of legacy shapes). */
export const ruleParamsToForm = (params: unknown): RuleParamsForm => {
    const src = (params && typeof params === 'object' && !Array.isArray(params)) ? params as Record<string, unknown> : {};
    const minSize = positiveInt(src.min_size);
    const min = positiveInt(src.min);
    return {
        min_size: minSize == null ? '' : String(minSize),
        subject: firstPredicate(src.subject),
        needs: firstPredicate(src.needs),
        min: min == null ? '' : String(min),
    };
};

/** `params` as the server stores them: an object, or a JSON string on older rows; anything else → `{}`. */
export const parseRuleParams = (raw: unknown): Record<string, unknown> => {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed: unknown = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
        } catch { return {}; }
    }
    return {};
};

/** The editor's state for an existing rule (edit) — every stored value mapped back to inputs. */
export const ruleToForm = (rule: LodgingRule): RuleForm => {
    const type: RuleType = isRuleType(rule.type) ? rule.type : 'keep_together';
    const priority = Number(rule.priority);
    return {
        name: rule.name == null ? '' : String(rule.name),
        type,
        config: rule.config == null ? '' : String(rule.config),
        hard: !!Number(rule.hard),
        enabled: rule.enabled == null ? true : !!Number(rule.enabled),
        priority: Number.isFinite(priority) ? String(Math.trunc(priority)) : '0',
        ...ruleParamsToForm(parseRuleParams(rule.params)),
    };
};

export type RuleBody = {
    id?: number;
    name: string;
    type: RuleType;
    config: string;
    hard: 0 | 1;
    enabled: 0 | 1;
    priority: number;
    params: Record<string, unknown>;
};

/**
 * The body for `POST /portal/lodging/rules` (`id` present = update). Returns a Spanish error instead
 * when the form cannot be sent: a blank name, or a field-based type without a field.
 */
export const ruleFormToBody = (form: RuleForm, id?: number | null): { body: RuleBody } | { error: string } => {
    const name = String(form.name ?? '').trim();
    if (!name) return { error: 'Indica un nombre para la regla.' };
    const config = String(form.config ?? '').trim();
    if (form.type !== 'require_companion' && !config) return { error: 'Elige el campo de la regla.' };
    const params = formToRuleParams(form);
    if (form.type === 'require_companion' && (!params.subject || !params.needs)) {
        return { error: 'Indica la condición del participante y la del acompañante.' };
    }
    const pr = Number(form.priority);
    const priority = Number.isFinite(pr) ? Math.max(-1000000, Math.min(1000000, Math.trunc(pr))) : 0;
    const body: RuleBody = {
        name,
        type: form.type,
        config,
        hard: form.hard ? 1 : 0,
        enabled: form.enabled ? 1 : 0,
        priority,
        params,
    };
    if (id != null) body.id = id;
    return { body };
};

const predicateText = (p: RulePredicate, fields: LodgingField[] | null | undefined): string => {
    const op = PRED_OPS.find((o) => o.v === p.op)?.label || p.op;
    const field = fieldLabelOf(p.field, fields) || '(cualquiera)';
    return opNeedsNoValue(p.op) ? `${field} ${op}` : `${field} ${op} ${p.value}`;
};

/** A one-line, read-only description of a stored rule, e.g. `Mantener juntos · Grupo familiar · mín. 2 · obligatoria` (the admin's vocabulary: obligatoria / preferente). */
export const ruleSummary = (rule: LodgingRule, fields: LodgingField[] | null | undefined): string => {
    const form = ruleToForm(rule);
    const parts: string[] = [ruleTypeLabel(form.type)];
    if (form.type === 'require_companion') {
        parts.push(`si ${predicateText(form.subject, fields)} → ${form.min || '1'} con ${predicateText(form.needs, fields)}`);
    } else {
        parts.push(fieldLabelOf(form.config, fields) || '(sin campo)');
        if (form.type === 'keep_together' && form.min_size) parts.push(`mín. ${form.min_size}`);
    }
    parts.push(form.hard ? 'obligatoria' : 'preferente');
    if (form.priority !== '0') parts.push(`prioridad ${form.priority}`);
    if (!form.enabled) parts.push('desactivada');
    return parts.join(' · ');
};
