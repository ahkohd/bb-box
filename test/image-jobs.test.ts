import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ImageRecord } from "../src/backends/images.ts";
import type { Backend, BackendImages, BackendStorage, Capacity, ImageBuild } from "../src/backends/types.ts";
import type { Versions } from "../src/backends/versions.ts";
import type { RefreshOptions, RefreshResult } from "../src/core/refresh.ts";
import { AUTOMATION, ImageJobs, singleBuildText, STOPPED_RUN_END_WAIT_MS } from "../src/plugin/images.ts";
import { imageLine } from "../src/plugin/views.ts";
import { MemoryStorage } from "./helpers.ts";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-10-03T02:00:00Z");
const [PINS, APP] = ["p".repeat(64), "a".repeat(64)];

const record = (days: number, changes: Partial<ImageRecord> = {}): ImageRecord => ({
  contract: 1,
  image: "standard",
  kind: "linux",
  arch: "x86_64",
  build: `build.${days}`,
  built: new Date(NOW - days * DAY).toISOString(),
  base: null,
  os: "Ubuntu 24.04.5 LTS",
  aptSnapshot: null,
  pins: PINS,
  bbApp: APP,
  tools: { node: "24.21.0" },
  nvidia: null,
  layer: null,
  sizeGiB: null,
  devices: null,
  ...changes,
});
const build = (ref: string, kind: string, rec: ImageRecord | null, changes: Partial<ImageBuild> = {}): ImageBuild => ({ ref, image: "standard", kind, build: rec?.build ?? null, record: rec, current: true, ...changes });

/** A backend with image operations whose builds are `builds`, and room unless `full`. */
function backend(id: string, builds: ImageBuild[], options: { boxes?: string[]; full?: string; boxless?: boolean; windows?: boolean; short?: string } = {}) {
  const removed: string[] = [];
  /** The boxes each room check counted besides the one asked about. */
  const pending: number[] = [];
  const images: BackendImages = {
    list: async () => ({ builds, boxes: options.boxes ?? [] }),
    box: async () => assert.fail("the job does not make boxes itself"),
    capture: async () => assert.fail("the job does not capture"),
    replace: async () => assert.fail("the job does not replace"),
    remove: async (ref) => void removed.push(ref),
    ...(options.boxless ? { build: async () => assert.fail("the job does not build") } : {}),
    ...(options.windows ? { windows: true } : {}),
    ...(options.short ? { room: async () => options.short! } : {}),
  };
  const capacity: Capacity = { ok: !options.full, message: options.full ?? null, warm: null, hosts: [] };
  const made = {
    id,
    label: id,
    nature: "virtual",
    images,
    kinds: () => [...new Set(builds.map((one) => one.kind))].map((kind) => ({ id: kind })),
    capacity: async (_kind: string, _size: unknown, others: readonly unknown[] = []) => (pending.push(others.length), capacity),
  } as unknown as Backend;
  return { backend: made, removed, pending };
}

const versions = (async () => ({ resolvedAt: "", following: true, aptSnapshot: { pinned: "", version: "" }, tools: [{ name: "node", arch: "x86_64", pinned: "24.21.0", version: "24.21.0", source: "", kept: null }], files: { "pins.json": "", "desktop-pins.tsv": "", "apt-snapshot": "" } })) as unknown as () => Promise<Versions>;

function jobs(backends: Backend[], options: { app?: string | { value: string }; fail?: string[]; clock?: { now: number }; follow?: { on: boolean }; gate?: (signal: AbortSignal) => Promise<void>; changes?: { count: number }; program?: (kind: string, backendId: string) => Promise<string | null>; storage?: BackendStorage; refreshEndsOnStop?: boolean; log?: (line: string) => void; offersKind?: (backendId: string, kind: string) => boolean } = {}) {
  const clock = options.clock ?? { now: NOW };
  const refreshed: string[] = [];
  const storage = options.storage ?? new MemoryStorage();
  const job = new ImageJobs({
    backends: () => backends,
    ...(options.offersKind ? { offersKind: options.offersKind } : {}),
    setup: "/plugin/setup",
    bbUrl: () => "https://bb.example.com",
    facts: { pins: async () => PINS, bbApp: async () => (typeof options.app === "object" ? options.app.value : (options.app ?? APP)), ...(options.program ? { program: options.program } : {}) },
    storage,
    ...(options.log ? { log: options.log } : {}),
    afterBbUpdates: () => options.follow?.on ?? false,
    changed: () => void (options.changes && options.changes.count++),
    now: () => clock.now,
    versions: versions as never,
    refresh: (async (refresh: RefreshOptions): Promise<RefreshResult> => {
      refreshed.push(`${refresh.current.ref}${refresh.replace === false ? " (try)" : ""}`);
      refresh.log?.("#7 [linux 3/9] RUN apt-get install");
      const stoppedMidBuild = await (options.gate?.(refresh.signal) ?? Promise.resolve()).then(
        () => false,
        (error: unknown) => {
          if (options.refreshEndsOnStop) return true;
          throw error;
        },
      );
      if (stoppedMidBuild) return { ok: false, build: null, checks: [], reason: "setup/docker/build.sh exited with a signal", output: ["a line"], seconds: 5 };
      clock.now += 60_000;
      const failed = options.fail?.includes(refresh.current.ref);
      return {
        ok: !failed,
        build: failed ? null : { ...refresh.current, build: `build.new-${refresh.current.ref}` },
        checks: [],
        reason: failed ? "The new build failed the kind's check: docker FAIL" : null,
        output: ["a line", "the last line"],
        seconds: 60,
      };
    }) as never,
  });
  return { job, refreshed, storage, clock };
}

test("an image is due when its guest program or prepare script is not the one this BB Box would build", async () => {
  const lxc = backend("proxmox-lxc", [
    build("9100", "linux", record(1, { program: "same" })),
    build("9101", "linux", record(1, { program: "other" })),
    build("9102", "linux", record(1)),
    build("9103", "linux", record(1, { program: null })),
  ]);
  const { job } = jobs([lxc.backend], { program: async () => "same" });
  const views = await job.list();
  assert.equal(views.find((view) => view.name === "proxmox-lxc/9100")?.due, null);
  assert.equal(views.find((view) => view.name === "proxmox-lxc/9101")?.due, "its guest program or prepare script changed");
  assert.equal(views.find((view) => view.name === "proxmox-lxc/9102")?.due, null, "an image built before the program was recorded ages out on its interval");
  assert.equal(views.find((view) => view.name === "proxmox-lxc/9103")?.due, null);
  assert.deepEqual(job.unlistable(), []);
  const down = backend("docker", []);
  down.backend.images!.list = async () => {
    throw new Error("docker on the machine did not answer");
  };
  const failed = jobs([down.backend]);
  assert.deepEqual(await failed.job.list(), []);
  assert.deepEqual(failed.job.unlistable(), ["docker did not list its images: docker on the machine did not answer"]);
});

test("a configured image built elsewhere is never a standard image the nightly run refreshes", async () => {
  const docker = backend("docker", [build("example.com/worker:1", "linux", record(400), { builtElsewhere: true }), build("bbbox/linux:1", "linux", record(400))]);
  const { job } = jobs([docker.backend]);
  assert.deepEqual((await job.list()).map((view) => view.name), ["docker/bbbox/linux:1"]);
});

test("the standard images say which versions of the followed tools they carry, counted by version, newest first", async () => {
  const lxc = backend("proxmox-lxc", [
    build("9100", "linux", record(1, { tools: { node: "24.21.0", codex: "0.173.0", "claude-code": "2.1.334" } })),
    build("9101", "linux-desktop-cpu", record(1, { tools: { codex: "0.173.0", chrome: "158.0.8100.1" } })),
    build("9102", "windows-desktop", record(1, { tools: { codex: "0.157.1" } }), { kind: "windows-desktop" }),
    build("7000", "linux", record(1, { tools: { codex: "0.99.0" } }), { image: "rust", current: false }),
  ], { windows: true });
  const { job } = jobs([lxc.backend]);
  assert.deepEqual(await job.carried(), [
    { name: "claude-code", version: "2.1.334", images: 1 },
    { name: "codex", version: "0.173.0", images: 2 },
    { name: "codex", version: "0.157.1", images: 1 },
    { name: "chrome", version: "158.0.8100.1", images: 1 },
  ]);
});

