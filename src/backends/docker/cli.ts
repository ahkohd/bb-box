// The docker CLI on BB's server, which the Docker backend runs for every
// call to the Docker host. The CLI speaks to the local socket and to an
// ssh:// host alike, and its `docker exec` is a plain command line, which
// the command transport and the desktop's route use (031).

import { z } from "zod";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { startChild } from "../../transports/forker.ts";
import { Capture } from "../../transports/process.ts";
import { abortable } from "../../core/abortable.ts";
import { wslArgs, wslFrom } from "../../host/relay.ts";
import { parseCpuList } from "./cpus.ts";
import { mountsLxcfs } from "./lxcfs.ts";
import { AudienceError } from "../types.ts";

export interface DockerResult {
  /** Null when the CLI was killed. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stdoutTruncated: boolean;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** What the CLI prints when it cannot reach the Docker daemon. */
const UNREACHABLE = /Cannot connect to the Docker daemon|error during connect|failed to connect to the docker API|Is the docker daemon running/i;
const LAYER_LOST_TO_AN_IMAGE_PRUNE = /failed to commit: rename \S*\/io\.containerd\.content\.v1\.content\/ingest\/.*: no such file or directory/;
const COMMIT_ATTEMPTS = 4;
const BETWEEN_COMMITS_MS = 500;
const DOCKER_CLI_HELP_FOOTER = /^(?:Run|See) 'docker [^']*--help'/;
/** What the daemon says of a container, or a name, that does not exist. */
export const NO_SUCH = /No such (container|object|image)/i;

export { abortable };

export class DockerError extends Error {
  /** The CLI could not reach the daemon, so nothing was done. */
  readonly unreachable: boolean;
  constructor(message: string, unreachable = false) {
    super(message);
    this.name = "DockerError";
    this.unreachable = unreachable;
  }
}

/** The bb-box labels on a box's container, from its first write. */
export const LABELS = {
  backend: "bbbox.backend",
  install: "bbbox.install",
  box: "bbbox.box",
  thread: "bbbox.thread",
  name: "bbbox.name",
  kind: "bbbox.kind",
  created: "bbbox.created",
  usersMachine: "bbbox.users-machine",
  /** The CDI device of a GPU desktop. */
  gpu: "bbbox.gpu",
  gpuCard: "bbbox.gpu-card",
  gpuPart: "bbbox.gpu-part",
  /** On an image setup/docker/build.sh made: its layout version, which its record's contract replaces (049). */
  imageVersion: "bbbox.image-version",
  /** On an image setup/docker/build.sh made: its record, /usr/share/bb-box/image.json, as JSON (049). */
  imageRecord: "bbbox.image-record",
  /** On an image setup/docker/build.sh made: the digest of BB's app in it, or empty for none. */
  bbApp: "bbbox.bb-app",
  builtAs: "bbbox.built-as",
  builtContents: "bbbox.built-contents",
  /** On a desktop image whose start points Xorg at the GPU placed, so a GPU desktop may be privileged (#283). */
  gpuBusId: "bbbox.gpu-bus-id",
  /** On a container bb-box builds or tries an image in (049): the install's ID, so no sweep takes it. */
  imageBox: "bbbox.image-box",
  /** On an image bb-box captured from an image box (049): the image's name. */
  image: "bbbox.image",
  fromSnapshot: "bbbox.from-snapshot",
  sandboxAppArmor: "bbbox.sandbox-apparmor",
  sandboxProbe: "bbbox.sandbox-probe",
  doctorProbe: "bbbox.doctor-probe",
  homeProbe: "bbbox.home-probe",
  homeClaimProcess: "bbbox.home-claim-process",
  homeVolume: "bbbox.home-volume",
  homeBox: "bbbox.home-box",
  dockerVolume: "bbbox.docker-volume",
  dockerVolumeOf: "bbbox.docker-volume-of",
} as const;

