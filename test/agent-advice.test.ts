import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { adviceInAgentText } from "../scripts/agent-advice.ts";
import { registered } from "../scripts/reference.ts";
import { adviceIn, factsOnly } from "../src/core/advice.ts";
import { BackendError } from "../src/backends/types.ts";
import { BoxError, describeError, describeErrorForAgent, errorForAgent } from "../src/core/boxes.ts";
import { failure } from "../src/plugin/tools.ts";
import { readdirSync, readFileSync } from "node:fs";
import { endingWords, restoringWords } from "../src/core/boxes.ts";
import { restartRefusal, restartRefusalForAgent, resizeRefusal, resizeRefusalForAgent, stopRefusal, stopRefusalForAgent } from "../src/core/device-host.ts";
import { startingWords } from "../src/plugin/views.ts";
import { stoppedTwiceWords } from "../src/device/ios-driver.ts";
import { PAGE_NOT_SHOWN_WORDS } from "../src/device/android-tree.ts";
import { PAGE_BY_POINTS_WORDS } from "../src/device/ios-tree.ts";
import { STALE_POINT_WORDS } from "../src/device/server.ts";
import { stillEnrollingWords } from "../src/plugin/setup.ts";

const ROOM_REFUSAL = "build-1 has 6 of the 6 BB Box containers it may have, counting stopped boxes and other installs' boxes. Release a box, or raise the most boxes in BB Box's settings";
const ROOM_FACT = "build-1 has 6 of the 6 BB Box containers it may have, counting stopped boxes and other installs' boxes.";

function textOf(result: unknown): string {
  return typeof result === "string" ? result : (result as { content: { text: string }[] }).content.map((part) => part.text).join("\n");
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value && typeof value === "object") return Object.values(value).flatMap(stringsIn);
  return [];
}

test("no text that only agents read, from Next: lines and hints to refusals' agent words, tells the agent what to do (126)", () => {
  const hits = adviceInAgentText().map((hit) => `${hit.file}:${hit.line} [${hit.advice.join(", ")}] ${hit.text}`);
  assert.deepEqual(hits, []);
});

test("no tool's description, parameters or instructions tell the agent what to do (126)", async () => {
  const { tools } = await registered();
  const hits = tools.flatMap((tool) => stringsIn(tool).filter((text) => adviceIn(text).length).map((text) => `${tool.name}: ${text}`));
  assert.deepEqual(hits, []);
});

