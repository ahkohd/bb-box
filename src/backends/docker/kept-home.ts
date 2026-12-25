import { randomBytes } from "node:crypto";
import { PRODUCT } from "../../brand.ts";
import { KeptHomeRefusal, type KeptHomeProbe } from "../types.ts";
import { HOME_LABEL, VOLUME_OF, boxVolumeName, containerName, homeVolumeName, parkedName } from "./box-container.ts";
import { LABELS, type ContainerInfo, type DockerCli, type DockerResult } from "./cli.ts";
import { isBoxContainerName } from "./snapshots.ts";

const HOME_PROBE_TIMEOUT_MS = 30_000;

const HOME_INSPECT_SCRIPT = [
  "expected=$(id -u box 2>/dev/null) || { printf 'NO_BOX_USER\\n'; exit 0; }",
  "owner=$(stat -c %u /from 2>/dev/null) || { printf 'STAT_FAILED\\n'; exit 0; }",
  "if [ -n \"$(find /from -mindepth 1 -maxdepth 1 2>/dev/null | head -n 1)\" ]; then",
  "  printf 'OK %s %s\\n' \"$owner\" \"$expected\"",
  "else",
  "  printf 'EMPTY %s %s\\n' \"$owner\" \"$expected\"",
  "fi",
].join("\n");

export interface KeptHomePlan {
  readonly homeVolume: string;
  readonly containerName: string;
  readonly existingDockerVolume: string | null;
  readonly privileged: boolean;
  readonly image: string;
}

export type KeptHomePlanResult =
  | { readonly state: "ready"; readonly plan: KeptHomePlan }
  | { readonly state: "absent"; readonly name: string }
  | { readonly state: "refused"; readonly refusal: KeptHomeRefusal };

export interface MountedContainer {
  readonly name: string;
  readonly id: string;
}

export interface InspectKeptHomeOptions {
  readonly cli: DockerCli;
  readonly host: string;
  readonly installId: string;
  readonly boxId: string;
  readonly kind: string;
  readonly image: string | null;
  readonly privilegedFor: (image: string, signal?: AbortSignal) => Promise<{ readonly privileged: boolean; readonly gpuDesktopLacksDocker: boolean; readonly rootless: boolean }>;
  readonly hasCopyFence: (volume: string) => Promise<boolean>;
  readonly isRebuilding: (name: string) => boolean;
  readonly ownAttempt?: string;
  readonly signal?: AbortSignal;
}

function isOwnAttemptContainer(container: ContainerInfo | undefined, installId: string, boxId: string, ownAttempt: string | undefined): boolean {
  if (!container || !ownAttempt) return false;
  return (
    container.labels[LABELS.backend] === "docker" &&
    container.labels[LABELS.install] === installId &&
    container.labels[LABELS.box] === boxId &&
    container.labels[LABELS.enrolKey] === ownAttempt
  );
}

function isHomeProbeContainer(container: ContainerInfo | undefined, installId: string): boolean {
  if (!container) return false;
  return (
    container.labels[LABELS.backend] === "docker" &&
    container.labels[LABELS.install] === installId &&
    container.labels[LABELS.homeProbe] === installId
  );
}

