import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DockerBackend } from "../src/backends/docker/backend.ts";
import { DockerCli, DockerError, type DockerResult } from "../src/backends/docker/cli.ts";
import { GuestStartExitedError, isBackendUnreachable, type AcquireHooks, type BoxIdentity, type Guest, type ImageBuild, type MachineSize } from "../src/backends/types.ts";
import { dockerConfig, fakeDockerHost } from "./fake-docker.ts";
import { testContext } from "./helpers.ts";

const SMALL: MachineSize = { cores: 2, memoryMiB: 4096, diskGiB: null };

function identity(n: number, kind = "linux"): BoxIdentity {
  return {
    boxId: `bxready${String(n).padStart(7, "0")}`,
    threadId: "thr_ready",
    name: `ready-box-${n}`,
    kind,
    createdAt: 1_790_000_000_000,
    size: { ...SMALL, gpu: kind === "linux-desktop" ? "shared" : "none" },
  };
}

const QUIET_HOOKS: AcquireHooks = {
  claim: async () => {},
  starting: async () => {},
  timing: () => {},
};

class ReadySpyCli extends DockerCli {
  readonly readyScripts: string[] = [];
  readonly #onSlowStep: () => void;
  readonly #exitOnReady?: { readonly exitCode: number };

  constructor(binary: string, onSlowStep: () => void, exitOnReady?: { readonly exitCode: number }) {
    super(null, binary);
    this.#onSlowStep = onSlowStep;
    this.#exitOnReady = exitOnReady;
  }

  override async run(args: readonly string[], options?: Parameters<DockerCli["run"]>[1]): Promise<DockerResult> {
    if (args[0] === "container" && (args[1] === "create" || args[1] === "start" || args[1] === "update")) {
      this.#onSlowStep();
    }
    if (args[0] === "exec") {
      const script = args.at(-1) ?? "";
      if (script.includes("bb-box-ready")) {
        this.readyScripts.push(script);
        if (this.#exitOnReady) {
          const ref = args[3]!;
          await super.run(["container", "stop", ref]);
          return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: "container stopped", timedOut: false };
        }
        return { exitCode: 0, stdout: "bb-box-ready\n", stdoutTruncated: false, stderr: "", timedOut: false };
      }
      if (script.includes("fork-released")) this.#onSlowStep();
    }
    return super.run(args, options);
  }
}

function readyLimitSeconds(script: string): number {
  const match = /\[ "\$i" -le (\d+) \]/.exec(script);
  assert.ok(match, `expected loop limit in ready script: ${script}`);
  return Number(match[1]) / 10;
}

test("Docker #ready gets its whole readyTimeoutMs at acquire, start, startForForkCheck, armFork and images.box even after slow prior steps", async (t) => {
  const baseNow = 1_790_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: baseNow });
  const fake = fakeDockerHost();
  const readyTimeoutMs = 60_000;
  const cli = new ReadySpyCli(fake.binary, () => {
    t.mock.timers.setTime(Date.now() + 90_000);
  });
  const backend = new DockerBackend(dockerConfig(), testContext(), {
    cliReachingAHostAnotherBackendMade: cli,
    readyTimeoutMs,
    now: () => Date.now(),
  });
  const sig = AbortSignal.timeout(30_000);

  const guest = await backend.acquire(identity(1), null, QUIET_HOOKS, sig);
  assert.equal(readyLimitSeconds(cli.readyScripts.at(-1)!), 60, "acquire #ready gets full 60 s");

  await backend.stop(guest, sig);
  await backend.start(guest, sig);
  assert.equal(readyLimitSeconds(cli.readyScripts.at(-1)!), 60, "start #ready gets full 60 s");

  await backend.stop(guest, sig);
  await backend.startForForkCheck(guest, sig);
  assert.equal(readyLimitSeconds(cli.readyScripts.at(-1)!), 60, "startForForkCheck #ready gets full 60 s");

  await backend.armFork(guest, "boot", sig);
  assert.equal(readyLimitSeconds(cli.readyScripts.at(-1)!), 60, "armFork #ready gets full 60 s");

  const build: ImageBuild = {
    ref: "bbbox/linux:1",
    image: "standard",
    kind: "linux",
    build: "build.1",
    record: null,
    current: true,
  };
  const imageBox = await backend.images.box(build, "test", sig);
  assert.equal(readyLimitSeconds(cli.readyScripts.at(-1)!), 60, "images.box #ready gets full 60 s");
  await backend.images.remove(imageBox.ref, sig);
});

