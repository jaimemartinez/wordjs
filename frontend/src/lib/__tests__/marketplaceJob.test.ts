import { describe, it, expect, afterEach } from 'vitest';
import { runMarketplaceJob, apiErrorFrom, marketplaceApi } from '../api';

/**
 * QA 150: a large plugin install held one request open until it finished, and a proxy in front cut it —
 * the phone said "Load failed" although the install went on. The client now starts a background job and
 * follows it with short reads; the outcome is what the synchronous route would have answered.
 */

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Answer = { status: number; body: any };
function serve(answers: Answer[], calls: Array<{ url: string; method: string; body?: any }>) {
    globalThis.fetch = (async (input: any, init: any = {}) => {
        calls.push({ url: String(input), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
        const a = answers.shift();
        if (!a) throw new Error('unexpected request');
        if (a.status === 0) throw new TypeError('Load failed');
        const text = JSON.stringify(a.body);
        return { ok: a.status < 400, status: a.status, statusText: '', headers: { get: () => 'application/json' }, json: async () => a.body, text: async () => text };
    }) as unknown as typeof fetch;
}
const job = (over: any = {}) => ({ id: 'j1', slug: 'cm', kind: 'install', state: 'running', step: 'download', startedAt: 'x', finishedAt: null, result: null, ...over });
const noSleep = async () => {};

describe('a marketplace install runs as a background job', () => {
    it('starts with background: true, follows the job, and resolves with the result body', async () => {
        const calls: any[] = [];
        serve([
            { status: 202, body: { job: job({ step: 'queued' }) } },
            { status: 200, body: { job: job({ step: 'install' }) } },
            { status: 200, body: { job: job({ state: 'done', result: { status: 200, body: { success: true, slug: 'cm' } } }) } },
        ], calls);
        const steps: string[] = [];
        const out = await marketplaceApi.install('cm', undefined, (s) => steps.push(s));
        expect(out).toEqual({ success: true, slug: 'cm' });
        expect(calls[0].method).toBe('POST');
        expect(calls[0].url).toMatch(/\/marketplace\/install$/);
        expect(calls[0].body).toEqual({ id: 'cm', background: true });
        expect(calls[1].url).toMatch(/\/marketplace\/jobs\/j1$/);
        expect(steps).toEqual(['queued', 'install']);
    });

    it('a refused install rejects with the same error the synchronous route throws (409 existing_plugin_data)', async () => {
        const calls: any[] = [];
        serve([
            { status: 202, body: { job: job() } },
            { status: 200, body: { job: job({ state: 'done', result: { status: 409, body: { error: 'data left', code: 'existing_plugin_data', data: { slug: 'cm', dataDir: true, tables: [] } } } }) } },
        ], calls);
        const err: any = await runMarketplaceJob('/marketplace/install', { id: 'cm' }, undefined, { sleep: noSleep }).catch((e) => e);
        expect(err.status).toBe(409);
        expect(err.code).toBe('existing_plugin_data');
        expect(err.data).toEqual({ slug: 'cm', dataDir: true, tables: [] });
        expect(err.message).toBe('data left');
    });

    it('a dropped poll is retried; a vanished job says so', async () => {
        const calls: any[] = [];
        serve([
            { status: 202, body: { job: job() } },
            { status: 0, body: null },
            { status: 200, body: { job: job({ state: 'done', result: { status: 200, body: { ok: 1 } } }) } },
        ], calls);
        expect(await runMarketplaceJob('/marketplace/update', { id: 'cm' }, undefined, { sleep: noSleep })).toEqual({ ok: 1 });

        serve([{ status: 202, body: { job: job() } }, { status: 404, body: { code: 'marketplace_job_not_found' } }], calls);
        const err: any = await runMarketplaceJob('/marketplace/install', { id: 'cm' }, undefined, { sleep: noSleep }).catch((e) => e);
        expect(err.status).toBe(404);
    });

    it('apiErrorFrom carries the stable fields', () => {
        const e = apiErrorFrom(400, { message: 'm', code: 'c', details: { a: 1 }, errors: ['x'] });
        expect([e.message, e.status, e.code, e.details, e.errors]).toEqual(['m', 400, 'c', { a: 1 }, ['x']]);
    });
});
