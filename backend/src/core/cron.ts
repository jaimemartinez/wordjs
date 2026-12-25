/**
 * WordJS - Cron System
 * Equivalent to wp-cron.php
 */

const { getOption, updateOption } = require('./options');
const { doAction, doActionForPlugin, addAction } = require('./hooks');
const { getCurrentPlugin } = require('./plugin-context');
const { logSafe } = require('./log-safe');
const database = require('../config/database');
const log = require('./module-logger').moduleLogger('core/cron');
const { dbAsync } = database;

// Registered cron jobs
const cronJobs = new Map();

// Cron schedules
const schedules: Record<string, { interval: number; display: string }> = {
    hourly: { interval: 3600000, display: 'Once Hourly' },
    twicedaily: { interval: 43200000, display: 'Twice Daily' },
    daily: { interval: 86400000, display: 'Once Daily' },
    weekly: { interval: 604800000, display: 'Once Weekly' },
    off: { interval: 0, display: 'Disabled' }
};

// Cron timer
let cronTimer: NodeJS.Timeout | null = null;

/**
 * Register a cron schedule
 */
function addSchedule(name: string, interval: number, display: string) {
    schedules[name] = { interval, display };
}

/**
 * Get all schedules
 */
function getSchedules() {
    return { ...schedules };
}

// Bound the persistent 'cron' option blob so an untrusted plugin can't amplify storage/serialization
// by scheduling unbounded events (or events with huge args). Per-plugin + global caps + args-size cap.
const MAX_CRON_EVENTS_PER_PLUGIN = 200;
const MAX_CRON_EVENTS_TOTAL = 5000;
const MAX_CRON_ARGS_BYTES = 4096;

/**
 * A scheduled-content mutation carries the cron blob in its F3 transaction. On pooled engines the
 * option row must also be locked: two concurrent publishes otherwise read the same JSON and the last
 * writer silently drops the other post's event. SQLite serializes writers on its single connection.
 */
async function getCronEventsForWrite(): Promise<any> {
    const type = database.getDbType();
    if (database.hasActiveTransaction() && (type.isPostgres || type.isMySQL)) {
        const row = await dbAsync.get(
            'SELECT option_value FROM options WHERE option_name = ? FOR UPDATE',
            ['cron']
        );
        if (!row) return {};
        try { return JSON.parse(row.option_value); }
        catch { return {}; }
    }
    return await getOption('cron', {});
}
function assertCronCapacity(events: any, pluginSlug: any, args: any) {
    if (JSON.stringify(args || []).length > MAX_CRON_ARGS_BYTES) {
        throw new Error('🛡️ Cron schedule denied: event args are too large.');
    }
    let total = 0, mine = 0;
    for (const ts of Object.keys(events || {})) {
        for (const k of Object.keys(events[ts] || {})) {
            total++;
            if (pluginSlug && events[ts][k] && events[ts][k].pluginSlug === pluginSlug) mine++;
        }
    }
    if (total >= MAX_CRON_EVENTS_TOTAL) {
        throw new Error('🛡️ Cron schedule denied: too many scheduled events on this site.');
    }
    if (pluginSlug && mine >= MAX_CRON_EVENTS_PER_PLUGIN) {
        throw new Error(`🛡️ Cron schedule denied: plugin '${pluginSlug}' exceeded its scheduled-event cap (${MAX_CRON_EVENTS_PER_PLUGIN}).`);
    }
}

/**
 * Schedule an event (Async)
 * Equivalent to wp_schedule_event()
 */
/** The schedule's keys are built from these two, so only a real time and a plain hook name reach it. */
function assertSchedulable(timestamp: any, hook: any): number {
    const ts = Number(timestamp);
    if (!Number.isSafeInteger(ts) || ts < 0) throw new Error('Cron schedule denied: the timestamp is not a time.');
    if (typeof hook !== 'string' || !/^[A-Za-z0-9_:./-]{1,200}$/.test(hook)) throw new Error('Cron schedule denied: invalid hook name.');
    return ts;
}

