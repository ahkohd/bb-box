import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JOBS_DIR, command, jobOutputIncomplete, jobScript, newJobId } from "../src/core/in-box.ts";
import { RUN_OUTPUT_BYTES } from "../src/plugin/tools.ts";
import { Capture } from "../src/transports/process.ts";
import { DEFAULT_MAX_OUTPUT_BYTES } from "../src/transports/types.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "bb-box-job-output-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function oldInJob(id: string, run: string): string {
  const file = (name: string) => `"$bb_job/${name}"`;
  return (
    `bb_run() {\n${run}\n}\n` +
    `bb_job="$HOME/${JOBS_DIR}/${id}"; ` +
    `if [ -n "\${HOME:-}" ] && mkdir -p "$bb_job" 2>/dev/null && : >${file("out")} 2>/dev/null; then ` +
    `(bb_run) >${file("out")} 2>${file("err")}; bb_status=$?; ` +
    `echo "$bb_status" >${file("status")} 2>/dev/null || bb_full=1; ` +
    `[ ! -s ${file("out")} ] || cat ${file("out")}; [ ! -s ${file("err")} ] || cat ${file("err")} >&2; ` +
    `if [ -n "\${bb_full:-}" ]; then rm -rf "$bb_job"; echo "bb-box: the box's disk may be full: the command's output may be cut short." >&2; fi; ` +
    `exit "$bb_status"; fi; bb_run`
  );
}

function oldJobScript(id: string, tailBytes: number): string {
  return (
    `bb_job="$HOME/${JOBS_DIR}/${id}"; [ -d "$bb_job" ] || exit 3; ` +
    `if [ -s "$bb_job/status" ]; then { cat "$bb_job/status" "$bb_job/out" && cat "$bb_job/err" >&2; } || exit 5; exit 0; fi; ` +
    `tail -c ${Math.floor(tailBytes)} "$bb_job/out"; tail -c ${Math.floor(tailBytes)} "$bb_job/err" >&2; exit 4`
  );
}

function runShell(script: string, env: NodeJS.ProcessEnv, maxBuffer = 64 * 1024 * 1024, shell: readonly string[] = ["sh", "-c"]) {
  return spawnSync(shell[0]!, [...shell.slice(1), script], { env, maxBuffer });
}

function availableShells(): { readonly name: string; readonly argv: readonly string[] }[] {
  const found: { name: string; argv: string[] }[] = [];
  for (const name of ["sh", "dash", "bash", "zsh"]) {
    if (spawnSync("sh", ["-c", `command -v ${name}`]).status === 0) {
      found.push({ name, argv: [name, "-c"] });
    }
  }
  if (spawnSync("sh", ["-c", "command -v busybox"]).status === 0) {
    found.push({ name: "busybox sh", argv: ["busybox", "sh", "-c"] });
  }
  return found;
}

function captureStream(data: Buffer, limit: number): { text: string; truncated: boolean } {
  const capture = new Capture(limit);
  capture.push(data);
  return { text: capture.text(), truncated: capture.truncated };
}

function captured(stdout: Buffer, stderr: Buffer, limit: number) {
  const out = captureStream(stdout, limit);
  const err = captureStream(stderr, limit);
  return {
    stdout: out.text,
    stderr: err.text,
    truncated: out.truncated || err.truncated,
  };
}

function writeJobFiles(home: string, id: string, out: Buffer, err: Buffer, status = "0"): string {
  const dir = join(home, JOBS_DIR, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "out"), out);
  writeFileSync(join(dir, "err"), err);
  writeFileSync(join(dir, "status"), `${status}\n`);
  return dir;
}

function makePattern(size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) buf[i] = 33 + (i % 90);
  return buf;
}

function makeBinary(size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + 7) & 0xff;
  return buf;
}

function makeUtf8AcrossCuts(size: number, half: number): Buffer {
  const buf = Buffer.alloc(size, 0x61);
  const multi = Buffer.from("e\u0301\u4e2d\u{1f600}", "utf8");
  const headPos = Math.max(0, half - 3);
  const tailPos = Math.max(0, size - half - 2);
  if (headPos + multi.length <= size) multi.copy(buf, headPos);
  if (tailPos + multi.length <= size) multi.copy(buf, tailPos);
  return buf;
}

