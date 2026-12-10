import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { APT_SNAPSHOT, PIN_FILES } from "../src/backends/pin-files.ts";
import { tempDir } from "./helpers.ts";

const WORKFLOW = readFileSync(new URL("../.github/workflows/pins.yml", import.meta.url), "utf8");
const ON_MAIN = "if: github.ref == 'refs/heads/main'";

function jobs(text: string): Map<string, string> {
  const body = text.slice(text.indexOf("\njobs:\n") + "\njobs:\n".length);
  const found = new Map<string, string>();
  for (const block of body.split(/\n(?=  [a-z][a-z-]*:\n)/)) found.set(/^ {2}([a-z][a-z-]*):/.exec(block)![1]!, block);
  return found;
}

function steps(job: string): string[] {
  return job.split(/\n(?= {6}- )/).slice(1);
}

const JOBS = jobs(WORKFLOW);
const CHECK_STEP = "Refuse a patch that changes more than the pins";

function named(job: string, name: string): string {
  const found = steps(job).find((step) => step.startsWith(`      - name: ${name}\n`));
  assert.ok(found, name);
  return found;
}

function block(step: string, key: string): string {
  const lines = step.split("\n");
  const start = lines.findIndex((line) => line.trimStart() === `${key}: |`);
  assert.ok(start >= 0, key);
  const indent = lines[start + 1]!.length - lines[start + 1]!.trimStart().length;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && line.length - line.trimStart().length < indent) break;
    body.push(line.slice(indent));
  }
  return `${body.join("\n").trimEnd()}\n`;
}

const CHECK = named(JOBS.get("propose")!, CHECK_STEP);
const ALLOWED = block(CHECK, "ALLOWED");

function changes(path: string): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", "-old", "+new", ""].join("\n");
}

function created(path: string): string {
  return [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, "@@ -0,0 +1 @@", "+new", ""].join("\n");
}

function renamed(from: string, to: string): string {
  return [`diff --git a/${from} b/${to}`, "similarity index 100%", `rename from ${from}`, `rename to ${to}`, ""].join("\n");
}

