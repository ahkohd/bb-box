import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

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
