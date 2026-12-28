import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DRIVERS } from "../src/backends/index.ts";
import { OPERATOR, SPARES } from "../src/core/boxes.ts";
import { checkDocument, exported, readDraft, type ConfigDocument } from "../src/core/document.ts";
import {
  withChoice,
  GIT_IDENTITY_NAMES,
  GIT_VARIABLE_NAMES,
  MAX_VARIABLE_NAMES,
  filterAccess,
  unpassedVariablesLine,
  unreadableVariablesLine,
  type RawAccess,
} from "../src/core/variables.ts";
import { projectIdOf, setVariablesChoice, variableNamesOf } from "../src/plugin/config-edits.ts";
import { unnamedProblems } from "../src/plugin/unshown-input.ts";

const PROJECT = "proj_alpha";
const OTHER_PROJECT = "proj_beta";

const ALL_RAW: RawAccess = {
  names: [...GIT_VARIABLE_NAMES, "API_KEY", "STRIPE_KEY"].sort(),
  allOf: [],
  project: { id: PROJECT, names: ["PROJ_PUBLIC", "PROJ_SECRET"] },
  known: true,
};
const EVERY_NAME = [...ALL_RAW.names, ...ALL_RAW.project!.names].sort();

const IN_PROJECT = { threadId: "thr_1", projectId: PROJECT };
const WITHOUT_PROJECT = { threadId: "thr_1", projectId: null };
const SPARE = { threadId: SPARES, projectId: PROJECT };

function passedTo(box: { threadId: string; projectId: string | null; usersMachine?: boolean }, variables: unknown, raw: RawAccess = ALL_RAW): string[] {
  const result = filterAccess(box, raw, variables);
  return [...new Set([...result.names, ...result.allOf.flat(), ...(result.project?.names ?? [])])].sort();
}

test("with nothing set every box gets every variable, unchanged", () => {
  for (const variables of [undefined, {}, { projects: {} }, { everyBox: { pass: "all" } }, { everyBox: { pass: "all", except: [] } }]) {
    for (const box of [IN_PROJECT, WITHOUT_PROJECT, SPARE]) {
      assert.deepEqual(filterAccess(box, ALL_RAW, variables), { ...ALL_RAW, notPassed: [] }, JSON.stringify(variables));
    }
  }
});

test("the choice for every box covers project boxes, spares and boxes with no project", () => {
  const cases = [
    [{ pass: "all", except: ["API_KEY", "GH_TOKEN"] }, EVERY_NAME.filter((name) => name !== "API_KEY" && name !== "GH_TOKEN")],
    [{ pass: "only", names: ["API_KEY"] }, ["API_KEY"]],
    [{ pass: "only", names: [] }, []],
    [{ pass: "none" }, []],
  ] as const;
  for (const [everyBox, expected] of cases) {
    for (const box of [IN_PROJECT, WITHOUT_PROJECT, SPARE]) {
      assert.deepEqual(passedTo(box, { everyBox }), expected, JSON.stringify(everyBox));
      assert.deepEqual(filterAccess(box, ALL_RAW, { everyBox }).notPassed, EVERY_NAME.filter((name) => !(expected as readonly string[]).includes(name)));
    }
  }
});

test("a project's choice replaces the one for every box and adds nothing to it", () => {
  const everyBox = { pass: "all", except: ["API_KEY"] };
  const own = (choice: unknown) => ({ everyBox, projects: { [PROJECT]: choice } });
  assert.deepEqual(passedTo(IN_PROJECT, own({ pass: "all" })), EVERY_NAME);
  assert.deepEqual(passedTo(IN_PROJECT, own({ pass: "all", except: ["STRIPE_KEY"] })), EVERY_NAME.filter((name) => name !== "STRIPE_KEY"));
  assert.deepEqual(passedTo(IN_PROJECT, own({ pass: "only", names: ["API_KEY"] })), ["API_KEY"]);
  assert.deepEqual(passedTo(IN_PROJECT, { everyBox: { pass: "only", names: ["API_KEY"] }, projects: { [PROJECT]: { pass: "only", names: ["STRIPE_KEY"] } } }), ["STRIPE_KEY"]);
  assert.deepEqual(passedTo(IN_PROJECT, own({ pass: "none" })), []);
  assert.deepEqual(passedTo(IN_PROJECT, { everyBox, projects: { [OTHER_PROJECT]: { pass: "none" } } }), EVERY_NAME.filter((name) => name !== "API_KEY"), "a project with no entry follows the choice for every box");
  for (const box of [WITHOUT_PROJECT, SPARE]) assert.deepEqual(passedTo(box, own({ pass: "none" })), EVERY_NAME.filter((name) => name !== "API_KEY"), "a project's choice covers no spare and no box without a project");
});

