import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { adviceInAgentText } from "../scripts/agent-advice.ts";
import { registered } from "../scripts/reference.ts";
import { adviceIn, factsOnly } from "../src/core/advice.ts";
import { BackendError } from "../src/backends/types.ts";
import { BoxError, describeError, describeErrorForAgent, errorForAgent } from "../src/core/boxes.ts";
import { failure } from "../src/plugin/tools.ts";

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
  ]) assert.notDeepEqual(adviceIn(advice), [], advice);
  for (const fact of [
    "box_status says when it is ready.",
    "box_job with box \"build-1\" and job \"0123456789ab\" gives its exit code and output once it ends.",
    "Ask for gpu none.",
    `${"BB Box"} tries again by itself when the failure can pass. box_enrol tries at once.`,
    "It starts its shared host again by itself, usually within a minute.",
    "A box fits within the largest size this names.",
  ]) assert.deepEqual(adviceIn(fact), [], fact);
});

test("an agent reads only the facts of a refusal that tells people what to do next", () => {
  assert.equal(factsOnly(ROOM_REFUSAL), ROOM_FACT);
  assert.equal(factsOnly("Its boxes are busy: try again later, or release a box."), "Its boxes are busy.");
  assert.equal(factsOnly("build-1 has 1 GiB of memory free, less than the box needs. Ask for less memory or release a box."), "build-1 has 1 GiB of memory free, less than the box needs. Ask for less memory.");
  assert.equal(factsOnly("Not made: the host is full.\nTry again later.\nIt changed nothing."), "Not made: the host is full.\nIt changed nothing.");
  assert.equal(factsOnly("Box build-1 is ready. box_run runs commands in it."), "Box build-1 is ready. box_run runs commands in it.");
});

test("a refusal shared by people and agents keeps its next step for people and loses it for an agent", () => {
  const error = new BackendError("no_capacity", ROOM_REFUSAL);
  assert.equal(describeError(error, "Acquiring a box"), ROOM_REFUSAL);
  assert.equal(describeErrorForAgent(error, "Acquiring a box"), ROOM_FACT);
  assert.equal(errorForAgent({ error: ROOM_REFUSAL, agentError: null }), ROOM_FACT);
  assert.match(textOf(failure(error, "Acquiring a box")), new RegExp(`^${ROOM_FACT.replace(/[.']/g, "\\$&")}`));
});

test("a refusal for no room, a full thread, a released box or a box in use ends with its fact, with no Next: line (126)", () => {
  for (const code of ["no_capacity", "limit_reached", "released", "in_use"] as const) {
    const text = textOf(failure(new BoxError(code, "Not made: there is no room on build-1."), "Acquiring a box"));
    assert.equal(text, "Not made: there is no room on build-1.", code);
  }
});

test("a size that does not fit is told what fits, not to pick a preset, which may be what does not fit (#1575)", () => {
  const text = textOf(failure(new BoxError("invalid_size", "Hetzner Cloud cannot take this linux box: the largest box a cpx42 host holds is 6 cores and 14 GiB memory, and this one asks for 8 cores and 16 GiB memory."), "Acquiring a box"));
  assert.doesNotMatch(text, /Pick a preset/);
  assert.match(text, /Next: A box fits within the largest size this names\./);
});
