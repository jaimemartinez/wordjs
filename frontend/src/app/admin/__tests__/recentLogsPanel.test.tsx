import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { logsAsText } from "../security/RecentLogsPanel";

// QA X1R-02: Security → Server shows the backend's recent log, so an administrator without a shell can
// read why something failed.
describe("Recent log panel", () => {
    it("downloads the lines as text, one per line", () => {
        const text = logsAsText([
            { seq: 1, time: "2026-12-22T10:00:00.000Z", level: "warn", msg: "slow query", module: "db", requestId: null, extra: "{\"ms\":900}" },
            { seq: 2, time: null, level: "error", msg: "mail failed", module: null, requestId: "r-1", extra: null },
        ]);
        expect(text).toBe("2026-12-22T10:00:00.000Z WARN [db] slow query {\"ms\":900}\nERROR mail failed\n");
    });

    it("is on the Security page and reads GET /system/server/logs", () => {
        const page = fs.readFileSync(path.join(__dirname, "..", "security", "page.tsx"), "utf8");
        expect(page).toMatch(/<RecentLogsPanel \/>/);
        const panel = fs.readFileSync(path.join(__dirname, "..", "security", "RecentLogsPanel.tsx"), "utf8");
        expect(panel).toMatch(/\/system\/server\/logs\?/);
    });
});