function replayCommand(outFile: string, errFile: string, exitCode: number): string {
  return `cat '${outFile}'; cat '${errFile}' >&2; exit ${exitCode}`;
}

function assertInJobParity(dir: string, out: Buffer, err: Buffer, limit: number, exitCode = 0, label = "") {
  const env = { PATH: process.env.PATH, HOME: dir };
  const outSrc = join(dir, "src-out");
  const errSrc = join(dir, "src-err");
  writeFileSync(outSrc, out);
  writeFileSync(errSrc, err);
  const script = replayCommand(outSrc, errSrc, exitCode);
  const oldRun = runShell(oldInJob(newJobId(), script), env);
  const newRun = runShell(command("linux", script, { job: { id: newJobId(), forget: [], prune: false, maxOutputBytes: limit } }), env);
  const half = Math.max(1, Math.floor(limit / 2));
  const maxSent = 2 * half + 1;

  assert.equal(newRun.status, oldRun.status, `${label} status`);
  assert.ok(newRun.stdout.length <= maxSent, `${label} stdout sent ${newRun.stdout.length} > ${maxSent}`);
  assert.ok(newRun.stderr.length <= maxSent, `${label} stderr sent ${newRun.stderr.length} > ${maxSent}`);
  assert.deepEqual(
    captured(newRun.stdout, newRun.stderr, limit),
    captured(oldRun.stdout, oldRun.stderr, limit),
    `${label} captured result`,
  );
  return { oldRun, newRun };
}

function assertJobScriptParity(dir: string, out: Buffer, err: Buffer, limit: number, status = "0", label = "") {
  const env = { PATH: process.env.PATH, HOME: dir };
  const id = newJobId();
  writeJobFiles(dir, id, out, err, status);
  const oldRun = runShell(oldJobScript(id, limit / 2), env);
  const newRun = runShell(jobScript(id, limit / 2), env);
  const half = Math.max(1, Math.floor(limit / 2));
  const statusBytes = Buffer.byteLength(`${status}\n`);
  const maxOutSent = statusBytes > half ? statusBytes + Math.min(out.length, half) : 2 * half + 1;
  const maxErrSent = 2 * half + 1;

  assert.equal(newRun.status, oldRun.status, `${label} status`);
  assert.ok(newRun.stdout.length <= maxOutSent, `${label} stdout sent ${newRun.stdout.length} > ${maxOutSent}`);
  assert.ok(newRun.stderr.length <= maxErrSent, `${label} stderr sent ${newRun.stderr.length} > ${maxErrSent}`);
  assert.deepEqual(
    captured(newRun.stdout, newRun.stderr, limit),
    captured(oldRun.stdout, oldRun.stderr, limit),
    `${label} captured result`,
  );
  return { oldRun, newRun };
}

test("inJob matches the old script byte for byte across boundary sizes, encodings, binary data, and 1 MiB", () => {
  const limit = RUN_OUTPUT_BYTES;
  const half = limit / 2;
  const sizes = [0, 1, half - 1, half, half + 1, limit - 1, limit, limit + 1, 1024 * 1024];

  withTempDir((dir) => {
    for (const size of sizes) {
      assertInJobParity(dir, makePattern(size), Buffer.alloc(0), limit, 0, `out-only ${size}`);
      assertInJobParity(dir, Buffer.alloc(0), makePattern(size), limit, 7, `err-only ${size}`);
    }
    assertInJobParity(dir, makePattern(limit + 5000), makePattern(limit + 9000), limit, 3, "both over limit");
    assertInJobParity(dir, makeUtf8AcrossCuts(limit + 123, half), makeUtf8AcrossCuts(limit + 321, half), limit, 0, "utf8 across cuts");
    assertInJobParity(dir, makeBinary(limit + 777), makeBinary(limit + 888), limit, 0, "binary");
    assertInJobParity(dir, Buffer.from("no-newline-out"), Buffer.from("no-newline-err"), limit, 0, "no newline");
    const oneMiB = assertInJobParity(dir, makePattern(1024 * 1024), makePattern(1024 * 1024), limit, 0, "1 MiB");
    assert.ok(oneMiB.newRun.stdout.length <= limit + 1);
    assert.ok(oneMiB.newRun.stderr.length <= limit + 1);
    assert.equal(oneMiB.newRun.stdout.length, limit + 1);
    assert.equal(oneMiB.newRun.stderr.length, limit + 1);
  });
});