test("a variable added in BB later passes under all and does not pass under only", () => {
  const later: RawAccess = { ...ALL_RAW, names: [...ALL_RAW.names, "ADDED_LATER"].sort() };
  for (const variables of [undefined, { everyBox: { pass: "all", except: ["API_KEY"] } }, { everyBox: { pass: "none" }, projects: { [PROJECT]: { pass: "all" } } }]) {
    assert.equal(passedTo(IN_PROJECT, variables, later).includes("ADDED_LATER"), true, JSON.stringify(variables));
  }
  for (const variables of [{ everyBox: { pass: "only", names: ["API_KEY"] } }, { projects: { [PROJECT]: { pass: "only", names: ["API_KEY"] } } }, { projects: { [PROJECT]: { pass: "none" } } }]) {
    assert.equal(passedTo(IN_PROJECT, variables, later).includes("ADDED_LATER"), false, JSON.stringify(variables));
  }
});

test("your own machines keep every name, also while transferred to a thread", () => {
  const nothing = { everyBox: { pass: "none" }, projects: { [PROJECT]: { pass: "none" } } };
  for (const box of [{ threadId: OPERATOR, projectId: null }, { ...IN_PROJECT, usersMachine: true }]) {
    for (const variables of [nothing, "garbage"]) assert.deepEqual(filterAccess(box, ALL_RAW, variables), { ...ALL_RAW, notPassed: [] });
  }
});

test("a part that cannot be read passes nothing to any filtered box", () => {
  for (const bad of [null, "all", ["*"], true, 42, { everybox: { pass: "none" } }, { everyBox: { pass: "all" }, extra: 1 }]) {
    for (const box of [IN_PROJECT, WITHOUT_PROJECT, SPARE]) {
      const result = filterAccess(box, ALL_RAW, bad);
      assert.deepEqual(passedTo(box, bad), [], JSON.stringify(bad));
      assert.deepEqual(result.notPassed, EVERY_NAME, JSON.stringify(bad));
    }
  }
});

const UNREADABLE_CHOICES = [
  null,
  "all",
  {},
  { pass: "some" },
  { pass: "all", except: "API_KEY" },
  { pass: "all", except: null },
  { pass: "all", except: ["BAD=NAME"] },
  { pass: "all", names: ["API_KEY"] },
  { pass: "only" },
  { pass: "only", names: [123] },
  { pass: "only", names: ["API_KEY"], except: [] },
  { pass: "none", names: [] },
  { pass: "none", extra: true },
];

test("a choice for every box that cannot be read passes nothing to the boxes that follow it, and a project with its own keeps it", () => {
  for (const everyBox of UNREADABLE_CHOICES) {
    const variables = { everyBox, projects: { [OTHER_PROJECT]: { pass: "only", names: ["API_KEY"] } } };
    for (const box of [IN_PROJECT, WITHOUT_PROJECT, SPARE]) assert.deepEqual(passedTo(box, variables), [], JSON.stringify(everyBox));
    assert.deepEqual(passedTo({ threadId: "thr_1", projectId: OTHER_PROJECT }, variables), ["API_KEY"], JSON.stringify(everyBox));
  }
});

test("projects that cannot be read pass nothing to any box with a project", () => {
  for (const projects of [null, "none", [], 7]) {
    assert.deepEqual(passedTo(IN_PROJECT, { projects }), [], JSON.stringify(projects));
    for (const box of [WITHOUT_PROJECT, SPARE]) assert.deepEqual(passedTo(box, { projects }), EVERY_NAME, JSON.stringify(projects));
  }
});

test("one project's choice that cannot be read passes nothing to that project's boxes alone", () => {
  for (const choice of UNREADABLE_CHOICES) {
    const variables = { projects: { [PROJECT]: choice } };
    assert.deepEqual(passedTo(IN_PROJECT, variables), [], JSON.stringify(choice));
    for (const box of [{ threadId: "thr_1", projectId: OTHER_PROJECT }, WITHOUT_PROJECT, SPARE]) assert.deepEqual(passedTo(box, variables), EVERY_NAME, JSON.stringify(choice));
  }
});