test("a 7-day image built a few minutes after a nightly run started is due on the seventh night, not the eighth", async () => {
  const run = Date.parse("2026-12-10T03:00:00Z");
  const builtAt = (daysBefore: number) => new Date(run - daysBefore * DAY + 5 * 60_000).toISOString();
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(0, { built: builtAt(7) })), build("9101", "linux", record(0, { built: builtAt(6) }))]);
  const { job } = jobs([lxc.backend], { clock: { now: run } });
  const due = Object.fromEntries((await job.list()).map((view) => [view.name, view.due]));
  assert.equal(due["proxmox-lxc/9100"], "it is 7 days old, and is rebuilt every 7 days", "built at 03:05 a week ago, due at 03:00");
  assert.equal(due["proxmox-lxc/9101"], null, "built 6 days ago");
});

test("a 7-day image is due only within 12 hours of its interval's end: one 6.4 days old waits for another night", async () => {
  const run = Date.parse("2026-12-10T03:00:00Z");
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(0, { built: new Date(run - 6.4 * DAY).toISOString() })), build("9101", "linux", record(0, { built: new Date(run - 6.6 * DAY).toISOString() }))]);
  const { job } = jobs([lxc.backend], { clock: { now: run } });
  const due = Object.fromEntries((await job.list()).map((view) => [view.name, view.due]));
  assert.equal(due["proxmox-lxc/9100"], null, "14.4 hours before its interval ends");
  assert.equal(due["proxmox-lxc/9101"], "it is 7 days old, and is rebuilt every 7 days", "9.6 hours before its interval ends");
});

test("images are due in 049's order: failing the doctor, past their interval, another BB app, other pins; Windows and project images wait (049)", async () => {
  const lxc = backend("proxmox-lxc", [
    build("9100", "linux", record(1)),
    build("9101", "linux-desktop-cpu", record(10)),
    build("9102", "linux-desktop-wayland-cpu", record(1, { pins: "o".repeat(64) })),
    build("9103", "linux-desktop", record(1, { contract: 0 })),
    build("9104", "windows-desktop", null),
    build("7000", "linux", record(1), { image: "rust", current: false }),
  ]);
  const tart = backend("tart", [build("mac1/bb-box-macos", "macos", record(20, { bbApp: null })), build("mac1/bb-box-linux", "linux-arm64", record(1, { bbApp: "b".repeat(64) }))]);
  const { job } = jobs([lxc.backend, tart.backend]);
  const views = await job.list();
  assert.deepEqual(
    views.map((view) => [view.name, view.due]),
    [
      ["proxmox-lxc/9103", "it fails the doctor"],
      ["proxmox-lxc/9101", "it is 10 days old, and is rebuilt every 7 days"],
      ["tart/mac1/bb-box-linux", "it has another build of BB's app than BB's server gives"],
      ["proxmox-lxc/9102", "it was built with other pins than this BB Box's"],
      ["proxmox-lxc/9100", null],
      ["tart/mac1/bb-box-macos", null],
    ],
    "a macOS image is due after a month, and BB's app does not count on it",
  );
});

test("a run removes what a run left, refreshes the due images most needed first, and says what became of each", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(1)), build("9101", "linux-desktop-cpu", record(10)), build("9103", "linux-desktop", record(1, { contract: 0 })), build("7005", "linux", record(0), { current: false })], { boxes: ["7004"] });
  const { job, refreshed, storage } = jobs([lxc.backend], { fail: ["9101"] });
  const result = await job.refreshAll();
  assert.deepEqual(lxc.removed, ["7004", "7005"], "an image box and a refresh's build left by a run that did not end");
  assert.deepEqual(refreshed, ["9103", "9101"]);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.lines.map((line) => [line.name, line.outcome, line.detail]),
    [
      ["proxmox-lxc/9103", "refreshed", "now build.new-9103, in 60 s"],
      ["proxmox-lxc/9101", "failed", "The new build failed the kind's check: docker FAIL"],
      ["proxmox-lxc/9100", "skipped", "not due"],
    ],
  );
  assert.equal((await storage.get<{ ok: boolean }>("images/state/proxmox-lxc/9101"))?.ok, false);
  assert.equal(await storage.get("images/lock"), undefined, "the lock goes");

  // The failed image waits until what it is built from changes; build tries it at once.
  const again = await job.refreshAll();
  assert.deepEqual(again.lines.find((line) => line.name === "proxmox-lxc/9101")?.outcome, "skipped");
  assert.match(again.lines.find((line) => line.name === "proxmox-lxc/9101")!.detail, /bb box images build proxmox-lxc\/9101 tries again$/);
  const tried = await job.build("proxmox-lxc/9101", { try: true, signal: AbortSignal.timeout(5_000) });
  assert.equal(tried.ok, false);
  assert.equal(refreshed.at(-1), "9101 (try)");
  await assert.rejects(job.build("proxmox-lxc/9999", { signal: AbortSignal.timeout(5_000) }), /There is no image proxmox-lxc\/9999\. bb box images list names them: /);
});

test("a failed image is tried again once BB's app changes, and an image waits when its host has no room", async () => {
  const lxc = backend("proxmox-lxc", [build("9101", "linux", record(10))]);
  const first = jobs([lxc.backend], { fail: ["9101"] });
  await first.job.refreshAll();
  const storage = first.storage;
  // Another build of BB's app, with what the first run recorded.
  const job = new ImageJobs({
    backends: () => [lxc.backend],
    setup: "/plugin/setup",
    bbUrl: () => null,
    facts: { pins: async () => PINS, bbApp: async () => "c".repeat(64) },
    storage,
    now: () => NOW,
    versions: versions as never,
    refresh: (async (refresh: RefreshOptions) => ({ ok: true, build: refresh.current, checks: [], reason: null, output: [], seconds: 1 })) as never,
  });
  assert.equal((await job.refreshAll()).lines[0]!.outcome, "refreshed");

  const full = backend("proxmox-lxc", [build("9101", "linux", record(10))], { full: "The node has 2 GiB of memory free." });
  const waiting = jobs([full.backend]);
  const result = await waiting.job.refreshAll();
  assert.deepEqual([result.lines[0]!.outcome, result.lines[0]!.detail], ["waiting", "no room for its build and trial boxes: The node has 2 GiB of memory free."]);
  assert.deepEqual(waiting.refreshed, []);
  const check = (await waiting.job.checks()).find((one) => one.id === "images.proxmox-lxc/9101")!;
  assert.match(check.detail, /waited: no room for its build and trial boxes: The node has 2 GiB of memory free\. It waits for the next night\.$/);
  assert.equal(result.ok, true, "waiting is not failing");
  assert.deepEqual(full.pending, [1], "room for a build box beside the trial box");

  // A backend that builds without a box, as Docker's build script does, needs room for the trial box alone.
  const docker = backend("docker", [build("bbbox/linux:1", "linux", record(10))], { full: "The host has 2 GiB of memory free.", boxless: true });
  const alone = await jobs([docker.backend]).job.refreshAll();
  assert.deepEqual([alone.lines[0]!.outcome, alone.lines[0]!.detail], ["waiting", "no room for its trial box: The host has 2 GiB of memory free."]);
  assert.deepEqual(docker.pending, [0]);

  // A backend with room for its boxes but not to build, as a host short of disk where it builds, waits too, saying why (053).
  const disk = backend("microsandbox", [build("bbbox/linux:1-arm64", "linux-arm64", record(10))], { boxless: true, short: "The Mac has 37 GiB free where msb keeps its images." });
  const short = jobs([disk.backend]);
  const skipped = await short.job.refreshAll();
  assert.deepEqual([skipped.lines[0]!.outcome, skipped.lines[0]!.detail], ["waiting", "no room for its build: The Mac has 37 GiB free where msb keeps its images."]);
  assert.deepEqual(short.refreshed, []);
  assert.equal(skipped.ok, true, "waiting is not failing");
  assert.match((await short.job.checks()).find((one) => one.id === "images.microsandbox/bbbox/linux:1-arm64")!.detail, /waited: no room for its build: The Mac has 37 GiB free where msb keeps its images\. It waits for the next night\.$/);
});

