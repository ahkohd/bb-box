import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { BoxIdentity, Guest } from "../src/backends/types.ts";
import type { BoxRecord } from "../src/core/boxes.ts";
import type { Caller, SnapshotRecord } from "../src/core/snapshot.ts";
import { COMMAND, DAY, THREAD, armedWorld, flushing, readyBox, rejection, standing, world, type World } from "./snapshot-world.ts";
import { adviceIn } from "../src/core/advice.ts";

const AGENT: Caller = { is: "agent", threadId: THREAD };

function home(state: World, box: BoxRecord): string {
  return join(state.root, "fake", box.guest!.ref);
}

function write(state: World, box: BoxRecord, path: string, text: string): void {
  const file = join(home(state, box), path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function read(state: World, box: BoxRecord, path: string): string | null {
  const file = join(home(state, box), path);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

async function three(state: World, box: BoxRecord): Promise<SnapshotRecord[]> {
  const taken: SnapshotRecord[] = [];
  for (const name of ["one", "two", "three"]) {
    write(state, box, "work.txt", name);
    taken.push((await state.snapshots.take(COMMAND, box, standing(box), { name })).snapshot!);
    state.tick(60_000);
  }
  return taken;
}

async function current(state: World, box: BoxRecord): Promise<BoxRecord> {
  return (await state.boxes.find(box.id))!;
}

async function untilHeld(state: World, held: Promise<unknown>): Promise<void> {
  let ended = false;
  void held.then(() => (ended = true));
  const deadline = Date.now() + 60_000;
  while (state.holds.step !== null) {
    if (ended) throw new Error(`the restore ended before its hold at ${state.holds.step}: ${String(await held)}`);
    if (Date.now() > deadline) throw new Error(`the restore never reached its hold at ${state.holds.step}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function watchAccess(state: World, box: BoxRecord): { readonly seen: (string | null)[] } {
  const seen: (string | null)[] = [];
  Object.assign(state.backend, {
    relabel: async (_guest: Guest, _identity: BoxIdentity, _from: string) => {
      seen.push(read(state, box, ".config/bb-box/env"));
    },
  });
  return { seen };
}

test("G4 on LVM-thin: a restore to the oldest of three stops the box, takes its undo, rolls back and starts it, and nothing written before the stop is lost", async () => {
  const state = world();
  const box = await readyBox(state);
  const [one, , third] = await three(state, box);
  write(state, box, "work.txt", "written after the last snapshot, before the stop");
  state.tick(2 * 60 * 60_000);
  state.provider.order.length = 0;
  const answer = await state.snapshots.restore(COMMAND, box, standing(box), "one");
  assert.deepEqual(state.provider.order, ["power-off", `take ${answer.undo!.id}`, `rollback ${one!.id}`, "start"]);
  assert.equal(read(state, box, "work.txt"), "one", "the box went back to the oldest");
  assert.equal(answer.operation.state, "done");
  assert.equal(answer.undo?.name, "before the restore at 12:45");
  assert.equal(answer.undo?.state, "ready");
  assert.equal(answer.undo?.undoOf, answer.operation.id);
  assert.equal(state.store.pins().size, 0, "pins ended with the restore");
  const after = await current(state, box);
  assert.equal(after.state, "ready");
  assert.equal(after.restoring ?? null, null);
  assert.ok(state.store.record(third!.id), "every newer snapshot is still there");
  assert.deepEqual(state.kinds(box.id).slice(-3), ["restore-asked", "snapshot-taken", "restored"]);
  assert.match(state.log.events(box.id).at(-1)!.words!, /^To "one" \(sn[a-z2-7]{12}\), taken 2026-10-30 10:42 UTC, in 0\.0 s \(stop 0\.0 s, undo 0\.0 s, rollback 0\.0 s, start 0\.0 s, access 0\.0 s\); its undo is "before the restore at 12:45"\.$/);
  const undone = await state.snapshots.restore(COMMAND, box, standing(box), answer.undo!.id);
  assert.equal(undone.operation.state, "done");
  assert.equal(read(state, box, "work.txt"), "written after the last snapshot, before the stop", "the undo holds what was written before the stop");
});

test("a restored box records the address its start found, as a Tart VM's that boots again", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.backend.startAddress = "192.168.64.7";
  const answer = await state.snapshots.restore(COMMAND, box, standing(box), "one");
  assert.equal(answer.operation.state, "done");
  assert.equal((await current(state, box)).guest?.address, "192.168.64.7");
});

test("G8: the access file is the first command after the restore, before the labels and BB's machine; the size is read back", async () => {
  const state = world();
  const box = await readyBox(state);
  write(state, box, ".config/bb-box/env", "BB_STALE=from-before\n");
  await state.snapshots.take(COMMAND, box, standing(box), { name: "stale" });
  state.backend.setSize(box.guest!.ref, { cores: 4, memoryMiB: 8192, diskGiB: null });
  await state.boxes.update(box, (latest) => ({ guest: { ...latest.guest!, size: { cores: 4, memoryMiB: 8192, diskGiB: null } } }));
  const watched = watchAccess(state, box);
  const answer = await state.snapshots.restore(COMMAND, box, standing(box), "stale");
  assert.equal(watched.seen.length, 1, "the labels were written once");
  assert.doesNotMatch(watched.seen[0]!, /BB_STALE/, "the access file was written before the labels");
  assert.match(watched.seen[0]!, new RegExp(`BB_BOX_ID=.?${box.id}`));
  assert.deepEqual(answer.to && { cores: answer.to.cores, memoryMiB: answer.to.memoryMiB }, { cores: box.guest!.size!.cores, memoryMiB: box.guest!.size!.memoryMiB });
  assert.match(state.log.events(box.id).at(-1)!.words!, /its size went from 4 cores, 8 GiB memory to/);
  assert.equal((await current(state, box)).guest?.size?.memoryMiB, box.guest!.size!.memoryMiB);
});

test("G9: a box keeps two undos; a new one replaces the oldest that may go, never the restore's target or a kept one", async () => {
  const state = world();
  const box = await readyBox(state);
  await three(state, box);
  const first = await state.snapshots.restore(COMMAND, box, standing(box), "one");
  state.tick(60_000);
  const second = await state.snapshots.restore(COMMAND, box, standing(box), "two");
  state.tick(60_000);
  assert.equal(state.store.records({ box: box.id }).filter((record) => record.undoOf).length, 2);
  const third = await state.snapshots.restore(COMMAND, box, standing(box), first.undo!.id);
  assert.ok(state.store.record(first.undo!.id), "the target, the oldest undo, stays");
  assert.equal(state.store.record(second.undo!.id), null, "the next oldest went instead");
  assert.deepEqual(third.replaced, [second.undo!.name]);
  state.tick(60_000);
  state.store.updateRecord(first.undo!.id, { keptUntil: state.now + 30 * DAY, keptAt: state.now, owner: "person" });
  const fourth = await state.snapshots.restore(COMMAND, box, standing(box), "three");
  assert.ok(state.store.record(first.undo!.id), "a kept undo stays");
  assert.ok(state.store.record(third.undo!.id) && state.store.record(fourth.undo!.id));
  assert.equal(state.store.records({ box: box.id }).filter((record) => record.undoOf && record.keptUntil === null).length, 2);
  assert.ok(state.log.events(box.id).some((event) => event.kind === "snapshot-deleted" && event.by.is === "bb-box" && event.by.why === "a newer undo replaced it"));
});

test("the undo is admitted before the box stops: room and the ceiling refuse it with their own fix, and only the person restores without one", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.provider.order.length = 0;
  state.provider.percentFull = 90;
  const room = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.equal(room.code, "try_again", "room is refused only for now");
  assert.match(room.message, /^BB Box would take an undo of box \S+ before restoring it, and (\S+ )?storage fast is 90% full, and your settings take no snapshot past 85%: .* Or restore without an undo, with --no-undo\.$/);
  const agentRoom = await rejection(state.snapshots.restore(AGENT, box, standing(box), "one"));
  assert.doesNotMatch(agentRoom.message, /--no-undo/);
  assert.equal((await rejection(state.snapshots.restore(AGENT, box, standing(box), "one", { undo: false }))).code, "not_owner");
  assert.deepEqual(state.provider.order, [], "nothing stopped");
  assert.equal(state.store.records({ box: box.id }).length, 1, "no undo was recorded");
  state.provider.percentFull = 30;
  state.price = { amount: 0.2, currency: "USD", per: "day", known: true };
  const priced = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.equal(priced.code, "limit_reached");
  assert.match(priced.message, /past your ceiling of \$5\.00\. Delete one, or raise the ceiling in Settings, Snapshots, Paid snapshots\. Or restore without an undo, with --no-undo\.$/);
  assert.deepEqual(state.provider.order, []);
  const without = await state.snapshots.restore(COMMAND, box, standing(box), "one", { undo: false });
  assert.equal(without.undo, null);
  assert.deepEqual(state.provider.order, ["power-off", `rollback ${without.snapshot!.id}`, "start"]);
  assert.match(state.log.events(box.id).find((event) => event.kind === "restore-asked")!.words!, /; no undo\.$/);
});

test("G5: the guard refuses a box threads run on for everyone, and while a person holds control or a terminal is open unless the person restores anyway", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.provider.order.length = 0;
  state.guard = { threads: [{ id: "thr_idle", title: "Write the API guide", running: false }], threadsUnread: null, control: false, terminals: 0 };
  for (const caller of [COMMAND, AGENT]) {
    const refused = await rejection(state.snapshots.restore(caller, box, standing(box), "one", caller.is === "agent" ? {} : { force: true }));
    assert.equal(refused.code, "in_use");
    assert.match(refused.message, /is a box threads run on: "Write the API guide" \(idle\) runs on it\. A restore would take their worktrees/);
  }
  state.guard = { threads: null, threadsUnread: "BB did not answer", control: false, terminals: 0 };
  assert.match((await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"))).message, /could not tell which threads run on box/);
  state.guard = { threads: [], threadsUnread: null, control: true, terminals: 2 };
  const person = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.match(person.message, /would end what is on it now: a person holds control of its desktop; 2 BB terminals are open on it\. Restore anyway with --force\. BB Box changed nothing\.$/);
  const agent = await rejection(state.snapshots.restore(AGENT, box, standing(box), "one"));
  assert.match(agent.message, /would end what is on it now: a person holds control of its desktop; 2 BB terminals are open on it\. BB Box changed nothing\.$/);
  assert.deepEqual(adviceIn(agent.message), []);
  assert.equal((await rejection(state.snapshots.restore(AGENT, box, standing(box), "one", { force: true }))).code, "not_owner");
  state.guard = { threads: [], threadsUnread: null, control: false, terminals: null };
  const unknownTerminal = (await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"))).message;
  assert.match(unknownTerminal, /BB Box could not tell whether a BB terminal is open on it/);
  assert.doesNotMatch(unknownTerminal, /\$\{/);
  assert.deepEqual(state.provider.order, [], "nothing changed while refused");
  state.guard = { threads: [], threadsUnread: null, control: true, terminals: 1 };
  const anyway = await state.snapshots.restore(COMMAND, box, standing(box), "one", { force: true });
  assert.deepEqual(anyway.anyway, ["a person holds control of its desktop", "a BB terminal is open on it"]);
  assert.match(state.log.events(box.id).find((event) => event.kind === "restore-asked")!.words!, /restored anyway, though a person holds control of its desktop, and a BB terminal is open on it\.$/);
  state.guard = { threads: [], threadsUnread: null, control: false, terminals: 0 };
  state.settings = { agentsRestore: false };
  const asks = await rejection(state.snapshots.restore(AGENT, box, standing(box), "one"));
  assert.equal(asks.code, "needs_yes", "with agents' restores off, the agent asks for a yes in the thread");
  assert.match(asks.message, /^Settings turn agents' own restores off, so an agent restores box \S+ only on a yes given in the thread\.$/);
  state.settings = { agentsMemory: false };
  await state.snapshots.take(COMMAND, box, standing(box), { name: "with memory", memory: true });
  assert.match((await rejection(state.snapshots.restore(AGENT, box, standing(box), "with memory"))).message, /^Settings let only the person restore a snapshot that holds memory\./);
  state.settings = {};
  const runsOn = await rejection(state.snapshots.restore(AGENT, box, { box: { id: box.id, threadId: box.threadId, name: box.name }, runsOn: true }, "one"));
  assert.equal(runsOn.code, "not_found", "an agent on the box it runs on sees no snapshot it did not take");
});

test("a failed undo, a refused rollback or a failed stop leaves the disk as it was and starts the box again; a rollback task that fails leaves it stopped", async () => {
  const state = world();
  const box = await readyBox(state);
  write(state, box, "work.txt", "then");
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  write(state, box, "work.txt", "now");
  state.provider.take = "failed";
  const undo = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.match(undo.message, /^BB Box did not restore box \S+ to "one": BB Box could not take the undo "before the restore at 10:42": snapshot feature is not available\. Nothing on its disk changed, and BB Box started box \S+ again as it was\.$/);
  assert.equal(read(state, box, "work.txt"), "now");
  assert.equal((await current(state, box)).state, "ready");
  assert.equal(state.store.records({ box: box.id }).find((record) => record.undoOf)?.state, "failed");
  state.provider.rollback = "refused";
  const refused = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.match(refused.message, /Fake host refused the rollback: CT is locked \(backup\)\. Nothing on its disk changed/);
  assert.equal((await current(state, box)).state, "ready");
  state.provider.powerOffFault = new Error("the guest would not stop");
  assert.match((await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"))).message, /the guest would not stop\. Nothing on its disk changed/);
  assert.equal(read(state, box, "work.txt"), "now");
  state.provider.rollback = "failed";
  const failed = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.match(failed.message, /could not finish restoring box \S+ to "one": Proxmox's rollback task failed: rollback interrupted\. The box is stopped, and its disk may be part-restored\. Its undo "before the restore at 10:42 \(\d\)" holds its disk as it was before\.$/);
  const stopped = await current(state, box);
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.restoring ?? null, null);
  assert.equal(state.store.pins().size, 0);
  assert.ok(state.kinds(box.id).filter((kind) => kind === "restore-failed").length >= 4);
  assert.match(state.log.events(box.id).at(-1)!.words!, /^At the rollback: Proxmox's rollback task failed: rollback interrupted\. BB Box then found it stopped\.$/);
});

test("G7: a locked guest refuses a restore with the host's command before anything changes; a restore across a disk's growth gives the disk back its size then", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.provider.order.length = 0;
  state.provider.locked = { lock: "rollback", fix: "Run `pct unlock 214` on pve-1." };
  const locked = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.equal(locked.code, "locked");
  assert.equal(locked.message, `Fake host left box ${box.name} locked (rollback), so BB Box restores nothing. Run \`pct unlock 214\` on pve-1.`);
  assert.deepEqual(await state.snapshots.restoreChecks(), [
    { id: `snapshots.locked.${box.name}`, name: `${box.name} locked`, status: "fail", detail: `Fake host left box ${box.name} locked (rollback), so BB Box takes, deletes and restores none of its snapshots.`, fix: "Run `pct unlock 214` on pve-1." },
  ]);
  state.provider.locked = null;
  const snapshot = state.store.records({ box: box.id })[0]!;
  state.provider.sizes.set(snapshot.id, { cores: 2, memoryMiB: 4096, diskGiB: 8 });
  assert.deepEqual(state.provider.order, []);
  assert.equal(state.store.unsettled().length, 0);
  await state.boxes.update(box, (latest) => ({ guest: { ...latest.guest!, size: { cores: 2, memoryMiB: 4096, diskGiB: 16 } } }));
  const across = await state.snapshots.restore(COMMAND, box, standing(box), "one");
  assert.deepEqual(across.to, { cores: 2, memoryMiB: 4096, diskGiB: 8 }, "the disk goes back to its size then, as Proxmox gives the snapshot's volume back");
  assert.match(state.log.events(box.id).at(-1)!.words!, /its size went from 2 cores, 4 GiB memory, 16 GiB disk to 2 cores, 4 GiB memory, 8 GiB disk, as it was then\.$/);
});

test("G6: BB Box restarted after the stop, the undo, the rollback and the start: each restore finishes at the next start, and its pins end", async () => {
  for (const step of ["stopped", "undo", "rolled-back", "started"] as const) {
    const state = world();
    const box = await readyBox(state);
    write(state, box, "work.txt", "then");
    await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
    write(state, box, "work.txt", "now");
    state.holds.step = step;
    const held = state.snapshots.restore(COMMAND, box, standing(box), "one").catch((error: unknown) => error);
    await untilHeld(state, held);
    const mid = await current(state, box);
    assert.equal(mid.restoring?.name, "one", `marked as restoring at ${step}`);
    await state.restart();
    await held;
    assert.equal(await state.snapshots.recover(), 1, `settled after ${step}`);
    const after = await current(state, box);
    assert.equal(after.state, "ready", step);
    assert.equal(after.restoring ?? null, null, step);
    assert.equal(read(state, box, "work.txt"), "then", step);
    assert.equal(state.store.pins().size, 0, step);
    const undo = state.store.records({ box: box.id }).find((record) => record.undoOf)!;
    assert.equal(undo.state, "ready", step);
    assert.match(state.log.events(box.id).at(-1)!.words!, /after BB Box restarted; its undo is "before the restore at 10:42"\.$/, step);
  }
});

test("G6: BB Box restarted once a restore was recorded changes nothing; an unconfirmed rollback stays unknown and pinned, and the box says so", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.holds.step = "planned";
  const held = state.snapshots.restore(COMMAND, box, standing(box), "one").catch((error: unknown) => error);
  await untilHeld(state, held);
  await state.restart();
  await held;
  await state.snapshots.recover();
  assert.equal((await current(state, box)).state, "ready");
  assert.equal(state.store.records({ box: box.id }).filter((record) => record.undoOf).length, 0, "an undo never begun is not kept");
  assert.equal(state.store.pins().size, 0);
  assert.match(state.log.events(box.id).at(-1)!.words!, /^BB Box restarted before the restore began\. Nothing changed\.$/);
  state.provider.rollback = "unknown";
  const unsure = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.equal(unsure.code, "unreachable");
  assert.match(unsure.message, /could not confirm the restore of box \S+ to "one": it was at the rollback/);
  state.provider.tasksReadable = false;
  await state.snapshots.recover();
  const stuck = await current(state, box);
  assert.equal(stuck.restoring?.name, "one");
  assert.equal(state.store.pins().size, 2, "the target and the undo stay pinned");
  assert.match((await rejection(state.boxes.start(THREAD, box.name))).message, /is being restored to snapshot "one"/);
  assert.match((await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"))).message, /could not confirm the restore that began at/);
  const [doctor] = await state.snapshots.restoreChecks();
  assert.equal(doctor?.id, `snapshots.restore.${box.name}`);
  assert.match(doctor!.detail, /^BB Box could not confirm the restore that began at 10:42 UTC on box \S+: It was rolling back, and BB Box could not read the rollback's task: cannot reach the provider's task list: timed out\.$/);
  await state.backend.start!(stuck.guest!);
  await state.boxes.sweep();
  const swept = await current(state, box);
  assert.equal(swept.state, "stopped", "the sweep does not take a box mid-restore as started outside bb-box");
  assert.equal(swept.restoring?.name, "one");
  await state.backend.stop!(stuck.guest!);
  state.provider.tasksReadable = true;
  await state.snapshots.recover();
  assert.equal((await current(state, box)).state, "ready");
  assert.equal(state.store.pins().size, 0);
});

test("a repeated request is the same restore, and a reuse for another is refused; a stopped box is restored and started", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  const first = await state.snapshots.restore(COMMAND, box, standing(box), "one", { request: "r1" });
  const again = await state.snapshots.restore(COMMAND, box, standing(box), "one", { request: "r1" });
  assert.equal(again.repeated, true);
  assert.equal(again.operation.id, first.operation.id);
  assert.equal((await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one", { request: "r1", undo: false }))).code, "reused_request");
  await state.boxes.stop(THREAD, box.name);
  state.provider.order.length = 0;
  await state.snapshots.restore(COMMAND, box, standing(box), "one", { undo: false });
  assert.deepEqual(state.provider.order.slice(-1), ["start"]);
  assert.equal((await current(state, box)).state, "ready");
});

test("G13: restores made outside BB Box are logged from the provider's tasks by their status, once each, and an OK one sets the box straight", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  await state.snapshots.restore(COMMAND, box, standing(box), "one");
  const relabels = state.backend.relabels.length;
  const at = state.now;
  const outside = (ref: string, outcome: (typeof state.provider.outside)[number]["outcome"], minutes: number) =>
    state.provider.outside.push({ task: { ref, host: "pve-1" }, guest: box.guest!.ref, user: "root@pam", startedAt: at + minutes * 60_000, outcome });
  outside("UPID:one", { state: "ok" }, 1);
  outside("UPID:two", { state: "ok" }, 2);
  outside("UPID:failed", { state: "failed", words: "unable to rollback: no such snapshot" }, 3);
  outside("UPID:running", { state: "running" }, 4);
  state.tick(5 * 60_000);
  await state.snapshots.sweep();
  const events = () => state.log.events(box.id).filter((event) => event.kind.startsWith("restore") && event.by.is === "outside");
  assert.deepEqual(
    events().map((event) => event.kind),
    ["restored-outside", "restored-outside", "restore-outside-failed", "restore-outside-running"],
    "BB Box's own rollback is not logged as made outside it",
  );
  assert.match(events()[0]!.words!, /^Proxmox's task UPID:one, by root@pam, at 2026-10-30 10:43 UTC, ended OK: its disk went back to an earlier snapshot\. BB Box wrote its labels again, wrote its access file\.$/);
  assert.match(events()[2]!.words!, /failed: unable to rollback: no such snapshot\. BB Box then found it running\.$/);
  assert.equal(state.backend.relabels.length, relabels + 2);
  await state.snapshots.sweep();
  assert.equal(events().length, 4, "nothing is logged twice, and a task still running is said once");
  state.provider.outside[3] = { ...state.provider.outside[3]!, outcome: { state: "ok" } };
  await state.restart();
  await state.snapshots.sweep();
  assert.deepEqual(events().map((event) => event.kind).slice(4), ["restored-outside"], "the running task, once ended, after a restart too");
  await state.snapshots.sweep();
  assert.equal(events().length, 5);
});

interface ZfsOrderMode {
  readonly name: string;
  enter(state: World): void;
  readonly olderRefused: RegExp;
}

const ON_ZFS: ZfsOrderMode = {
  name: "on ZFS storage",
  enter: (state) => {
    state.provider.restoreWay = "rollback-newest-only";
  },
  olderRefused: /^fake's storage fast is ZFS, which restores only the newest snapshot, and "one" has 1 newer one\. Fork "one" instead, or delete the newer one yourself first\. BB Box never deletes newer snapshots to make a restore possible, and changed nothing\.$/,
};

const BY_THE_SWITCH: ZfsOrderMode = {
  name: "by the live-check switch",
  enter: (state) => {
    state.undoByCopy = true;
  },
  olderRefused: /as on ZFS, BB Box restores only the newest snapshot there, and "one" has 1 newer one\. Delete it yourself first\. BB Box never deletes newer snapshots/,
};

for (const mode of [ON_ZFS, BY_THE_SWITCH]) test(`G4 in ZFS's order ${mode.name}: the newest only, after a held copy of the stopped box; undoing it is a swap to a new guest with the box's identity, which leaves an earlier guest, fork only`, async () => {
  const state = armedWorld();
  mode.enter(state);
  const box = await readyBox(state);
  const first = box.guest!;
  write(state, box, "work.txt", "one");
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.tick(60_000);
  write(state, box, "work.txt", "two");
  await state.snapshots.take(COMMAND, box, standing(box), { name: "two" });
  write(state, box, "work.txt", "before the restore");
  state.provider.newer = 1;
  state.provider.order.length = 0;
  const older = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.match(older.message, mode.olderRefused);
  assert.deepEqual(state.provider.order, [], "an older snapshot is refused before the box stops");
  assert.equal(state.store.records({ box: box.id }).length, 2, "and nothing is deleted or added");
  assert.equal(state.provider.copies.size, 0);
  state.provider.newer = 0;
  state.provider.order.length = 0;
  const restored = await state.snapshots.restore(COMMAND, box, standing(box), "two");
  const copy = restored.undo!;
  assert.deepEqual(state.provider.order, ["power-off", `copy ${first.ref}`, `template ${copy.ref}`, `rollback ${restored.snapshot!.id}`, "start"]);
  assert.equal(copy.guest, "held-copy");
  assert.equal(copy.livesOn.ref, copy.ref);
  assert.equal(state.provider.copies.get(copy.ref!)?.disarmed, true, "disarmed before it is a template");
  assert.equal(read(state, box, "work.txt"), "two");
  assert.ok(state.store.record(state.store.records({ box: box.id }).find((record) => record.name === "one")!.id), "every newer snapshot is still there");
  assert.ok(state.kinds(box.id).includes("held-copy-made"));
  write(state, box, "work.txt", "after the restore");
  state.provider.order.length = 0;
  const undone = await state.snapshots.restore(COMMAND, box, standing(box), copy.id, { undo: false });
  const after = await current(state, box);
  assert.notEqual(after.guest!.ref, first.ref, "the box runs on a new guest");
  assert.deepEqual(state.provider.order, ["power-off", `adopt ${copy.ref} as mac-of-${box.id}`, `retire ${first.ref}`, "start"], "the new guest has the box's own identity");
  assert.equal(read(state, after, "work.txt"), "before the restore", "the held copy held the box as it was before the restore");
  assert.equal(undone.operation.state, "done");
  assert.equal(after.state, "ready");
  const earlier = state.store.records({ box: box.id }).filter((record) => record.guest === "earlier");
  assert.deepEqual(earlier.map((record) => record.name).sort(), ["one", "two"]);
  assert.ok(earlier.every((record) => record.livesOn.ref === first.ref));
  assert.match((await rejection(state.snapshots.restore(COMMAND, after, standing(after), "one"))).message, /is on \S+'s earlier guest, so it cannot be restored there, only forked\./);
  await state.boxes.sweep();
  assert.equal(await state.backend.power(first), "stopped", "the sweep keeps the earlier guest, which is never started or released as a leftover");
  const two = earlier.find((record) => record.name === "two")!;
  state.store.updateRecord(two.id, { keptUntil: state.now + DAY, keptAt: state.now, owner: "person" });
  state.tick(2 * DAY);
  await state.snapshots.tidy();
  assert.equal(state.store.record(two.id), null, "a kept snapshot on an earlier guest goes at its keep date");
  assert.equal(await state.backend.power(first), "stopped", "and its earlier guest stays while a snapshot is on it");
  assert.ok(state.store.record(copy.id), "the held copy stays, as the undo it is");
  await state.boxes.release(THREAD, box.name, "done with it");
  await state.boxes.settled(box);
  let open!: () => void;
  state.provider.listingGate = new Promise((resolve) => (open = resolve));
  const listing = state.snapshots.reconcile();
  await new Promise((resolve) => setTimeout(resolve, 20));
  state.provider.listingGate = null;
  await state.snapshots.tidy();
  open();
  await listing;
  assert.deepEqual(state.store.records({ box: box.id }), [], "a release deletes its held copies and its earlier guest, and a listing that began before records neither again");
  assert.equal(state.provider.copies.size, 0);
  assert.equal(await state.backend.power(first), null);
});

for (const mode of [ON_ZFS, BY_THE_SWITCH]) test(`G6 and G16 in ZFS's order ${mode.name}: a copy cut short before it is a template is deleted and made again, never trusted; a swap cut short after its new guest is made finishes`, async () => {
  const state = armedWorld();
  mode.enter(state);
  const box = await readyBox(state);
  write(state, box, "work.txt", "one");
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  write(state, box, "work.txt", "before");
  state.holds.step = "copied";
  const held = state.snapshots.restore(COMMAND, box, standing(box), "one").catch((error: unknown) => error);
  await untilHeld(state, held);
  const untrusted = [...state.provider.copies.keys()][0]!;
  assert.equal(state.provider.copies.get(untrusted)?.state, "copy");
  await state.restart();
  await held;
  state.provider.order.length = 0;
  assert.equal(await state.snapshots.recover(), 1);
  assert.equal(state.provider.order[0], `delete ${untrusted}`, "the copy that was not yet a template went first");
  assert.match(state.provider.order[1]!, /^copy g\d+$/);
  assert.ok(!state.provider.copies.has(untrusted));
  const undo = state.store.records({ box: box.id }).find((record) => record.undoOf)!;
  assert.equal(undo.state, "ready");
  assert.equal(state.provider.copies.get(undo.ref!)?.state, "template");
  assert.equal(read(state, box, "work.txt"), "one");
  assert.equal(state.store.pins().size, 0);
  await state.snapshots.delete(COMMAND, standing(box), "one");
  state.holds.step = "adopted";
  const swapping = state.snapshots.restore(COMMAND, box, standing(box), undo.id, { undo: false }).catch((error: unknown) => error);
  await untilHeld(state, swapping);
  await state.restart();
  await swapping;
  await state.boxes.sweep();
  assert.equal(await state.snapshots.recover(), 1);
  const after = await current(state, box);
  assert.equal(after.state, "ready");
  assert.equal(read(state, after, "work.txt"), "before");
  assert.equal(state.store.pins().size, 0);
  assert.equal([...state.provider.earlier].length, 0, "the old guest, disarmed, held no snapshot, so it is deleted");
  assert.match(state.log.events(box.id).at(-1)!.words!, /a new guest made from its held copy runs the box now, and its old guest g\d+, which held no snapshot, is deleted\.$/);
});

test("a check says what a restore would do, refuses what it would refuse, and changes nothing", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.backend.setSize(box.guest!.ref, { cores: 4, memoryMiB: 8192, diskGiB: null });
  await state.boxes.update(box, (latest) => ({ guest: { ...latest.guest!, size: { cores: 4, memoryMiB: 8192, diskGiB: null } } }));
  state.guard = { threads: [], threadsUnread: null, control: false, terminals: 1 };
  state.provider.order.length = 0;
  const check = await state.snapshots.checkRestore(COMMAND, box, standing(box), "one", { force: true });
  assert.equal(check.undo?.kind, "snapshot");
  assert.equal(check.undo?.name, "before the restore at 10:42");
  assert.deepEqual(check.to && { cores: check.to.cores, memoryMiB: check.to.memoryMiB }, { cores: box.guest!.size!.cores, memoryMiB: box.guest!.size!.memoryMiB });
  assert.deepEqual(check.anyway, ["a BB terminal is open on it"]);
  assert.match((await rejection(state.snapshots.checkRestore(COMMAND, box, standing(box), "one"))).message, /a BB terminal is open on it\. Restore anyway with --force\./);
  state.provider.percentFull = 90;
  assert.equal((await rejection(state.snapshots.checkRestore(COMMAND, box, standing(box), "one", { force: true }))).code, "try_again");
  assert.equal((await state.snapshots.checkRestore(COMMAND, box, standing(box), "one", { force: true, undo: false })).undo, null);
  assert.deepEqual(state.provider.order, [], "nothing stopped");
  assert.equal(state.store.unsettled().length, 0);
  assert.equal(state.store.records({ box: box.id }).length, 1);
});


test("the box's writes are flushed to its disk before the restore's hard stop, so its undo holds them", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  flushing(state, async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  state.provider.order.length = 0;
  const answer = await state.snapshots.restore(COMMAND, box, standing(box), "one");
  assert.deepEqual(state.provider.order.slice(0, 3), ["flush", "power-off", `take ${answer.undo!.id}`]);
  assert.equal(state.store.record(answer.undo!.id)?.note, null);
  assert.equal(answer.unflushed, null);
  state.provider.order.length = 0;
  await state.snapshots.restore(COMMAND, box, standing(box), "one", { undo: false });
  assert.equal(state.provider.order.includes("flush"), false, "a restore without an undo has nothing to flush for");
});

test("a failed flush stops the restore before the stop unless the person accepts an undo that may miss the last writes; the result and the box log say so", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  flushing(state, async () => ({ exitCode: 1, stdout: "", stderr: "sync: Input/output error" }));
  state.provider.order.length = 0;
  const stopped = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.equal(stopped.code, "unflushed");
  assert.match(stopped.message, /could not flush box \S+'s writes to its disk before stopping it \(sync: Input\/output error\), so its undo could miss what was written in the last seconds before the restore\. BB Box changed nothing\.$/);
  assert.deepEqual(state.provider.order, ["flush"], "nothing stopped");
  assert.equal((await current(state, box)).state, "ready");
  assert.equal(state.store.records({ box: box.id }).length, 1, "no undo was left");
  assert.equal((await rejection(state.snapshots.restore(AGENT, box, standing(box), "one", { unflushed: "go-on" }))).code, "not_owner");

  const went = await state.snapshots.restore(COMMAND, box, standing(box), "one", { unflushed: "go-on" });
  assert.equal(went.unflushed, "sync: Input/output error");
  assert.match(state.store.record(went.undo!.id)?.note ?? "", /may miss what was written in the last seconds before the restore\.$/);
  assert.match(state.log.events(box.id).find((event) => event.kind === "restored")!.words!, /BB Box could not flush its writes before the stop \(sync: Input\/output error\), so its undo may miss the last of them/);
});

test("the flush waits 15 s at most, getting into the box included", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  const transports = state.backend.transports.bind(state.backend);
  let asked = 0;
  state.backend.transports = (guest, kind) => (++asked > 1 ? new Promise(() => undefined) : transports(guest, kind));
  const began = Date.now();
  const stopped = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.equal(stopped.code, "unflushed");
  assert.match(stopped.message, /did not answer within 15 s/);
  assert.ok(Date.now() - began < 20_000);
});

test("the guard is read again after the flush, right before the stop: a thread that came meanwhile stops the restore with nothing changed", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  flushing(state, async () => {
    state.guard = { threads: [{ id: "thr_new", title: "Arrived during the flush", running: true }], threadsUnread: null, control: false, terminals: 0 };
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  state.provider.order.length = 0;
  const refused = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one"));
  assert.equal(refused.code, "in_use");
  assert.match(refused.message, /Arrived during the flush/);
  assert.deepEqual(state.provider.order, ["flush"], "the box was never stopped");
  assert.equal((await current(state, box)).state, "ready");
});

test("the person's restore goes on only past what they were shown: a loss that came since is refused and named", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.snapshots.take(COMMAND, box, standing(box), { name: "one" });
  state.guard = { threads: [], threadsUnread: null, control: true, terminals: 2 };
  state.provider.order.length = 0;
  const refused = await rejection(state.snapshots.restore(COMMAND, box, standing(box), "one", { force: true, accept: ["a person holds control of its desktop"] }));
  assert.match(refused.message, /^Since you looked, more would go with box \S+: 2 BB terminals are open on it\./);
  assert.deepEqual(state.provider.order, []);
  const answer = await state.snapshots.restore(COMMAND, box, standing(box), "one", { force: true, accept: ["a person holds control of its desktop", "2 BB terminals are open on it"] });
  assert.equal(answer.snapshot?.name, "one");
});

test("an outside rollback on a stopped box clears its env file stamp so the next sweep after start rewrites the file without box_run", async () => {
  const state = world();
  const box = await readyBox(state);
  await state.boxes.update(box, () => ({ enrol: { state: "enrolled", hostId: `host-${box.id}`, error: null } }));
  await state.boxes.sweep();
  assert.match(read(state, box, ".config/bb-box/env") ?? "", /if \[ -z "\$\{BB_THREAD_ID:-\}" \]; then export BB_THREAD_ID=/);

  await state.boxes.stop(THREAD, box.name);
  write(state, box, ".config/bb-box/env", `export BB_BOX_ID='${box.id}'\nexport BB_THREAD_ID='${THREAD}'\n`);
  state.provider.outside.push({
    task: { ref: "UPID:outside-stopped", host: "pve-1" },
    guest: box.guest!.ref,
    user: "root@pam",
    startedAt: state.now + 60_000,
    outcome: { state: "ok" },
  });
  state.tick(2 * 60_000);
  await state.snapshots.sweep();
  assert.match(read(state, box, ".config/bb-box/env") ?? "", /^export BB_THREAD_ID=/m);

  await state.boxes.start(THREAD, box.name);
  await state.boxes.sweep();
  const updated = read(state, box, ".config/bb-box/env") ?? "";
  assert.match(updated, /if \[ -z "\$\{BB_THREAD_ID:-\}" \]; then export BB_THREAD_ID=/);
  assert.doesNotMatch(updated, /^export BB_THREAD_ID=/m);
});