test("the advice an agent never reads is found where it is written, and only there", () => {
  for (const advice of [
    "Try again later, or ask the user.",
    "Try box_acquire again.",
    "Call box_status again in a few seconds.",
    "Release it with box_release, then box_acquire another.",
    "Copy out anything you want to keep first.",
    "Call box_release when you are done.",
    "Carry on; nothing else is needed.",
    "Wait about 30 s and try again.",
    "Lower the memory kept free in BB Box's settings.",
    "Please try again.",
    "Try once more.",
    "Check with the user.",
    "Ask a person.",
    "Use box_run instead.",
    "Ask for less memory, release a box, or lower the memory kept free.",
    "Ask for a smaller disk, release boxes, or lower the disk kept free.",
    "This thread already has 1 box, the most allowed: build-1. Release one first.",
    "Release the box again.",
    "Release one.",
    "Box build-1 is stopped. Start it first.",
    "Tar a directory first.",
    "Call with check true first: the answer says what would change.",
    "Stills are cut, so do not pause between steps for the viewer.",
    "ctrl+v pastes nothing in Chrome: send the text instead.",
    "The box did not get its card, so BB Box released it ({}). {} Try again later, or ask for gpu none.",
    "The desktop started without a GPU, so BB Box released it ({}). {} Try again later, or use a linux-desktop-cpu box, whose desktop runs without a GPU.",
    "Clear the field, such as with keys cmd+a then Backspace, and type the text again.",
    "Give it at least 5 GiB, or free memory in it first. BB Box changed nothing.",
    "Its guest did not answer. Stop and start it if commands fail.",
    "Call `box_snapshot` with `check` first to see whether it pauses the box.",
    "A take shuts Windows down, so save open work first and expect its apps closed.",
    "`box_resize` changes a box's GPU: `check: true` first, then `restart: true`.",
    "Cloud providers cost money while a box exists, so release such a box as soon as you are done.",
    "Take one with `box_snapshot` before a change you cannot undo.",
    "Signing identity: missing. Tell the Mac's operator: its helper could not make it.",
    "Prefer references from computer_observe: they do not depend on where things are drawn.",
    "BB Box could not open example.com. Check the URL.",
    "Take a new image with computer_screenshot, window 3.",
    "It may be minimized: click it on the desktop first, or act in the dialog over it.",
    "Output was cut. Redirect it to a file and copy that out with box_copy for the whole of it.",
    "Use computer_screenshot when appearance matters.",
    "Read a window with computer_observe.",
    "Open another app with computer_launch.",
    "Open an app or a URL with `computer_launch`, then read a window with `computer_observe`.",
    "An element may be missing: use `computer_screenshot` to see the whole page.",
    "Choose a physical Mac for its whole GPU and speed, and a VM for root or a size of your own.",
    "Start it, do what the video should show, then stop it.",
    "To use it, restore it to a snapshot again, or release it.",
    "Ask for gpu none.",
    "Ask for less memory.",
    "Ask for dedicated: true with a size.",
    "Acquire a macos box without shared for a VM of its own.",
    "Leave gpu out.",
    "Leave kind out to ask the user's default kind.",
    "Keep the GPU shared.",
    "Fork it with gpu none.",
    "none or shared; ask with gpu shared",
    "Defaults to true. Set false for an app that uses one of them.",
    "Give it with a size, cores, memory_gib or disk_gib.",
    "Servers on localhost are reachable from every box on the host: use your box's ports, from BB_PORT_BASE.",
    "Leave out both `latitude` and `longitude` to clear it.",
    "The device turned since that point was taken. Take another screenshot.",
  ]) assert.notDeepEqual(adviceIn(advice), [], advice);
  for (const fact of [
    "box_status says when it is ready.",
    "box_job with box \"build-1\" and job \"0123456789ab\" gives its exit code and output once it ends.",
    "A box with gpu none has no GPU.",
    "The box keeps its shared GPU.",
    `${"BB Box"} tries again by itself when the failure can pass. box_enrol tries at once.`,
    "It starts its shared host again by itself, usually within a minute.",
    "A box fits within the largest size this names.",
    "It was not resized: wait, the box's I/O wait, was 90%.",
    "The undo holds what you want to keep.",
    "Without kind, the box is the user's default kind.",
    "The lock was not taken. Retry count exceeded after 5 attempts, last error: timeout.",
    "It does not pause. BB Box always takes an undo first.",
    "The box did not get its card, so BB Box released it ({}). {} gpu none makes a box without one.",
    "computer_type with keys cmd+a then Backspace clears the field.",
    "It fits in at least 5 GiB with the memory it uses now. BB Box changed nothing.",
    "Its guest did not answer. A stop and start restarts its guest.",
    "`box_snapshot` with `check` says whether a take pauses the box.",
    "A take shuts Windows down, which closes its apps and loses work they have not saved.",
    "References from computer_observe do not depend on where things are drawn.",
    "computer_screenshot with window 3 gives a new image of it.",
    "`computer_launch` opens an app or a URL, and `computer_observe` reads a window.",
    "An element may be missing: `computer_screenshot` shows the whole page.",
    "A physical Mac gives its whole GPU and speed, and a VM gives root or a size of your own.",
    "A clip holds what happens between its start and its stop.",
    "A new restore first takes a fresh undo, of this part-restored disk.",
  ]) assert.deepEqual(adviceIn(fact), [], fact);
});

test("an agent reads only the facts of a refusal that tells people what to do next", () => {
  assert.equal(factsOnly(ROOM_REFUSAL), ROOM_FACT);
  assert.equal(factsOnly("Its boxes are busy: try again later, or release a box."), "Its boxes are busy.");
  assert.equal(factsOnly("build-1 has 1 GiB of memory free, less than the box needs. Ask for less memory or release a box."), "build-1 has 1 GiB of memory free, less than the box needs.");
  assert.equal(factsOnly("Not made: the host is full.\nTry again later.\nIt changed nothing."), "Not made: the host is full.\nIt changed nothing.");
  assert.equal(factsOnly("Box build-1 is ready. box_run runs commands in it."), "Box build-1 is ready. box_run runs commands in it.");
});