test("the failures the settings page's Status lists: each standard image whose last rebuild failed, with its kind, on a backend that is on; waiting is not failing, and a rebuild that passes clears it", async () => {
  const lxc = backend("proxmox-lxc", [build("9101", "linux-desktop-cpu", record(10)), build("9102", "linux", record(10))]);
  const on = { backends: [lxc.backend] };
  const { job, storage } = jobs(on.backends, { fail: ["9101"] });
  await job.refreshAll();
  await storage.set("images/state/docker/bbbox/linux:1", { at: NOW, ok: false, reason: "a backend since removed", build: null, seconds: 1, output: [], from: "x" });
  await storage.set("images/state/proxmox-lxc/9103", { at: NOW, ok: false, waiting: true, reason: "no room", build: null, seconds: 0, output: [], from: "x" });
  assert.deepEqual(await job.failures(), [{ name: "proxmox-lxc/9101", backend: "proxmox-lxc", kind: "linux-desktop-cpu", at: NOW + 60_000, reason: "The new build failed the kind's check: docker FAIL" }]);
  const passing = new ImageJobs({
    backends: () => on.backends,
    setup: "/plugin/setup",
    bbUrl: () => null,
    facts: { pins: async () => PINS, bbApp: async () => APP },
    storage,
    now: () => NOW,
    versions: versions as never,
    refresh: (async (refresh: RefreshOptions) => ({ ok: true, build: refresh.current, checks: [], reason: null, output: [], seconds: 1 })) as never,
  });
  await passing.build("proxmox-lxc/9101", { signal: AbortSignal.timeout(5_000) });
  assert.deepEqual(await passing.failures(), []);
});

test("a run starts no image after its time limit, and one run at a time", async () => {
  const lxc = backend("proxmox-lxc", [build("9101", "linux", record(10)), build("9102", "linux", record(11))]);
  const { job, refreshed, storage } = jobs([lxc.backend]);
  const limited = await job.refreshAll({ limitMs: 0 });
  assert.deepEqual(limited.lines.map((line) => line.outcome), ["not started", "not started"]);
  assert.deepEqual(refreshed, []);
  const [a, b] = [job.refreshAll(), job.refreshAll()];
  assert.equal(a, b, "a second call joins the run");
  await a;
  await storage.set("images/lock", { at: NOW, owner: "0a1b2c3d", beat: NOW + 60_000 });
  const locked = await job.refreshAll();
  assert.deepEqual([locked.ok, locked.lines[0]!.outcome], [false, "not started"]);
  assert.equal(
    locked.lines[0]!.detail,
    "A rebuild by another instance of BB Box, 0a1b2c3d, has held the image lock since 2026-10-03 02:00:00 UTC. It was last heard from at 2026-10-03 02:01:00 UTC, and counts as ended if it is not heard from by 2026-10-03 02:06:00 UTC.",
  );
});

test("the doctor's checks: Nightly rebuilds, and each image whose last rebuild failed (049)", async () => {
  const lxc = backend("proxmox-lxc", [build("9101", "linux", record(10))]);
  const { job, clock } = jobs([lxc.backend], { fail: ["9101"] });
  const before = await job.checks();
  assert.deepEqual([before[0]!.name, before[0]!.status], ["Nightly rebuilds", "warn"]);
  assert.equal(before[0]!.fix, `Turn on Rebuild each night on the Images page of BB Box's settings, or have a BB script automation run it each night: ${AUTOMATION}`);
  await job.refreshAll();
  const after = await job.checks();
  assert.deepEqual([after[0]!.status, after[0]!.detail], ["ok", "The last run ended today, with a failure."]);
  assert.match(after[1]!.detail, /^Its last rebuild, on 2026-10-03, failed: The new build failed the kind's check: docker FAIL Its last line: the last line$/);
  assert.equal(after[1]!.fix, "Fix the cause, then run bb box images build proxmox-lxc/9101. bb box images list shows its last lines.");
  clock.now += 9 * DAY;
  assert.deepEqual([(await job.checks())[0]!.status, (await job.checks())[0]!.detail], ["warn", "No run of bb box images refresh has ended for 9 days."]);
  assert.deepEqual(await jobs([backend("ssh-pool", []).backend]).job.checks(), [], "no images, no checks");
  const firstNight = (await jobs([lxc.backend], { follow: { on: true } }).job.checks())[0]!;
  assert.deepEqual([firstNight.status, firstNight.detail, firstNight.fix], ["ok", "Rebuild each night is on, and no run has ended yet: the first is tonight.", null], "with the switch on, a new install is not told to turn it on");
});

test("a failed image is tried again by the next run once the program that builds it changes, with no one asking", async () => {
  const lxc = backend("proxmox-lxc", [build("9101", "linux", record(10))]);
  const program = { value: "the build scripts that failed" };
  const { job, refreshed, clock } = jobs([lxc.backend], { fail: ["9101"], program: async () => program.value });

  await job.refreshAll();
  clock.now += DAY;
  const unchanged = await job.refreshAll();

  assert.equal(unchanged.lines.find((line) => line.name === "proxmox-lxc/9101")?.outcome, "skipped");
  assert.deepEqual(refreshed, ["9101"]);

  program.value = "the build scripts with a fix, after a BB Box update";
  clock.now += DAY;
  const changed = await job.refreshAll();

  assert.equal(changed.lines.find((line) => line.name === "proxmox-lxc/9101")?.outcome, "failed");
  assert.deepEqual(refreshed, ["9101", "9101"]);
});

test("a backend that refreshes its Windows images has them due monthly, and a failed refresh is tried again the next month (054)", async () => {
  const windows = (days: number) => record(days, { kind: "windows-desktop", bbApp: null, os: "Windows 11 Pro" });
  const qemu = backend("proxmox-qemu", [build("9104", "windows-desktop", null), build("9105", "windows-desktop", windows(20)), build("9106", "windows-desktop", windows(31))], { windows: true });
  const lxc = backend("proxmox-lxc", [build("9107", "windows-desktop", null)]);
  const clock = { now: NOW };
  const { job, refreshed } = jobs([qemu.backend, lxc.backend], { fail: ["9104"], clock });
  assert.deepEqual(
    (await job.list()).map((view) => [view.name, view.due]),
    [
      ["proxmox-qemu/9104", "it has no record, so its age is not known"],
      ["proxmox-qemu/9106", "it is 31 days old, and is rebuilt every 30 days"],
      ["proxmox-qemu/9105", null],
    ],
    "BB's app does not count on Windows, and a backend that does not say it refreshes Windows keeps its Windows images out",
  );
  await job.refreshAll();
  assert.deepEqual(refreshed, ["9104", "9106"]);
  // The same month: nothing it is built from has changed, so it waits.
  clock.now += DAY;
  const again = await job.refreshAll();
  assert.equal(again.lines.find((line) => line.name === "proxmox-qemu/9104")?.outcome, "skipped");
  // The next month brings Windows' updates, so it is tried again.
  clock.now = Date.parse("2026-11-01T02:00:00Z");
  await job.refreshAll();
  assert.equal(refreshed.filter((ref) => ref === "9104").length, 2);
});

test("after a BB update, the Linux images with BB's old app are refreshed within the hour, alone, once, after any run going on, while the nightly switch is on", async () => {
  const NEW = "n".repeat(64);
  const lxc = backend("proxmox-lxc", [
    build("9100", "linux", record(1)),
    build("9101", "linux-desktop-cpu", record(10)),
    // Due for its age alone, and BB's app is not judged on macOS: it waits for the night.
    build("mac1", "macos", record(40, { bbApp: null })),
  ]);
  const app = { value: APP };
  const follow = { on: true };
  let open: () => void = () => {};
  let held: Promise<void> | null = null;
  const { job, refreshed, clock } = jobs([lxc.backend], { app, follow, gate: () => held ?? Promise.resolve() });

  // Nothing carries another app: nothing to do.
  assert.equal(await job.afterBbUpdate(), null);
  assert.equal(await job.dueSoon(), null);

  // BB is updated: noticed, and due soon, as the doctor and images list say.
  app.value = NEW;
  assert.equal(await job.afterBbUpdate(), "noticed");
  assert.deepEqual(await job.dueSoon(), { at: NOW + 15 * 60_000, names: ["proxmox-lxc/9101", "proxmox-lxc/9100"] });
  const check = (await job.checks()).find((one) => one.id === "images.bb-update");
  assert.equal(check?.detail, "BB was updated: proxmox-lxc/9101, proxmox-lxc/9100 have another build of BB's app than BB's server gives. A refresh of them starts by 02:15 UTC.");
  clock.now += 10 * 60_000;
  assert.equal(await job.afterBbUpdate(), "waiting");

  // Its time comes while the night's run goes on: it waits for it.
  clock.now += 6 * 60_000;
  held = new Promise((resolve) => (open = resolve));
  const night = job.refreshAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await job.afterBbUpdate(), "waiting");
  held = null;
  open();
  await night;
  refreshed.length = 0;

  // Then it starts, with the images that have BB's old app alone, and once for this build of the app.
  assert.equal(await job.afterBbUpdate(), "started");
  const run = await job.refreshAll({ only: "bb-app" });
  assert.deepEqual(refreshed, ["9101", "9100"]);
  assert.deepEqual(
    run.lines.filter((line) => line.name === "proxmox-lxc/mac1").map((line) => line.detail),
    ["it is due for another reason than a BB update: the night refreshes it"],
  );
  assert.equal(await job.afterBbUpdate(), null);
  assert.equal(await job.dueSoon(), null);

  // With the nightly switch off, a BB update starts nothing.
  app.value = "m".repeat(64);
  follow.on = false;
  assert.equal(await job.afterBbUpdate(), null);
  assert.equal(await job.dueSoon(), null);
});