export interface DockerInfo {
  readonly id: string;
  readonly name: string;
  readonly rootDir: string;
  readonly version: string;
  /** For example "Ubuntu 24.04.3 LTS" or "Docker Desktop". */
  readonly operatingSystem: string;
  readonly osType: string;
  /** The daemon's kernel, which says "microsoft" under WSL2. */
  readonly kernelVersion: string;
  readonly arch: string;
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly rootless: boolean;
  readonly apparmor: boolean;
  /**
   * Whether the daemon can limit a container's CPU, as each box's --cpus
   * needs, and its memory. Rootless Docker can only when systemd delegates
   * the cpu and memory cgroup controllers to its user (#94). True when
   * docker info does not say.
   */
  readonly cpuLimit: boolean;
  readonly memoryLimit: boolean;
  readonly cpuset: boolean;
  /** NVIDIA GPUs the daemon lists as CDI devices, one name each, such as nvidia.com/gpu=0. */
  readonly gpus: readonly string[];
  readonly allGpus: boolean;
  readonly systemTimeMs?: number | null;
}

export interface ContainerInfo {
  readonly id: string;
  readonly createdAtMs?: number | null;
  readonly privileged: boolean | null;
  readonly securityOptions: readonly string[] | null;
  /** Without Docker's leading "/". */
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  /** created, running, paused, restarting, removing, exited or dead. */
  readonly status: string;
  readonly exitCode: number | null;
  readonly restartCount?: number;
  /** From the container's limits; null without one. */
  readonly cores: number | null;
  readonly memoryMiB: number | null;
  readonly cpus: readonly number[] | null;
  readonly lxcfs: boolean;
  /** Its address on each network. */
  readonly addresses: Readonly<Record<string, string>>;
  /** The ID of the image it was made from, which a tag moved to a new build no longer names. */
  readonly imageId: string;
  readonly homeVolume: string | null;
  readonly dockerDataVolume: string | null;
}

const MiB = 1024 * 1024;
const LARGE_INSPECT_MIB = 16;
const SECURITY_OPTIONS_OMITTED = null;

const CONTAINER_METADATA_WITHOUT_SECURITY_OPTIONS_FORMAT = [
  '{"Id":{{json .Id}},"Created":{{json .Created}},"Name":{{json .Name}},"Image":{{json .Image}},',
  '"RestartCount":{{json .RestartCount}},"Config":{"Labels":{{json .Config.Labels}}},"State":{{json .State}},"Mounts":{{json .Mounts}},',
  '"NetworkSettings":{{json .NetworkSettings}},"HostConfig":{',
  '"Privileged":{{json .HostConfig.Privileged}},"NanoCpus":{{json .HostConfig.NanoCpus}},',
  '"Memory":{{json .HostConfig.Memory}},"CpusetCpus":{{json .HostConfig.CpusetCpus}},',
  '"Mounts":{{json (index .HostConfig "Mounts")}}}}',
].join("");

function inspectLimitError(): AudienceError {
  const fact = "Inspecting one Docker container returned more than " + LARGE_INSPECT_MIB + " MiB.";
  return new AudienceError(
    fact + " If you use a custom seccomp profile, use a smaller seccomp JSON file with the same restrictions. If the affected box is still listed, save any data you need with docker cp, then release that box before creating a new one.",
    fact,
  );
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function strings(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record(value))) if (typeof entry === "string") result[key] = entry;
  return result;
}

/**
 * The GPUs among the daemon's CDI devices, one name each. nvidia-ctk names
 * each GPU by index, by UUID or both; UUIDs stay the same across reboots, so
 * they are used when there are any. "all" is not one GPU.
 */
export function gpusOf(devices: unknown): string[] {
  const ids = (Array.isArray(devices) ? devices : [])
    .map((device) => record(device))
    .filter((device) => device.Source === "cdi" && typeof device.ID === "string")
    .map((device) => device.ID as string)
    .filter((id) => /^nvidia\.com\/gpu=/.test(id) && id !== "nvidia.com/gpu=all");
  const uuids = ids.filter((id) => /=GPU-[0-9a-f-]+$/i.test(id));
  return (uuids.length ? uuids : ids).sort();
}

