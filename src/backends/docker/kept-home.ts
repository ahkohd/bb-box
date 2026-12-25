import { randomBytes } from "node:crypto";
import { PRODUCT } from "../../brand.ts";
import { KeptHomeRefusal, type KeptHomeProbe } from "../types.ts";
import { HOME_LABEL, VOLUME_OF, boxVolumeName, containerName, homeVolumeName } from "./box-container.ts";
import { LABELS, type ContainerInfo, type DockerCli } from "./cli.ts";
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
  readonly homeBoxId: string;
  readonly existingDockerVolume: string | null;
  readonly existingDockerVolumeOf: string | null;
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
  readonly homeRef: string;
  readonly kind: string;
  readonly image: string | null;
  readonly privilegedFor: (image: string, signal?: AbortSignal) => Promise<{ readonly privileged: boolean; readonly gpuDesktopLacksDocker: boolean; readonly rootless: boolean }>;
  readonly hasCopyFence: (volume: string) => Promise<boolean>;
  readonly excludeBoxId?: string;
  readonly signal?: AbortSignal;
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

async function otherContainersMounting(
  cli: DockerCli,
  volume: string,
  installId: string,
  exclude: { readonly id?: string; readonly boxId?: string },
  signal?: AbortSignal,
): Promise<MountedContainer[]> {
  const listed = await containersMountingVolume(cli, volume, signal);
  const candidates = listed.filter((entry) => !exclude.id || (entry.id !== exclude.id && !exclude.id.startsWith(entry.id) && !entry.id.startsWith(exclude.id)));
  if (!candidates.length) return [];
  const inspected = await cli.inspect(candidates.map((entry) => entry.id || entry.name), signal).catch(() => []);
  const byId = new Map(inspected.map((container) => [container.id, container]));
  const byName = new Map(inspected.map((container) => [container.name, container]));
  return candidates.filter((entry) => {
    const info =
      byId.get(entry.id) ??
      byName.get(entry.name) ??
      inspected.find((container) => container.id.startsWith(entry.id));
    if (isHomeProbeContainer(info, installId)) return false;
    if (exclude.boxId && info?.labels[LABELS.backend] === "docker" && info.labels[LABELS.install] === installId && info.labels[LABELS.box] === exclude.boxId) {
      return false;
    }
    return true;
  });
}

function mountedRefusal(volume: string, host: string, containers: readonly MountedContainer[], kind: "home" | "Docker data"): KeptHomeRefusal {
  const names = containers.map((entry) => entry.name || entry.id).join(", ");
  const what = kind === "home" ? `Home volume ${volume}` : `Docker data volume ${volume}`;
  const fact = `${what} on ${host} is mounted by ${containers.length === 1 ? `container ${names}` : `containers ${names}`}.`;
  return new KeptHomeRefusal("home_in_use", `${fact} Remove or stop using that container before attaching this home.`, fact);
}

async function dockerDataVolumesForBox(
  cli: DockerCli,
  host: string,
  installId: string,
  homeRef: string,
  signal?: AbortSignal,
): Promise<readonly { readonly name: string; readonly volumeOf: string }[]> {
  const listed = await cli.ok(
    ["volume", "ls", "--filter", `label=${LABELS.install}=${installId}`, "--filter", `label=${VOLUME_OF}`, "--format", "{{.Name}}"],
    { timeoutMs: 30_000, signal },
  );
  const base = containerName(homeRef);
  const found: { readonly name: string; readonly volumeOf: string }[] = [];
  for (const name of listed.split("\n").map((line) => line.trim()).filter(Boolean)) {
    const labels = await volumeLabelsOf(cli, host, name, signal);
    const volumeOf = labels?.[VOLUME_OF];
    if (!volumeOf || labels?.[LABELS.install] !== installId) continue;
    if (isBoxContainerName(base, volumeOf)) found.push({ name, volumeOf });
  }
  return found;
}

async function probeHomeVolume(
  cli: DockerCli,
  host: string,
  installId: string,
  volume: string,
  image: string,
  signal?: AbortSignal,
): Promise<KeptHomeRefusal | null> {
  const probe = `bbbox-home-probe-${randomBytes(6).toString("hex")}`;
  const args = [
    "container", "run", "--rm", "--pull", "never", "--network", "none",
    "--name", probe,
    "--label", `${LABELS.backend}=docker`,
    "--label", `${LABELS.install}=${installId}`,
    "--label", `${LABELS.homeProbe}=${installId}`,
    "--user", "0",
    "--mount", `type=volume,source=${volume},target=/from,readonly,volume-nocopy`,
    "--entrypoint", "/bin/sh",
    image, "-c", HOME_INSPECT_SCRIPT,
  ];
  const result = await cli.run(args, { timeoutMs: HOME_PROBE_TIMEOUT_MS, signal });
  if (result.timedOut) {
    await cli.run(["container", "rm", "--force", probe], { timeoutMs: 30_000 }).catch(() => undefined);
    throw new Error(`Inspecting home volume ${volume} on ${host} timed out.`);
  }
  if (result.exitCode !== 0) {
    if (/No such image|not found|No such object/i.test(result.stderr)) {
      const fact = `${host} has no image ${image}, and ${PRODUCT} never pulls one.`;
      return new KeptHomeRefusal("no_image", `${fact} Build it on that host first.`, fact);
    }
    throw cli.error("inspecting home volume", result);
  }
  const line = result.stdout.trim().split("\n").at(-1)?.trim() ?? "";
  if (line === "NO_BOX_USER") {
    const fact = `Image ${image} on ${host} has no box user.`;
    return new KeptHomeRefusal("home_owner_mismatch", fact, fact);
  }
  const match = /^(OK|EMPTY)\s+(\d+)\s+(\d+)$/.exec(line);
  if (!match) {
    throw new Error(`Could not inspect home volume ${volume} on ${host}: unexpected probe output "${line}".`);
  }
  const [, status, ownerUid, expectedUid] = match;
  if (status === "EMPTY") {
    const fact = `Home volume ${volume} on ${host} is empty, so ${PRODUCT} will not attach or seed it.`;
    return new KeptHomeRefusal("home_empty", fact, fact);
  }
  if (ownerUid !== expectedUid) {
    const fact = `Home volume ${volume} on ${host} is owned by UID ${ownerUid}, while ${image}'s box user is UID ${expectedUid}.`;
    return new KeptHomeRefusal("home_owner_mismatch", `${fact} ${PRODUCT} never changes owners on a kept home volume.`, fact);
  }
  return null;
}