test("a full run asked for during a BB update's run waits for it, then runs every due image", async () => {
  const NEW = "n".repeat(64);
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(1)), build("9102", "linux-desktop-wayland-cpu", record(10, { bbApp: NEW }))]);
  const { job, refreshed } = jobs([lxc.backend], { app: NEW });
  const update = job.refreshAll({ only: "bb-app" });
  const night = job.refreshAll();
  await update;
  await night;
  assert.deepEqual(refreshed, ["9100", "9102", "9100"]);
});

test("Rebuild now starts the night's refresh, shows it image by image with its build's step, and refuses a second while it runs", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10)), build("9101", "linux-desktop-cpu", record(10)), build("9102", "linux-desktop-wayland-cpu", record(1))]);
  const gate = heldOpen();
  const changes = { count: 0 };
  const { job } = jobs([lxc.backend], { gate: gate.wait, fail: ["9101"], changes });
  assert.equal(job.progress(), null);
  assert.deepEqual(await job.startNow(), { started: true, message: null });
  await building(gate, job.refreshAll());
  const during = job.progress()!;
  assert.equal(during.ended, null);
  assert.deepEqual(
    during.images.map((image) => [image.name, image.state]),
    [
      ["proxmox-lxc/9100", "refreshing"],
      ["proxmox-lxc/9101", "next"],
    ],
    "the due images alone, in turn",
  );
  assert.deepEqual(during.images[0]!.step, { at: 3, of: 9 });
  assert.equal(during.images[0]!.line, "#7 [linux 3/9] RUN apt-get install");
  assert.deepEqual(await job.startNow(), { started: false, message: "A rebuild has gone on since 02:00 UTC, one image at a time." });
  gate.open();
  const result = await job.refreshAll();
  assert.equal(result.ok, false);
  const after = job.progress()!;
  assert.notEqual(after.ended, null);
  assert.deepEqual(
    after.images.map((image) => [image.name, image.state, image.detail]),
    [
      ["proxmox-lxc/9100", "refreshed", "now build.new-9100, in 60 s"],
      ["proxmox-lxc/9101", "failed", "The new build failed the kind's check: docker FAIL"],
    ],
  );
  assert.ok(changes.count >= 5, `the page heard of each change: ${changes.count}`);
});

test("Try again rebuilds one image alone, due or not, even when its last rebuild failed and nothing changed; it refuses an image that is not there and waits for a run going on", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(1)), build("9101", "linux-desktop-cpu", record(10))]);
  const { job, refreshed } = jobs([lxc.backend], { fail: ["9101"] });
  await job.refreshAll();
  assert.deepEqual(refreshed, ["9101"]);
  assert.equal((await job.refreshAll()).lines.find((line) => line.name === "proxmox-lxc/9101")?.outcome, "skipped", "a run skips it");
  assert.deepEqual(await job.startOne("proxmox-lxc/9101"), { started: true, message: null });
  assert.deepEqual(await job.startOne("proxmox-lxc/9100"), { started: false, message: "A rebuild has gone on since 02:01 UTC, one image at a time." }, "the clock moved a minute with the first rebuild");
  const again = await job.refreshAll();
  assert.deepEqual(again.lines.map((line) => [line.name, line.outcome]), [["proxmox-lxc/9101", "failed"]], "that image alone, tried again");
  assert.deepEqual(refreshed, ["9101", "9101"]);
  assert.deepEqual(job.progress()!.images.map((image) => [image.name, image.state]), [["proxmox-lxc/9101", "failed"]]);
  assert.deepEqual(await job.startOne("proxmox-lxc/9100"), { started: true, message: null });
  await job.refreshAll();
  assert.deepEqual(refreshed, ["9101", "9101", "9100"], "one that is not due is rebuilt too");
  assert.deepEqual(await job.startOne("proxmox-lxc/nope"), { started: false, message: "There is no image proxmox-lxc/nope on a backend that is on." });
});

test("bb box images list says a failed rebuild's reason with one full stop", () => {
  const view = { name: "docker/linux", backend: "docker", build: build("linux", "linux", null), due: null, last: { at: NOW, ok: false, reason: "setup/docker/build.sh exited with 1.", build: null, seconds: 1, output: [], from: "x" } };
  assert.equal(imageLine(view), "docker/linux (linux): no record; not due; last rebuild 2026-10-03 failed: setup/docker/build.sh exited with 1.");
});

test("the iOS image is due after 30 days or when the macOS image under it has a newer build, and comes after that macOS image (063, 3.2)", async () => {
  const runtime = { platform: "ios", os: "27.0", build: "24A434", xcode: "27.0", companion: "1.7.7" } as const;
  const devices = [{ model: "iPhone 18 Pro", native: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", runtime }] as unknown as ImageRecord["devices"];
  const ios = (days: number, base: string) => build("mac1/bb-box-ios", "ios", record(days, { kind: "ios", arch: "arm64", base, bbApp: null, devices }));
  const macos = (days: number) => build("mac1/bb-box-macos", "macos", record(days, { kind: "macos", arch: "arm64", bbApp: null }));
  const due = async (builds: ImageBuild[]) => (await jobs([backend("tart", builds).backend]).job.list()).map((view) => [view.name, view.due]);
  assert.deepEqual(await due([macos(5), ios(1, "build.5")]), [
    ["tart/mac1/bb-box-ios", null],
    ["tart/mac1/bb-box-macos", null],
  ]);
  assert.deepEqual(await due([macos(1), ios(3, "build.5")]), [
    ["tart/mac1/bb-box-ios", "it is built on another build of the macOS image than build.1"],
    ["tart/mac1/bb-box-macos", null],
  ]);
  assert.deepEqual(await due([ios(40, "build.40"), macos(40)]), [
    ["tart/mac1/bb-box-macos", "it is 40 days old, and is rebuilt every 30 days"],
    ["tart/mac1/bb-box-ios", "it is 40 days old, and is rebuilt every 30 days"],
  ]);
  assert.deepEqual(await due([build("mac1/bb-box-ios", "ios", record(1, { kind: "ios", base: "build.1", devices: null }))]), [["tart/mac1/bb-box-ios", "it fails the doctor"]]);
});

test("a night's run leaves a due image of a kind its backend's kinds field leaves out, and says why (#1587)", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10)), build("9101", "linux-desktop-cpu", record(10))]);
  const { job, refreshed } = jobs([lxc.backend], { offersKind: (_backend, kind) => kind !== "linux" });

  const result = await job.refreshAll();

  assert.deepEqual(refreshed, ["9101"]);
  assert.deepEqual(result.lines.find((line) => line.name === "proxmox-lxc/9100"), { name: "proxmox-lxc/9100", outcome: "skipped", detail: "proxmox-lxc does not offer linux boxes" });
});

class ReloadedStorage implements BackendStorage {
  #stale = false;
  readonly shared: MemoryStorage;
  constructor(shared: MemoryStorage) {
    this.shared = shared;
  }
  poison(): void {
    this.#stale = true;
  }
  #live(): void {
    if (this.#stale) throw new Error("PluginContextStaleError: the plugin was disposed");
  }
  async get<T>(key: string): Promise<T | undefined> {
    this.#live();
    return this.shared.get<T>(key);
  }
  async set(key: string, value: unknown): Promise<void> {
    this.#live();
    return this.shared.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.#live();
    return this.shared.delete(key);
  }
  async list(prefix?: string): Promise<string[]> {
    this.#live();
    return this.shared.list(prefix);
  }
}

function heldOpen(options: { endsOnStop?: boolean } = {}): { wait: (signal: AbortSignal) => Promise<void>; reached: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  let reach: () => void = () => {};
  const held = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (reach = resolve));
  return {
    wait: (signal) => {
      reach();
      return options.endsOnStop ? Promise.race([held, stopped(signal)]) : held;
    },
    reached,
    open,
  };
}