/**
 * An event a PLUGIN schedules never replaces one it does not own (a core event, or another plugin's): the
 * same (time, hook, args) slot taken by someone else is refused rather than silently handed over, which
 * would make that event run only the newcomer's callbacks.
 */
function assertSlotOwnedBy(events: any, timestamp: number, key: string, pluginSlug: string | null): void {
    if (!pluginSlug) return;
    const at = events[timestamp];
    const cur = at && Object.prototype.hasOwnProperty.call(at, key) ? at[key] : undefined;
    if (cur && (cur.pluginSlug || null) !== pluginSlug) {
        throw new Error('🛡️ Cron schedule denied: that event belongs to someone else.');
    }
}

async function scheduleEvent(timestamp: any, recurrence: any, hook: any, args = []) {
    timestamp = assertSchedulable(timestamp, hook);
    // A recurrence is the NAME of a schedule (hourly, daily, or one registered with addSchedule — possibly
    // later, which is why it is not looked up here): a short plain name, never an arbitrary value stored as is.
    // null / false / undefined = no recurrence (a one-off event scheduled through this entry point).
    if (recurrence != null && recurrence !== false && (typeof recurrence !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(recurrence))) {
        throw new Error('Cron schedule denied: invalid recurrence name.');
    }
    const events = await getCronEventsForWrite();
    const pluginSlug = getCurrentPlugin();
    assertCronCapacity(events, pluginSlug, args);

    if (!events[timestamp]) {
        events[timestamp] = {};
    }

    const key = `${hook}_${JSON.stringify(args)}`;
    assertSlotOwnedBy(events, timestamp, key, pluginSlug);
    events[timestamp][key] = {
        hook,
        args,
        schedule: recurrence,
        interval: schedules[recurrence]?.interval || 0,
        // Record the scheduling plugin so the fired event only runs ITS callbacks (not core hooks).
        pluginSlug
    };

    await updateOption('cron', events);
    return true;
}

/**
 * Schedule a single event (Async)
 * Equivalent to wp_schedule_single_event()
 */
async function scheduleSingleEvent(timestamp: any, hook: any, args = []) {
    timestamp = assertSchedulable(timestamp, hook);
    const events = await getCronEventsForWrite();
    const pluginSlug = getCurrentPlugin();
    assertCronCapacity(events, pluginSlug, args);

    if (!events[timestamp]) {
        events[timestamp] = {};
    }

    const key = `${hook}_${JSON.stringify(args)}`;
    assertSlotOwnedBy(events, timestamp, key, pluginSlug);
    events[timestamp][key] = {
        hook,
        args,
        schedule: false,
        pluginSlug
    };

    await updateOption('cron', events);
    return true;
}

/**
 * Unschedule an event (Async)
 * Equivalent to wp_unschedule_event()
 */
async function unscheduleEvent(timestamp: any, hook: any, args = []) {
    const events = await getCronEventsForWrite();
    const key = `${hook}_${JSON.stringify(args)}`;

    if (events[timestamp] && events[timestamp][key]) {
        delete events[timestamp][key];

        if (Object.keys(events[timestamp]).length === 0) {
            delete events[timestamp];
        }

        await updateOption('cron', events);
        return true;
    }

    return false;
}

/**
 * Clear all scheduled hooks (Async)
 * Equivalent to wp_clear_scheduled_hook()
 */
async function clearScheduledHook(hook: any, args = null) {
    const events = await getCronEventsForWrite();
    let cleared = false;

    // Iterate efficiently
    for (const timestamp of Object.keys(events)) {
        for (const key of Object.keys(events[timestamp])) {
            const event = events[timestamp][key];

            if (event.hook === hook) {
                if (args === null || JSON.stringify(event.args) === JSON.stringify(args)) {
                    delete events[timestamp][key];
                    cleared = true;
                }
            }
        }

        if (Object.keys(events[timestamp]).length === 0) {
            delete events[timestamp];
        }
    }

    if (cleared) {
        await updateOption('cron', events);
    }

    return cleared;
}