test("an agent reads no next step from a list of them, whatever their order, and no step that tells it how to use a tool (126)", () => {
  const MEMORY = "build-1 has 1 GiB of memory free and keeps 2 GiB free, so the box does not fit.";
  for (const [said, facts] of [
    [`${MEMORY} Ask for less memory, release a box, or lower the memory kept free in BB Box's settings`, MEMORY],
    [`${MEMORY} Release a box, ask for less memory, or lower the start memory margin in BB Box's settings.`, MEMORY],
    [`${MEMORY} Release a box or ask for less memory.`, MEMORY],
    [`${MEMORY} Ask for less memory or release a box.`, MEMORY],
    ["local-lvm has 4 GiB free. Ask for a smaller disk, release boxes, or lower the disk kept free in BB Box's settings.", "local-lvm has 4 GiB free."],
    ["GPU 0 has 4 of 4 boxes. Release boxes on the card, or raise the boxes per card in BB Box's Docker settings.", "GPU 0 has 4 of 4 boxes."],
    ["No card is free. Release a box on one of the cards, ask for gpu shared, or ask for gpu none.", "No card is free."],
    ["Its boxes are busy: try again later. box_status gives the box's state.", "Its boxes are busy. box_status gives the box's state."],
    ["Not forked: every VMID is in use. Try again later, or release a box or widen the VMID range in BB Box's settings to make room for the copy.", "Not forked: every VMID is in use."],
  ] as const) {
    assert.equal(factsOnly(said), facts, said);
    assert.deepEqual(adviceIn(factsOnly(said)), [], said);
  }
});

test("an agent reads a kept pointer as it was written, with its own join word and the case of a tool or command name (126)", () => {
  const mark = { operation: "op1", snapshot: "sn1", name: "before-upgrade", at: 0, ran: true };
  assert.equal(
    factsOnly(restoringWords({ name: "build-1" }, mark)),
    'Box build-1 is being restored to snapshot "before-upgrade", or BB Box could not confirm that restore. bb box doctor says why, and bb box sweep checks again now.',
  );
  assert.equal(factsOnly("Its boxes are busy. Try again later, or box_status gives its state."), "Its boxes are busy. box_status gives its state.");
  assert.equal(factsOnly("Its boxes are busy. Try again later, or ask for gpu none."), "Its boxes are busy.");
});

test("an agent reads no opening clause whose main clause was advice, and a stop and start is one step (126)", () => {
  const docker = "Box build-1 has a shared GPU, but its container bb-box-1 has no GPU, so BB Box did not restore it without one. It left the box as it was. To have a GPU again, release the box and make a new one.";
  assert.equal(factsOnly(docker), "Box build-1 has a shared GPU, but its container bb-box-1 has no GPU, so BB Box did not restore it without one. It left the box as it was.");
  const tart = "The desktop's stream for this run of vm-1 has ended: Tart's VNC server closed the connection. Stop and start the box to show its desktop again.";
  assert.equal(factsOnly(tart), "The desktop's stream for this run of vm-1 has ended: Tart's VNC server closed the connection.");
  assert.equal(factsOnly("It left the box as it was: if you want a GPU, release the box."), "It left the box as it was.");
});

test("an agent reads a shared box's refusals with what a box of its own is, as a fact, and the tool that works on it (126)", () => {
  assert.equal(factsOnly(restartRefusal("ios")), "A shared ios box cannot be restarted on its own: it shares its host with other boxes. box_device reboot reboots its device.");
  assert.equal(restartRefusalForAgent("ios"), "A shared ios box cannot be restarted on its own: it shares its host with other boxes. An ios box with dedicated: true is a VM of its own, which restarts on its own. box_device reboot reboots its device.");
  assert.equal(stopRefusalForAgent("ios"), "A shared ios box cannot be stopped on its own: it shares its host with other boxes. An ios box with dedicated: true is a VM of its own, which stops on its own.");
  assert.equal(resizeRefusalForAgent("ios"), "A shared ios box has no size of its own, so it cannot be resized. An ios box with dedicated: true is a VM of its own, with a size of its own.");
  assert.equal(stopRefusalForAgent("macos"), "A shared macos box cannot be stopped on its own: it shares its host with other boxes. A macos box without shared is a VM of its own, which stops on its own.");
  for (const said of [restartRefusalForAgent("ios"), stopRefusalForAgent("ios"), resizeRefusalForAgent("ios"), stopRefusalForAgent("macos")]) assert.equal(factsOnly(said), said);
  assert.equal(factsOnly(stopRefusal("ios")), "A shared ios box cannot be stopped on its own: it shares its host with other boxes.");
  assert.equal(factsOnly(resizeRefusal("ios")), "A shared ios box has no size of its own, so it cannot be resized.");
});