function stopped(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

class WatchedStorage extends MemoryStorage {
  readonly reads: string[] = [];
  readonly writes: string[] = [];
  #held: { key: string; reached: () => void; open: Promise<void> } | null = null;
  #awaited: { key: string; ready: (value: unknown) => boolean; resolve: () => void }[] = [];

  override async get<T>(key: string): Promise<T | undefined> {
    this.reads.push(key);
    const value = await super.get<T>(key);
    const held = this.#held;
    if (held?.key === key) {
      this.#held = null;
      held.reached();
      await held.open;
    }
    return value;
  }

  override async set(key: string, value: unknown): Promise<void> {
    this.writes.push(key);
    const held = this.#heldWrite;
    if (held && key.startsWith(held.key)) {
      this.#heldWrite = null;
      held.reached();
      await held.open;
    }
    await super.set(key, value);
    const met = this.#awaited.filter((one) => one.key === key && one.ready(value));
    this.#awaited = this.#awaited.filter((one) => !met.includes(one));
    for (const one of met) one.resolve();
  }

  #heldWrite: { key: string; reached: () => void; open: Promise<void> } | null = null;

  holdNextWrite(key: string): { reached: Promise<void>; open: () => void } {
    let open: () => void = () => {};
    let reached: () => void = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const reach = new Promise<void>((resolve) => (reached = resolve));
    this.#heldWrite = { key, reached, open: opened };
    return { reached: reach, open };
  }

  holdNextRead(key: string): { reached: Promise<void>; open: () => void } {
    let open: () => void = () => {};
    let reached: () => void = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const reach = new Promise<void>((resolve) => (reached = resolve));
    this.#held = { key, reached, open: opened };
    return { reached: reach, open };
  }

  written(key: string, ready: (value: unknown) => boolean): Promise<void> {
    return new Promise((resolve) => this.#awaited.push({ key, ready, resolve }));
  }
}

function afterPendingStorageCalls(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function building(gate: { reached: Promise<void> }, run: Promise<unknown>): Promise<void> {
  let built = false;
  await Promise.race([gate.reached.then(() => void (built = true)), run.then(() => undefined, () => undefined)]);
  assert.ok(built, "the run ended before it built");
}

const lockOf = (storage: BackendStorage) => storage.get<{ at: number; owner?: string; beat?: number }>("images/lock");

test("a reload mid-run: the stopped instance releases the image lock before BB takes its storage away, and the new instance's run starts at once", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))], { boxes: ["9100-trial"] });
  const shared = new MemoryStorage();
  const old = new ReloadedStorage(shared);
  const gate = heldOpen({ endsOnStop: true });
  const clock = { now: NOW };
  const before = jobs([lxc.backend], { storage: old, gate: gate.wait, clock });
  const run = before.job.refreshAll();
  await building(gate, run);
  assert.notEqual(await lockOf(shared), undefined, "the old instance's run holds the lock as it builds");

  await before.job.stop();
  old.poison();
  assert.equal(await lockOf(shared), undefined, "the lock went as the old instance stopped");

  lxc.removed.length = 0;
  const after = jobs([lxc.backend], { storage: shared, clock });
  const result = await after.job.refreshAll();
  assert.deepEqual(result.lines.map((line) => [line.name, line.outcome]), [["proxmox-lxc/9100", "refreshed"]], "the new instance's run starts at once");
  assert.deepEqual(lxc.removed, ["9100-trial"], "and removes the trial box the stopped run left");
  gate.open();
  await run.catch(() => null);
});

test("a run whose instance ended without releasing the image lock holds it until its heartbeat is 5 minutes old, and the next run then starts and removes what it left", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))], { boxes: ["9100-trial"] });
  const { job, storage, clock } = jobs([lxc.backend]);
  await storage.set("images/lock", { at: NOW - 5 * 60 * 60_000, owner: "0a1b2c3d", beat: NOW - 5 * 60_000 + 1 });
  const refused = await job.refreshAll();
  assert.deepEqual([refused.lines[0]!.name, refused.lines[0]!.outcome], ["images", "not started"], "a heartbeat under 5 minutes old is a run that goes on");
  assert.deepEqual(lxc.removed, []);
  clock.now += 1;
  const result = await job.refreshAll();
  assert.deepEqual(result.lines.map((line) => [line.name, line.outcome]), [["proxmox-lxc/9100", "refreshed"]]);
  assert.deepEqual(lxc.removed, ["9100-trial"]);
  assert.equal(await lockOf(storage), undefined);

  const older = jobs([backend("proxmox-lxc", [build("9100", "linux", record(10))]).backend]);
  await older.storage.set("images/lock", { at: NOW - 2 * 60 * 60_000 });
  const afterUpgrade = await older.job.refreshAll();
  assert.equal(afterUpgrade.lines[0]!.outcome, "refreshed", "a lock an earlier BB Box left, with no heartbeat, counts from its start");
});

test("a live run in another instance keeps the image lock with its heartbeat, so a run there is refused for as long as it goes on", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))]);
  const shared = new WatchedStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  t.after(gate.open);
  const first = jobs([lxc.backend], { storage: shared, gate: gate.wait, clock });
  const second = jobs([lxc.backend], { storage: shared, clock });
  const run = first.job.refreshAll();
  await building(gate, run);
  for (let minute = 1; minute <= 30; minute++) {
    clock.now += 60_000;
    const beat = shared.written("images/lock", (lock) => (lock as { beat?: number }).beat === clock.now);
    t.mock.timers.tick(60_000);
    await beat;
  }
  const refused = await second.job.refreshAll();
  assert.deepEqual([refused.lines[0]!.name, refused.lines[0]!.outcome], ["images", "not started"]);
  assert.match(refused.lines[0]!.detail, /^A rebuild by another instance of BB Box, [0-9a-f]{8}, has held the image lock since 2026-10-03 02:00:00 UTC\. It was last heard from at 2026-10-03 02:30:00 UTC, and counts as ended if it is not heard from by 2026-10-03 02:35:00 UTC\.$/);
  assert.deepEqual(second.refreshed, []);
  gate.open();
  await run;
  assert.equal(await lockOf(shared), undefined);
});

test("a run stopped before it takes the image lock never takes it, and does nothing", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))], { boxes: ["9100-trial"] });
  const shared = new WatchedStorage();
  const { job } = jobs([lxc.backend], { storage: shared });
  const run = job.refreshAll();
  await job.stop();
  assert.deepEqual((await run).lines, [{ name: "images", outcome: "not started", detail: "the run was stopped" }]);
  assert.deepEqual(shared.writes, [], "the stopped run wrote no lock and no last run");
  assert.deepEqual(lxc.removed, [], "and removed no box");
});

test("stopping waits for the stopped run to end, and the run releases its own image lock", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))]);
  const shared = new MemoryStorage();
  const gate = heldOpen({ endsOnStop: true });
  let wound: () => void = () => {};
  const windingDown = new Promise<void>((resolve) => (wound = resolve));
  const endsAfterWindingDown = (signal: AbortSignal) =>
    gate.wait(signal).catch(async (error: unknown) => {
      await windingDown;
      throw error;
    });
  const { job } = jobs([lxc.backend], { storage: shared, gate: endsAfterWindingDown });
  const run = job.refreshAll();
  await building(gate, run);
  let ended = false;
  void run.catch(() => null).then(() => (ended = true));
  const stopping = job.stop().then(() => ended);
  setImmediate(wound);
  assert.equal(await stopping, true, "stop returned once its run had ended");
  assert.equal(await lockOf(shared), undefined);
});

function stuckRun(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))]);
  const shared = new WatchedStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  t.after(gate.open);
  const before = jobs([lxc.backend], { storage: shared, gate: gate.wait, clock });
  return { lxc, shared, clock, gate, before };
}

async function stopAfterItsWait(t: TestContext, job: ImageJobs): Promise<void> {
  let stopped = false;
  const stopping = job.stop().then(() => void (stopped = true));
  t.mock.timers.tick(STOPPED_RUN_END_WAIT_MS - 1);
  await afterPendingStorageCalls();
  assert.equal(stopped, false, "stop waits 5 s for its run to end");
  t.mock.timers.tick(1);
  await stopping;
}