/**
 * Get next scheduled time for a hook (Async)
 * Equivalent to wp_next_scheduled()
 */
async function nextScheduled(hook: any, args = []) {
    const events = await getOption('cron', {});
    const key = `${hook}_${JSON.stringify(args)}`;

    for (const timestamp of Object.keys(events).sort()) {
        if (events[timestamp][key]) {
            return parseInt(timestamp);
        }
    }

    return false;
}

/**
 * Run cron jobs due. Wrapped in a distributed leader lock so that with N backend nodes a given due
 * event fires on exactly ONE node per tick — otherwise every node would run the same backup / ACME
 * renewal / plugin job (duplicate backups, duplicate Let's Encrypt orders). On SQLite (single host)
 * the lock is a no-op, so single-node behavior is unchanged.
 */
async function runCron() {
    const distLock = require('./dist-lock');
    // Single-runner across nodes. The lease is HEARTBEAT-renewed for the whole run, so a long job
    // (full backup, ACME renewal) is never preempted and can't double-run on another node.
    await distLock.runAsLeader('wordjs:cron', { ttlMs: 90000, renewMs: 30000 }, () => runCronInner());
    // Multisite: every other active site's own events, each in its own context (one at a time). A no-op
    // on a single site. Each site has its own leader lease, kept in that site's database (dist-lock goes
    // through the site-routed dbAsync): on a multi-node network over Postgres or MySQL one node runs a
    // given site's due events, and a slow site never holds back another site's leader.
    await require('./network-sites').forEachSecondarySite('cron', () =>
        distLock.runAsLeader('wordjs:cron', { ttlMs: 90000, renewMs: 30000 }, () => runCronInner()));
}

/**
 * Multisite: the hooks an event of a site other than the main one may run. A plugin's own event runs
 * there (only that site's worker of the plugin answers it — core/hooks doActionForPlugin). Of the core
 * jobs, only those that act on the site's own data run; the others (backups, version checks,
 * certificates, maintenance) act on the main site's database and files — an event naming one of them on
 * another site is dropped, not run.
 */
const SECONDARY_SITE_CRON_HOOKS = new Set(['publish_future_post', 'wordjs_analytics_prune', 'wordjs_record_retention_prune', 'wordjs_collab_sweep', 'wordjs_scheduled_backup', 'wordjs_link_check', 'wordjs_link_check_run']);

/**
 * The recurring core events of a site other than the main one, scheduled when the site is prepared
 * (core/network-sites): its collaboration rooms' sweep, its analytics retention and its own backups (per
 * its own Settings → Backups schedule). Idempotent, like initDefaultCronEvents.
 */
async function initSiteCronEvents(): Promise<void> {
    try {
        if (!(await nextScheduled('wordjs_collab_sweep'))) await scheduleEvent(Date.now(), 'hourly', 'wordjs_collab_sweep');
        const { HOOK: ANALYTICS_PRUNE_HOOK } = require('./analytics-retention');
        if (!(await nextScheduled(ANALYTICS_PRUNE_HOOK))) await scheduleEvent(Date.now(), 'daily', ANALYTICS_PRUNE_HOOK);
        const { HOOK: RECORD_PRUNE_HOOK } = require('./record-retention');
        if (!(await nextScheduled(RECORD_PRUNE_HOOK))) await scheduleEvent(Date.now(), 'daily', RECORD_PRUNE_HOOK);
        const backupFreq = await getOption('backup_schedule', 'off');
        if (backupFreq !== 'off' && !(await nextScheduled('wordjs_scheduled_backup'))) {
            await scheduleEvent(Date.now(), backupFreq, 'wordjs_scheduled_backup');
        }
        await require('./link-check').initLinkCheckSchedule();
    } catch (e) {
        log.error({ err: e }, 'Failed to init the site cron events');
    }
}
function cronHookAllowedHere(event: any): boolean {
    if (!require('./multisite-guards').onSecondarySite()) return true;
    if (event.pluginSlug) return true;
    return SECONDARY_SITE_CRON_HOOKS.has(String(event.hook));
}

