import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DRIVERS } from "../src/backends/index.ts";
import { OPERATOR, SPARES } from "../src/core/boxes.ts";
import { checkDocument, exported, readDraft, type ConfigDocument } from "../src/core/document.ts";
import {
  GIT_IDENTITY_NAMES,
  GIT_VARIABLE_NAMES,
  MAX_VARIABLE_NAMES,
  filterAccess,
  unpassedVariablesLine,
  variablesNoticeLogLine,
  variablesNoticeNames,
  type RawAccess,
} from "../src/core/variables.ts";
import { projectIdOf, setProjectVariables, variableNamesOf } from "../src/plugin/config-edits.ts";
import { unnamedProblems } from "../src/plugin/unshown-input.ts";

const PROJECT = "proj_alpha";

const ALL_RAW: RawAccess = {
  names: [...GIT_VARIABLE_NAMES, "API_KEY", "STRIPE_KEY"].sort(),
  allOf: [],
  project: { id: PROJECT, names: ["PROJ_SECRET", "PROJ_PUBLIC"] },
  known: true,
};

test("filterAccess passes only configured names plus the five git names for a project", () => {
  const result = filterAccess(
    { threadId: "thr_1", projectId: PROJECT },
    ALL_RAW,
    { [PROJECT]: { names: ["API_KEY", "PROJ_SECRET"] } },
  );
  assert.deepEqual(result.names, ["API_KEY", ...GIT_VARIABLE_NAMES].sort());
  assert.deepEqual(result.allOf, []);
  assert.deepEqual(result.project, { id: PROJECT, names: ["PROJ_SECRET"] });
  assert.deepEqual(result.notPassed, ["PROJ_PUBLIC", "STRIPE_KEY"]);
  assert.equal(result.known, true);
});

test("filterAccess with no project passes only the five git names", () => {
  const raw: RawAccess = {
    names: [...GIT_VARIABLE_NAMES, "API_KEY", "OTHER"].sort(),
    allOf: [],
    known: true,
  };
  const result = filterAccess(
    { threadId: "thr_1", projectId: null },
    raw,
    { [PROJECT]: { names: ["API_KEY", "OTHER"] } },
  );
  assert.deepEqual(result.names, [...GIT_VARIABLE_NAMES].sort());
  assert.deepEqual(result.notPassed, ["API_KEY", "OTHER"]);
});

test("filterAccess for a spare passes only the five git names", () => {
  const result = filterAccess(
    { threadId: SPARES, projectId: PROJECT },
    ALL_RAW,
    { [PROJECT]: { names: ["API_KEY", "PROJ_SECRET"], git: false } },
  );
  assert.deepEqual(result.names, [...GIT_VARIABLE_NAMES].sort());
  assert.deepEqual(result.project, { id: PROJECT, names: [] });
  assert.deepEqual(result.notPassed, ["API_KEY", "PROJ_PUBLIC", "PROJ_SECRET", "STRIPE_KEY"]);
});

test("filterAccess does not filter a user's own machine or one transferred to a thread", () => {
  const operator = filterAccess(
    { threadId: OPERATOR, projectId: null },
    { names: ["API_KEY", "GH_TOKEN", "STRIPE_KEY"], allOf: [GIT_IDENTITY_NAMES], known: true },
    {},
  );
  assert.deepEqual(operator.names, ["API_KEY", "GH_TOKEN", "STRIPE_KEY"]);
  assert.deepEqual(operator.allOf, [GIT_IDENTITY_NAMES]);
  assert.deepEqual(operator.notPassed, []);

  const transferred = filterAccess(
    { threadId: "thr_1", projectId: PROJECT, usersMachine: true },
    ALL_RAW,
    { [PROJECT]: { git: false } },
  );
  assert.deepEqual(transferred.names, ALL_RAW.names);
  assert.deepEqual(transferred.project, ALL_RAW.project);
  assert.deepEqual(transferred.notPassed, []);
});

test("filterAccess applies the same filter when BB is unreadable (known: false)", () => {
  const fallback: RawAccess = {
    names: [...GIT_VARIABLE_NAMES, "API_KEY"].sort(),
    allOf: [],
    project: { id: PROJECT, names: ["PROJ_SECRET"] },
    known: false,
  };
  const withDefault = filterAccess({ threadId: "thr_1", projectId: PROJECT }, fallback, undefined);
  assert.deepEqual(withDefault.names, [...GIT_VARIABLE_NAMES].sort());
  assert.deepEqual(withDefault.project, { id: PROJECT, names: [] });
  assert.deepEqual(withDefault.notPassed, ["API_KEY", "PROJ_SECRET"]);
  assert.equal(withDefault.known, false);

  const withGitOff = filterAccess({ threadId: "thr_1", projectId: PROJECT }, fallback, { [PROJECT]: { git: false, names: ["API_KEY"] } });
  assert.deepEqual(withGitOff.names, ["API_KEY"]);
  assert.deepEqual(withGitOff.project, { id: PROJECT, names: [] });
  assert.deepEqual(withGitOff.notPassed, [...GIT_VARIABLE_NAMES, "PROJ_SECRET"].sort());
  assert.equal(withGitOff.known, false);
});