test("a run that does not end within 5 s of a stop: stop releases its image lock and ends its heartbeat", async (t: TestContext) => {
  const { shared, gate, before } = stuckRun(t);
  const run = before.job.refreshAll();
  await building(gate, run);
  await stopAfterItsWait(t, before.job);
  assert.equal(await lockOf(shared), undefined, "stop released the lock");
  const reads = shared.reads.length;
  t.mock.timers.tick(60_000);
  assert.deepEqual(shared.reads.slice(reads), [], "no heartbeat after the stop");
  gate.open();
  await run;
});

test("a stopped run that ends after another instance took the image lock leaves that lock alone", async (t: TestContext) => {
  const { lxc, shared, clock, gate: oldGate, before } = stuckRun(t);
  const newGate = heldOpen();
  const after = jobs([lxc.backend], { storage: shared, gate: newGate.wait, clock });
  const oldRun = before.job.refreshAll();
  await building(oldGate, oldRun);
  await stopAfterItsWait(t, before.job);
  const newRun = after.job.refreshAll();
  await building(newGate, newRun);
  const taken = await lockOf(shared);
  oldGate.open();
  await oldRun;
  assert.deepEqual(await lockOf(shared), taken, "the old run's end kept the new run's lock");
  newGate.open();
  await newRun;
  assert.equal(await lockOf(shared), undefined);
});

test("a run's heartbeat ends with the run", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const shared = new WatchedStorage();
  const { job } = jobs([backend("proxmox-lxc", [build("9100", "linux", record(10))]).backend], { storage: shared });
  await job.refreshAll();
  const reads = shared.reads.length;
  t.mock.timers.tick(60_000);
  assert.deepEqual(shared.reads.slice(reads), []);
});

test("a heartbeat leaves alone an image lock another instance took from its run", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const shared = new WatchedStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  t.after(gate.open);
  const { job } = jobs([backend("proxmox-lxc", [build("9100", "linux", record(10))]).backend], { storage: shared, gate: gate.wait, clock });
  const run = job.refreshAll();
  await building(gate, run);
  const taken = { at: NOW, owner: "0a1b2c3d", beat: NOW };
  await shared.set("images/lock", taken);
  clock.now += 60_000;
  const beat = shared.holdNextRead("images/lock");
  t.mock.timers.tick(60_000);
  await beat.reached;
  beat.open();
  await afterPendingStorageCalls();
  assert.deepEqual(await lockOf(shared), taken, "the heartbeat did not renew the other instance's lock");
  gate.open();
  await run;
  assert.deepEqual(await lockOf(shared), taken, "and the run's end did not release it");
});

test("a heartbeat that read the image lock as its run ended does not write it back", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const shared = new WatchedStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  t.after(gate.open);
  const { job } = jobs([backend("proxmox-lxc", [build("9100", "linux", record(10))]).backend], { storage: shared, gate: gate.wait, clock });
  const run = job.refreshAll();
  await building(gate, run);
  clock.now += 60_000;
  const beat = shared.holdNextRead("images/lock");
  t.mock.timers.tick(60_000);
  await beat.reached;
  gate.open();
  await run;
  assert.equal(await lockOf(shared), undefined, "the run's end released the lock");
  beat.open();
  await afterPendingStorageCalls();
  assert.equal(await lockOf(shared), undefined, "the heartbeat did not write it back");
});

test("the doctor says which run holds the image lock, since when, by which instance, and when that instance was last heard from", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))]);
  const shared = new MemoryStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  const running = jobs([lxc.backend], { storage: shared, gate: gate.wait, clock });
  const other = jobs([lxc.backend], { storage: shared, clock });
  const lockCheck = async (job: ImageJobs) => (await job.checks()).find((check) => check.id === "images.lock");
  assert.equal(await lockCheck(other.job), undefined, "no lock, no check");
  const run = running.job.refreshAll({ image: "proxmox-lxc/9100" });
  await building(gate, run);
  const taken = (await lockOf(shared))!;
  const owner = taken.owner!;
  assert.deepEqual(await lockCheck(running.job), { id: "images.lock", name: "Image run lock", status: "ok", detail: `A rebuild of proxmox-lxc/9100 by this instance of BB Box, ${owner}, has held the lock since 2026-10-03 02:00:00 UTC.`, fix: null });
  assert.deepEqual(await lockCheck(other.job), {
    id: "images.lock",
    name: "Image run lock",
    status: "ok",
    detail: `A rebuild of proxmox-lxc/9100 by another instance of BB Box, ${owner}, has held the lock since 2026-10-03 02:00:00 UTC. It was last heard from at 2026-10-03 02:00:00 UTC, and counts as ended if it is not heard from by 2026-10-03 02:05:00 UTC.`,
    fix: null,
  });
  gate.open();
  await run;

  await shared.set("images/lock", taken);
  assert.deepEqual(await lockCheck(running.job), {
    id: "images.lock",
    name: "Image run lock",
    status: "warn",
    detail: `A rebuild of proxmox-lxc/9100 by this instance of BB Box, ${owner}, has held the lock since 2026-10-03 02:00:00 UTC. That run has ended, but its lock stayed. The next run removes the boxes of what has ended.`,
    fix: "Run bb box images refresh.",
  });

  await shared.set("images/lock", { at: NOW, owner: "0a1b2c3d", beat: NOW + 60_000, only: "bb-app" });
  clock.now = NOW + 6 * 60_000;
  assert.deepEqual(await lockCheck(other.job), {
    id: "images.lock",
    name: "Image run lock",
    status: "warn",
    detail: "A refresh after a BB update by another instance of BB Box, 0a1b2c3d, has held the lock since 2026-10-03 02:00:00 UTC. It was last heard from at 2026-10-03 02:01:00 UTC, so it has counted as ended since 2026-10-03 02:06:00 UTC. The next run removes the boxes of what has ended.",
    fix: "Run bb box images refresh.",
  });
});

const aSingleBuild = () => backend("proxmox-lxc", [build("9100", "linux", record(1))], { boxes: ["9101-build"] });
const notStopped = () => new AbortController().signal;
const singleBuildKeys = (storage: BackendStorage) => storage.list("images/builds/");

test("a refresh leaves the boxes of a single build that goes on in its instance, and the build ends well", async (t: TestContext) => {
  const lxc = aSingleBuild();
  const shared = new MemoryStorage();
  const gate = heldOpen();
  t.after(gate.open);
  const { job } = jobs([lxc.backend], { storage: shared, gate: gate.wait });
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  const lines: string[] = [];
  await job.refreshAll({ log: (line) => void lines.push(line) });
  assert.deepEqual(lxc.removed, [], "the build's box stays");
  assert.ok(
    lines.some((line) => /^leaving proxmox-lxc\/9101-build for a later run, as a single build goes on: proxmox-lxc\/9100 by this instance of BB Box, [0-9a-f]{8}, since 2026-10-03 02:00:00 UTC$/.test(line)),
    lines.join("\n"),
  );
  const [key] = await singleBuildKeys(shared);
  const record = await shared.get(key!);
  gate.open();
  assert.equal((await single).ok, true);
  assert.deepEqual(await singleBuildKeys(shared), [], "the build's record went as it ended");

  await shared.set(key!, record);
  await job.refreshAll();
  assert.deepEqual(lxc.removed, ["9101-build"], "a record this instance left after its build ended does not keep the box");
});

test("a refresh lists the boxes it may remove before it looks for single builds, so a build that starts meanwhile keeps its box", async (t: TestContext) => {
  const boxes: string[] = [];
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(1))], { boxes });
  const listing = heldOpen();
  const listed = lxc.backend.images!.list;
  let first = true;
  lxc.backend.images!.list = async (signal) => {
    if (first) {
      first = false;
      await listing.wait(signal!);
    }
    return listed(signal);
  };
  const gate = heldOpen();
  t.after(gate.open);
  const makesItsBox = (signal: AbortSignal) => {
    boxes.push("9101-build");
    return gate.wait(signal);
  };
  const { job } = jobs([lxc.backend], { gate: makesItsBox });
  const run = job.refreshAll();
  await listing.reached;
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  listing.open();
  await run;
  assert.deepEqual(lxc.removed, []);
  gate.open();
  await single;
});