/**
 * The core events of a site other than the main one that never reach plugin or theme code (no hook a
 * plugin can listen to fires during them), so they run without starting the site's workers.
 */
const WORKERLESS_CRON_HOOKS = new Set(['wordjs_analytics_prune', 'wordjs_record_retention_prune', 'wordjs_collab_sweep', 'wordjs_scheduled_backup', 'wordjs_link_check', 'wordjs_link_check_run']);

/** Start the current site's workers if a due event of this pass may need them (no-op on the main site). */
async function wakeForDueEvents(events: any, timestamps: string[], now: number): Promise<void> {
    if (!require('./multisite-guards').onSecondarySite()) return;
    const needs = timestamps.some((timestamp) => parseInt(timestamp) <= now && Object.values(events[timestamp] || {}).some((event: any) =>
        event && cronHookAllowedHere(event) && (event.pluginSlug || !WORKERLESS_CRON_HOOKS.has(String(event.hook)))));
    if (needs) await require('./site-workers').wake(require('./site-context').currentSiteId());
}

async function runCronInner() {
    const now = Date.now();
    const events = await getOption('cron', {});

    // Defense-in-depth for the 'cron' option (writes are already blocked through the options bridge):
    // if the stored blob is ever poisoned, an event may carry a pluginSlug pointing at another plugin.
    // Resolve the currently-active plugins once; an event whose pluginSlug is set but NOT active is
    // skipped (its code isn't even loaded — running its hooks in a foreign context would be the exploit).
    let activeSet: Set<string> | null;
    try { activeSet = new Set(await require('./plugins').getActivePlugins()); } catch { activeSet = null; }

    // Snapshot timestamps once so we don't iterate over reschedules created in this pass.
    const timestamps = Object.keys(events);
    // Track the (timestamp,key) pairs we executed so we can delete them from the FRESH copy below,
    // and collect reschedules to merge after the loop. We deliberately do NOT write back our stale
    // in-memory `events`: a concurrent scheduleEvent() could land between our read and write and be
    // lost. Instead we re-read fresh at the end and apply only our own deltas.
    const executed: Array<{ timestamp: string; key: string }> = [];
    const reschedules: any[] = [];

    // Multisite: a site whose workers stopped while it was idle starts them before a due event that may
    // reach plugin or theme code runs (core/site-workers), so the event is not lost on them.
    await wakeForDueEvents(events, timestamps, now);

    for (const timestamp of timestamps) {
        if (parseInt(timestamp) > now) continue;

        for (const key of Object.keys(events[timestamp])) {
            const event = events[timestamp][key];

            if (!cronHookAllowedHere(event)) {
                log.warn(`Cron: removing event '${event.hook}' — it is not available on this site of the network.`);
                executed.push({ timestamp, key });
                continue;
            }
            try {
                // SECURITY: a plugin-scheduled event runs ONLY that plugin's own callbacks, in its
                // context — so a plugin cannot schedule a CORE hook with attacker args to trigger core
                // code. Core-scheduled events (no pluginSlug) dispatch normally.
                if (event.pluginSlug) {
                    if (activeSet && !activeSet.has(String(event.pluginSlug))) {
                        // Don't run it (its code isn't loaded) AND remove it from the store — leaving it
                        // would warn + re-skip every tick forever and hold a slot toward MAX_CRON_EVENTS_TOTAL.
                        log.warn(`Cron: removing event '${event.hook}' for unknown/inactive plugin '${event.pluginSlug}'.`);
                        executed.push({ timestamp, key });
                        continue;
                    }
                    await doActionForPlugin(event.hook, event.pluginSlug, ...(event.args || []));
                } else {
                    await doAction(event.hook, ...(event.args || []));
                }
                log.info(`Cron: Executed ${event.hook}`);
            } catch (error) {
                log.error({ err: error }, `Cron error for ${event.hook}`);
            }

            executed.push({ timestamp, key });

            // Reschedule if recurring. Resolve the interval at RUN time from the live schedules map so
            // custom schedules (registered via addSchedule after the event was stored) recur correctly.
            if (event.schedule) {
                const interval = schedules[event.schedule]?.interval;
                if (interval) {
                    const nextTime = now + interval;
                    // Persist the resolved interval so downstream code relying on event.interval stays valid.
                    reschedules.push({ nextTime: String(nextTime), key, event: { ...event, interval } });
                } else if (event.schedule !== 'off') {
                    // 'off' (interval 0) is intentionally non-recurring; anything else with an
                    // unresolvable interval is a misconfiguration worth flagging.
                    log.warn(`Cron: recurring event '${event.hook}' has schedule '${event.schedule}' but no resolvable interval — not rescheduled.`);
                }
            }
        }
    }

    if (executed.length === 0 && reschedules.length === 0) {
        return;
    }

    // Re-read a FRESH copy so concurrent scheduleEvent()/unscheduleEvent() writes aren't clobbered.
    const fresh = await getOption('cron', {});

    // Delete exactly the events we just executed.
    for (const { timestamp, key } of executed) {
        if (fresh[timestamp]) {
            delete fresh[timestamp][key];
            if (Object.keys(fresh[timestamp]).length === 0) {
                delete fresh[timestamp];
            }
        }
    }

    // Merge our reschedules into the fresh copy.
    for (const { nextTime, key, event } of reschedules) {
        if (!fresh[nextTime]) {
            fresh[nextTime] = {};
        }
        fresh[nextTime][key] = event;
    }

    await updateOption('cron', fresh);
}

