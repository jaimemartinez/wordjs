/**
 * conference-manager 2.36.70: the custom roster Excel offers the registration day and time as two columns of their
 * own, in the browser's time zone (the server stamps are UTC), and both are part of the default selection.
 */
import { describe, it, expect } from 'vitest';
import { availableColumns, columnValue, defaultColumnKeys, restoreColumnKeys } from '../../../../../marketplace/plugins/conference-manager/client/lib/exports';

const inZone = <T,>(tz: string, fn: () => T): T => {
    const was = process.env.TZ;
    process.env.TZ = tz;
    try { return fn(); } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
};

describe('registration day and time columns', () => {
    it('are offered after «Fecha de inscripción» and selected by default', () => {
        const keys = availableColumns([]).map((c) => c.key);
        const at = keys.indexOf('registration_date');
        expect(keys.slice(at, at + 3)).toEqual(['registration_date', 'registration_day', 'registration_time']);
        expect(availableColumns([]).find((c) => c.key === 'registration_time')?.label).toBe('Hora de inscripción');
        expect(defaultColumnKeys([])).toEqual(expect.arrayContaining(['registration_day', 'registration_time']));
    });

    it('split a UTC stamp into the local day and HH:MM', () => {
        inZone('America/Bogota', () => {
            // 02:52 UTC on the 12th is 21:52 of the 11th in Bogotá.
            expect(columnValue({ registration_date: '2026-10-12 02:52:42' }, 'registration_day')).toBe('2026-10-11');
            expect(columnValue({ registration_date: '2026-10-12 02:52:42' }, 'registration_time')).toBe('21:52');
            // node-postgres hands a Date serialised as ISO with a zone.
            expect(columnValue({ registration_date: '2026-12-08T17:40:43.819Z' }, 'registration_time')).toBe('12:40');
        });
    });

    it('stay empty without a stamp, and a bare date has no hour', () => {
        expect(columnValue({}, 'registration_day')).toBe('');
        expect(columnValue({ registration_date: null }, 'registration_time')).toBe('');
        expect(columnValue({ registration_date: '2026-12-08' }, 'registration_day')).toBe('2026-12-08');
        expect(columnValue({ registration_date: '2026-12-08' }, 'registration_time')).toBe('');
    });

    it('are added once to a choice saved before they existed, and unticking them afterwards is kept', () => {
        const all = new Set(availableColumns([]).map((c) => c.key));
        const defaults = defaultColumnKeys([]);
        expect(restoreColumnKeys(null, defaults, all)).toEqual(defaults.filter((k) => all.has(k)));
        expect(restoreColumnKeys({ columns: ['reg_code', 'location'] }, defaults, all)).toEqual(['reg_code', 'location', 'registration_day', 'registration_time']);
        expect(restoreColumnKeys({ columns: ['registration_time', 'reg_code'] }, defaults, all)).toEqual(['registration_time', 'reg_code', 'registration_day']);
        expect(restoreColumnKeys({ columns: ['reg_code', 'location'], dayTime: true }, defaults, all)).toEqual(['reg_code', 'location']);
    });
});