function checkPatch(patch: string): { status: number | null; output: string } {
  const runnerTemp = tempDir("pins-check");
  mkdirSync(join(runnerTemp, "pins-proposal"));
  writeFileSync(join(runnerTemp, "pins-proposal", "pins.patch"), patch);
  writeFileSync(join(runnerTemp, "check.sh"), block(CHECK, "run"));
  const ran = spawnSync("bash", ["-e", join(runnerTemp, "check.sh")], { cwd: runnerTemp, env: { PATH: process.env.PATH, ALLOWED, RUNNER_TEMP: runnerTemp }, encoding: "utf8" });
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` };
}

const PIN_PATHS = [...PIN_FILES.map((file) => `setup/${file.path}`), `setup/${APT_SNAPSHOT}`];

test("the pin refresh resolves with a read-only token that only the pins command sees, and runs no third-party code where the token can write", () => {
  assert.match(WORKFLOW, /^permissions: \{\}$/m, "no permission by default");
  const resolve = JOBS.get("resolve")!;
  const propose = JOBS.get("propose")!;
  assert.match(resolve, /\n {4}permissions:\n {6}contents: read\n(?! {6})/);
  assert.doesNotMatch(resolve, /write/);
  assert.match(resolve, /actions\/checkout@v\d+\n {8}with:\n {10}persist-credentials: false/);
  assert.equal(resolve.split("github.token").length - 1, 1, "the job names the token once");
  const signedIn = steps(resolve).filter((step) => step.includes("github.token"));
  assert.equal(signedIn.length, 1, "one step has the token");
  assert.match(signedIn[0]!, /npm run --silent pins /);
  assert.match(resolve, /actions\/upload-artifact@v\d+/);
  assert.match(resolve, /git diff --cached --binary/);

  assert.match(propose, /\n {4}needs: resolve\n/);
  assert.match(propose, /\n {4}permissions:\n {6}contents: write\n {6}pull-requests: write\n/);
  assert.doesNotMatch(propose, /\bnpm\b|\bnode\b|\bnpx\b|scripts\//, "no npm and no repository script");
  for (const step of steps(propose).filter((one) => /^ {6}- uses: /.test(one))) assert.match(step, /uses: actions\/(checkout|download-artifact)@v\d+/, step);
  assert.match(propose, /git apply --index /);
  assert.match(propose, /sha256sum -c -/, "gh is checked against its pin");
});

test("the pin refresh runs only on main, and says so on another ref", () => {
  for (const name of ["resolve", "propose"]) assert.ok(JOBS.get(name)!.includes(`\n    ${ON_MAIN}\n`), name);
  const other = JOBS.get("not-main")!;
  assert.ok(other.includes("\n    if: github.ref != 'refs/heads/main'\n"));
  assert.match(other, /::warning::The pin refresh runs only on main/);
  assert.deepEqual([...JOBS.keys()].sort(), ["not-main", "propose", "resolve"]);
});

test("the pin refresh fails after it proposes the pins when a tool kept its pin", () => {
  const names = steps(JOBS.get("propose")!).map((step) => /- name: (.+)/.exec(step)?.[1] ?? "");
  const proposed = names.indexOf("Push the branch and open or update its pull request");
  const failed = names.indexOf("Fail when a tool kept its pin because upstream could not be read or did not verify");
  assert.ok(proposed >= 0 && failed === names.length - 1 && failed > proposed, names.join(", "));
  assert.match(steps(JOBS.get("propose")!).at(-1)!, /if: needs\.resolve\.outputs\.status != '0'/);
  assert.match(JOBS.get("resolve")!, /outputs:\n {6}status: \$\{\{ steps\.pins\.outputs\.status \}\}/);
});

test("the patch check allows the pin files, the apt snapshot and docs/reference, and nothing else", () => {
  assert.deepEqual(ALLOWED.trim().split("\n").sort(), [...PIN_PATHS, "docs/reference/"].sort());
});

test("the job that can push refuses a patch that changes more than the pins, before it pushes", () => {
  const names = steps(JOBS.get("propose")!).map((step) => /- name: (.+)/.exec(step)?.[1] ?? "");
  assert.ok(names.indexOf(CHECK_STEP) >= 0 && names.indexOf(CHECK_STEP) < names.indexOf("Push the branch and open or update its pull request"), names.join(", "));

  const pinsOnly = checkPatch([...PIN_PATHS, "docs/reference/cli.md"].map(changes).join(""));
  assert.equal(pinsOnly.status, 0, pinsOnly.output);
  assert.equal(checkPatch("").status, 0, "an empty patch has nothing to refuse");

  const refused = {
    "a change to src/": changes("src/backends/versions.ts"),
    "a pin file and src/": changes(PIN_PATHS[0]!) + changes("src/core/document.ts"),
    "a new file beside the pins": created("setup/proxmox-lxc/template/run-me.sh"),
    "a new file in docs/reference": created("docs/reference/new.md"),
    "a rename out of docs/reference": renamed("docs/reference/cli.md", "src/plugin/cli.ts"),
    "a path out of docs/reference": changes("docs/reference/../../src/plugin/cli.ts"),
    "the docs/reference folder itself": changes("docs/reference/"),
    "a file that is not a patch": "not a patch\n",
  };
  for (const [what, patch] of Object.entries(refused)) {
    const ran = checkPatch(patch);
    assert.notEqual(ran.status, 0, `${what}: ${ran.output}`);
  }
  assert.match(checkPatch(changes("src/backends/versions.ts")).output, /::error::The patch from the resolve job/);
});

test("the pull request it updates is one from this repository by GitHub Actions, not a fork's branch of the same name", () => {
  const query = /pr=\$\(gh pr list (.+)\)$/m.exec(JOBS.get("propose")!)?.[1] ?? "";
  assert.match(query, /--head "\$BRANCH"/);
  assert.match(query, /--author app\/github-actions /);
  assert.match(query, /select\(\.isCrossRepository == false and \.author\.login == "app\/github-actions"\)/);
});

test("output from upstream and the proposal goes to the job log with workflow commands stopped", () => {
  const printing = [...JOBS.values()].flatMap(steps).filter((step) => /^ {10}(cat |git diff --cached --stat)/m.test(step));
  assert.equal(printing.length, 3, "the pins output twice and the change summary");
  for (const step of printing) {
    const lines = block(step, "run").split("\n");
    const printed = lines.findIndex((line) => /^(cat |git diff --cached --stat)/.test(line));
    assert.equal(lines[printed - 2], "stop=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')", step);
    assert.equal(lines[printed - 1], 'echo "::stop-commands::$stop"', step);
    assert.equal(lines[printed + 1], 'echo "::$stop::"', step);
  }
});