test("jobScript for an ended job matches the old script byte for byte including the status line", () => {
  const limit = RUN_OUTPUT_BYTES;
  const half = limit / 2;

  withTempDir((dir) => {
    for (const status of ["0", "12", "127"]) {
      const p = Buffer.byteLength(`${status}\n`);
      const sizes = [
        0,
        1,
        half - p - 1,
        half - p,
        half - p + 1,
        half - 1,
        half,
        half + 1,
        limit - p - 1,
        limit - p,
        limit - p + 1,
        limit - 1,
        limit,
        limit + 1,
        1024 * 1024,
      ];
      for (const size of sizes) {
        assertJobScriptParity(dir, makePattern(size), Buffer.alloc(0), limit, status, `status=${status} out-only ${size}`);
      }
    }
    assertJobScriptParity(dir, makePattern(limit + 4096), makePattern(limit + 8192), limit, "2", "both over limit");
    assertJobScriptParity(dir, Buffer.alloc(0), makePattern(1024 * 1024), limit, "0", "empty out 1 MiB err");
    assertJobScriptParity(dir, makeUtf8AcrossCuts(limit + 123, half), makeUtf8AcrossCuts(limit + 321, half), limit, "0", "utf8 across cuts");
    assertJobScriptParity(dir, makeBinary(limit + 777), makeBinary(limit + 888), limit, "42", "binary");
    const oneMiB = assertJobScriptParity(dir, makePattern(1024 * 1024), makePattern(1024 * 1024), limit, "127", "1 MiB");
    assert.ok(oneMiB.newRun.stdout.length <= limit + 1);
    assert.ok(oneMiB.newRun.stderr.length <= limit + 1);
    assert.equal(oneMiB.newRun.stdout.length, limit + 1);
    assert.equal(oneMiB.newRun.stderr.length, limit + 1);

    const missingId = newJobId();
    const missingDir = writeJobFiles(dir, missingId, Buffer.from("ok"), Buffer.alloc(0), "0");
    unlinkSync(join(missingDir, "out"));
    assert.equal(runShell(jobScript(missingId, limit / 2), { PATH: process.env.PATH, HOME: dir }).status, 5);
  });
});

test("odd, small, and larger limits match Capture and default to DEFAULT_MAX_OUTPUT_BYTES", () => {
  withTempDir((dir) => {
    for (const limit of [1, 2, 3, 4, 5, 7, 1001, 256 * 1024]) {
      const over = Math.max(limit * 2 + 13, 20);
      assertInJobParity(dir, makePattern(over), makePattern(over + 5), limit, 0, `inJob limit=${limit}`);
      assertJobScriptParity(dir, makePattern(over), makePattern(over + 5), limit, "127", `jobScript limit=${limit}`);
      assertJobScriptParity(dir, Buffer.from("a"), Buffer.alloc(0), limit, "127", `jobScript short out status=127 limit=${limit}`);
      assertJobScriptParity(dir, Buffer.alloc(0), Buffer.alloc(0), limit, "127", `jobScript empty out status=127 limit=${limit}`);
    }

    const env = { PATH: process.env.PATH, HOME: dir };
    const defaultSize = DEFAULT_MAX_OUTPUT_BYTES + 10_000;
    const outSrc = join(dir, "default-out");
    writeFileSync(outSrc, makePattern(defaultSize));
    const script = replayCommand(outSrc, "/dev/null", 0);
    const oldRun = runShell(oldInJob(newJobId(), script), env);
    const newRun = runShell(command("linux", script, { job: { id: newJobId(), forget: [], prune: false } }), env);
    assert.equal(newRun.stdout.length, DEFAULT_MAX_OUTPUT_BYTES + 1);
    assert.deepEqual(captured(newRun.stdout, newRun.stderr, DEFAULT_MAX_OUTPUT_BYTES), captured(oldRun.stdout, oldRun.stderr, DEFAULT_MAX_OUTPUT_BYTES));
  });
});