export async function volumeLabelsOf(cli: DockerCli, host: string, volume: string, signal?: AbortSignal): Promise<Record<string, string> | null> {
  const result = await cli.run(["volume", "inspect", "--format", "{{json .Labels}}", volume], { timeoutMs: 30_000, signal });
  if (result.exitCode !== 0) {
    if (/no such volume/i.test(result.stderr)) return null;
    throw cli.error("docker volume inspect", result);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim() || "null");
  } catch {
    throw new Error(`docker volume inspect of ${volume} on ${host} did not return labels.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") labels[key] = value;
  return labels;
}

export async function containersMountingVolume(cli: DockerCli, volume: string, signal?: AbortSignal): Promise<MountedContainer[]> {
  const stdout = await cli.ok(["container", "ls", "--all", "--filter", `volume=${volume}`, "--format", "{{.Names}}\t{{.ID}}"], { timeoutMs: 30_000, signal });
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [rawName = "", id = ""] = line.split("\t");
      return { name: rawName.replace(/^\//, ""), id };
    })
    .filter((entry) => entry.name.length > 0 || entry.id.length > 0);
}

async function containersOfBox(cli: DockerCli, installId: string, boxId: string, signal?: AbortSignal): Promise<MountedContainer[]> {
  const stdout = await cli.ok(
    ["container", "ls", "--all", "--filter", `label=${LABELS.install}=${installId}`, "--filter", `label=${LABELS.box}=${boxId}`, "--format", "{{.Names}}\t{{.ID}}"],
    { timeoutMs: 30_000, signal },
  );
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [rawName = "", id = ""] = line.split("\t");
      return { name: rawName.replace(/^\//, ""), id };
    })
    .filter((entry) => entry.name.length > 0 || entry.id.length > 0);
}

export async function otherContainersMounting(
  cli: DockerCli,
  volume: string,
  installId: string,
  boxId: string,
  ownAttempt: string | undefined,
  excludeName?: string,
  signal?: AbortSignal,
): Promise<MountedContainer[]> {
  const mounted = await containersMountingVolume(cli, volume, signal);
  const candidates = excludeName ? mounted.filter((entry) => entry.name !== excludeName) : mounted;
  if (!candidates.length) return [];
  const inspected = await cli.inspect(candidates.map((entry) => entry.id || entry.name), signal);
  const byId = new Map(inspected.map((container) => [container.id, container]));
  const byName = new Map(inspected.map((container) => [container.name, container]));
  return candidates.filter((entry) => {
    const found = byId.get(entry.id) ?? byName.get(entry.name);
    if (isHomeProbeContainer(found, installId)) return false;
    if (isOwnAttemptContainer(found, installId, boxId, ownAttempt)) return false;
    return true;
  });
}

function labelMismatchReason(labels: Readonly<Record<string, string>>, installId: string, boxId: string): string | null {
  const missing: string[] = [];
  if (labels[LABELS.install] !== installId) {
    missing.push(labels[LABELS.install] ? `bbbox.install is ${labels[LABELS.install]} instead of this install` : "bbbox.install is missing");
  }
  if (labels[LABELS.box] !== boxId) {
    missing.push(labels[LABELS.box] ? `bbbox.box is ${labels[LABELS.box]} instead of ${boxId}` : "bbbox.box is missing");
  }
  if (labels[HOME_LABEL] !== "true") {
    missing.push(labels[HOME_LABEL] ? `${HOME_LABEL} is ${labels[HOME_LABEL]} instead of true` : `${HOME_LABEL} is missing`);
  }
  return missing.length ? missing.join(", ") : null;
}

interface MatchingDockerVolume {
  readonly name: string;
  readonly volumeOf: string;
}

async function dockerDataVolumesForBox(cli: DockerCli, host: string, installId: string, boxId: string, signal?: AbortSignal): Promise<MatchingDockerVolume[]> {
  const listed = await cli.ok(
    ["volume", "ls", "--filter", `label=${LABELS.install}=${installId}`, "--filter", `label=${VOLUME_OF}`, "--format", "{{.Name}}"],
    { timeoutMs: 30_000, signal },
  );
  const names = listed.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!names.length) return [];
  const base = containerName(boxId);
  const found: MatchingDockerVolume[] = [];
  for (const name of names) {
    const labels = await volumeLabelsOf(cli, host, name, signal);
    const volumeOf = labels?.[VOLUME_OF];
    if (!labels || labels[LABELS.install] !== installId || !volumeOf) continue;
    if (isBoxContainerName(base, volumeOf)) found.push({ name, volumeOf });
  }
  return found;
}

function mountedRefusal(volume: string, host: string, containers: readonly MountedContainer[], what: "home" | "Docker data"): KeptHomeRefusal {
  const names = containers.map((entry) => entry.name || entry.id);
  const list = names.join(", ");
  const verb = names.length === 1 ? "mounts" : "mount";
  const kind = what === "home" ? "home volume" : "Docker data volume";
  const fact = `Container${names.length === 1 ? "" : "s"} ${list} ${verb} ${kind} ${volume} on ${host}.`;
  return new KeptHomeRefusal("home_in_use", `${fact} ${PRODUCT} left the volume untouched.`, fact);
}

function existingContainerRefusal(name: string, host: string): KeptHomeRefusal {
  const fact = `Container ${name} already exists on ${host}.`;
  return new KeptHomeRefusal("home_in_use", `${fact} ${PRODUCT} does not adopt an existing container.`, fact);
}

async function probeHomeVolume(cli: DockerCli, host: string, installId: string, volume: string, image: string, signal?: AbortSignal): Promise<KeptHomeRefusal | null> {
  const probe = `bbbox-home-probe-${randomBytes(6).toString("hex")}`;
  const args = [
    "container", "run", "--rm", "--pull", "never", "--network", "none",
    "--user", "0",
    "--name", probe,
    "--label", `${LABELS.backend}=docker`,
    "--label", `${LABELS.install}=${installId}`,
    "--label", `${LABELS.doctorProbe}=${installId}`,
    "--label", `${LABELS.homeProbe}=${installId}`,
    "--mount", `type=volume,source=${volume},target=/from,readonly,volume-nocopy`,
    "--entrypoint", "/bin/sh",
    image, "-c", HOME_INSPECT_SCRIPT,
  ];
  let result: DockerResult;
  try {
    result = await cli.run(args, { timeoutMs: HOME_PROBE_TIMEOUT_MS, signal });
  } catch (error) {
    await cli.run(["container", "rm", "--force", probe], { timeoutMs: 30_000 }).catch(() => undefined);
    throw error;
  }
  if (result.timedOut) {
    await cli.run(["container", "rm", "--force", probe], { timeoutMs: 30_000 }).catch(() => undefined);
  }
  if (result.exitCode !== 0) throw cli.error("inspecting home volume", result);
  const line = result.stdout.split("\n").map((each) => each.trim()).filter(Boolean).at(-1) ?? "";
  const [status, owner, expected] = line.split(/\s+/);
  if (status === "EMPTY") {
    const fact = `Home volume ${volume} on ${host} is empty.`;
    return new KeptHomeRefusal("home_empty", `${fact} ${PRODUCT} does not seed an empty volume with --home.`, fact);
  }
  if (status === "NO_BOX_USER") {
    const fact = `Image ${image} on ${host} has no box user, so ${PRODUCT} cannot check who owns home volume ${volume}.`;
    return new KeptHomeRefusal("home_owner_mismatch", fact, fact);
  }
  if (status === "OK" && owner !== undefined && expected !== undefined) {
    if (owner === expected) return null;
    const fact = `Home volume ${volume} on ${host} is owned by UID ${owner}, while user box in image ${image} is UID ${expected}.`;
    return new KeptHomeRefusal("home_owner_mismatch", `${fact} ${PRODUCT} left the volume untouched.`, fact);
  }
  throw new Error(`Could not read the contents and owner of home volume ${volume} on ${host}: ${line || result.stderr.trim() || "no output"}.`);
}

export async function inspectKeptHome(options: InspectKeptHomeOptions): Promise<KeptHomePlanResult> {
  const { cli, host, installId, boxId, kind, image, privilegedFor, hasCopyFence, isRebuilding, ownAttempt, signal } = options;
  const volume = homeVolumeName(boxId);
  const labels = await volumeLabelsOf(cli, host, volume, signal);
  if (labels === null) return { state: "absent", name: volume };

  const mismatch = labelMismatchReason(labels, installId, boxId);
  if (mismatch) {
    const fact = `Volume ${volume} on ${host} does not carry this install's home labels for box ${boxId}: ${mismatch}.`;
    return { state: "refused", refusal: new KeptHomeRefusal("home_not_owned", `${fact} ${PRODUCT} left the volume untouched.`, fact) };
  }

  const mountedHome = await otherContainersMounting(cli, volume, installId, boxId, ownAttempt, undefined, signal);
  if (mountedHome.length) return { state: "refused", refusal: mountedRefusal(volume, host, mountedHome, "home") };

  const defaultName = containerName(boxId);
  if (isRebuilding(defaultName)) {
    const fact = `Container ${defaultName} on ${host} is being rebuilt.`;
    return { state: "refused", refusal: new KeptHomeRefusal("home_in_use", fact, fact) };
  }

  const existingDefault = await cli.inspect([defaultName, parkedName(defaultName)], signal);
  const blockingDefault = existingDefault.find((container) => !isOwnAttemptContainer(container, installId, boxId, ownAttempt));
  if (blockingDefault) return { state: "refused", refusal: existingContainerRefusal(blockingDefault.name, host) };

  const boxContainers = await containersOfBox(cli, installId, boxId, signal);
  if (boxContainers.length) {
    const inspected = await cli.inspect(boxContainers.map((entry) => entry.id || entry.name), signal);
    const byId = new Map(inspected.map((container) => [container.id, container]));
    const byName = new Map(inspected.map((container) => [container.name, container]));
    const blockingBox = boxContainers.find((entry) => !isOwnAttemptContainer(byId.get(entry.id) ?? byName.get(entry.name), installId, boxId, ownAttempt));
    if (blockingBox) return { state: "refused", refusal: existingContainerRefusal(blockingBox.name || blockingBox.id, host) };
  }

  if (!image) {
    const fact = `${PRODUCT} has no image set for ${kind} boxes on ${host}.`;
    return { state: "refused", refusal: new KeptHomeRefusal("no_image", fact, fact) };
  }
  const built = await cli.run(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: 30_000, signal });
  if (built.exitCode !== 0) {
    if (!/No such image|not found|No such object/i.test(built.stderr)) throw cli.error("docker image inspect", built);
    const fact = `${host} has no image ${image}, and ${PRODUCT} never pulls one.`;
    return { state: "refused", refusal: new KeptHomeRefusal("no_image", `${fact} Build it on that host first.`, fact) };
  }

  const dockerVolumes = await dockerDataVolumesForBox(cli, host, installId, boxId, signal);
  if (dockerVolumes.length > 1) {
    const names = dockerVolumes.map((each) => each.name).join(", ");
    const fact = `Box ${boxId} has more than one Docker data volume on ${host}: ${names}.`;
    return { state: "refused", refusal: new KeptHomeRefusal("volume_not_remounted", `${fact} Remove the extra volume before adding the machine.`, fact) };
  }
  const existingDocker = dockerVolumes[0] ?? null;
  if (existingDocker && existingDocker.name !== boxVolumeName(existingDocker.volumeOf)) {
    const fact = `Box ${boxId} has Docker data volume ${existingDocker.name} on ${host}, which a new container would not mount.`;
    return { state: "refused", refusal: new KeptHomeRefusal("volume_not_remounted", fact, fact) };
  }

  if (existingDocker) {
    const mountedDocker = await otherContainersMounting(cli, existingDocker.name, installId, boxId, ownAttempt, undefined, signal);
    if (mountedDocker.length) return { state: "refused", refusal: mountedRefusal(existingDocker.name, host, mountedDocker, "Docker data") };
    if (await hasCopyFence(existingDocker.name)) {
      const fact = `Docker data volume ${existingDocker.name} on ${host} still has an unfinished snapshot restore copy.`;
      return { state: "refused", refusal: new KeptHomeRefusal("home_in_use", fact, fact) };
    }
    if (existingDocker.volumeOf !== defaultName) {
      if (isRebuilding(existingDocker.volumeOf)) {
        const fact = `Container ${existingDocker.volumeOf} on ${host} is being rebuilt.`;
        return { state: "refused", refusal: new KeptHomeRefusal("home_in_use", fact, fact) };
      }
      const existingRestored = await cli.inspect([existingDocker.volumeOf, parkedName(existingDocker.volumeOf)], signal);
      const blockingRestored = existingRestored.find((container) => !isOwnAttemptContainer(container, installId, boxId, ownAttempt));
      if (blockingRestored) return { state: "refused", refusal: existingContainerRefusal(blockingRestored.name, host) };
    }
  }

  const { privileged, gpuDesktopLacksDocker, rootless } = await privilegedFor(image, signal);
  if (existingDocker && !privileged) {
    const why = gpuDesktopLacksDocker
      ? `the image ${image} cannot give a GPU desktop Docker, so a new container would not mount it`
      : rootless
        ? "rootless Docker runs without Docker in boxes, so a new container would not mount it"
        : "Docker in boxes is off now, so a new container would not mount it";
    const fact = `Box ${boxId} keeps its Docker data in the volume ${existingDocker.name} on ${host}, and ${why}.`;
    return { state: "refused", refusal: new KeptHomeRefusal("volume_not_remounted", `${fact} ${PRODUCT} left both volumes untouched.`, fact) };
  }

  const probeRefusal = await probeHomeVolume(cli, host, installId, volume, image, signal);
  if (probeRefusal) return { state: "refused", refusal: probeRefusal };

  return {
    state: "ready",
    plan: {
      homeVolume: volume,
      containerName: existingDocker?.volumeOf ?? defaultName,
      existingDockerVolume: existingDocker?.name ?? null,
      privileged,
      image,
    },
  };
}

export function keptHomeProbeOf(result: KeptHomePlanResult): KeptHomeProbe {
  if (result.state === "ready") return { state: "ready", name: result.plan.homeVolume };
  return result;
}

export async function requireVolumesUnmounted(
  cli: DockerCli,
  host: string,
  installId: string,
  boxId: string,
  homeVolume: string,
  existingDockerVolume: string | null,
  ownAttempt: string | undefined,
  excludeName?: string,
  signal?: AbortSignal,
): Promise<void> {
  const homeMounted = await otherContainersMounting(cli, homeVolume, installId, boxId, ownAttempt, excludeName, signal);
  if (homeMounted.length) throw mountedRefusal(homeVolume, host, homeMounted, "home");
  if (existingDockerVolume) {
    const dockerMounted = await otherContainersMounting(cli, existingDockerVolume, installId, boxId, ownAttempt, excludeName, signal);
    if (dockerMounted.length) throw mountedRefusal(existingDockerVolume, host, dockerMounted, "Docker data");
  }
}