test("filterAccess falls back to only the five git names on missing or malformed settings", () => {
  for (const bad of [
    undefined,
    null,
    "all",
    ["*"],
    true,
    42,
    { [PROJECT]: "all" },
    { [PROJECT]: ["*"] },
    { [PROJECT]: { names: "*" } },
    { [PROJECT]: { names: ["*"] } },
    { [PROJECT]: { names: ["API_KEY", "BAD=VALUE"] } },
    { [PROJECT]: { names: [123] } },
    { [PROJECT]: { git: "false", names: ["API_KEY"] } },
  ]) {
    const result = filterAccess({ threadId: "thr_1", projectId: PROJECT }, ALL_RAW, bad);
    assert.deepEqual(result.names, [...GIT_VARIABLE_NAMES].sort(), JSON.stringify(bad));
    assert.deepEqual(result.project, { id: PROJECT, names: [] }, JSON.stringify(bad));
    assert.deepEqual(result.notPassed, ["API_KEY", "PROJ_PUBLIC", "PROJ_SECRET", "STRIPE_KEY"], JSON.stringify(bad));
  }
});

test("filterAccess with git: false removes all five git names, keeping any also listed in names", () => {
  const none = filterAccess({ threadId: "thr_1", projectId: PROJECT }, ALL_RAW, { [PROJECT]: { git: false } });
  assert.deepEqual(none.names, []);
  assert.deepEqual(none.allOf, []);
  assert.deepEqual(none.project, { id: PROJECT, names: [] });
  assert.deepEqual(none.notPassed, [...GIT_VARIABLE_NAMES, "API_KEY", "PROJ_PUBLIC", "PROJ_SECRET", "STRIPE_KEY"].sort());

  const keepToken = filterAccess(
    { threadId: "thr_1", projectId: PROJECT },
    ALL_RAW,
    { [PROJECT]: { git: false, names: ["GH_TOKEN", "API_KEY"] } },
  );
  assert.deepEqual(keepToken.names, ["API_KEY", "GH_TOKEN"]);
  assert.deepEqual(keepToken.notPassed, [...GIT_IDENTITY_NAMES, "PROJ_PUBLIC", "PROJ_SECRET", "STRIPE_KEY"].sort());
});

