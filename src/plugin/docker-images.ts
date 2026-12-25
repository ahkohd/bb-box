// Building bb-box's images on a BB machine that hosts Docker boxes (042).
// Turning a machine on builds any image its Docker backend runs that the
// machine lacks, or has from another layout: bb-box's setup/docker/build.sh
// runs on BB's server with DOCKER_HOST at the machine's relay socket, as
// `docker build` sends its files through Docker's API. Images are built, not
// copied, as everywhere. One build at a time per machine; the settings row
// shows it until it ends. build.sh does not start with less disk free than
// the build needs, about 36 GB for all three images, and says how much is free.
//
// When BB has a public URL, the images have BB's host app from it, so a box
// enrols without downloading it, and an image with another build of the app
// is built again: only its last layer, with the app, changes (#95).

import { spawn } from "node:child_process";
import { timedSpawn } from "../transports/spawns.ts";
import { noteDockerImageBuild } from "../backends/docker/building.ts";
import { LABELS, type DockerResult } from "../backends/docker/cli.ts";
import { IMAGE_VERSION } from "../backends/docker/config.ts";
import { builtByBbBox, imageFacts, NO_SUCH_IMAGE } from "../backends/docker/own-image.ts";
import { IMAGE_CONTRACT, recordFromJson } from "../backends/images.ts";
import { PRODUCT } from "../brand.ts";

function imageRefs(images: readonly string[], targets: readonly string[]): string[] {
  return images.filter((image) => {
    const target = BUILT_IMAGES[image] ?? BUILT_IMAGES[image.replace(/:(\d+)-arm64$/, ":$1")];
    return !!target && targets.includes(target);
  });
}

/** What build.sh builds: its target, by the image it tags. */
export const BUILT_IMAGES: Readonly<Record<string, "linux" | "desktop" | "desktop-wayland">> = {
  [`bbbox/linux:${IMAGE_VERSION}`]: "linux",
  [`bbbox/linux-desktop:${IMAGE_VERSION}`]: "desktop",
  [`bbbox/linux-desktop-wayland:${IMAGE_VERSION}`]: "desktop-wayland",
};

/** The disk a machine needs free to build all three images, in GB, as build.sh checks before it starts. */
export const BUILD_FREE_GB = 36;

export function imageStep(line: string, targets: readonly string[], current: Pick<ImageBuild, "step" | "image">): Pick<ImageBuild, "step" | "image"> {
  const header = /\[([^\]\s]+) (\d+)\/(\d+)\]/.exec(line);
  const index = header ? targets.indexOf(header[1]!) : -1;
  if (!header || index < 0) return {};
  const image = { at: index + 1, of: targets.length };
  const step = { at: Number(header[2]), of: Number(header[3]) };
  if (current.image && (image.at < current.image.at || (image.at === current.image.at && current.step && step.at < current.step.at))) return {};
  return { image, step };
}

export interface ImageBuild {
  readonly state: "checking" | "building" | "built" | "failed";
  /** The targets being built, or built. */
  readonly targets: readonly string[];
  /** The build's last line of output while it runs, or why it failed. */
  readonly detail: string | null;
  readonly step?: { readonly at: number; readonly of: number };
  readonly image?: { readonly at: number; readonly of: number };
  readonly startedAt: number;
  readonly endedAt: number | null;
}

export interface DockerImagesDeps {
  /** bb-box's setup/docker/build.sh, or null when this install has none. */
  readonly script: string | null;
  /** The images the machine's Docker backend runs. */
  images(hostId: string): readonly string[];
  /** The docker CLI's host for the machine, ready for use. */
  host(hostId: string): Promise<string>;
  /**
   * Whether the machine lacks `image`, or has it from another layout, or,
   * with `app` not null, with another build of BB's app than `app`.
   */
  stale(dockerHost: string, image: string, app: string | null): Promise<boolean>;
  /** BB's URL that boxes enrol from, for the images to have BB's app, or null for none. */
  appUrl?(): string | null;
  /** The digest of BB's app on the server at `url`, or null when it gives none. */
  appDigest?(url: string): Promise<string | null>;
  /** Says a machine's build changed, for the settings page. */
  changed(hostId: string): void;
  logError(operation: string, error: unknown): void;
  log?(message: string): void;
  /** Where each machine's last build times are kept, so an estimate outlives a restart. None keeps them in memory. */
  readonly storage?: { get<T>(key: string): Promise<T | null | undefined>; set(key: string, value: unknown): Promise<void> };
  /** Runs build.sh with `args`; spawn by default. Resolves with its exit code. */
  run?(script: string, args: readonly string[], env: NodeJS.ProcessEnv, onLine: (line: string) => void): Promise<number | null>;
  now?(): number;
}