export function listsAllGpus(devices: unknown): boolean {
  return (Array.isArray(devices) ? devices : []).map((device) => record(device)).some((device) => device.Source === "cdi" && device.ID === "nvidia.com/gpu=all");
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseInfo(text: string): DockerInfo {
  const info = record(JSON.parse(text));
  const security = Array.isArray(info.SecurityOptions) ? info.SecurityOptions.map(String) : [];
  const systemTimeMs = parseTimestampMs(info.SystemTime);
  return {
    id: typeof info.ID === "string" ? info.ID : "",
    name: typeof info.Name === "string" ? info.Name : "",
    rootDir: typeof info.DockerRootDir === "string" ? info.DockerRootDir : "",
    version: typeof info.ServerVersion === "string" ? info.ServerVersion : "",
    operatingSystem: typeof info.OperatingSystem === "string" ? info.OperatingSystem : "",
    osType: typeof info.OSType === "string" ? info.OSType : "",
    kernelVersion: typeof info.KernelVersion === "string" ? info.KernelVersion : "",
    arch: typeof info.Architecture === "string" ? info.Architecture : "",
    cpus: Number(info.NCPU) || 0,
    memoryMiB: Math.floor((Number(info.MemTotal) || 0) / MiB),
    rootless: security.some((option) => option.includes("name=rootless")),
    apparmor: security.some((option) => option.includes("name=apparmor")),
    cpuLimit: info.CpuCfsQuota !== false,
    memoryLimit: info.MemoryLimit !== false,
    cpuset: info.CPUSet !== false,
    gpus: gpusOf(info.DiscoveredDevices),
    allGpus: listsAllGpus(info.DiscoveredDevices),
    ...(systemTimeMs !== null ? { systemTimeMs } : {}),
  };
}

function volumeAt(mounts: unknown, destination: string): string | null {
  const found = (Array.isArray(mounts) ? mounts : []).map(record).find((mount) => mount.Type === "volume" && mount.Destination === destination);
  return typeof found?.Name === "string" && found.Name ? found.Name : null;
}

export function parseContainers(text: string): ContainerInfo[] {
  const list: unknown = text.trim() ? JSON.parse(text) : [];
  return (Array.isArray(list) ? list : []).map((entry) => {
    const container = record(entry);
    const state = record(container.State);
    const host = record(container.HostConfig);
    const networks = record(record(container.NetworkSettings).Networks);
    const addresses: Record<string, string> = {};
    for (const [network, settings] of Object.entries(networks)) {
      const address = record(settings).IPAddress;
      if (typeof address === "string" && address) addresses[network] = address;
    }
    const nanoCpus = Number(host.NanoCpus) || 0;
    const memory = Number(host.Memory) || 0;
    const createdAtMs = parseTimestampMs(container.Created);
    return {
      id: String(container.Id ?? ""),
      ...(createdAtMs !== null ? { createdAtMs } : {}),
      privileged: typeof host.Privileged === "boolean" ? host.Privileged : null,
      securityOptions: Array.isArray(host.SecurityOpt) && host.SecurityOpt.every((option) => typeof option === "string")
        ? host.SecurityOpt : SECURITY_OPTIONS_OMITTED,
      name: String(container.Name ?? "").replace(/^\//, ""),
      labels: strings(record(container.Config).Labels),
      status: typeof state.Status === "string" ? state.Status : "",
      exitCode: typeof state.ExitCode === "number" ? state.ExitCode : null,
      restartCount: typeof container.RestartCount === "number" ? container.RestartCount : 0,
      cores: nanoCpus ? Math.round((nanoCpus / 1e9) * 100) / 100 : null,
      memoryMiB: memory ? Math.round(memory / MiB) : null,
      cpus: parseCpuList(typeof host.CpusetCpus === "string" ? host.CpusetCpus : null),
      lxcfs: mountsLxcfs((Array.isArray(host.Mounts) ? host.Mounts : []).map((mount) => String(record(mount).Target ?? ""))),
      addresses,
      imageId: typeof container.Image === "string" ? container.Image : "",
      homeVolume: volumeAt(container.Mounts, "/home/box"),
      dockerDataVolume: volumeAt(container.Mounts, "/var/lib/docker"),
    };
  });
}

export interface SshReuse {
  /** The host's name as ssh matches it against Host lines. */
  readonly host: string;
  readonly shared: boolean;
}

/**
 * Whether the docker CLI's logins to an ssh:// host share one SSH
 * connection, by the SSH config of the user BB runs as: a ControlPath with
 * ControlMaster and ControlPersist (#97). Null when the host is not ssh://,
 * on Windows, whose ssh cannot share, or when ssh -G cannot say.
 */
export function sshReuse(host: string | null, ssh = "ssh", signal?: AbortSignal): Promise<SshReuse | null> {
  if (!host?.startsWith("ssh://") || process.platform === "win32") return Promise.resolve(null);
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    return Promise.resolve(null);
  }
  const name = url.hostname.replace(/^\[(.*)\]$/, "$1");
  // As the docker CLI logs in: ssh -l user -p port -- host.
  const target = [...(url.username ? ["-l", decodeURIComponent(url.username)] : []), ...(url.port ? ["-p", url.port] : []), "--", name];
  return new Promise((resolve) => {
    execFile(ssh, ["-G", ...target], { timeout: 10_000, signal }, (error, stdout) => {
      if (error) return resolve(null);
      const config = new Map(stdout.split("\n").map((line) => line.trim().split(/\s+/)).map(([key = "", ...value]) => [key.toLowerCase(), value.join(" ")]));
      const path = config.get("controlpath");
      // ControlMaster no uses a connection something else opened. Without
      // ControlPersist, a connection lasts only as long as the call that
      // opened it, which is short.
      const shared = !!path && path !== "none" && (config.get("controlmaster") === "false" || (config.get("controlpersist") ?? "no") !== "no");
      resolve({ host: name, shared });
    });
  });
}

export interface RunOptions {
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly maxStdoutBytes?: number;
  readonly signal?: AbortSignal;
}

async function readLocalClientFile(path: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("The Docker CLI profile is not a regular file.");
    return await file.readFile({ signal });
  } finally {
    await file.close();
  }
}

