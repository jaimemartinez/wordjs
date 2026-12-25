const { dbAsync } = require('../config/database'); // Use generic DB wrapper
const { v4: uuidv4 } = require('uuid');

class Analytics {
    tableName: string;

    constructor() {
        this.tableName = 'wordjs_analytics';
        // Auto-init removed to prevent race condition
    }

    /** @param db another connection, for the tests that run on every engine. */
    async init(db: any = dbAsync) {

        // Use dbAsync directly
        // Simple schema: One row per event or aggregated? 
        // For Scale: Aggregated by hour/day is better. 
        // For MVP: Log events (id, type, target, ip, timestamp)

        await db.run(`
            CREATE TABLE IF NOT EXISTS ${this.tableName} (
                id VARCHAR(36) PRIMARY KEY,
                type VARCHAR(50) NOT NULL, -- 'page_view', 'api_call', 'engagement'
                resource VARCHAR(255), -- '/hello-world' or 'post_123'
                visitor_ip VARCHAR(64), -- Anonymized hash likely
                user_id VARCHAR(36), -- NULL if guest
                metadata TEXT, -- JSON extra data
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        // Index for faster range queries
        await db.run(`CREATE INDEX IF NOT EXISTS idx_analytics_date ON ${this.tableName}(created_at)`);
    }

    /**
     * Track an event
     */
    async track({ type, resource, user_id = null, ip = null, metadata = {} }: any) {
        const id = uuidv4();

        // PRIVACY: Anonymize IP
        let visitor_ip = '0.0.0.0';
        if (ip) {
            const crypto = require('crypto');
            // Rotates daily for privacy. Keyed with a secret that is not in the database: unkeyed, whoever
            // reads this table could walk the whole IPv4 space and recover every address.
            const date = new Date().toISOString().split('T')[0];
            visitor_ip = crypto.createHmac('sha256', `${require('../config/app').jwt.secret}|visitor-ip`).update(`${ip}-${date}`).digest('hex').substring(0, 16);
        }

        await dbAsync.run(
            `INSERT INTO ${this.tableName} (id, type, resource, visitor_ip, user_id, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
            [id, type, resource, visitor_ip, user_id, JSON.stringify(metadata)]
        );

        return id;
    }

    /** The traffic report of a period (core/analytics-report). */
    async getReport(period: { from?: unknown; to?: unknown } = {}) {
        return require('../core/analytics-report').trafficReport(period);
    }

    /**
     * The dashboard chart: one entry per calendar day of the site, oldest first, today last. Days without
     * events are there with zeros.
     *
     * Grouped by DATE. It used to be grouped by weekday name, so a 30-day chart had seven bars and each one
     * added four or five different days together.
     *
     * @param {string} period 'weekly' (7 days) | anything else (30 days)
     * @param now test seam: the instant "today" is taken from.
     */
    async getStats(period = 'weekly', now: number = Date.now()) {
        const weekly = period === 'weekly';
        const count = weekly ? 7 : 30;
        const { PUBLIC_VIEW, PUBLIC_VIEW_VALUES } = require('../core/analytics-report');
        const { siteDate, shiftDate, siteDays, aggregateByDay, databaseClockOffsetMs } = require('../core/analytics-days');

        const today = await siteDate(now);
        const days = await siteDays(shiftDate(today, 1 - count), count, await databaseClockOffsetMs());
        const rows = await aggregateByDay(dbAsync, this.tableName, days,
            "COUNT(*) AS events, SUM(CASE WHEN type = 'page_view' THEN 1 ELSE 0 END) AS views",
            `(type <> 'page_view' OR (${PUBLIC_VIEW}))`, PUBLIC_VIEW_VALUES);

        // The label is unique within the chart: a weekday names one day of a week, not of a month.
        const label: Intl.DateTimeFormatOptions = weekly ? { weekday: 'short' } : { month: 'short', day: 'numeric' };
        return days.map((day: any, i: number) => {
            const traffic = Number(rows[i].views) || 0;   // PostgreSQL returns counts as strings
            return {
                name: new Date(`${day.date}T00:00:00Z`).toLocaleDateString(undefined, { ...label, timeZone: 'UTC' }),
                date: day.date,
                traffic,
                engagement: (Number(rows[i].events) || 0) - traffic,   // 'comment', 'login', etc
            };
        });
    }
}

module.exports = new Analytics();