test("filterAccess handles overridden built-in Git conditional allOf groups", () => {
  const overridden: RawAccess = {
    names: ["API_KEY", "GH_TOKEN"],
    allOf: [GIT_IDENTITY_NAMES],
    project: { id: PROJECT, names: ["PROJ_SECRET"] },
    known: true,
  };
  const defaultGit = filterAccess({ threadId: "thr_1", projectId: PROJECT }, overridden, {});
  assert.deepEqual(defaultGit.names, ["GH_TOKEN"]);
  assert.deepEqual(defaultGit.allOf, [GIT_IDENTITY_NAMES]);
  assert.deepEqual(defaultGit.notPassed, ["API_KEY", "PROJ_SECRET"]);

  const gitOff = filterAccess({ threadId: "thr_1", projectId: PROJECT }, overridden, { [PROJECT]: { git: false } });
  assert.deepEqual(gitOff.names, []);
  assert.deepEqual(gitOff.allOf, []);
  assert.deepEqual(gitOff.notPassed, ["API_KEY", ...GIT_VARIABLE_NAMES, "PROJ_SECRET"].sort());

  const gitOffOneIdentity = filterAccess(
    { threadId: "thr_1", projectId: PROJECT },
    overridden,
    { [PROJECT]: { git: false, names: ["GIT_AUTHOR_NAME"] } },
  );
  assert.deepEqual(gitOffOneIdentity.names, []);
  assert.deepEqual(gitOffOneIdentity.allOf, [["GIT_AUTHOR_NAME"]]);
  assert.deepEqual(
    gitOffOneIdentity.notPassed,
    ["API_KEY", "GH_TOKEN", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME", "PROJ_SECRET"].sort(),
  );
});

test("unpassedVariablesLine, variablesNoticeNames and variablesNoticeLogLine format names cleanly", () => {
  assert.equal(unpassedVariablesLine([]), "");
  assert.equal(unpassedVariablesLine(["A", "B"]), "BB has these variables that this box's commands do not get: A, B.");
  assert.deepEqual(variablesNoticeNames(true, ["A", "GH_TOKEN"], [["B"]]), []);
  assert.deepEqual(variablesNoticeNames(false, ["Z_VAR", "GH_TOKEN", "GIT_AUTHOR_NAME"], [["A_VAR", "Z_VAR"]]), ["A_VAR", "Z_VAR"]);
  assert.match(variablesNoticeLogLine(["A_VAR", "B_VAR"]), /A_VAR, B_VAR/);
  assert.match(variablesNoticeLogLine(["A_VAR"]), /Variables/);
});

test("configuration document validates variables, removes duplicates, bounds count, refuses unknown keys, and round-trips exports", () => {
  const draft = {
    schema: 1,
    revision: 3,
    backends: [],
    kinds: {},
    general: {},
    variables: {
      proj_a: { names: ["B_VAR", "A_VAR", "B_VAR"], git: false },
      proj_b: { names: ["C_VAR"], git: true },
    },
  };
  const read = readDraft(draft, DRIVERS);
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.document.variables, {
    proj_a: { names: ["A_VAR", "B_VAR"], git: false },
    proj_b: { names: ["C_VAR"] },
  });
  assert.deepEqual(checkDocument(read.document, {}, DRIVERS), []);

  const out = exported(read.document, {}, DRIVERS);
  const roundTrip = readDraft(out, DRIVERS);
  assert.deepEqual(roundTrip.problems, []);
  assert.deepEqual(roundTrip.document, out);

  const empty = readDraft({ schema: 1, revision: 1, backends: [], kinds: {}, general: {}, variables: {} }, DRIVERS);
  assert.deepEqual(empty.problems, []);
  assert.deepEqual(empty.document.variables, {});

  const absent = readDraft({ schema: 1, revision: 1, backends: [], kinds: {}, general: {} }, DRIVERS);
  assert.deepEqual(absent.problems, []);
  assert.equal(absent.document.variables, undefined);
});

test("configuration document rejects invalid variable names, excessive counts, and unknown keys without leaking values", () => {
  const canary = "SecretCanaryValue99123";
  const badDrafts = [
    { variables: "not-an-object" },
    { variables: { "bad key with space": { names: ["A"] } } },
    { variables: { proj_a: "not-an-object" } },
    { variables: { proj_a: { names: ["VALID", `1BAD_${canary}`] } } },
    { variables: { proj_a: { names: [`KEY=${canary}`] } } },
    { variables: { proj_a: { git: canary } } },
    { variables: { proj_a: { [canary]: true } } },
    { variables: { proj_a: { names: Array.from({ length: MAX_VARIABLE_NAMES + 1 }, (_, i) => `VAR_${i}`) } } },
  ];
  for (const bad of badDrafts) {
    const read = readDraft(bad, DRIVERS);
    assert.ok(read.problems.length > 0, JSON.stringify(bad));
    const unnamed = JSON.stringify(unnamedProblems(read.problems));
    assert.equal(unnamed.includes(canary), false, `canary leaked in ${unnamed}`);
  }
});

test("config-edits resolves projects and updates variables cleanly", () => {
  const known = [
    { id: "proj_personal", name: "Personal" },
    { id: "proj_work", name: "Work" },
  ];
  assert.equal(projectIdOf("Personal", known), "proj_personal");
  assert.equal(projectIdOf("proj_work", known), "proj_work");
  assert.equal(projectIdOf("work", known), "proj_work");
  assert.throws(() => projectIdOf("SecretMissingProject", known), (error: Error) => !error.message.includes("SecretMissingProject"));
  assert.deepEqual(variableNamesOf("B, A, B"), ["A", "B"]);
  assert.deepEqual(variableNamesOf(""), []);
  assert.throws(() => variableNamesOf("BAD=SECRET"), (error: Error) => !error.message.includes("SECRET"));

  const base: ConfigDocument = { schema: 1, revision: 1, backends: [], kinds: {}, general: {} };
  const dismissed = setProjectVariables(base, "proj_work", { names: [] });
  assert.deepEqual(dismissed.document.variables, {});
  assert.ok(dismissed.changes.length > 0, "saving default when variables was absent records a change");

  const added = setProjectVariables(dismissed.document, "proj_work", { names: ["API_KEY"], git: false });
  assert.deepEqual(added.document.variables, { proj_work: { names: ["API_KEY"], git: false } });
  const cleared = setProjectVariables(added.document, "proj_work", { names: [], git: true });
  assert.deepEqual(cleared.document.variables, {});
});