export class DockerCli {
  readonly #binary: string;
  /** The -H address, or null for the CLI's own default. */
  readonly host: string | null;

  /** Run before each command that reaches the daemon, as when the host is a BB machine's relay (042). */
  readonly #prepare: (() => Promise<void>) | null;

  constructor(host: string | null, binary = "docker", prepare: (() => Promise<void>) | null = null) {
    this.host = host;
    this.#binary = binary;
    this.#prepare = prepare;
  }

  /**
   * Makes the host ready to use, as the transport needs before its first
   * command. Throws a DockerError when it cannot, and stops waiting when
   * `signal` aborts, as when the plugin stops, since BB may not answer then.
   */
  async prepare(signal?: AbortSignal): Promise<void> {
    if (!this.#prepare) return;
    try {
      await abortable(this.#prepare(), signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new DockerError(error instanceof Error ? error.message : String(error), true);
    }
  }

  /** The command line for `docker <args>` on this host. */
  argv(args: readonly string[]): [string, ...string[]] {
    const wsl = this.host ? wslFrom(this.host) : null;
    if (wsl) return ["wsl.exe", ...wslArgs(wsl, ["docker", ...args])];
    return [this.#binary, ...(this.host ? ["-H", this.host] : []), ...args];
  }

  async readClientFile(path: string, signal?: AbortSignal): Promise<string> {
    const wsl = this.host ? wslFrom(this.host) : null;
    const data = wsl
      ? await new Promise<Buffer>((resolve, reject) => {
        const args = wslArgs(wsl, [
          "sh", "-c", '[ -f "$1" ] && exec cat -- "$1"', "bbbox-client-file", path,
        ]);
        execFile("wsl.exe", args, { encoding: "buffer", maxBuffer: Infinity, signal, timeout: 30_000, windowsHide: true },
          (error, stdout) => error ? reject(error) : resolve(stdout));
      })
      : await readLocalClientFile(path, signal);
    signal?.throwIfAborted();
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  }

  async run(args: readonly string[], options: RunOptions = {}): Promise<DockerResult> {
    // The CLI's own version needs no daemon.
    if (args[0] !== "--version") await this.prepare(options.signal);
    return this.#spawn(args, options);
  }

  #spawn(args: readonly string[], options: RunOptions & { readonly stdinFrom?: Readable; readonly stdoutTo?: Writable }): Promise<DockerResult> {
    const [binary, ...rest] = this.argv(args);
    const stdout = new Capture(options.maxStdoutBytes ?? 8 * MiB);
    const stderr = new Capture(64 * 1024);
    return new Promise((resolve, reject) => {
      options.signal?.throwIfAborted();
      const child = startChild(binary, rest, { site: `docker ${args[0] ?? ""}`.trim() });
      let timedOut = false;
      const kill = () => child.kill("SIGKILL");
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, options.timeoutMs ?? 60_000);
      options.signal?.addEventListener("abort", kill, { once: true });
      const done = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", kill);
      };
      if (options.stdoutTo) child.stdout.pipe(options.stdoutTo, { end: false });
      else child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.stdin.on("error", () => {
        // The CLI may exit before it reads all of stdin.
      });
      child.once("error", (error) => {
        done();
        reject(new DockerError(`Cannot run ${binary}: ${error.message}`));
      });
      child.once("close", (code) => {
        done();
        if (options.signal?.aborted && !timedOut) return reject(options.signal.reason);
        resolve({ exitCode: code, stdout: stdout.text(), stdoutTruncated: stdout.truncated, stderr: stderr.text(), timedOut });
      });
      if (options.stdinFrom) options.stdinFrom.pipe(child.stdin);
      else child.stdin.end(options.stdin ?? "");
    });
  }