export async function inspectKeptHome(options: InspectKeptHomeOptions): Promise<KeptHomePlanResult> {
  const { cli, host, installId, homeRef, kind, image, privilegedFor, hasCopyFence, excludeBoxId, signal } = options;
  const volume = homeVolumeName(homeRef);
  const labels = await volumeLabelsOf(cli, host, volume, signal);
  if (labels === null) return { state: "absent", name: volume };

  if (labels[LABELS.install] !== installId || labels[LABELS.box] !== homeRef || labels[HOME_LABEL] !== "true") {
    const fact = `Volume ${volume} on ${host} does not carry this install's home labels for box ${homeRef}.`;
    return { state: "refused", refusal: new KeptHomeRefusal("home_not_owned", `${fact} ${PRODUCT} left it alone.`, fact) };
  }

  const mountedHome = await otherContainersMounting(cli, volume, installId, { boxId: excludeBoxId }, signal);
  if (mountedHome.length) return { state: "refused", refusal: mountedRefusal(volume, host, mountedHome, "home") };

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

  const dockerVolumes = await dockerDataVolumesForBox(cli, host, installId, homeRef, signal);
  if (dockerVolumes.length > 1) {
    const names = dockerVolumes.map((each) => each.name).join(", ");
    const fact = `Box ${homeRef} has more than one Docker data volume on ${host}: ${names}.`;
    return { state: "refused", refusal: new KeptHomeRefusal("volume_not_remounted", `${fact} Remove the extra volume before adding the machine.`, fact) };
  }
  const existingDocker = dockerVolumes[0] ?? null;
  if (existingDocker && existingDocker.name !== boxVolumeName(existingDocker.volumeOf)) {
    const fact = `Box ${homeRef} has Docker data volume ${existingDocker.name} on ${host}, which a new container would not mount.`;
    return { state: "refused", refusal: new KeptHomeRefusal("volume_not_remounted", fact, fact) };
  }

  if (existingDocker) {
    const mountedDocker = await otherContainersMounting(cli, existingDocker.name, installId, { boxId: excludeBoxId }, signal);
    if (mountedDocker.length) return { state: "refused", refusal: mountedRefusal(existingDocker.name, host, mountedDocker, "Docker data") };
    if (await hasCopyFence(existingDocker.name)) {
      const fact = `Docker data volume ${existingDocker.name} on ${host} still has an unfinished snapshot restore copy.`;
      return { state: "refused", refusal: new KeptHomeRefusal("home_in_use", fact, fact) };
    }
  }

  const { privileged, gpuDesktopLacksDocker, rootless } = await privilegedFor(image, signal);
  if (existingDocker && !privileged) {
    const why = gpuDesktopLacksDocker
      ? `the image ${image} cannot give a GPU desktop Docker, so a new container would not mount it`
      : rootless
        ? "rootless Docker runs without Docker in boxes, so a new container would not mount it"
        : "Docker in boxes is off now, so a new container would not mount it";
    const fact = `Box ${homeRef} keeps its Docker data in the volume ${existingDocker.name} on ${host}, and ${why}.`;
    return { state: "refused", refusal: new KeptHomeRefusal("volume_not_remounted", `${fact} ${PRODUCT} left both volumes untouched.`, fact) };
  }

  const probeRefusal = await probeHomeVolume(cli, host, installId, volume, image, signal);
  if (probeRefusal) return { state: "refused", refusal: probeRefusal };

  return {
    state: "ready",
    plan: {
      homeVolume: volume,
      homeBoxId: homeRef,
      existingDockerVolume: existingDocker?.name ?? null,
      existingDockerVolumeOf: existingDocker?.volumeOf ?? null,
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
  homeVolume: string,
  existingDockerVolume: string | null,
  excludeId: string,
  signal?: AbortSignal,
): Promise<void> {
  const homeMounted = await otherContainersMounting(cli, homeVolume, installId, { id: excludeId }, signal);
  if (homeMounted.length) throw mountedRefusal(homeVolume, host, homeMounted, "home");
  if (existingDockerVolume) {
    const dockerMounted = await otherContainersMounting(cli, existingDockerVolume, installId, { id: excludeId }, signal);
    if (dockerMounted.length) throw mountedRefusal(existingDockerVolume, host, dockerMounted, "Docker data");
  }
}
