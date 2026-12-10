import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

const PIN_PATHS = [...PIN_FILES.map((file) => `setup/${file.path}`), `setup/${APT_SNAPSHOT}`];
const EXECUTABLE_PIN = "setup/proxmox-qemu/build.sh";
const TAB_NAMED_PAGE = "docs/reference/tab\tname.md";
const OTHER_FILES = ["AGENTS.md", "src/backends/versions.ts", "src/core/document.ts", "docs/reference/README.md", "docs/reference/cli.md", TAB_NAMED_PAGE];
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "box", GIT_AUTHOR_EMAIL: "box@example.com", GIT_COMMITTER_NAME: "box", GIT_COMMITTER_EMAIL: "box@example.com" };

function git(cwd: string, ...args: string[]): string {
  const ran = spawnSync("git", args, { cwd, env: { PATH: process.env.PATH, ...GIT_ENV }, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout;
}

function checkout(): string {
  const repo = tempDir("pins-repo");
  for (const path of [...PIN_PATHS, ...OTHER_FILES]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), "old\n");
  }
  chmodSync(join(repo, EXECUTABLE_PIN), 0o755);
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  return repo;
}

function quoted(path: string): string {
  return path.includes("\t") ? `"${path.replaceAll("\t", "\\t")}"` : path;
}

function edit(from: string, to: string, before = "old", after = "new"): string {
  return [`diff --git ${quoted(`a/${from}`)} ${quoted(`b/${to}`)}`, `--- ${quoted(`a/${from}`)}`, `+++ ${quoted(`b/${to}`)}`, "@@ -1 +1 @@", `-${before}`, `+${after}`, ""].join("\n");
}

function changes(path: string): string {
  return edit(path, path);
}

function created(path: string): string {
  return [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, "@@ -0,0 +1 @@", "+new", ""].join("\n");
}

function deleted(path: string): string {
  return [`diff --git a/${path} b/${path}`, "deleted file mode 100644", `--- a/${path}`, "+++ /dev/null", "@@ -1 +0,0 @@", "-old", ""].join("\n");
}

function renamed(from: string, to: string): string {
  return [`diff --git a/${from} b/${to}`, "similarity index 100%", `rename from ${from}`, `rename to ${to}`, ""].join("\n");
}

function modeChanged(path: string, oldMode: string, newMode: string): string {
  return [`diff --git a/${path} b/${path}`, `old mode ${oldMode}`, `new mode ${newMode}`, ""].join("\n");
}

function modeChangedWithoutOldMode(path: string, newMode: string): string {
  return [`diff --git a/${path} b/${path}`, `new mode ${newMode}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", "-old", "+new", ""].join("\n");
}

function checkPatch(patch: string): { status: number | null; output: string; staged: string[] } {
  const repo = checkout();
  const runnerTemp = tempDir("pins-check");
  mkdirSync(join(runnerTemp, "pins-proposal"));
  writeFileSync(join(runnerTemp, "pins-proposal", "pins.patch"), patch);
  writeFileSync(join(runnerTemp, "check.sh"), block(CHECK, "run"));
  const ran = spawnSync("bash", ["-e", join(runnerTemp, "check.sh")], { cwd: repo, env: { PATH: process.env.PATH, ...GIT_ENV, ALLOWED, RUNNER_TEMP: runnerTemp }, encoding: "utf8" });
  const staged = git(repo, "-c", "core.quotePath=true", "diff", "--cached", "--name-only", "--no-renames").split("\n").filter(Boolean);
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}`, staged };
}

function outsideStoppedCommands(output: string): string {
  const stop = /^::stop-commands::([0-9a-f]{32})$/m.exec(output);
  assert.ok(stop, output);
  const end = output.indexOf(`\n::${stop[1]}::\n`, stop.index);
  assert.ok(end > stop.index, output);
  return output.slice(0, stop.index) + output.slice(end + `\n::${stop[1]}::\n`.length);
}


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