test("a file that grows between taking its size and reading its head and tail is sliced strictly at the captured size", () => {
  withTempDir((dir) => {
    const limit = 100;
    const initial = makePattern(140);
    const smallInitial = makePattern(40);
    const appended = Buffer.from("GROWN-AFTER-SIZE-CHECK-".repeat(10));
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const realWc = spawnSync("sh", ["-c", "command -v wc"], { encoding: "utf8" }).stdout.trim();
    const growTarget = join(dir, "grow-target");
    const growText = join(dir, "grow-text");
    writeFileSync(growText, appended);
    const fakeWc = join(binDir, "wc");
    writeFileSync(
      fakeWc,
      `#!/bin/sh\ns=$('${realWc}' "$@")\nn=$((s + 0))\ntarget=$(cat '${growTarget}' 2>/dev/null || :)\nif [ -n "$target" ] && [ -f "$target" ] && [ "$n" -eq "$(cat '${growTarget}.size' 2>/dev/null || echo -1)" ]; then\n  cat '${growText}' >> "$target"\nfi\nprintf '%s\\n' "$s"\n`,
    );
    chmodSync(fakeWc, 0o755);

    const env = { PATH: `${binDir}:${process.env.PATH}`, HOME: dir };

    const jobId = newJobId();
    const jobDir = writeJobFiles(dir, jobId, initial, Buffer.alloc(0), "0");
    writeFileSync(growTarget, join(jobDir, "out"));
    writeFileSync(`${growTarget}.size`, String(initial.length));
    const fromJob = runShell(jobScript(jobId, limit / 2), env);
    assert.equal(fromJob.status, 0);
    assert.equal(fromJob.stdout.length, limit + 1);
    assert.equal(fromJob.stdout.includes(Buffer.from("GROWN")), false);
    const expectedJob = Buffer.concat([Buffer.from("0\n"), initial]);
    assert.deepEqual(
      captured(fromJob.stdout, fromJob.stderr, limit),
      captured(expectedJob, Buffer.alloc(0), limit),
    );
    assert.ok(readFileSync(join(jobDir, "out")).length > initial.length);

    const runId = newJobId();
    const outSrc = join(dir, "run-initial");
    writeFileSync(outSrc, initial);
    const runOut = join(dir, JOBS_DIR, runId, "out");
    writeFileSync(growTarget, runOut);
    writeFileSync(`${growTarget}.size`, String(initial.length));
    const fromRun = runShell(
      command("linux", replayCommand(outSrc, "/dev/null", 0), { job: { id: runId, forget: [], prune: false, maxOutputBytes: limit } }),
      env,
    );
    assert.equal(fromRun.status, 0);
    assert.equal(fromRun.stdout.length, limit + 1);
    assert.equal(fromRun.stdout.includes(Buffer.from("GROWN")), false);
    assert.deepEqual(
      captured(fromRun.stdout, fromRun.stderr, limit),
      captured(initial, Buffer.alloc(0), limit),
    );
    assert.ok(readFileSync(runOut).length > initial.length);

    const smallRunId = newJobId();
    const smallSrc = join(dir, "run-small");
    writeFileSync(smallSrc, smallInitial);
    const smallRunOut = join(dir, JOBS_DIR, smallRunId, "out");
    writeFileSync(growTarget, smallRunOut);
    writeFileSync(`${growTarget}.size`, String(smallInitial.length));
    const fromSmallRun = runShell(
      command("linux", replayCommand(smallSrc, "/dev/null", 0), { job: { id: smallRunId, forget: [], prune: false, maxOutputBytes: limit } }),
      env,
    );
    assert.equal(fromSmallRun.status, 0);
    assert.equal(fromSmallRun.stdout.length, smallInitial.length);
    assert.equal(fromSmallRun.stdout.includes(Buffer.from("GROWN")), false);
    assert.deepEqual(
      captured(fromSmallRun.stdout, fromSmallRun.stderr, limit),
      captured(smallInitial, Buffer.alloc(0), limit),
    );
    assert.ok(readFileSync(smallRunOut).length > smallInitial.length);
  });
});

