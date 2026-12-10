import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BY_COMMAND, byAgent, type BoxEvent, type BoxEventKind, type BoxFacts } from "../src/core/box-log.ts";
import { addDays, civilOf } from "../src/core/calendar.ts";
import { statsReport, type StatsQuery } from "../src/core/stats-report.ts";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { ATTACHED_LIFE_CAP, BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";

const LIVES = Number(process.argv[2] ?? ATTACHED_LIFE_CAP);
const TIME_ZONE = "Europe/London";
const HOUR = 60 * 60_000;
const OSES = ["linux", "linux", "linux", "macos", "windows"];
const BACKENDS = ["docker", "proxmox-lxc", "hetzner", "boat"];
const PROJECTS = 12;
const THREADS = 997;

function timed<T>(work: () => T): { result: T; ms: number } {
  const started = performance.now();
  const result = work();
  return { result, ms: Math.round(performance.now() - started) };
}

const folder = mkdtempSync(join(tmpdir(), "bb-box-stats-"));
let handle: Database.Database | null = null;
const database = () => (handle?.open ? handle : (handle = new Database(join(folder, "data.db"))));
const files = openBoxFiles({ database: database as never }, { log: BOX_LOG_MIGRATIONS, history: [] });
const db = database();
db.pragma("boxlog.max_page_count = 1000000");
const first = Date.parse("2025-01-01T00:00:00Z");
let now = first + LIVES * HOUR + 50 * 60_000;
const log = new BoxLogStore({ file: files.log, rowCap: 1_000_000, lifeCap: 1_000_000, now: () => now, timeZone: () => TIME_ZONE });
db.transaction(() => {
  for (let n = 0; n < LIVES; n++) {
    const box = `bx${String(n).padStart(12, "0")}`;
    const thread = `thr_${String(n % THREADS).padStart(10, "0")}`;
    const at = first + n * HOUR;
    const facts: BoxFacts = {
      backend: BACKENDS[n % BACKENDS.length]!,
      kind: "linux",
      os: OSES[n % OSES.length]!,
      size: { cores: 2 << n % 3, memoryMiB: 4096 << n % 3, diskGiB: 20, gpu: "none" },
      thread,
      project: `prj_${String(n % PROJECTS).padStart(8, "0")}`,
      from: n % 3 ? "cold" : "fork",
      price: null,
      provider: "claude-code",
      model: "a-model",
    };
    const write = (minutes: number, kind: BoxEventKind, more: Partial<BoxEvent> = {}) => log.record({ box, thread, name: "amber-fox", at: at + minutes * 60_000, kind, by: byAgent(thread), ...more });
    write(0, "made", { power: "running", facts });
    write(1, "ready");
    write(10, "stopped", { power: "stopped", by: BY_COMMAND });
    write(15, "started", { power: "running", by: BY_COMMAND });
    write(50, "released", { power: "none" });
  }
})();
db.exec("DELETE FROM boxlog.box_events");
const to = civilOf(now, TIME_ZONE);
const query = (more: Partial<StatsQuery>): StatsQuery => ({ from: addDays(to, -29), to, by: "day", group: null, filters: {}, ...more });
const report = (more: Partial<StatsQuery>) => timed(() => statsReport(log.statsData(), query(more), now, TIME_ZONE)).ms;
const before = { read: timed(() => log.statsData()).ms, thirtyDays: report({}), allByMonth: report({ from: "all", by: "month" }), allByMonthByOs: report({ from: "all", by: "month", group: "os" }) };
const fold = timed(() => log.prune(new Set()));
const after = { read: timed(() => log.statsData()).ms, thirtyDays: report({}), allByMonth: report({ from: "all", by: "month" }), allByMonthByOs: report({ from: "all", by: "month", group: "os" }) };
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS count FROM boxlog.${table}`).get() as { count: number }).count;
const monthRows = count("box_months");
const months = (db.prepare("SELECT COUNT(DISTINCT month) AS count FROM boxlog.box_months").get() as { count: number }).count;
const sizeOf = (table: string) => (db.prepare("SELECT SUM(pgsize) AS bytes FROM dbstat('boxlog') WHERE name = ? OR name LIKE ?").get(table, `sqlite_autoindex_${table}%`) as { bytes: number | null }).bytes ?? 0;
console.log(
  JSON.stringify({
    lives: LIVES,
    reportMsBeforeFold: before,
    foldMs: fold.ms,
    livesLeft: count("box_lives"),
    spansLeft: count("box_spans"),
    months,
    monthRows,
    monthBytesPerMonth: Math.round((sizeOf("box_months") + sizeOf("box_month_peaks")) / Math.max(1, months)),
    reportMsAfterFold: after,
    sqlite: (db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v,
    node: process.version,
  }),
);
db.close();
rmSync(folder, { recursive: true, force: true });
