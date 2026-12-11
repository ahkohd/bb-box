import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BY_COMMAND, byAgent, type BoxEvent, type BoxEventKind, type BoxFacts } from "../src/core/box-log.ts";
import { openBoxFiles } from "../src/plugin/attached-files.ts";
import { BOX_LOG_MIGRATIONS, BoxLogStore } from "../src/plugin/box-log-store.ts";

const LIVES = Number(process.argv[2] ?? 20_000);
const STARTS_PER_LIFE = [0, 1, 3];
const STATS_BUDGET_BYTES = 12 * 1024 * 1024;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function idOf(prefix: string, length: number, n: number): string {
  let text = "";
  let rest = n * 2_654_435_761;
  for (let i = 0; i < length; i++) {
    text += ALPHABET[Math.abs(rest) % ALPHABET.length];
    rest = Math.floor(rest / ALPHABET.length) + i * 7_919;
  }
  return `${prefix}${text}`;
}

function measured(startsPerLife: number): { bytesPerLife: number; spansPerLife: number } {
  const folder = mkdtempSync(join(tmpdir(), "bb-box-lives-"));
  let handle: Database.Database | null = null;
  const database = () => (handle?.open ? handle : (handle = new Database(join(folder, "data.db"))));
  const files = openBoxFiles({ database: database as never }, { log: BOX_LOG_MIGRATIONS, history: [] });
  const db = database();
  db.pragma("boxlog.max_page_count = 1000000");
  const used = () => {
    db.exec("DELETE FROM boxlog.box_events");
    db.exec("VACUUM boxlog");
    const pages = Number(db.pragma("boxlog.page_count", { simple: true })) - Number(db.pragma("boxlog.freelist_count", { simple: true }));
    return pages * Number(db.pragma("boxlog.page_size", { simple: true }));
  };
  const empty = used();
  const log = new BoxLogStore({ file: files.log, rowCap: 1_000_000 });
  const hour = 60 * 60_000;
  db.transaction(() => {
    for (let n = 0; n < LIVES; n++) {
      const box = idOf("bx", 12, n);
      const thread = idOf("thr_", 10, n % 997);
      const at = n * hour;
      const facts: BoxFacts = {
        backend: "proxmox-lxc",
        kind: "linux-desktop",
        os: "linux",
        size: { cores: 8, memoryMiB: 16_384, diskGiB: 64, gpu: "shared" },
        thread,
        project: `${idOf("", 8, n % 31)}-${idOf("", 4, n % 37)}-${idOf("", 4, n % 41)}-${idOf("", 12, n % 43)}`,
        from: "cold",
        price: { is: "priced", perHour: 0.12, currency: "USD", bills: "running", rounds: "second" },
        provider: "claude-code",
        model: "claude-opus-5-5",
      };
      const write = (minutes: number, kind: BoxEventKind, more: Partial<BoxEvent> = {}) =>
        log.record({ box, thread, name: "amber-fox", at: at + minutes * 60_000, kind, by: byAgent(thread), ...more });
      write(0, "made", { power: "running", facts });
      write(1, "ready");
      for (let start = 0; start < startsPerLife; start++) {
        write(10 + start * 10, "stopped", { power: "stopped", by: BY_COMMAND });
        write(15 + start * 10, "started", { power: "running", by: BY_COMMAND });
      }
      write(50, "released", { power: "none" });
    }
  })();
  const bytes = used() - empty;
  const spans = (db.prepare("SELECT COUNT(*) AS count FROM boxlog.box_spans").get() as { count: number }).count;
  db.close();
  rmSync(folder, { recursive: true, force: true });
  return { bytesPerLife: bytes / LIVES, spansPerLife: spans / LIVES };
}

for (const starts of STARTS_PER_LIFE) {
  const { bytesPerLife, spansPerLife } = measured(starts);
  console.log(
    JSON.stringify({ lives: LIVES, spansPerLife, bytesPerLife: Math.round(bytesPerLife), livesIn12MB: Math.floor(STATS_BUDGET_BYTES / bytesPerLife), sqlite: (new Database(":memory:").prepare("SELECT sqlite_version() AS v").get() as { v: string }).v }),
  );
}