test("available shells match the old scripts around the limits, including with space-padded wc output", () => {
  const limit = RUN_OUTPUT_BYTES;
  const half = limit / 2;
  const sizes = [0, 1, half - 1, half, half + 1, limit - 1, limit, limit + 1];
  const shells = availableShells();
  assert.ok(shells.length > 0);

  withTempDir((dir) => {
    const outSrc = join(dir, "src-out");
    const errSrc = join(dir, "src-err");
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const realWc = spawnSync("sh", ["-c", "command -v wc"], { encoding: "utf8" }).stdout.trim();
    const paddedWc = join(binDir, "wc");
    writeFileSync(paddedWc, `#!/bin/sh\ns=$('${realWc}' "$@") || exit $?\nprintf '%8d\\n' "$((s + 0))"\n`);
    chmodSync(paddedWc, 0o755);

    for (const shell of shells) {
      const env = { PATH: process.env.PATH, HOME: dir };
      for (const size of sizes) {
        const out = makePattern(size);
        writeFileSync(outSrc, out);
        writeFileSync(errSrc, Buffer.alloc(0));
        const run = replayCommand(outSrc, errSrc, 0);
        const oldIn = runShell(oldInJob(newJobId(), run), env, undefined, shell.argv);
        const newIn = runShell(command("linux", run, { job: { id: newJobId(), forget: [], prune: false, maxOutputBytes: limit } }), env, undefined, shell.argv);
        assert.equal(newIn.status, oldIn.status, `${shell.name} inJob status size=${size}`);
        assert.deepEqual(captured(newIn.stdout, newIn.stderr, limit), captured(oldIn.stdout, oldIn.stderr, limit), `${shell.name} inJob size=${size}`);

        const id = newJobId();
        writeJobFiles(dir, id, out, Buffer.alloc(0), "127");
        const oldJob = runShell(oldJobScript(id, limit / 2), env, undefined, shell.argv);
        const newJob = runShell(jobScript(id, limit / 2), env, undefined, shell.argv);
        assert.equal(newJob.status, oldJob.status, `${shell.name} jobScript status size=${size}`);
        assert.deepEqual(captured(newJob.stdout, newJob.stderr, limit), captured(oldJob.stdout, oldJob.stderr, limit), `${shell.name} jobScript size=${size}`);
      }

      const paddedEnv = { PATH: `${binDir}:${process.env.PATH}`, HOME: dir };
      const id = newJobId();
      writeJobFiles(dir, id, makePattern(limit + 100), makePattern(half + 10), "12");
      const oldJob = runShell(oldJobScript(id, limit / 2), paddedEnv, undefined, shell.argv);
      const newJob = runShell(jobScript(id, limit / 2), paddedEnv, undefined, shell.argv);
      assert.equal(newJob.status, 0, `${shell.name} padded wc status`);
      assert.equal(newJob.stdout.length, limit + 1, `${shell.name} padded wc stdout length`);
      assert.deepEqual(captured(newJob.stdout, newJob.stderr, limit), captured(oldJob.stdout, oldJob.stderr, limit), `${shell.name} padded wc result`);
    }
  });
});