test("a refresh in another instance leaves a live single build's boxes, and removes them once that build has not been heard from for 5 minutes", async (t: TestContext) => {
  const lxc = aSingleBuild();
  const shared = new MemoryStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  t.after(gate.open);
  const builder = jobs([lxc.backend], { storage: shared, gate: gate.wait, clock });
  const refreshing = jobs([lxc.backend], { storage: shared, clock });
  const single = builder.job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  await refreshing.job.refreshAll();
  assert.deepEqual(lxc.removed, [], "the live build's box stays");
  clock.now += 5 * 60_000;
  await refreshing.job.refreshAll();
  assert.deepEqual(lxc.removed, ["9101-build"], "the box of a build not heard from for 5 minutes goes");
  assert.deepEqual(await singleBuildKeys(shared), [], "and so does its record");
  gate.open();
  await single;
});

test("a single build renews its record every minute, so a refresh in another instance leaves its boxes for as long as it goes on", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lxc = aSingleBuild();
  const shared = new WatchedStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  t.after(gate.open);
  const builder = jobs([lxc.backend], { storage: shared, gate: gate.wait, clock });
  const refreshing = jobs([lxc.backend], { storage: shared, clock });
  const single = builder.job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  const [key] = await singleBuildKeys(shared);
  for (let minute = 1; minute <= 10; minute++) {
    clock.now += 60_000;
    const beat = shared.written(key!, (record) => (record as { beat?: number }).beat === clock.now);
    t.mock.timers.tick(60_000);
    await beat;
  }
  await refreshing.job.refreshAll();
  assert.deepEqual(lxc.removed, []);
  gate.open();
  await single;
});

test("stopping BB Box stops a single build and ends its record", async () => {
  const lxc = aSingleBuild();
  const shared = new MemoryStorage();
  const gate = heldOpen({ endsOnStop: true });
  const { job } = jobs([lxc.backend], { storage: shared, gate: gate.wait });
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  await job.stop();
  await assert.rejects(single, /BB Box is stopping/);
  assert.deepEqual(await singleBuildKeys(shared), []);
});

test("a single build that does not end within 5 s of a stop: stop ends its record", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const shared = new MemoryStorage();
  const gate = heldOpen();
  t.after(gate.open);
  const { job } = jobs([aSingleBuild().backend], { storage: shared, gate: gate.wait });
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  await stopAfterItsWait(t, job);
  assert.deepEqual(await singleBuildKeys(shared), []);
  gate.open();
  await single;
});

test("a single build stopped before it writes its record never writes it", async () => {
  const shared = new WatchedStorage();
  const { job, refreshed } = jobs([aSingleBuild().backend], { storage: shared });
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await job.stop();
  await assert.rejects(single, /BB Box is stopping/);
  assert.deepEqual(shared.writes, []);
  assert.deepEqual(refreshed, [], "and builds nothing");
});

test("the doctor's image lock check lists live single builds, and warns of one not heard from for 5 minutes", async (t: TestContext) => {
  const lxc = aSingleBuild();
  const shared = new MemoryStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  t.after(gate.open);
  const builder = jobs([lxc.backend], { storage: shared, gate: gate.wait, clock });
  const other = jobs([lxc.backend], { storage: shared, clock });
  const lockCheck = async (job: ImageJobs) => (await job.checks()).find((check) => check.id === "images.lock");
  const single = builder.job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  const [key] = await singleBuildKeys(shared);
  const owner = (await shared.get<{ owner: string }>(key!))!.owner;
  assert.deepEqual(await lockCheck(builder.job), { id: "images.lock", name: "Image run lock", status: "ok", detail: `A single build of proxmox-lxc/9100 by this instance of BB Box, ${owner}, has gone on since 2026-10-03 02:00:00 UTC.`, fix: null });
  assert.deepEqual(await lockCheck(other.job), {
    id: "images.lock",
    name: "Image run lock",
    status: "ok",
    detail: `A single build of proxmox-lxc/9100 by another instance of BB Box, ${owner}, has gone on since 2026-10-03 02:00:00 UTC. It was last heard from at 2026-10-03 02:00:00 UTC, and counts as ended if it is not heard from by 2026-10-03 02:05:00 UTC.`,
    fix: null,
  });
  clock.now += 5 * 60_000;
  assert.deepEqual(await lockCheck(other.job), {
    id: "images.lock",
    name: "Image run lock",
    status: "warn",
    detail: `A single build of proxmox-lxc/9100 by another instance of BB Box, ${owner}, has gone on since 2026-10-03 02:00:00 UTC. It was last heard from at 2026-10-03 02:00:00 UTC, so it has counted as ended since 2026-10-03 02:05:00 UTC. The next run removes the boxes of what has ended.`,
    fix: "Run bb box images refresh.",
  });
  gate.open();
  await single;
});

test("a rebuild stopped by a stop or reload is not a failure: nothing records it as failed, and the next run rebuilds the image", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))]);
  const shared = new MemoryStorage();
  const gate = heldOpen({ endsOnStop: true });
  const before = jobs([lxc.backend], { storage: shared, gate: gate.wait, refreshEndsOnStop: true });
  const run = before.job.refreshAll();
  await building(gate, run);
  await before.job.stop();
  assert.deepEqual((await run).lines, [{ name: "proxmox-lxc/9100", outcome: "stopped", detail: "the run was stopped before it ended" }]);
  assert.equal(await shared.get("images/last-run"), undefined, "a stopped run is not a run that ended");

  const after = jobs([lxc.backend], { storage: shared });
  assert.deepEqual(await after.job.failures(), []);
  assert.deepEqual((await after.job.checks()).filter((check) => check.id.startsWith("images.proxmox-lxc")), []);
  const next = await after.job.refreshAll();
  assert.deepEqual(next.lines.map((line) => [line.name, line.outcome]), [["proxmox-lxc/9100", "refreshed"]]);
});

test("a single build stopped by a stop or reload records no failure, and the command says it stopped, not that it failed", async () => {
  const shared = new MemoryStorage();
  const gate = heldOpen({ endsOnStop: true });
  const { job } = jobs([aSingleBuild().backend], { storage: shared, gate: gate.wait, refreshEndsOnStop: true });
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  await job.stop();
  const result = await single;
  assert.equal(result.ok, false, "the command still exits 1");
  assert.equal(singleBuildText("proxmox-lxc/9100", result), "stopped in 5 s, as BB Box stopped or reloaded: proxmox-lxc/9100 keeps its build");
  assert.deepEqual(await job.failures(), []);
});

test("a single build whose command ends, as with Ctrl-C, records no failure, and says it stopped as the command ended", async () => {
  const gate = heldOpen({ endsOnStop: true });
  const { job } = jobs([aSingleBuild().backend], { gate: gate.wait, refreshEndsOnStop: true });
  const command = new AbortController();
  const single = job.build("proxmox-lxc/9100", { signal: command.signal });
  await building(gate, single);
  command.abort();
  assert.equal(singleBuildText("proxmox-lxc/9100", await single), "stopped in 5 s, as the command ended: proxmox-lxc/9100 keeps its build");
  assert.deepEqual(await job.failures(), []);
});

test("Rebuild now and Try again refuse while another instance holds the image lock, and say which run holds it", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))]);
  const { job, refreshed, storage, clock } = jobs([lxc.backend]);
  await storage.set("images/lock", { at: NOW - 60_000, owner: "0a1b2c3d", beat: NOW - 30_000 });
  const refusal = {
    started: false,
    message: "A rebuild by another instance of BB Box, 0a1b2c3d, has held the image lock since 2026-10-03 01:59:00 UTC. It was last heard from at 2026-10-03 01:59:30 UTC, and counts as ended if it is not heard from by 2026-10-03 02:04:30 UTC.",
  };
  assert.deepEqual(await job.startNow(), refusal);
  assert.deepEqual(await job.startOne("proxmox-lxc/9100"), refusal);
  assert.deepEqual(refreshed, []);
  clock.now = NOW + 5 * 60_000;
  assert.deepEqual(await job.startNow(), { started: true, message: null }, "a lock not heard from for 5 minutes refuses nothing");
  await job.refreshAll();
  assert.deepEqual(refreshed, ["9100"]);
});

test("a lock an earlier BB Box left, with no heartbeat, is said to have been taken then, with no heartbeat", async () => {
  const { job, storage } = jobs([backend("proxmox-lxc", [build("9100", "linux", record(10))]).backend]);
  await storage.set("images/lock", { at: NOW - 60_000 });
  const refused = await job.refreshAll();
  assert.equal(refused.lines[0]!.detail, "A rebuild by another instance of BB Box has held the image lock since 2026-10-03 01:59:00 UTC. It was taken at 2026-10-03 01:59:00 UTC, with no heartbeat, so it counts as ended at 2026-10-03 02:04:00 UTC.");
  const doctor = (await job.checks()).find((check) => check.id === "images.lock");
  assert.equal(doctor?.detail, "A rebuild by another instance of BB Box has held the lock since 2026-10-03 01:59:00 UTC. It was taken at 2026-10-03 01:59:00 UTC, with no heartbeat, so it counts as ended at 2026-10-03 02:04:00 UTC.");
});