test("Docker #ready gets its whole limit on a second GPU card attempt too", async (t) => {
  const baseNow = 1_790_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: baseNow });
  const CARD_A = "0b1c2d3e-0000-0000-0000-00000000000a";
  const CARD_B = "0b1c2d3e-0000-0000-0000-00000000000b";
  const DEVICE_A = `nvidia.com/gpu=GPU-${CARD_A}`;
  const DEVICE_B = `nvidia.com/gpu=GPU-${CARD_B}`;
  const card = (index: number, uuid: string, device: string) => ({ index, uuid, name: "NVIDIA GeForce RTX 5090", totalMiB: 32_607, freeMiB: 30_000, device });
  const fake = fakeDockerHost({
    gpus: [DEVICE_A, DEVICE_B],
    cards: [card(0, CARD_A, DEVICE_A), card(1, CARD_B, DEVICE_B)],
    cudaIgnoresVisible: true,
  });
  const cli = new ReadySpyCli(fake.binary, () => {
    t.mock.timers.setTime(Date.now() + 90_000);
  });
  const backend = new DockerBackend(dockerConfig({ "gpu-desktops": true }), testContext(), {
    cliReachingAHostAnotherBackendMade: cli,
    readyTimeoutMs: 60_000,
    now: () => Date.now(),
  });
  await backend.acquire({ ...identity(2), size: { ...SMALL, gpu: "shared" } }, null, QUIET_HOOKS, AbortSignal.timeout(30_000));
  const beforeSecondBox = cli.readyScripts.length;
  const moved = await backend.acquire({ ...identity(3), size: { ...SMALL, gpu: "shared" } }, null, QUIET_HOOKS, AbortSignal.timeout(30_000));
  assert.equal(moved.claim?.card, CARD_A);
  const secondBoxReady = cli.readyScripts.slice(beforeSecondBox);
  assert.equal(secondBoxReady.length, 2, "retried on second card");
  assert.equal(readyLimitSeconds(secondBoxReady[0]!), 60, "first card gets full 60 s");
  assert.equal(readyLimitSeconds(secondBoxReady[1]!), 60, "second card gets full 60 s");
});

test("Docker #ready throws GuestStartExitedError with exitCode when the container stops as it starts", async () => {
  const fake = fakeDockerHost();
  class ExitedCli extends DockerCli {
    override async run(args: readonly string[], options?: Parameters<DockerCli["run"]>[1]): Promise<DockerResult> {
      if (args[0] === "exec" && (args.at(-1) ?? "").includes("bb-box-ready")) {
        return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: "container is not running", timedOut: false };
      }
      return super.run(args, options);
    }
    override async inspect(refs: readonly string[], signal?: AbortSignal) {
      const found = await super.inspect(refs, signal);
      return found.map((c) => ({ ...c, status: "exited", exitCode: 42 }));
    }
  }
  const cli = new ExitedCli(null, fake.binary);
  const backend = new DockerBackend(dockerConfig(), testContext(), {
    cliReachingAHostAnotherBackendMade: cli,
    readyTimeoutMs: 2_000,
  });
  await assert.rejects(
    backend.acquire(identity(3), null, QUIET_HOOKS, AbortSignal.timeout(30_000)),
    (error: unknown) => error instanceof GuestStartExitedError && error.exitCode === 42 && /stopped as it started \(exited, exit code 42\)/.test(error.message),
  );
});