test("facts that read like advice at a glance reach an agent whole (126)", () => {
  for (const fact of [
    "prefer-ipv4 is on in the box.",
    "Redirect loop seen at https://example.com/login.",
    "Start tries again at 10:05 UTC.",
    "Boxes on the host share its address and do not have ports of their own.",
    stoppedTwiceWords("iPhone 17", true),
    stoppedTwiceWords("iPhone 17", false),
    `The page: ${PAGE_NOT_SHOWN_WORDS}.`,
    `The page: ${PAGE_BY_POINTS_WORDS}.`,
    STALE_POINT_WORDS,
  ]) assert.equal(factsOnly(fact), fact, fact);
});

test("an agent reads how long a box takes to become a BB machine, without the step people read", () => {
  assert.equal(factsOnly(`A thread cannot run on box build-1: ${stillEnrollingWords("windows")}.`), "A thread cannot run on box build-1: it is still becoming a BB machine, which usually takes a minute or two more.");
});

test("a refusal that is all next steps still tells an agent what was refused", () => {
  assert.equal(textOf(failure(new BoxError("no_capacity", "Release a box, or raise the most boxes in BB Box's settings."), "Acquiring a box")), "Acquiring a box was refused.");
  assert.equal(errorForAgent({ error: "Try again later.", agentError: null }), "It failed.");
  assert.equal(factsOnly("Try again later."), "Refused.");
});

test("what an agent reads from helpers other files print, and the messages sent to its thread, holds no advice (126)", () => {
  const box = { name: "build-1", kindLabel: "Linux", backendLabel: "Namespace on example.com" };
  const starting = { id: "bx1", name: "build-1", state: "acquiring", waitingOn: "Waiting for a host with room." } as unknown as Parameters<typeof startingWords>[0];
  for (const said of [
    endingWords(box, Date.UTC(2026, 11, 11, 13), Date.UTC(2026, 11, 11, 12, 10)),
    startingWords(starting, false),
    startingWords(starting, true),
  ]) assert.deepEqual(adviceIn(said), [], said);
});

test("the bb-box skill states facts, limits and pointers, and does not advise the agent that reads it (126)", () => {
  const folder = new URL("../skills/bb-box/", import.meta.url);
  const files = ["SKILL.md", ...readdirSync(new URL("references/", folder)).filter((file) => file.endsWith(".md")).sort().map((file) => `references/${file}`)];
  const hits = files.flatMap((file) =>
    readFileSync(new URL(file, folder), "utf8")
      .split(/\n\s*\n|\n(?=\s*- )/)
      .map((paragraph) => paragraph.replace(/^\s*- /, "").replace(/\s*\n\s*/g, " "))
      .filter((paragraph) => adviceIn(paragraph).length)
      .map((paragraph) => `${file}: [${adviceIn(paragraph).join(", ")}] ${paragraph}`),
  );
  assert.deepEqual(hits, []);
});

test("a refusal shared by people and agents keeps its next step for people and loses it for an agent", () => {
  const error = new BackendError("no_capacity", ROOM_REFUSAL);
  assert.equal(describeError(error, "Acquiring a box"), ROOM_REFUSAL);
  assert.equal(describeErrorForAgent(error, "Acquiring a box"), ROOM_FACT);
  assert.equal(errorForAgent({ error: ROOM_REFUSAL, agentError: null }), ROOM_FACT);
  assert.match(textOf(failure(error, "Acquiring a box")), new RegExp(`^${ROOM_FACT.replace(/[.']/g, "\\$&")}`));
});

test("a refusal for no room, a full thread, a released box or a box in use ends with its fact, with no Next: line (126)", () => {
  for (const code of ["no_capacity", "limit_reached", "released", "in_use", "backend_off"] as const) {
    const text = textOf(failure(new BoxError(code, "Not made: there is no room on build-1."), "Acquiring a box"));
    assert.equal(text, "Not made: there is no room on build-1.", code);
  }
});

test("a size that does not fit is told what fits, not to pick a preset, which may be what does not fit (#1575)", () => {
  const text = textOf(failure(new BoxError("invalid_size", "Hetzner Cloud cannot take this linux box: the largest box a cpx42 host holds is 6 cores and 14 GiB memory, and this one asks for 8 cores and 16 GiB memory."), "Acquiring a box"));
  assert.doesNotMatch(text, /Pick a preset/);
  assert.match(text, /Next: A box fits within the largest size this names\./);
});