test("a refresh that leaves the clean-up for a later run, as a single build goes on, says so in its result lines, its last run and its progress", async (t: TestContext) => {
  const lxc = aSingleBuild();
  const shared = new MemoryStorage();
  const gate = heldOpen();
  t.after(gate.open);
  const { job } = jobs([lxc.backend], { storage: shared, gate: gate.wait });
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  const result = await job.refreshAll();
  const kept = result.lines.find((line) => line.name === "clean-up");
  assert.equal(kept?.outcome, "skipped");
  assert.match(kept!.detail, /^left proxmox-lxc\/9101-build for a later run, as a single build went on: proxmox-lxc\/9100 by this instance of BB Box, [0-9a-f]{8}, started at 2026-10-03 02:00:00 UTC$/, "the record is in the past tense, as the page shows it after the build ends");
  assert.deepEqual((await shared.get<{ lines: unknown[] }>("images/last-run"))!.lines, result.lines);
  assert.equal(job.progress()!.cleanUp, kept!.detail);
  gate.open();
  await single;
});

test("a refresh logs a backend that does not list the boxes and builds left behind", async () => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(1))]);
  const listed = lxc.backend.images!.list;
  let calls = 0;
  lxc.backend.images!.list = async (signal) => {
    calls++;
    if (calls === 1) throw new Error("the API did not answer");
    return listed(signal);
  };
  const logged: string[] = [];
  const { job } = jobs([lxc.backend], { log: (line) => void logged.push(line) });
  await job.refreshAll();
  assert.ok(logged.includes("images: proxmox-lxc did not list the image boxes and builds left behind: the API did not answer"), logged.join("\n"));
});

test("after a stop, no run or single build starts: not a full run chained behind a BB update's run, not Rebuild now, not a build", async () => {
  const NEW = "n".repeat(64);
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(1)), build("9102", "linux-desktop-wayland-cpu", record(10, { bbApp: NEW }))], { boxes: ["9100-trial"] });
  const shared = new WatchedStorage();
  const gate = heldOpen({ endsOnStop: true });
  const { job, refreshed } = jobs([lxc.backend], { app: NEW, storage: shared, gate: gate.wait, refreshEndsOnStop: true });
  const update = job.refreshAll({ only: "bb-app" });
  const night = job.refreshAll();
  await building(gate, update);
  await job.stop();
  gate.open();
  await update;
  assert.deepEqual((await night).lines, [{ name: "images", outcome: "not started", detail: "the run was stopped" }]);
  assert.deepEqual(refreshed, ["9100"], "the update's own image alone");
  assert.equal(await lockOf(shared), undefined);
  assert.deepEqual(await job.startNow(), { started: false, message: "BB Box is stopping." });

  const idle = jobs([aSingleBuild().backend]);
  await idle.job.stop();
  await assert.rejects(idle.job.build("proxmox-lxc/9100", { signal: notStopped() }), /BB Box is stopping/);
  assert.deepEqual(idle.refreshed, []);
});

test("a stop while a run writes the image lock: the run ends there, starts no heartbeat and removes nothing", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))], { boxes: ["9100-trial"] });
  const shared = new WatchedStorage();
  const write = shared.holdNextWrite("images/lock");
  const { job, refreshed } = jobs([lxc.backend], { storage: shared });
  const run = job.refreshAll();
  await write.reached;
  const stopping = job.stop();
  write.open();
  await stopping;
  assert.deepEqual((await run).lines, [{ name: "images", outcome: "not started", detail: "the run was stopped" }]);
  assert.deepEqual([refreshed, lxc.removed], [[], []]);
  assert.equal(await lockOf(shared), undefined);
  const reads = shared.reads.length;
  t.mock.timers.tick(60_000);
  assert.deepEqual(shared.reads.slice(reads), [], "no heartbeat");
});

test("a stop while a single build writes its record: the build ends there, and builds nothing", async () => {
  const shared = new WatchedStorage();
  const write = shared.holdNextWrite("images/builds/");
  const { job, refreshed } = jobs([aSingleBuild().backend], { storage: shared });
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await write.reached;
  const stopping = job.stop();
  write.open();
  await stopping;
  await assert.rejects(single, /BB Box is stopping/);
  assert.deepEqual(refreshed, []);
  assert.deepEqual(await singleBuildKeys(shared), []);
});

class RefusingDeletes extends MemoryStorage {
  refuse = false;
  override async delete(key: string): Promise<void> {
    if (this.refuse) throw new Error("PluginContextStaleError: the plugin was disposed");
    await super.delete(key);
  }
}

test("stopping logs a storage error as it releases the image lock, rather than throw", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const shared = new RefusingDeletes();
  const gate = heldOpen();
  t.after(gate.open);
  const logged: string[] = [];
  const { job } = jobs([backend("proxmox-lxc", [build("9100", "linux", record(10))]).backend], { storage: shared, gate: gate.wait, log: (line) => void logged.push(line) });
  const run = job.refreshAll();
  await building(gate, run);
  shared.refuse = true;
  await stopAfterItsWait(t, job);
  assert.ok(logged.includes("images: could not release images/lock as BB Box stopped: PluginContextStaleError: the plugin was disposed"), logged.join("\n"));
  gate.open();
  await run;
});

test("the doctor does not say the next run removes what has ended while a single build goes on, as runs leave it", async (t: TestContext) => {
  const lxc = aSingleBuild();
  const shared = new MemoryStorage();
  const gate = heldOpen();
  t.after(gate.open);
  const { job } = jobs([lxc.backend], { storage: shared, gate: gate.wait });
  const single = job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  await shared.set("images/lock", { at: NOW - 10 * 60_000, owner: "0a1b2c3d", beat: NOW - 10 * 60_000 });
  const check = (await job.checks()).find((one) => one.id === "images.lock")!;
  assert.equal(check.status, "warn");
  assert.match(check.detail, /Runs leave the boxes of what has ended while a single build goes on\.$/);
  assert.doesNotMatch(check.detail, /The next run removes/);
  assert.equal(check.fix, "Run bb box images refresh once no single build goes on.");
  gate.open();
  await single;
});

test("the Images page's lock line leaves out this instance's own run, which the page shows, and says the rest", async (t: TestContext) => {
  const lxc = backend("proxmox-lxc", [build("9100", "linux", record(10))]);
  const shared = new MemoryStorage();
  const gate = heldOpen();
  t.after(gate.open);
  const { job } = jobs([lxc.backend], { storage: shared, gate: gate.wait });
  const other = jobs([lxc.backend], { storage: shared });
  assert.equal(await job.lockStatus(), null);
  const run = job.refreshAll();
  await building(gate, run);
  assert.equal(await job.lockStatus(), null, "the page shows this instance's run itself");
  const seen = (await other.job.lockStatus())!;
  assert.match(seen.detail, /^A rebuild by another instance of BB Box, [0-9a-f]{8}, has held the lock since 2026-10-03 02:00:00 UTC\. It was last heard from at/);
  assert.deepEqual([seen.ownBuild, seen.next], [false, null], "another instance's live run is no build of this one's, and nothing is next");
  gate.open();
  await run;
});

test("the Images page's lock line says which builds are this instance's own, and that the next rebuild takes an ended lock over", async (t: TestContext) => {
  const shared = new MemoryStorage();
  const clock = { now: NOW };
  const gate = heldOpen();
  t.after(gate.open);
  const builder = jobs([aSingleBuild().backend], { storage: shared, gate: gate.wait, clock });
  const other = jobs([aSingleBuild().backend], { storage: shared, clock });
  const single = builder.job.build("proxmox-lxc/9100", { signal: notStopped() });
  await building(gate, single);
  assert.deepEqual([(await builder.job.lockStatus())!.ownBuild, (await other.job.lockStatus())!.ownBuild], [true, false]);

  await shared.set("images/lock", { at: NOW, owner: "0a1b2c3d", beat: NOW });
  clock.now = NOW + 5 * 60_000;
  const ended = (await other.job.lockStatus())!;
  assert.equal(ended.status, "warn");
  assert.equal(ended.next, "The next rebuild takes the lock over.");
  gate.open();
  await single;
});