test("Git names are ordinary names, also in the group that needs all of them", () => {
  const overridden: RawAccess = { names: ["API_KEY", "GH_TOKEN"], allOf: [GIT_IDENTITY_NAMES], known: false };
  const left = filterAccess(IN_PROJECT, overridden, { everyBox: { pass: "all", except: ["GIT_AUTHOR_NAME"] } });
  assert.deepEqual(left.names, ["API_KEY", "GH_TOKEN"]);
  assert.deepEqual(left.allOf, [["GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"].sort((a, b) => GIT_IDENTITY_NAMES.indexOf(a as never) - GIT_IDENTITY_NAMES.indexOf(b as never))]);
  assert.deepEqual(left.notPassed, ["GIT_AUTHOR_NAME"]);
  assert.equal(left.known, false);
  const none = filterAccess(IN_PROJECT, overridden, { everyBox: { pass: "none" } });
  assert.deepEqual([none.names, none.allOf], [[], []]);
});

test("the unreadable line names what cannot be read and never its value", () => {
  assert.equal(unreadableVariablesLine(undefined), null);
  assert.equal(unreadableVariablesLine({ everyBox: { pass: "none" } }), null);
  assert.match(unreadableVariablesLine("SecretValue") ?? "", /cannot read the Variables setting, so boxes get none/);
  assert.match(unreadableVariablesLine({ everyBox: "SecretValue" }) ?? "", /the choice for every box/);
  assert.match(unreadableVariablesLine({ projects: "SecretValue" }) ?? "", /the projects' choices/);
  assert.match(unreadableVariablesLine({ projects: { [PROJECT]: "SecretValue" } }) ?? "", /the choice of project proj_alpha/);
  assert.doesNotMatch(unreadableVariablesLine({ everyBox: "SecretValue" }) ?? "", /SecretValue/);
  assert.equal(unpassedVariablesLine([]), "");
  assert.equal(unpassedVariablesLine(["A", "B"]), "BB has these variables that this box's commands do not get: A, B.");
});

const EMPTY: ConfigDocument = { schema: 1, revision: 1, backends: [], kinds: {}, general: {} };
const draftWith = (variables: unknown) => readDraft({ ...EMPTY, variables }, DRIVERS);

test("the configuration keeps each choice sorted and once, and leaves out what says nothing", () => {
  const read = draftWith({
    everyBox: { pass: "all", except: ["B_VAR", "A_VAR", "B_VAR"] },
    projects: {
      proj_a: { pass: "only", names: ["B_VAR", "A_VAR", "B_VAR"] },
      proj_b: { pass: "all", except: [] },
      proj_c: { pass: "only", names: [] },
      proj_d: { pass: "none" },
    },
  });
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.document.variables, {
    everyBox: { pass: "all", except: ["A_VAR", "B_VAR"] },
    projects: {
      proj_a: { pass: "only", names: ["A_VAR", "B_VAR"] },
      proj_b: { pass: "all" },
      proj_c: { pass: "only", names: [] },
      proj_d: { pass: "none" },
    },
  });
  assert.deepEqual(checkDocument(read.document, {}, DRIVERS), []);
  const out = exported(read.document, {}, DRIVERS);
  assert.deepEqual(readDraft(out, DRIVERS).document, out);
  for (const nothing of [undefined, {}, { projects: {} }, { everyBox: { pass: "all" } }, { everyBox: { pass: "all", except: [] }, projects: {} }]) {
    const result = draftWith(nothing);
    assert.deepEqual(result.problems, [], JSON.stringify(nothing));
    assert.equal("variables" in result.document, false, JSON.stringify(nothing));
  }
});