/**
 * Whether an image with `labels` needs building again: it has no record
 * (049) or an older contract, or, with `app` not null, another build of BB's
 * app.
 */
export function outdated(labels: Readonly<Record<string, unknown>>, app: string | null): boolean {
  const record = recordFromJson(labels[LABELS.imageRecord]);
  return !record || record.contract < IMAGE_CONTRACT || (app !== null && record.bbApp !== app);
}

export function needsBuild(image: string, inspected: Pick<DockerResult, "exitCode" | "stdout" | "stdoutTruncated" | "stderr">, app: string | null): boolean {
  if (inspected.exitCode !== 0 && NO_SUCH_IMAGE.test(inspected.stderr)) return true;
  const { labels, contents, readable } = imageFacts(inspected.stdout.trim());
  if (inspected.exitCode !== 0 || !readable || inspected.stdoutTruncated) {
    throw new Error(`${PRODUCT} could not read the image ${image}, so it did not build over it: ${inspected.stderr.trim() || "docker image inspect gave no labels"}`);
  }
  return builtByBbBox(image, labels, contents) && outdated(labels, app);
}

/** The digest of BB's app on the server at `url`, from the header build.sh reads, or null when it gives none. */
export async function bbAppDigest(url: string, signal?: AbortSignal): Promise<string | null> {
  const timeout = AbortSignal.timeout(30_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(`${url.replace(/\/+$/, "")}/install/bb-app.tgz`, { method: "HEAD", signal: combined });
  const digest = response.ok ? response.headers.get("x-bb-artifact-sha256") : null;
  return digest && /^[a-f0-9]{64}$/.test(digest) ? digest : null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function run(script: string, args: readonly string[], env: NodeJS.ProcessEnv, onLine: (line: string) => void): Promise<number | null> {
  return new Promise((resolve) => {
    const child = timedSpawn(() => spawn("bash", [script, ...args], { env, stdio: ["ignore", "pipe", "pipe"] }), "Docker image script");
    let rest = "";
    const read = (chunk: Buffer) => {
      const lines = (rest + chunk.toString("utf8")).split(/\r?\n|\r/);
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onLine(line);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", (error) => {
      onLine(`${PRODUCT} could not run build.sh: ${error.message}`);
      resolve(null);
    });
    child.on("close", (code) => {
      if (rest.trim()) onLine(rest);
      resolve(code);
    });
  });
}

const TOOK_KEY = "image-build-took/";

export class DockerImages {
  readonly #deps: DockerImagesDeps;
  readonly #builds = new Map<string, ImageBuild>();
  readonly #running = new Map<string, Promise<ImageBuild>>();
  /** Each machine's last build time of each target built alone, in ms, as read from storage or since. */
  readonly #took = new Map<string, Readonly<Record<string, number>>>();

  constructor(deps: DockerImagesDeps) {
    this.#deps = deps;
  }

  /** The machine's last build, or the one running. */
  state(hostId: string): ImageBuild | null {
    return this.#builds.get(hostId) ?? null;
  }

  /**
   * How long each target last took to build alone on the machine, in ms: the estimate for its next build there, as
   * build times vary with the host (4 to 11 min for the Linux image in the newcomer checks). A build of several
   * targets at once is not counted.
   */
  async took(hostId: string): Promise<Readonly<Record<string, number>>> {
    const known = this.#took.get(hostId);
    if (known) return known;
    const stored = (await this.#deps.storage?.get<Record<string, number>>(`${TOOK_KEY}${hostId}`).catch(() => null)) ?? {};
    this.#took.set(hostId, stored);
    return stored;
  }

  async #record(hostId: string, target: string, ms: number): Promise<void> {
    const next = { ...(await this.took(hostId)), [target]: ms };
    this.#took.set(hostId, next);
    await this.#deps.storage?.set(`${TOOK_KEY}${hostId}`, next).catch((error) => this.#deps.logError("image build times", error));
  }

  /** Builds what the machine lacks, unless a build is running there already. Resolves when it ends. */
  ensure(hostId: string): Promise<ImageBuild> {
    const running = this.#running.get(hostId);
    if (running) return running;
    const build = this.#build(hostId).finally(() => this.#running.delete(hostId));
    this.#running.set(hostId, build);
    return build;
  }

  async #build(hostId: string): Promise<ImageBuild> {
    const now = () => this.#deps.now?.() ?? Date.now();
    const startedAt = now();
    let current: ImageBuild = { state: "checking", targets: [], detail: null, startedAt, endedAt: null };
    const set = (next: Partial<ImageBuild>) => {
      current = { ...current, ...next };
      this.#builds.set(hostId, current);
      this.#deps.changed(hostId);
      return current;
    };
    set({});
    try {
      const images = this.#deps.images(hostId);
      const unknown = images.filter((image) => !BUILT_IMAGES[image]);
      const url = this.#deps.appUrl?.() ?? null;
      const app = url ? await this.#appDigest(url) : null;
      const known = images.filter((image) => BUILT_IMAGES[image]);
      const host = known.length ? await this.#deps.host(hostId) : null;
      const stale: string[] = [];
      if (host) for (const image of known) if (await this.#deps.stale(host, image, app)) stale.push(image);
      const targets = [...new Set(stale.map((image) => BUILT_IMAGES[image]!))];
      if (!host || !targets.length) {
        return set({ state: "built", detail: unknown.length ? `${PRODUCT} does not build ${unknown.join(", ")}; load it on the machine.` : null, endedAt: now() });
      }
      noteDockerImageBuild(hostId, imageRefs(this.#deps.images(hostId), targets), true);
      if (!this.#deps.script) {
        return set({ state: "failed", targets, detail: `This install of ${PRODUCT} has no setup/docker/build.sh to build the images with.`, endedAt: now() });
      }
      set({ state: "building", targets, detail: `Building ${targets.join(" and ")}` });
      this.#deps.log?.(`Building ${targets.join(" and ")} on BB machine ${hostId}.`);
      const tail: string[] = [];
      const args = url && app ? ["--bb-url", url, ...targets] : targets;
      const code = await (this.#deps.run ?? run)(this.#deps.script, args, { ...process.env, DOCKER_HOST: host }, (line) => {
        const clean = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
        if (!clean) return;
        tail.push(clean);
        if (tail.length > 5) tail.shift();
        set({ detail: clean.slice(0, 300), ...imageStep(clean, targets, current) });
      });
      if (code === 0) {
        this.#deps.log?.(`Built ${targets.join(" and ")} on BB machine ${hostId} in ${Math.round((now() - startedAt) / 1000)} s.`);
        if (targets.length === 1) await this.#record(hostId, targets[0]!, now() - startedAt);
        return set({ state: "built", detail: null, endedAt: now() });
      }
      const why = tail.join(" ").slice(-500);
      const full = /no space left on device/i.test(why) ? ` The machine ran out of disk: building all three images needs about ${BUILD_FREE_GB} GB free.` : "";
      return set({ state: "failed", detail: `build.sh exited with ${code ?? "no code"}: ${why}${full}`, endedAt: now() });
    } catch (error) {
      this.#deps.logError("docker images", error);
      return set({ state: "failed", detail: message(error), endedAt: now() });
    } finally {
      noteDockerImageBuild(hostId, this.#deps.images(hostId), false);
    }
  }

  /** BB's app's digest, or null when the server does not say: the images are then built without it. */
  async #appDigest(url: string): Promise<string | null> {
    try {
      return (await this.#deps.appDigest?.(url)) ?? null;
    } catch (error) {
      this.#deps.logError("BB's app digest", error);
      return null;
    }
  }
}