test("jobScript exits 5 when out or err is removed between wc and reading the tail, while inJob keeps its exit code", () => {
  const limit = RUN_OUTPUT_BYTES;
  const outPayload = makePattern(limit + 4096);
  const errPayload = makePattern(limit + 4097);

  withTempDir((dir) => {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const realWc = spawnSync("sh", ["-c", "command -v wc"], { encoding: "utf8" }).stdout.trim();
    const realHead = spawnSync("sh", ["-c", "command -v head"], { encoding: "utf8" }).stdout.trim();
    const targetFile = join(dir, "remove-target");
    const targetSize = join(dir, "remove-size");
    const fakeWc = join(binDir, "wc");
    writeFileSync(
      fakeWc,
      `#!/bin/sh\ns=$('${realWc}' "$@") || exit $?\nn=$((s + 0))\ntarget=$(cat '${targetFile}' 2>/dev/null || :)\nsize=$(cat '${targetSize}' 2>/dev/null || echo -1)\nif [ -n "$target" ] && [ -f "$target" ] && [ "$n" -eq "$size" ]; then\n  rm -f "$target"\nfi\nprintf '%s\\n' "$s"\n`,
    );
    chmodSync(fakeWc, 0o755);

    const wcEnv = { PATH: `${binDir}:${process.env.PATH}`, HOME: dir };
    for (const [stream, size] of [
      ["out", outPayload.length],
      ["err", errPayload.length],
    ] as const) {
      const id = newJobId();
      const jdir = writeJobFiles(dir, id, outPayload, errPayload, "0");
      writeFileSync(targetFile, join(jdir, stream));
      writeFileSync(targetSize, String(size));
      const res = runShell(jobScript(id, limit / 2), wcEnv);
      assert.equal(res.status, 5, `jobScript wc removes ${stream}`);

      const runId = newJobId();
      const outSrc = join(dir, "rm-out");
      const errSrc = join(dir, "rm-err");
      writeFileSync(outSrc, outPayload);
      writeFileSync(errSrc, errPayload);
      writeFileSync(targetFile, join(dir, JOBS_DIR, runId, stream));
      writeFileSync(targetSize, String(size));
      const ran = runShell(
        command("linux", replayCommand(outSrc, errSrc, 7), { job: { id: runId, forget: [], prune: false, maxOutputBytes: limit } }),
        wcEnv,
      );
      assert.equal(ran.status, 7, `inJob wc removes ${stream} keeps exit code`);
      assert.equal(jobOutputIncomplete(runId, ran.stderr.toString("utf8")), true, `inJob wc removes ${stream} reports incomplete`);
    }

    const headBinDir = join(dir, "head-bin");
    mkdirSync(headBinDir);
    const fakeHead = join(headBinDir, "head");
    writeFileSync(
      fakeHead,
      `#!/bin/sh\n'${realHead}' "$@"\nrc=$?\ntarget=$(cat '${targetFile}' 2>/dev/null || :)\nif [ -n "$target" ] && [ -f "$target" ]; then\n  case " $* " in *" $target "*) rm -f "$target" ;; esac\nfi\nexit "$rc"\n`,
    );
    chmodSync(fakeHead, 0o755);

    const headEnv = { PATH: `${headBinDir}:${process.env.PATH}`, HOME: dir };
    for (const stream of ["out", "err"] as const) {
      const id = newJobId();
      const jdir = writeJobFiles(dir, id, outPayload, errPayload, "0");
      writeFileSync(targetFile, join(jdir, stream));
      const res = runShell(jobScript(id, limit / 2), headEnv);
      assert.equal(res.status, 5, `jobScript head removes ${stream} before tail`);
    }

    const headFailBinDir = join(dir, "head-fail-bin");
    mkdirSync(headFailBinDir);
    const failHeadTarget = join(dir, "head-fail-target");
    const failingHead = join(headFailBinDir, "head");
    writeFileSync(
      failingHead,
      `#!/bin/sh\n'${realHead}' "$@"\nrc=$?\ntarget=$(cat '${failHeadTarget}' 2>/dev/null || :)\nif [ -n "$target" ]; then\n  case " $* " in *" $target "*) exit 1 ;; esac\nfi\nexit "$rc"\n`,
    );
    chmodSync(failingHead, 0o755);
    const headFailEnv = { PATH: `${headFailBinDir}:${process.env.PATH}`, HOME: dir };

    for (const [stream, label] of [
      ["out", "stdout"],
      ["err", "stderr"],
    ] as const) {
      const id = newJobId();
      const jdir = writeJobFiles(dir, id, outPayload, errPayload, "0");
      const filePath = join(jdir, stream);
      writeFileSync(failHeadTarget, filePath);
      const res = runShell(jobScript(id, limit / 2), headFailEnv);
      assert.equal(res.status, 5, `jobScript head fails on ${stream}`);
      assert.ok(captureStream(res.stderr, limit).text.includes(`bb-box: job ${id}: ${label} could not be read in full from ${filePath}.`));
      assert.ok(readFileSync(filePath).length > 0);

      const runId = newJobId();
      const outSrc = join(dir, "hf-out");
      const errSrc = join(dir, "hf-err");
      writeFileSync(outSrc, outPayload);
      writeFileSync(errSrc, errPayload);
      const runFilePath = join(dir, JOBS_DIR, runId, stream);
      writeFileSync(failHeadTarget, runFilePath);
      const ran = runShell(
        command("linux", replayCommand(outSrc, errSrc, 7), { job: { id: runId, forget: [], prune: false, maxOutputBytes: limit } }),
        headFailEnv,
      );
      assert.equal(ran.status, 7, `inJob head fails on ${stream} keeps exit code`);
      assert.ok(captureStream(ran.stderr, limit).text.includes(`bb-box: job ${runId}: ${label} could not be read in full from ${runFilePath}.`));
      assert.ok(readFileSync(runFilePath).length > 0);
    }

    const ddBinDir = join(dir, "dd-bin");
    mkdirSync(ddBinDir);
    const fakeDd = join(ddBinDir, "dd");
    const failOnTarget = join(dir, "dd-fail-target");
    writeFileSync(
      fakeDd,
      `#!/bin/sh\nonly=$(cat '${failOnTarget}' 2>/dev/null || :)\nif [ -n "$only" ]; then\n  case " $* " in *"if=$only"*) printf 'PART'; exit 1 ;; esac\n  exec /usr/bin/dd "$@"\nfi\nprintf 'PART'\nexit 1\n`,
    );
    chmodSync(fakeDd, 0o755);
    const ddEnv = { PATH: `${ddBinDir}:${process.env.PATH}`, HOME: dir };

    const outSrc = join(dir, "dd-out");
    const errSrc = join(dir, "dd-err");
    const bigErr = makePattern(limit + 32_768);
    writeFileSync(outSrc, outPayload);
    writeFileSync(errSrc, bigErr);
    const runOutId = newJobId();
    const runOutPath = join(dir, JOBS_DIR, runOutId, "out");
    const runOutErrPath = join(dir, JOBS_DIR, runOutId, "err");
    writeFileSync(failOnTarget, runOutPath);
    const runOut = runShell(
      command("linux", replayCommand(outSrc, errSrc, 0), { job: { id: runOutId, forget: [], prune: false, maxOutputBytes: limit } }),
      ddEnv,
    );
    assert.equal(runOut.status, 0);
    const runOutCapErr = captureStream(runOut.stderr, limit);
    assert.equal(jobOutputIncomplete(runOutId, runOutCapErr.text), true);
    assert.ok(runOutCapErr.text.includes(`bb-box: job ${runOutId}: stdout could not be read in full from ${runOutPath}.`));
    assert.ok(!runOutCapErr.text.includes("stay for box_job"));
    assert.equal(readFileSync(runOutPath).length, outPayload.length);
    assert.equal(readFileSync(runOutErrPath).length, bigErr.length);

    const runErrId = newJobId();
    const runErrPath = join(dir, JOBS_DIR, runErrId, "err");
    writeFileSync(failOnTarget, runErrPath);
    const runErr = runShell(
      command("linux", replayCommand(outSrc, errSrc, 7), { job: { id: runErrId, forget: [], prune: false, maxOutputBytes: limit } }),
      ddEnv,
    );
    assert.equal(runErr.status, 7);
    const runErrCapErr = captureStream(runErr.stderr, limit);
    assert.equal(jobOutputIncomplete(runErrId, runErrCapErr.text), true);
    assert.ok(runErrCapErr.text.includes(`bb-box: job ${runErrId}: stderr could not be read in full from ${runErrPath}.`));

    writeFileSync(failOnTarget, "");
    const runBothId = newJobId();
    const runBothOutPath = join(dir, JOBS_DIR, runBothId, "out");
    const runBothErrPath = join(dir, JOBS_DIR, runBothId, "err");
    const runBoth = runShell(
      command("linux", replayCommand(outSrc, errSrc, 0), { job: { id: runBothId, forget: [], prune: false, maxOutputBytes: limit } }),
      ddEnv,
    );
    assert.equal(runBoth.status, 0);
    const runBothCapErr = captureStream(runBoth.stderr, limit);
    assert.equal(jobOutputIncomplete(runBothId, runBothCapErr.text), true);
    assert.ok(runBothCapErr.text.includes(`bb-box: job ${runBothId}: stdout could not be read in full from ${runBothOutPath}.`));
    assert.ok(runBothCapErr.text.includes(`bb-box: job ${runBothId}: stderr could not be read in full from ${runBothErrPath}.`));

    const jobOutFailId = newJobId();
    const jobOutFailDir = writeJobFiles(dir, jobOutFailId, outPayload, bigErr, "0");
    writeFileSync(failOnTarget, join(jobOutFailDir, "out"));
    const jobOutFail = runShell(jobScript(jobOutFailId, limit / 2), ddEnv);
    assert.equal(jobOutFail.status, 5);
    const jobOutFailCapErr = captureStream(jobOutFail.stderr, limit);
    assert.ok(jobOutFailCapErr.truncated, "stderr was still sent when out failed");
    assert.ok(jobOutFailCapErr.text.includes(`bb-box: job ${jobOutFailId}: stdout could not be read in full from ${join(jobOutFailDir, "out")}.`));

    const jobErrFailId = newJobId();
    const jobErrFailDir = writeJobFiles(dir, jobErrFailId, outPayload, bigErr, "3");
    writeFileSync(failOnTarget, join(jobErrFailDir, "err"));
    const jobErrFail = runShell(jobScript(jobErrFailId, limit / 2), ddEnv);
    assert.equal(jobErrFail.status, 5);
    const jobErrFailCapErr = captureStream(jobErrFail.stderr, limit);
    assert.ok(jobErrFailCapErr.text.includes(`bb-box: job ${jobErrFailId}: stderr could not be read in full from ${join(jobErrFailDir, "err")}.`));

    const cleanId = newJobId();
    const cleanRun = runShell(
      command("linux", replayCommand(outSrc, errSrc, 0), { job: { id: cleanId, forget: [], prune: false, maxOutputBytes: limit } }),
      { PATH: process.env.PATH, HOME: dir },
    );
    assert.equal(cleanRun.status, 0);
    assert.equal(jobOutputIncomplete(cleanId, cleanRun.stderr.toString("utf8")), false);
  });
});