test("the job that can push checks the patch before it installs gh or pushes", () => {
  const names = steps(JOBS.get("propose")!).map((step) => /- name: (.+)/.exec(step)?.[1] ?? "");
  const checked = names.indexOf(CHECK_STEP);
  assert.ok(checked >= 0 && checked < names.indexOf("Install gh at its Linux pin") && checked < names.indexOf("Push the branch and open or update its pull request"), names.join(", "));
  assert.equal(JOBS.get("propose")!.split("git apply").length - 1, 1, "the patch is applied once, by the check");
});

test("the patch check stages a change to the pin files and docs/reference", () => {
  const allowed = [...PIN_PATHS, "docs/reference/cli.md"];
  const ran = checkPatch(allowed.map(changes).join(""));
  assert.equal(ran.status, 0, ran.output);
  assert.deepEqual(ran.staged.sort(), allowed.sort());
  assert.equal(checkPatch("").status, 0, "an empty patch has nothing to refuse");
});

const REFUSED = {
  "a move from AGENTS.md to a new page in docs/reference": edit("AGENTS.md", "docs/reference/evil.md"),
  "a move from AGENTS.md onto an existing page in docs/reference": edit("AGENTS.md", "docs/reference/README.md"),
  "a deleted page in docs/reference": deleted("docs/reference/cli.md"),
  "a new page in docs/reference": created("docs/reference/new.md"),
  "a renamed page in docs/reference": renamed("docs/reference/cli.md", "docs/reference/renamed.md"),
  "a mode change with old mode": modeChanged(PIN_PATHS[0]!, "100644", "100755"),
  "a mode change without old mode": modeChangedWithoutOldMode(PIN_PATHS[0]!, "100755"),
  "a mode change back to 100644 on an executable pin": modeChanged(EXECUTABLE_PIN, "100755", "100644"),
  "a page whose path git quotes": changes(TAB_NAMED_PAGE),
  "a path out of docs/reference with ..": changes("docs/reference/../../src/backends/versions.ts"),
  "a change to src/": changes("src/backends/versions.ts"),
  "a pin file and src/": changes(PIN_PATHS[0]!) + changes("src/core/document.ts"),
  "a patch that changes nothing": edit(PIN_PATHS[0]!, PIN_PATHS[0]!, "old", "old"),
  "a file that is not a patch": "not a patch\n",
};

for (const [what, patch] of Object.entries(REFUSED)) {
  test(`the patch check refuses ${what}, and prints what it found with workflow commands stopped`, () => {
    const ran = checkPatch(patch);
    assert.notEqual(ran.status, 0, ran.output);
    assert.equal(outsideStoppedCommands(ran.output).trim().split("\n").length, 1, ran.output);
    assert.match(outsideStoppedCommands(ran.output), /^::error::The patch from the resolve job/);
  });
}

test("the pull request's title, commit message and body are printable ASCII and mention no one before gh reads them", () => {
  const names = steps(JOBS.get("propose")!).map((step) => /- name: (.+)/.exec(step)?.[1] ?? "");
  const filter = "Keep the pull request's text to printable ASCII, mentioning no one";
  assert.ok(names.indexOf(filter) >= 0 && names.indexOf(filter) < names.indexOf("Push the branch and open or update its pull request"), names.join(", "));
  const runnerTemp = tempDir("pins-text");
  const proposal = join(runnerTemp, "pins-proposal");
  mkdirSync(proposal);
  const upstream = "Codex 0.175.0 by @someone\r\n\tcaf\u00e9 \u001b[31m\u202eend\u0000\n";
  for (const name of ["title.txt", "commit.txt", "body.md"]) writeFileSync(join(proposal, name), upstream);
  writeFileSync(join(runnerTemp, "filter.sh"), block(named(JOBS.get("propose")!, filter), "run"));
  const ran = spawnSync("bash", ["-e", join(runnerTemp, "filter.sh")], { env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp }, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  for (const name of ["title.txt", "commit.txt", "body.md"]) assert.equal(readFileSync(join(proposal, name), "utf8"), "Codex 0.175.0 by (at)someone\n\tcaf [31mend\n", name);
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
