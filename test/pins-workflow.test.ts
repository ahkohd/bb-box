import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const INSTALL_GH_STEP = "Install gh at its Linux pin";
const PUSH_STEP = "Push the branch and open or update its pull request";
const GH_PINS = "setup/proxmox-lxc/template/pins.json";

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

function checkout(contents: Record<string, string> = {}, before: (repo: string) => void = () => {}): string {
  const repo = tempDir("pins-repo");
  for (const path of [...PIN_PATHS, ...OTHER_FILES]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), contents[path] ?? "old\n");
  }
  chmodSync(join(repo, EXECUTABLE_PIN), 0o755);
  before(repo);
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

interface StepRun {
  readonly status: number | null;
  readonly output: string;
}

function runStep(step: string, repo: string, runnerTemp: string, env: Record<string, string> = {}): StepRun {
  const script = join(runnerTemp, "step.sh");
  writeFileSync(script, block(step, "run"));
  const ran = spawnSync("bash", ["-e", script], { cwd: repo, env: { PATH: process.env.PATH, ...GIT_ENV, RUNNER_TEMP: runnerTemp, ...env }, encoding: "utf8" });
  return { status: ran.status, output: `${ran.stdout}${ran.stderr}` };
}

function checkPatch(patch: string, repo = checkout()): StepRun & { staged: string[]; runnerTemp: string } {
  const runnerTemp = tempDir("pins-check");
  mkdirSync(join(runnerTemp, "pins-proposal"));
  writeFileSync(join(runnerTemp, "pins-proposal", "pins.patch"), patch);
  const ran = runStep(CHECK, repo, runnerTemp, { ALLOWED });
  const staged = git(repo, "-c", "core.quotePath=true", "diff", "--cached", "--name-only", "--no-renames").split("\n").filter(Boolean);
  return { ...ran, staged, runnerTemp };
}

function patchMaking(repo: string, change: () => void): string {
  change();
  const patch = git(repo, "diff", "--binary");
  git(repo, "checkout", "--", ".");
  return patch;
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
  assert.match(resolve, /actions\/checkout@[0-9a-f]{40}\n {8}with:\n {10}persist-credentials: false/);
  assert.equal(resolve.split("github.token").length - 1, 1, "the job names the token once");
  const signedIn = steps(resolve).filter((step) => step.includes("github.token"));
  assert.equal(signedIn.length, 1, "one step has the token");
  assert.match(signedIn[0]!, /npm run --silent pins /);
  assert.match(resolve, /actions\/upload-artifact@/);
  assert.match(resolve, /git diff --cached --binary/);

  assert.match(propose, /\n {4}needs: resolve\n/);
  assert.match(propose, /\n {4}permissions:\n {6}contents: write\n {6}pull-requests: write\n/);
  assert.doesNotMatch(propose, /\bnpm\b|\bnode\b|\bnpx\b|scripts\//, "no npm and no repository script");
  for (const step of steps(propose).filter((one) => /\buses: /.test(one))) assert.match(step, /uses: actions\/(checkout|download-artifact)@/, step);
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
  const proposed = names.indexOf(PUSH_STEP);
  const failed = names.indexOf("Fail when a tool kept its pin because upstream could not be read or did not verify");
  assert.ok(proposed >= 0 && failed === names.length - 1 && failed > proposed, names.join(", "));
  assert.match(steps(JOBS.get("propose")!).at(-1)!, /if: needs\.resolve\.outputs\.status != '0'/);
  assert.match(JOBS.get("resolve")!, /outputs:\n {6}status: \$\{\{ steps\.pins\.outputs\.status \}\}/);
});

test("the patch check allows the pin files, the apt snapshot and docs/reference, and nothing else", () => {
  assert.deepEqual(ALLOWED.trim().split("\n").sort(), [...PIN_PATHS, "docs/reference/"].sort());
});