test("the configuration refuses a choice it cannot read, too many names and too many projects, without showing a value", () => {
  const canary = "SecretCanaryValue99123";
  const tooMany = Array.from({ length: MAX_VARIABLE_NAMES + 1 }, (_, index) => `VAR_${index}`);
  for (const bad of [
    null,
    canary,
    { [canary]: true },
    { everyBox: null },
    { everyBox: canary },
    { everyBox: { pass: canary } },
    { everyBox: { pass: "only", names: [`KEY=${canary}`] } },
    { everyBox: { pass: "only", names: ["A"], except: [canary] } },
    { everyBox: { pass: "none", [canary]: 1 } },
    { everyBox: { pass: "all", except: tooMany } },
    { everyBox: { pass: "only", names: tooMany } },
    { projects: null },
    { projects: canary },
    { projects: { "bad key": { pass: "none" } } },
    { projects: { proj_a: canary } },
    { projects: { proj_a: { pass: "all", except: [`1${canary}`] } } },
    { projects: Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`proj_${index}`, { pass: "none" }])) },
  ]) {
    const read = draftWith(bad);
    assert.ok(read.problems.length > 0, JSON.stringify(bad)?.slice(0, 80));
    assert.equal(JSON.stringify(unnamedProblems(read.problems)).includes(canary), false, `a value shows for ${JSON.stringify(bad)?.slice(0, 80)}`);
  }
});

test("the unreadable line names the command that mends each case", () => {
  const line = (variables: unknown) => unreadableVariablesLine(variables) ?? "";
  assert.match(line({ everyBox: "x" }), /under it get none.*menu for Every box.*bb box variables set --every-box/);
  assert.match(line({ projects: { prj_a: "x" } }), /under it get none.*project's menu.*bb box variables set --project prj_a and --all, --only, --none or --follow\./);
  for (const several of [{ projects: [1] }, { everyBox: "x", projects: { prj_a: "x" } }, { projects: { prj_a: "x", prj_b: "x" } }]) {
    assert.match(line(several), /under them get none.*bb box config apply\./, JSON.stringify(several));
    assert.doesNotMatch(line(several), /variables set/);
  }
});

test("editing one scope keeps a choice for every box that cannot be read", () => {
  for (const unread of [{ pass: "all", except: null }, { pass: "all", extra: true }, { pass: "none", names: [] }, null]) {
    const edited = withChoice({ everyBox: unread }, "prj_a", { pass: "none" });
    assert.deepEqual(edited, { everyBox: unread, projects: { prj_a: { pass: "none" } } }, JSON.stringify(unread));
    assert.deepEqual(withChoice(edited, "prj_a", undefined), { everyBox: unread });
  }
});

test("setting a choice stores exactly what is given, and follow removes a project's own", () => {
  const known = [
    { id: "proj_personal", name: "Personal" },
    { id: "proj_work", name: "Work" },
  ];
  assert.equal(projectIdOf("Personal", known), "proj_personal");
  assert.equal(projectIdOf("work", known), "proj_work");
  assert.throws(() => projectIdOf("SecretMissingProject", known), (error: Error) => !error.message.includes("SecretMissingProject"));
  assert.deepEqual(variableNamesOf("B, A, B"), ["A", "B"]);
  assert.deepEqual(variableNamesOf(""), []);
  assert.throws(() => variableNamesOf("BAD=SECRET"), (error: Error) => !error.message.includes("SECRET"));

  const only = setVariablesChoice(EMPTY, "proj_work", { pass: "only", names: ["API_KEY"] });
  assert.deepEqual(only.document.variables, { projects: { proj_work: { pass: "only", names: ["API_KEY"] } } });
  assert.deepEqual(only.changes, [{ path: "variables.projects.proj_work", words: "same as every box → only API_KEY" }]);
  const all = setVariablesChoice(only.document, "proj_work", { pass: "all" });
  assert.deepEqual(all.document.variables, { projects: { proj_work: { pass: "all" } } }, "all is a project's own choice");
  const everyNone = setVariablesChoice(all.document, null, { pass: "none" });
  assert.deepEqual(everyNone.document.variables, { everyBox: { pass: "none" }, projects: { proj_work: { pass: "all" } } });
  const followed = setVariablesChoice(everyNone.document, "proj_work", undefined);
  assert.deepEqual(followed.document.variables, { everyBox: { pass: "none" } });
  const reset = setVariablesChoice(followed.document, null, { pass: "all" });
  assert.equal("variables" in reset.document, false);
  assert.deepEqual(setVariablesChoice(EMPTY, null, { pass: "all" }).changes, []);
  assert.deepEqual(setVariablesChoice(EMPTY, "proj_work", undefined).changes, []);
});
