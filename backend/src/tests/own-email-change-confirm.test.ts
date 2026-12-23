/**
 * QA M2-42 — a change of one's OWN primary address waits for the link sent to the new address when the
 * site can deliver account mail (core/email-change), and applies at once when it cannot.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../config/app');
const TMP_DB = path.join(os.tmpdir(), `wordjs-email-change-test-${process.pid}-${Date.now()}.db`);
config.dbPath = TMP_DB;
config.dbDriver = 'sqlite-native';
const database = require('../config/database');

let request: any;
let app: any;
const sentMail: any[] = [];
const LINK_RE = /\/verify-email\?change=email&(?:amp;)?uid=(\d+)&(?:amp;)?token=([a-f0-9]{64})/;

async function signIn(login: string, password: string) {
    const agent = request.agent(app);
    const res = await agent.post('/api/v1/auth/login').send({ username: login, password });
    assert.strictEqual(res.status, 200, `login ${res.status} ${JSON.stringify(res.body)}`);
    return agent;
}

function linkIn(msg: any): { uid: number; token: string } {
    const m = LINK_RE.exec(String(msg.text || '') + String(msg.html || ''));
    assert.ok(m, 'the message carries the confirmation link');
    return { uid: Number(m![1]), token: m![2] };
}

describe('Own email change confirmed by mail', () => {
    before(async () => {
        request = require('supertest');
        await database.init({ driver: 'sqlite-native' });
        await database.initializeDatabase();
        (global as any).wordjs_send_mail = (msg: any) => { sentMail.push(msg); return { queued: true }; };
        require('../core/mail-provider').setMailProvider((global as any).wordjs_send_mail, 'test-mailer');
        await require('../core/options').updateOption('account_mail_provider_allowed', JSON.stringify(['test-mailer']));
        const express = require('express');
        const cookieParser = require('cookie-parser');
        app = express();
        app.use(express.json());
        app.use(cookieParser());
        app.use('/api/v1', require('../routes'));
        const User = require('../models/User');
        await User.create({ username: 'ana', email: 'ana@gmail.com', password: 'AnaPass12345', role: 'subscriber' });
        await User.create({ username: 'beto', email: 'beto@gmail.com', password: 'BetoPass12345', role: 'subscriber' });
    });

    after(async () => {
        try { await database.closeDatabase(); } catch { /* ignore */ }
        for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) {
            try { if (fs.existsSync(f)) fs.rmSync(f, { force: true }); } catch { /* ignore */ }
        }
    });

    it('without deliverable account mail the change applies at once, as before', async () => {
        await require('../core/options').updateOption('mail_delivery_ready', '0');
        const agent = await signIn('beto', 'BetoPass12345');
        const res = await agent.put('/api/v1/users/me').send({ email: 'beto2@gmail.com', currentPassword: 'BetoPass12345' });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.email, 'beto2@gmail.com');
        assert.strictEqual(res.body.pendingEmail, undefined);
    });

    it('with deliverable mail the address waits for the link; the old one is told; the link applies it once', async () => {
        await require('../core/options').updateOption('mail_delivery_ready', '1');
        const User = require('../models/User');
        const agent = await signIn('ana', 'AnaPass12345');
        // The password is still required for the change.
        const noPw = await agent.put('/api/v1/users/me').send({ email: 'ana.new@gmail.com' });
        assert.strictEqual(noPw.status, 403);

        await new Promise((r) => setTimeout(r, 50));
        sentMail.length = 0;
        const res = await agent.put('/api/v1/users/me').send({ email: 'Ana.New@gmail.com', currentPassword: 'AnaPass12345', displayName: 'Ana B' });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.email, 'ana@gmail.com', 'the address did not change yet');
        assert.strictEqual(res.body.displayName, 'Ana B', 'the rest of the profile is saved');
        assert.strictEqual(res.body.pendingEmail.email, 'ana.new@gmail.com');
        await new Promise((r) => setTimeout(r, 50));
        const toNew = sentMail.find((m) => m.to === 'ana.new@gmail.com');
        const toOld = sentMail.find((m) => m.to === 'ana@gmail.com');
        assert.ok(toNew, 'a link goes to the new address');
        assert.ok(toOld, 'the current address is told');
        assert.ok(!LINK_RE.test(String(toOld.text) + String(toOld.html)), 'the notice to the old address carries no link');

        const pending = await agent.get('/api/v1/users/me/email-change');
        assert.strictEqual(pending.body.pending.email, 'ana.new@gmail.com');

        const { uid, token } = linkIn(toNew);
        const bad = await request(app).post('/api/v1/auth/confirm-email-change').send({ uid, token: 'f'.repeat(64) });
        assert.strictEqual(bad.status, 400);
        const ok = await request(app).post('/api/v1/auth/confirm-email-change').send({ uid, token });
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual((await User.findById(uid)).userEmail, 'ana.new@gmail.com');
        const again = await request(app).post('/api/v1/auth/confirm-email-change').send({ uid, token });
        assert.strictEqual(again.status, 400, 'the link is single-use');
        assert.strictEqual((await agent.get('/api/v1/users/me/email-change')).body.pending, null);
    });

    it('a newer request replaces the older link; cancelling kills it; a taken address is refused at confirm time', async () => {
        const User = require('../models/User');
        const agent = await signIn('ana', 'AnaPass12345');
        sentMail.length = 0;
        await agent.put('/api/v1/users/me').send({ email: 'first@gmail.com', currentPassword: 'AnaPass12345' });
        await agent.put('/api/v1/users/me').send({ email: 'second@gmail.com', currentPassword: 'AnaPass12345' });
        await new Promise((r) => setTimeout(r, 50));
        const first = linkIn(sentMail.find((m) => m.to === 'first@gmail.com'));
        const second = linkIn(sentMail.find((m) => m.to === 'second@gmail.com'));
        assert.strictEqual((await request(app).post('/api/v1/auth/confirm-email-change').send(first)).status, 400);

        // Someone else takes the address before the link is followed.
        const beto = await User.findByLogin('beto');
        await User.update(beto.id, { email: 'second@gmail.com' });
        const taken = await request(app).post('/api/v1/auth/confirm-email-change').send(second);
        assert.strictEqual(taken.status, 409);
        assert.strictEqual(taken.body.code, 'rest_email_change_unavailable');
        assert.strictEqual((await User.findByLogin('ana')).userEmail, 'ana.new@gmail.com');

        sentMail.length = 0;
        await agent.put('/api/v1/users/me').send({ email: 'third@gmail.com', currentPassword: 'AnaPass12345' });
        await new Promise((r) => setTimeout(r, 50));
        const third = linkIn(sentMail.find((m) => m.to === 'third@gmail.com'));
        const del = await agent.delete('/api/v1/users/me/email-change');
        assert.strictEqual(del.status, 200);
        assert.strictEqual((await request(app).post('/api/v1/auth/confirm-email-change').send(third)).status, 400);
    });
});