test("Docker #ready preserves unreachable from exec and inspect, and throws GuestStartExitedError only for exited or dead", async () => {
  const fake = fakeDockerHost();

  class UnreachableExecCli extends DockerCli {
    override async run(args: readonly string[], options?: Parameters<DockerCli["run"]>[1]): Promise<DockerResult> {
      if (args[0] === "exec" && (args.at(-1) ?? "").includes("bb-box-ready")) {
        return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock", timedOut: false };
      }
      return super.run(args, options);
    }
  }
  const execBackend = new DockerBackend(dockerConfig(), testContext(), {
    cliReachingAHostAnotherBackendMade: new UnreachableExecCli(null, fake.binary),
    readyTimeoutMs: 2_000,
  });
  await assert.rejects(
    execBackend.acquire(identity(4), null, QUIET_HOOKS, AbortSignal.timeout(30_000)),
    (error: unknown) => error instanceof DockerError && error.unreachable && isBackendUnreachable(error),
  );

  class UnreachableInspectCli extends DockerCli {
    override async run(args: readonly string[], options?: Parameters<DockerCli["run"]>[1]): Promise<DockerResult> {
      if (args[0] === "exec" && (args.at(-1) ?? "").includes("bb-box-ready")) {
        return { exitCode: 3, stdout: "", stdoutTruncated: false, stderr: "", timedOut: false };
      }
      return super.run(args, options);
    }
    override async inspect(refs: readonly string[], signal?: AbortSignal) {
      if (refs.some((ref) => ref.includes("bxready0000005"))) {
        throw new DockerError("docker container inspect failed: Cannot connect to the Docker daemon", true);
      }
      return super.inspect(refs, signal);
    }
  }
  const inspectBackend = new DockerBackend(dockerConfig(), testContext(), {
    cliReachingAHostAnotherBackendMade: new UnreachableInspectCli(null, fake.binary),
    readyTimeoutMs: 2_000,
  });
  await assert.rejects(
    inspectBackend.acquire(identity(5), null, QUIET_HOOKS, AbortSignal.timeout(30_000)),
    (error: unknown) => error instanceof DockerError && error.unreachable && isBackendUnreachable(error),
  );

  for (const [idx, status] of (["paused", "created", "restarting", "removing"] as const).entries()) {
    class NonExitedCli extends DockerCli {
      override async run(args: readonly string[], options?: Parameters<DockerCli["run"]>[1]): Promise<DockerResult> {
        if (args[0] === "exec" && (args.at(-1) ?? "").includes("bb-box-ready")) {
          return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: "container not ready", timedOut: false };
        }
        return super.run(args, options);
      }
      override async inspect(refs: readonly string[], signal?: AbortSignal) {
        const found = await super.inspect(refs, signal);
        return found.map((c) => ({ ...c, status, exitCode: 1 }));
      }
    }
    const statusBackend = new DockerBackend(dockerConfig(), testContext(), {
      cliReachingAHostAnotherBackendMade: new NonExitedCli(null, fake.binary),
      readyTimeoutMs: 2_000,
    });
    await assert.rejects(
      statusBackend.acquire(identity(10 + idx), null, QUIET_HOOKS, AbortSignal.timeout(30_000)),
      (error: unknown) => error instanceof Error && !(error instanceof GuestStartExitedError),
      `${status} must not throw GuestStartExitedError`,
    );
  }

  class DeadCli extends DockerCli {
    override async run(args: readonly string[], options?: Parameters<DockerCli["run"]>[1]): Promise<DockerResult> {
      if (args[0] === "exec" && (args.at(-1) ?? "").includes("bb-box-ready")) {
        return { exitCode: 1, stdout: "", stdoutTruncated: false, stderr: "container is dead", timedOut: false };
      }
      return super.run(args, options);
    }
    override async inspect(refs: readonly string[], signal?: AbortSignal) {
      const found = await super.inspect(refs, signal);
      return found.map((c) => ({ ...c, status: "dead", exitCode: 2 }));
    }
  }
  const deadBackend = new DockerBackend(dockerConfig(), testContext(), {
    cliReachingAHostAnotherBackendMade: new DeadCli(null, fake.binary),
    readyTimeoutMs: 2_000,
  });
  await assert.rejects(
    deadBackend.acquire(identity(20), null, QUIET_HOOKS, AbortSignal.timeout(30_000)),
    (error: unknown) => error instanceof GuestStartExitedError && error.exitCode === 2,
  );
});