test("a file that grows by 1 MiB after wc still succeeds with nothing on stderr when pipefail is on or SIGPIPE is ignored", (t) => {
  const bash = availableShells().find((shell) => shell.name === "bash");
  if (!bash) {
    t.skip("bash is not installed");
    return;
  }
  const limit = RUN_OUTPUT_BYTES;
  const initial = makePattern(limit + 1024);

  withTempDir((dir) => {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const realWc = spawnSync("sh", ["-c", "command -v wc"], { encoding: "utf8" }).stdout.trim();
    const growTarget = join(dir, "grow-target");
    const growBlob = join(dir, "grow-1m");
    writeFileSync(growBlob, Buffer.alloc(1024 * 1024, 0x5a));
    const fakeWc = join(binDir, "wc");
    writeFileSync(
      fakeWc,
      `#!/bin/sh\ns=$('${realWc}' "$@") || exit $?\nn=$((s + 0))\ntarget=$(cat '${growTarget}' 2>/dev/null || :)\nif [ -n "$target" ] && [ -f "$target" ] && [ "$n" -eq ${initial.length} ]; then\n  cat '${growBlob}' >> "$target"\nfi\nprintf '%s\\n' "$s"\n`,
    );
    chmodSync(fakeWc, 0o755);

    const env = { PATH: `${binDir}:${process.env.PATH}`, HOME: dir };
    for (const [label, prefix] of [
      ["pipefail", "set -o pipefail; "],
      ["SIGPIPE ignored", "trap '' PIPE; "],
      ["SIGPIPE ignored with pipefail", "trap '' PIPE; set -o pipefail; "],
    ] as const) {
      const id = newJobId();
      const jdir = writeJobFiles(dir, id, initial, Buffer.alloc(0), "0");
      writeFileSync(growTarget, join(jdir, "out"));
      const res = runShell(`${prefix}${jobScript(id, limit / 2)}`, env, undefined, bash.argv);
      assert.equal(res.status, 0, `${label} exit status`);
      assert.equal(res.stdout.length, limit + 1, `${label} stdout length`);
      assert.equal(res.stderr.length, 0, `${label} stderr empty: ${res.stderr.toString("utf8")}`);
      const expected = Buffer.concat([Buffer.from("0\n"), initial]);
      assert.deepEqual(captured(res.stdout, res.stderr, limit), captured(expected, Buffer.alloc(0), limit), `${label} captured`);
    }
  });
});