/**
 * Start cron system
 */
function startCron(intervalMs = 60000) {
    if (cronTimer) {
        clearInterval(cronTimer);
    }

    cronTimer = setInterval(runCron, intervalMs);
    log.info(`   ⏰ Cron started (checking every ${intervalMs / 1000}s)`);

    // Run immediately
    runCron(); // Async call, but we don't await it here to not block startup
}

/** Whether this process runs the cron loop (startCron was called and stopCron was not). */
function isCronRunning(): boolean {
    return cronTimer !== null;
}

/**
 * Stop cron system
 */
function stopCron() {
    if (cronTimer) {
        clearInterval(cronTimer);
        cronTimer = null;
    }
}

/**
 * Register a cron job handler
 */
function registerCronJob(name: any, callback: any) {
    cronJobs.set(name, callback);
}

/**
 * When the next backup should run. PURE (takes `now`, touches no DB/clock) so the branch that once
 * shipped a bug is unit-testable. The bug: for `weekly` when today is the target day but the time has
 * already passed, the old code set daysUntilTarget = 7 in a branch whose sibling was the ONLY one that
 * called setDate — so the 7 was never applied and the backup silently stayed on today.
 */
function computeNextBackupRun(frequency: any, time: any, day: any, now: Date): Date {
    const nextRun = new Date(now.getTime());
    let [hours, minutes] = String(time).split(':').map(Number);
    // Guard against malformed/empty backup_time producing NaN -> Invalid Date.
    if (Number.isNaN(hours) || Number.isNaN(minutes)) { hours = 3; minutes = 0; }
    nextRun.setHours(hours, minutes, 0, 0);

    if (frequency === 'weekly') {
        const currentDay = nextRun.getDay(); // 0 = Sunday
        let daysUntilTarget = day - currentDay;
        if (daysUntilTarget < 0) daysUntilTarget += 7;
        // Today is the target day but the time has passed → next week. (=== 0 with time still ahead
        // means keep today.)
        if (daysUntilTarget === 0 && nextRun.getTime() <= now.getTime()) daysUntilTarget = 7;
        // Apply the shift — MUST run for the 7-day case too (that was the bug).
        if (daysUntilTarget > 0) nextRun.setDate(nextRun.getDate() + daysUntilTarget);
    } else if (nextRun.getTime() <= now.getTime()) {
        // Time has passed for today (daily/hourly fallback).
        if (frequency === 'hourly') nextRun.setHours(nextRun.getHours() + 1);
        else nextRun.setDate(nextRun.getDate() + 1); // daily / twicedaily / etc → tomorrow
    }
    return nextRun;
}

