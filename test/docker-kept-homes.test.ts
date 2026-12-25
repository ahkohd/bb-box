import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { homeVolumeCreateArgs, homeVolumeName } from "../src/backends/docker/box-container.ts";
import { DockerCli, type DockerResult, type RunOptions } from "../src/backends/docker/cli.ts";
import { SKIPPED_DOCTOR_TIME_LIMIT_DETAIL } from "../src/backends/docker/snapshot-engine.ts";
import type { DoctorReport } from "../src/backends/types.ts";
import { boundedDoctor } from "../src/plugin/configuration.ts";
import { dockerConfig, fakeDockerHost, type FakeDockerHost } from "./fake-docker.ts";
import { testContext } from "./helpers.ts";

const CHECK = "docker.home-volumes";
const DOCTOR_MS = 30_000;
const MANY = 25;

function keptVolumes(fake: FakeDockerHost, count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const boxId = `bx${String(i).padStart(12, "0")}`;
    execFileSync(fake.binary, [...homeVolumeCreateArgs(homeVolumeName(boxId), boxId, "test")]);
    return homeVolumeName(boxId);
  });
}

function doctorClock() {
  let now = 1_000_000;
  const timers = new Set<{ readonly at: number; readonly fn: () => void }>();
  return {
    now: () => now,
    schedule: (fn: () => void, delayMs: number) => {
      const timer = { at: now + delayMs, fn };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    advance: (ms: number) => {
      now += ms;
      for (const timer of [...timers]) if (timer.at <= now && timers.delete(timer)) timer.fn();
    },
  };
}

type Slowness = (args: readonly string[], options: RunOptions) => DockerResult | void;

async function boundedDoctorWith(fake: FakeDockerHost, clock: ReturnType<typeof doctorClock>, slow: Slowness) {
  class SlowCli extends DockerCli {
    override async run(args: readonly string[], options: RunOptions = {}): Promise<DockerResult> {
      const instead = slow(args, options);
      return instead ?? super.run(args, { ...options, timeoutMs: DOCTOR_MS });
    }
  }
  const backend = new DockerBackend(dockerConfig(), testContext(), { cliReachingAHostAnotherBackendMade: new SlowCli(null, fake.binary), now: clock.now, schedule: clock.schedule });
  return boundedDoctor((signal, deadlineMs) => backend.doctor(signal, deadlineMs), DOCTOR_MS, undefined, clock);
}

const measuresAHome = (args: readonly string[]) => args.at(-1) === "du -sk /from";
const skippedForTime = (report: DoctorReport) => report.checks.filter((each) => each.detail === SKIPPED_DOCTOR_TIME_LIMIT_DETAIL).map((each) => each.id);
const measured = (detail: string, volumes: readonly string[]) => volumes.filter((volume) => detail.includes(`${volume} (`));

test("the doctor finds the home volumes no container uses with one Docker call, however many there are", async () => {
  const fake = fakeDockerHost();
  const kept = keptVolumes(fake, MANY + 1);
  const held = kept.pop()!;
  execFileSync(fake.binary, ["network", "create", "kept-homes"]);
  execFileSync(fake.binary, ["container", "create", "--name", "holder", "--network", "kept-homes", "--volume", `${held}:/home/box`, "bbbox/linux:1"]);
  const before = fake.calls().length;
  const check = (await new DockerBackend(dockerConfig(), testContext(), { binary: fake.binary }).doctor()).checks.find((each) => each.id === CHECK)!;
  const calls = fake.calls().slice(before);
  assert.equal(calls.filter((args) => args[0] === "volume" && args[1] === "ls" && args.includes("label=bbbox.home=true")).length, 1);
  assert.deepEqual(calls.filter((args) => args.some((arg) => arg.startsWith("volume="))), []);
  assert.deepEqual(measured(check.detail, kept), kept, check.detail);
  assert.ok(!check.detail.includes(held), check.detail);
  assert.doesNotMatch(check.detail, /no size for/);
});

test("the doctor measures kept home volumes only while its time allows, after the other checks, and names every one", async () => {
  const fake = fakeDockerHost();
  const kept = keptVolumes(fake, MANY);
  const clock = doctorClock();
  const report = await boundedDoctorWith(fake, clock, (args) => {
    if (measuresAHome(args)) clock.advance(5_000);
  });
  const check = report.checks.find((each) => each.id === CHECK)!;
  assert.ok(check, JSON.stringify(report.checks));
  for (const volume of kept) assert.ok(check.detail.includes(volume), `${volume}: ${check.detail}`);
  const sized = measured(check.detail, kept).length;
  assert.ok(sized > 0 && sized < MANY, check.detail);
  assert.ok(check.detail.includes(`has no size for ${MANY - sized} of them`), check.detail);
  assert.deepEqual(skippedForTime(report), []);
});

test("with 40 kept volumes and 400 ms a Docker call, the doctor names them all and skips no check", async () => {
  const fake = fakeDockerHost();
  const kept = keptVolumes(fake, 40);
  const clock = doctorClock();
  const report = await boundedDoctorWith(fake, clock, () => clock.advance(400));
  const check = report.checks.find((each) => each.id === CHECK)!;
  assert.ok(check, JSON.stringify(report.checks));
  for (const volume of kept) assert.ok(check.detail.includes(volume), `${volume}: ${check.detail}`);
  assert.deepEqual(skippedForTime(report), []);
});

test("a measurement that runs out of time leaves no container behind, and its volume is still named", async () => {
  const fake = fakeDockerHost();
  const [volume] = keptVolumes(fake, 1);
  const clock = doctorClock();
  const probes: { args: readonly string[]; timeoutMs: number }[] = [];
  const report = await boundedDoctorWith(fake, clock, (args, options) => {
    if (!measuresAHome(args)) return;
    probes.push({ args, timeoutMs: options.timeoutMs! });
    clock.advance(options.timeoutMs!);
    return { exitCode: null, stdout: "", stdoutTruncated: false, stderr: "", timedOut: true };
  });
  const check = report.checks.find((each) => each.id === CHECK)!;
  assert.ok(check.detail.includes(volume!) && !check.detail.includes(`${volume} (`), check.detail);
  assert.ok(probes[0]!.timeoutMs < DOCTOR_MS, String(probes[0]!.timeoutMs));
  assert.ok(probes[0]!.args.includes("bbbox.doctor-probe=test"), probes[0]!.args.join(" "));
  const name = probes[0]!.args[probes[0]!.args.indexOf("--name") + 1]!;
  assert.ok(fake.calls().some((args) => args.join(" ") === `container rm --force ${name}`));
});

test("the doctor says it skipped kept home volumes when it has no time left to list them", async () => {
  const fake = fakeDockerHost();
  keptVolumes(fake, 1);
  const clock = doctorClock();
  const report = await boundedDoctorWith(fake, clock, (args) => {
    if (args[0] === "network" && args[1] === "inspect") clock.advance(DOCTOR_MS - 100);
  });
  assert.equal(report.checks.find((each) => each.id === CHECK)?.status, "skipped", JSON.stringify(report.checks));
});

test("the doctor still warns when listing kept home volumes fails", async () => {
  const fake = fakeDockerHost();
  const clock = doctorClock();
  const report = await boundedDoctorWith(fake, clock, (args) => {
    if (args[0] === "volume" && args[1] === "ls" && args.includes("label=bbbox.home=true")) {
      return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: "volume store unreadable", timedOut: false };
    }
  });
  const check = report.checks.find((each) => each.id === CHECK);
  assert.ok(check, JSON.stringify(report.checks));
  assert.equal(check.status, "warn");
  assert.match(check.detail, /volume store unreadable/);
  assert.ok(check.fix);
});