  async pipe(from: readonly string[], to: readonly string[], options: Pick<RunOptions, "timeoutMs" | "signal"> = {}): Promise<{ readonly from: DockerResult; readonly to: DockerResult }> {
    await this.prepare(options.signal);
    options.signal?.throwIfAborted();
    const ends = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, ends.signal]) : ends.signal;
    const between = new PassThrough();
    const reader = this.#spawn(to, { ...options, signal, stdinFrom: between });
    const writer = this.#spawn(from, { ...options, signal, stdoutTo: between });
    const sent = writer.finally(() => between.end());
    const read = reader.finally(() => between.destroy());
    try {
      const [fromResult, toResult] = await Promise.all([sent, read]);
      return { from: fromResult, to: toResult };
    } catch (error) {
      ends.abort(error);
      await Promise.allSettled([sent, read]);
      throw error;
    }
  }

  /** Runs `docker <args>` and returns its output, or throws a DockerError that says what failed. */
  async ok(args: readonly string[], options: RunOptions = {}): Promise<string> {
    const result = await this.run(args, options);
    if (result.exitCode === 0) return result.stdout;
    // A management command, such as `docker container ls`, by its first two words.
    throw this.error(`docker ${args.slice(0, ["container", "image", "network", "volume"].includes(args[0]!) ? 2 : 1).join(" ")}`, result);
  }

  async commit(args: readonly string[], options: RunOptions & { readonly timeoutMs: number }): Promise<void> {
    const deadline = performance.now() + options.timeoutMs;
    for (let attempt = 1; ; attempt++) {
      const result = await this.run(["container", "commit", ...args], { ...options, timeoutMs: Math.max(1, deadline - performance.now()) });
      if (result.exitCode === 0) return;
      const again = attempt < COMMIT_ATTEMPTS && !result.timedOut && LAYER_LOST_TO_AN_IMAGE_PRUNE.test(result.stderr) && performance.now() + BETWEEN_COMMITS_MS < deadline;
      if (!again) throw this.error("docker container commit", result);
      await sleep(BETWEEN_COMMITS_MS, undefined, { signal: options.signal });
    }
  }

  error(action: string, result: DockerResult): DockerError {
    if (result.timedOut) return new DockerError(`${action} did not finish in time.`);
    const said = result.stderr
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !DOCKER_CLI_HELP_FOOTER.test(line))
      .slice(-3)
      .join(" ")
      .slice(0, 600);
    return new DockerError(`${action} failed: ${said || `exit code ${result.exitCode}`}`, UNREACHABLE.test(said));
  }

  async info(signal?: AbortSignal): Promise<DockerInfo> {
    return parseInfo(await this.ok(["info", "--format", "{{json .}}"], { timeoutMs: 30_000, signal }));
  }

  /** The containers among `refs` that exist. */
  async inspect(refs: readonly string[], signal?: AbortSignal): Promise<ContainerInfo[]> {
    return this.#inspect(refs, signal, false);
  }

  async inspectForRemoval(ref: string, signal?: AbortSignal): Promise<ContainerInfo | null> {
    return (await this.#inspect([ref], signal, true))[0] ?? null;
  }

  async #inspect(refs: readonly string[], signal: AbortSignal | undefined, omitSecurityOptionsOnOverflow: boolean): Promise<ContainerInfo[]> {
    if (!refs.length) return [];
    const result = await this.#inspectContainers(refs, signal);
    if (!result.stdoutTruncated) return parseContainers(result.stdout);
    if (refs.length === 1) {
      if (omitSecurityOptionsOnOverflow) return this.#inspectWithoutSecurityOptions(refs[0]!, signal);
      throw inspectLimitError();
    }
    const middle = Math.floor(refs.length / 2);
    return [
      ...await this.#inspect(refs.slice(0, middle), signal, omitSecurityOptionsOnOverflow),
      ...await this.#inspect(refs.slice(middle), signal, omitSecurityOptionsOnOverflow),
    ];
  }

  async inspectContainerWithSize(ref: string, signal?: AbortSignal) {
    const result = await this.#inspectContainers([ref], signal, true);
    if (result.stdoutTruncated) throw inspectLimitError();
    return snapshotContainersSchema.parse(JSON.parse(result.stdout))[0] ?? null;
  }

  async #inspectWithoutSecurityOptions(ref: string, signal?: AbortSignal): Promise<ContainerInfo[]> {
    const result = await this.run(["container", "inspect", "--format", CONTAINER_METADATA_WITHOUT_SECURITY_OPTIONS_FORMAT, ref], { timeoutMs: 30_000, signal });
    if (result.timedOut || result.exitCode !== 0) {
      if (!result.timedOut && NO_SUCH.test(result.stderr) && !UNREACHABLE.test(result.stderr)) return [];
      throw this.error("docker container inspect", result);
    }
    if (result.stdoutTruncated) throw inspectLimitError();
    return parseContainers("[" + result.stdout.trim() + "]");
  }

  async #inspectContainers(refs: readonly string[], signal?: AbortSignal, withSize = false): Promise<DockerResult> {
    const args = ["container", "inspect", ...(withSize ? ["--size"] : []), ...refs];
    const options = { timeoutMs: withSize ? 60_000 : 30_000, signal };
    let result = await this.run(args, options);
    if (refs.length === 1 && !result.timedOut && result.exitCode === 0 && result.stdoutTruncated) {
      result = await this.run(args, { ...options, maxStdoutBytes: LARGE_INSPECT_MIB * MiB });
    }
    // A missing container fails the command, but the others are still printed.
    const missing = !withSize && NO_SUCH.test(result.stderr) && !UNREACHABLE.test(result.stderr);
    if (result.timedOut || (result.exitCode !== 0 && !missing)) {
      throw this.error("docker container inspect", result);
    }
    return result;
  }

  /** Every container with all of `labels`, running or not. */
  async list(labels: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<ContainerInfo[]> {
    return this.#inspect(await this.ids(labels, signal), signal, true);
  }

  async ids(labels: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string[]> {
    const filters = Object.entries(labels).flatMap(([key, value]) => ["--filter", `label=${key}=${value}`]);
    return (await this.ok(["container", "ls", "--all", "--quiet", "--no-trunc", ...filters], { timeoutMs: 30_000, signal }))
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }
}


const snapshotLabelSchema = z.record(z.string(), z.string()).nullable().transform((labels) => labels ?? {});

const snapshotContainersSchema = z.array(z.object({
  Id: z.string(),
  Image: z.string(),
  SizeRw: z.number().nonnegative(),
  Config: z.object({ Labels: snapshotLabelSchema }),
  State: z.object({ Status: z.string(), Paused: z.boolean().optional().default(false) }),
  Mounts: z.array(z.object({ Type: z.string(), Name: z.string().optional(), Destination: z.string(), RW: z.boolean() })),
}));

export const snapshotImagesSchema = z.array(z.object({
  Id: z.string(),
  RepoTags: z.array(z.string()).nullable().transform((tags) => tags ?? []),
  Config: z.object({ Labels: snapshotLabelSchema }),
  RootFS: z.object({ Layers: z.array(z.string()).optional().default([]) }),
  Size: z.number().optional().default(0),
}));

export const snapshotVolumesSchema = z.array(z.object({ Name: z.string(), Labels: snapshotLabelSchema }));

export const snapshotStoreSchema = z.object({
  ID: z.string().min(1),
  Driver: z.string().optional(),
  DriverStatus: z.array(z.array(z.string())).optional(),
});