/**
 * Reschedule backup job based on frequency
 * ('hourly', 'daily', 'weekly', 'off')
 */
async function rescheduleBackup(frequency?: any) {
    if (!frequency) frequency = await getOption('backup_schedule', 'daily');
    const time = await getOption('backup_time', '00:00'); // Default midnight
    const day = parseInt(await getOption('backup_day', '1')); // Default Monday (1)

    log.info({ day }, `⏰ Cron: Rescheduling backup to '${frequency}' at '${time}' (Day: ${day})`);

    // 1. Clear existing generic backup hook
    await clearScheduledHook('wordjs_scheduled_backup');
    // Also clear legacy name if exists (backward compat)
    await clearScheduledHook('wordjs_daily_backup');

    if (frequency === 'off' || !schedules[frequency]) {
        log.info('   Create backup schedule disabled.');
        return;
    }

    // 2. Calculate Start Time — the date math is a PURE helper (computeNextBackupRun) so the
    // reschedule logic can be tested without a DB or a live clock. It had a real bug once (see below).
    const nextRun = computeNextBackupRun(frequency, time, day, new Date());

    await scheduleEvent(nextRun.getTime(), frequency, 'wordjs_scheduled_backup');
    log.info(`   Next backup scheduled: ${nextRun.toISOString()}`);
}

/**
 * Initialize default cron events
 * Now handles async nature
 */