test("every action the workflow uses is pinned by its full commit SHA, and its step names the version", () => {
  const used = [...WORKFLOW.matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map((match) => match[1]!);
  assert.deepEqual([...new Set(used.map((one) => one.split("@")[0]))].sort(), ["actions/checkout", "actions/download-artifact", "actions/upload-artifact"]);
  for (const one of used) assert.match(one, /^actions\/[a-z-]+@[0-9a-f]{40}$/, one);
  for (const step of [...JOBS.values()].flatMap(steps).filter((one) => /\buses: /.test(one))) {
    const action = /uses: (actions\/[a-z-]+)@/.exec(step)![1]!;
    assert.match(step, new RegExp(`^ {6}- name: .*${action} v\\d+\\.\\d+\\.\\d+\n {8}uses: `), step);
  }
});

test("the job that can push checks the patch, and installs gh, before it pushes", () => {
  const names = steps(JOBS.get("propose")!).map((step) => /- name: (.+)/.exec(step)?.[1] ?? "");
  const pushed = names.indexOf(PUSH_STEP);
  const checked = names.indexOf(CHECK_STEP);
  const installed = names.indexOf(INSTALL_GH_STEP);
  assert.ok(checked >= 0 && installed >= 0 && checked < pushed && installed < pushed, names.join(", "));
  assert.equal(JOBS.get("propose")!.split("git apply").length - 1, 1, "the patch is applied once, by the check");
});

function ghRelease(dir: string, name: string): { url: string; sha256: string } {
  const tree = join(dir, name);
  mkdirSync(join(tree, `gh_${name}`, "bin"), { recursive: true });
  writeFileSync(join(tree, `gh_${name}`, "bin", "gh"), `${name}\n`, { mode: 0o755 });
  const tarball = join(dir, `${name}.tar.gz`);
  const packed = spawnSync("tar", ["-czf", tarball, "-C", tree, `gh_${name}`], { encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  return { url: `file://${tarball}`, sha256: createHash("sha256").update(readFileSync(tarball)).digest("hex") };
}

function ghPins(release: { url: string; sha256: string }): string {
  return `${JSON.stringify({ tools: [{ name: "gh", arch: "aarch64", url: "file:///nowhere", sha256: "0".repeat(64) }, { name: "gh", arch: "x86_64", ...release }] }, null, 2)}\n`;
}

test("the job that can push installs the gh its own commit pins, not the gh a patch pins", () => {
  const releases = tempDir("gh-releases");
  const pinned = ghRelease(releases, "pinned");
  const patched = ghRelease(releases, "patched");
  const repo = checkout({ [GH_PINS]: ghPins(pinned) });
  const patch = patchMaking(repo, () => writeFileSync(join(repo, GH_PINS), ghPins(patched)));
  const checked = checkPatch(patch, repo);
  assert.equal(checked.status, 0, checked.output);
  assert.deepEqual(checked.staged, [GH_PINS]);
  const path = join(checked.runnerTemp, "github-path");
  const installed = runStep(named(JOBS.get("propose")!, INSTALL_GH_STEP), repo, checked.runnerTemp, { GITHUB_PATH: path });
  assert.equal(installed.status, 0, installed.output);
  assert.equal(readFileSync(path, "utf8"), `${join(checked.runnerTemp, "gh", "bin")}\n`);
  assert.equal(readFileSync(join(checked.runnerTemp, "gh", "bin", "gh"), "utf8"), "pinned\n");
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

function assertRefused(ran: StepRun & { staged: string[] }): void {
  assert.notEqual(ran.status, 0, ran.output);
  assert.equal(outsideStoppedCommands(ran.output).trim().split("\n").length, 1, ran.output);
  assert.match(outsideStoppedCommands(ran.output), /^::error::The patch from the resolve job/);
}

for (const [what, patch] of Object.entries(REFUSED)) {
  test(`the patch check refuses ${what}, and prints what it found with workflow commands stopped`, () => {
    assertRefused(checkPatch(patch));
  });
}

test("the patch check says so when a patch stages no change", () => {
  const ran = checkPatch(edit(PIN_PATHS[0]!, PIN_PATHS[0]!, "old", "old"));
  assertRefused(ran);
  assert.match(ran.output, /^The patch stages no change\.$/m, ran.output);
});

test("the patch check refuses a patch that retargets a symbolic link already at an allowed path", () => {
  const link = "docs/reference/link.md";
  const repo = checkout({}, (root) => symlinkSync("cli.md", join(root, link)));
  const patch = patchMaking(repo, () => {
    rmSync(join(repo, link));
    symlinkSync("../../AGENTS.md", join(repo, link));
  });
  assert.match(patch, /^index [0-9a-f]+\.\.[0-9a-f]+ 120000$/m, patch);
  const ran = checkPatch(patch, repo);
  assertRefused(ran);
  assert.match(ran.output, /^:120000 120000 [0-9a-f]{40} [0-9a-f]{40} M\tdocs\/reference\/link\.md$/m, ran.output);
});

function proposeFrom(proposal: Record<string, string>): { pushed: StepRun; branches: string; gh: string } {
  const repo = checkout();
  const origin = tempDir("pins-origin");
  git(origin, "init", "-q", "--bare");
  git(repo, "remote", "add", "origin", origin);
  const checked = checkPatch(changes(PIN_PATHS[0]!), repo);
  assert.equal(checked.status, 0, checked.output);
  for (const [name, text] of Object.entries(proposal)) writeFileSync(join(checked.runnerTemp, "pins-proposal", name), text);
  const bin = tempDir("pins-bin");
  const ghLog = join(bin, "gh.log");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${ghLog}"\n`, { mode: 0o755 });
  writeFileSync(ghLog, "");
  const pushed = runStep(named(JOBS.get("propose")!, PUSH_STEP), repo, checked.runnerTemp, { PATH: `${bin}:${process.env.PATH}`, BRANCH: "pins/weekly", GITHUB_REPOSITORY: "example/bb-box" });
  return { pushed, branches: git(origin, "branch", "--list"), gh: readFileSync(ghLog, "utf8") };
}

test("the job that can push pushes and opens the pull request when the proposal has a title and a commit message", () => {
  const { pushed, branches, gh } = proposeFrom({ "title.txt": "Move gh\n", "commit.txt": "Move gh\n", "body.md": "Body\n" });
  assert.equal(pushed.status, 0, pushed.output);
  assert.match(branches, /pins\/weekly/);
  assert.match(gh, /^pr create .*--title Move gh /m);
});

const PROPOSALS_WITHOUT_TITLE_OR_MESSAGE: Record<string, Record<string, string>> = {
  "an empty title": { "title.txt": "", "commit.txt": "Move gh\n", "body.md": "Body\n" },
  "a blank title": { "title.txt": " \t\n", "commit.txt": "Move gh\n", "body.md": "Body\n" },
  "no title": { "commit.txt": "Move gh\n", "body.md": "Body\n" },
  "an empty commit message": { "title.txt": "Move gh\n", "commit.txt": "", "body.md": "Body\n" },
};

for (const [what, proposal] of Object.entries(PROPOSALS_WITHOUT_TITLE_OR_MESSAGE)) {
  test(`the job that can push refuses a proposal with ${what}, and moves no branch`, () => {
    const { pushed, branches, gh } = proposeFrom(proposal);
    assert.notEqual(pushed.status, 0, pushed.output);
    assert.match(pushed.output, /^::error::The proposal from the resolve job has no title or no commit message/m);
    assert.equal(branches, "");
    assert.doesNotMatch(gh, /^pr /m);
  });
}

test("the pull request's title, commit message and body are printable ASCII and mention no one and no issue before gh reads them", () => {
  const names = steps(JOBS.get("propose")!).map((step) => /- name: (.+)/.exec(step)?.[1] ?? "");
  const filter = "Keep the pull request's text to printable ASCII, mentioning no one and no issue";
  assert.ok(names.indexOf(filter) >= 0 && names.indexOf(filter) < names.indexOf(PUSH_STEP), names.join(", "));
  const runnerTemp = tempDir("pins-text");
  const proposal = join(runnerTemp, "pins-proposal");
  mkdirSync(proposal);
  const upstream = "Codex 0.175.0 by @someone fixes #12 and owner/repo#3\r\n\tcaf\u00e9 \u001b[31m\u202eend\u0000\n";
  for (const name of ["title.txt", "commit.txt", "body.md"]) writeFileSync(join(proposal, name), upstream);
  writeFileSync(join(runnerTemp, "filter.sh"), block(named(JOBS.get("propose")!, filter), "run"));
  const ran = spawnSync("bash", ["-e", join(runnerTemp, "filter.sh")], { env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp }, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  for (const name of ["title.txt", "commit.txt", "body.md"]) assert.equal(readFileSync(join(proposal, name), "utf8"), "Codex 0.175.0 by (at)someone fixes (hash)12 and owner/repo(hash)3\n\tcaf [31mend\n", name);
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