async function initDefaultCronEvents() {
    // Required here rather than at module load: core/audit reaches the database, and this module is
    // imported by the plugin API surface long before the DB is up.
    const { AUDIT_PRUNE_HOOK } = require('./audit');

    try {
        // Schedule version check (daily)
        if (!(await nextScheduled('wordjs_version_check'))) {
            await scheduleEvent(Date.now(), 'daily', 'wordjs_version_check');
        }

        // Schedule database maintenance (weekly)
        if (!(await nextScheduled('wordjs_db_maintenance'))) {
            await scheduleEvent(Date.now(), 'weekly', 'wordjs_db_maintenance');
        }

        // Check Backup Schedule preference
        const backupFreq = await getOption('backup_schedule', 'daily');
        if (backupFreq !== 'off') {
            const hasScheduled = await nextScheduled('wordjs_scheduled_backup');
            const hasLegacy = await nextScheduled('wordjs_daily_backup');

            // Migration: If legacy exists but new doesn't, or if nothing exists
            if (!hasScheduled) {
                if (hasLegacy) await clearScheduledHook('wordjs_daily_backup');
                await scheduleEvent(Date.now(), backupFreq, 'wordjs_scheduled_backup');
            }
        }

        // Schedule TLS certificate auto-renewal check. Twice daily is the standard ACME cadence
        // (certbot's default); the handler only renews when the cert is within its renewal window,
        // so this cadence never risks Let's Encrypt rate limits.
        if (!(await nextScheduled('wordjs_cert_renewal'))) {
            await scheduleEvent(Date.now(), 'twicedaily', 'wordjs_cert_renewal');
        }

        // Barrido de salas de edición colaborativa huérfanas (Verso F8). Una sala se retira sola
        // cuando se vacía, pero un nodo que muere de golpe (kill -9, corte de luz) deja su estado de
        // sesión sin retirar y nadie más lo observa. Esto lo recoge por ANTIGÜEDAD, que es lo único
        // fiable en multinodo: un contador cooperativo lo deja mentiroso justo el proceso que muere.
        if (!(await nextScheduled('wordjs_collab_sweep'))) {
            await scheduleEvent(Date.now(), 'hourly', 'wordjs_collab_sweep');
        }

        // Audit-log retention (daily). The audit table is append-only for the application and, until
        // this event existed, nothing ever removed a row from it — while the login routes now write to
        // it on every attempt, successful or not. The prune itself lives in core/audit (next to the
        // table's only other writer); this is where it gets a clock. runCron already holds a
        // distributed leader lease, so on N nodes the prune runs on exactly one of them per tick.
        if (!(await nextScheduled(AUDIT_PRUNE_HOOK))) {
            await scheduleEvent(Date.now(), 'daily', AUDIT_PRUNE_HOOK);
        }

        await require('./link-check').initLinkCheckSchedule();
    } catch (e) {
        log.error({ err: e }, 'Failed to init cron events');
    }

    // Register Actions Implementation

    // 1. Backup Action
    addAction('wordjs_scheduled_backup', async () => {
        const autoBackup = await getOption('auto_backup', 'yes'); // redundancy check
        if (autoBackup === 'yes' || autoBackup === true) {
            log.info('⏰ Running scheduled backup...');
            const { createBackup } = require('./backup');
            try {
                await createBackup();
            } catch (e) {
                log.error({ err: e }, 'Backup failed');
            }
        }
    });

    // 2b. TLS certificate auto-renewal (ACME / Let's Encrypt). Single backend process => runs once.
    addAction('wordjs_cert_renewal', async () => {
        try {
            const certManager = require('./cert-manager');
            const result = await certManager.renewIfDue();
            if (result && result.ok) {
                log.info(`⏰ ACME: certificate renewed for ${result.domain}`);
            } else if (result && !result.skipped) {
                log.warn({ err: result.error }, '⏰ ACME: renewal not completed');
            }
        } catch (e) {
            log.error({ err: e }, 'ACME auto-renewal error');
        }
        // Multisite: every other site's own certificate (core/site-certs), from this one leader.
        try {
            const sites = await require('./site-certs').renewSiteCertificatesIfDue();
            if (sites.issued.length) log.info(`⏰ ACME: site certificates issued for ${sites.issued.join(', ')}`);
            if (sites.failed.length) log.warn(`⏰ ACME: site certificates not issued for ${sites.failed.join(', ')}`);
        } catch (e) {
            log.error({ err: e }, 'ACME site certificates renewal error');
        }
    });

    // 2c. Salas colaborativas huérfanas: se retira SOLO estado de sesión (`collab_docs`/`collab_ops`),
    // nunca contenido — el `_puck_data` del post lo escribe el editor por su ruta de siempre.
    addAction('wordjs_collab_sweep', async () => {
        try {
            const retired = await require('./collab-rooms').sweepIdleRooms();
            if (retired > 0) log.info(`⏰ colaboración: ${retired} sala(s) inactiva(s) retirada(s)`);
        } catch (e) {
            log.error({ err: e }, 'Barrido de salas colaborativas fallido');
        }
    });

    // 2d. Audit-log retention. The handler never throws (see core/audit.runAuditRetention) — a prune
    // that fails must not take down the tick that also runs the scheduled backup.
    addAction(AUDIT_PRUNE_HOOK, async () => {
        await require('./audit').runAuditRetention();
    });

    // 3. React to Option Updates
    addAction('updated_option', async (name: any, value: any) => {
        if (name === 'backup_schedule') {
            await rescheduleBackup(value);
        }
        if (name === 'backup_time' || name === 'backup_day') {
            await rescheduleBackup();
        }
    });
}

module.exports = {
    addSchedule,
    getSchedules,
    scheduleEvent, // Exposed API
    scheduleSingleEvent, // Exposed API
    unscheduleEvent, // Exposed API
    clearScheduledHook, // Exposed API
    nextScheduled,
    runCron,
    startCron,
    stopCron,
    isCronRunning,
    registerCronJob,
    initDefaultCronEvents,
    initSiteCronEvents,
    computeNextBackupRun, // pure; exported for the reschedule regression test
};
