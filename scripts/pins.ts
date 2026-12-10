import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APT_SNAPSHOT, PIN_FILES, pinKey, type FollowedPin, type PinMove } from "../src/backends/pin-files.ts";
import { listWords } from "../src/core/device.ts";
import { compareVersions, daysSnapshot, follower, unreadReason, type Follower, type FollowOptions } from "../src/backends/versions.ts";

export interface PinsRun {
  readonly changed: readonly string[];
  readonly lines: readonly string[];
  readonly moved: readonly string[];
  readonly kept: readonly string[];
}

export const CHROME_ARCHITECTURES_DISAGREE = "Google's amd64 and arm64 indexes give different versions";

type Resolved = { readonly move: PinMove } | { readonly current: true } | { readonly kept: string };

async function resolvePin(follow: Follower, pin: FollowedPin): Promise<Resolved> {
  try {
    if (pin.name === "chrome") {
      const latest = await follow.chrome(pin.arch);
      if (compareVersions(latest.version, pin.version) <= 0) return { current: true };
      return { move: { version: latest.version, url: latest.url, sha256: latest.sha256, pin: { ...pin.entry, version: latest.version, url: latest.url, sha256: latest.sha256 } } };
    }
    const followed = await follow.tool(pin.entry);
    if ("kept" in followed) return followed.kept ? { kept: followed.kept } : { current: true };
    return { move: { version: followed.pin.version, url: followed.pin.url, sha256: followed.pin.sha256, pin: followed.pin } };
  } catch (error) {
    return { kept: unreadReason(error) };
  }
}

const distinct = (values: readonly string[]) => [...new Set(values)].sort(compareVersions);

async function chromeArchitecturesDisagree(follow: Follower, sites: readonly FollowedPin[]): Promise<boolean> {
  const arches = [...new Set(sites.map((pin) => pin.arch))];
  const latest = await Promise.all(arches.map((arch) => follow.chrome(arch).then((found) => found.version, () => null)));
  return new Set(latest.filter((version) => version !== null)).size > 1;
}

export async function refreshPins(setup: string, options: FollowOptions & { readonly now?: number } = {}): Promise<PinsRun> {
  const now = options.now ?? Date.now();
  const texts = new Map(await Promise.all(PIN_FILES.map(async (file) => [file.path, await readFile(join(setup, file.path), "utf8")] as const)));
  const pins = PIN_FILES.flatMap((file) => file.read(texts.get(file.path)!));
  const follow = follower(setup, options);
  const moves = new Map<string, PinMove>();
  const lines: string[] = [];
  const moved: string[] = [];
  const kept: string[] = [];

  const tools = [...new Set(pins.map((pin) => pin.name))];
  for (const name of tools) {
    const sites = pins.filter((pin) => pin.name === name);
    const before = distinct(sites.map((pin) => pin.version));
    const resolved = await Promise.all(sites.map((pin) => resolvePin(follow, pin)));
    const refused = name === "chrome" && (await chromeArchitecturesDisagree(follow, sites)) ? CHROME_ARCHITECTURES_DISAGREE : resolved.find((result): result is { kept: string } => "kept" in result)?.kept;
    if (refused) {
      const line = `${name} stays at ${listWords(before)} in ${sites.length} places: ${refused}.`;
      lines.push(line);
      kept.push(line);
      continue;
    }
    resolved.forEach((result, index) => {
      if ("move" in result) moves.set(pinKey(sites[index]!), result.move);
    });
    const after = distinct(resolved.map((result, index) => ("move" in result ? result.move.version : sites[index]!.version)));
    const anyMoved = resolved.some((result) => "move" in result);
    if (anyMoved) moved.push(name);
    lines.push(anyMoved ? `${name} ${listWords(before)} to ${listWords(after)} in ${sites.length} places.` : `${name} ${listWords(before)}: nothing newer.`);
  }

  const snapshotText = await readFile(join(setup, APT_SNAPSHOT), "utf8");
  const pinnedSnapshot = snapshotText.trim();
  const aptSnapshot = moved.length ? daysSnapshot(now, pinnedSnapshot) : pinnedSnapshot;
  lines.push(
    aptSnapshot !== pinnedSnapshot ? `apt snapshot ${pinnedSnapshot} to ${aptSnapshot}.` : moved.length ? `apt snapshot ${aptSnapshot}: as pinned.` : `apt snapshot ${aptSnapshot}: as pinned, as no tool moved.`,
  );

  const changes = { moves, aptSnapshot, resolvedAt: new Date(now).toISOString() };
  const written = new Map<string, string>([[APT_SNAPSHOT, `${aptSnapshot}\n`]]);
  for (const file of PIN_FILES) written.set(file.path, file.write(texts.get(file.path)!, changes));
  texts.set(APT_SNAPSHOT, snapshotText);
  const changed = [...written].filter(([path, text]) => texts.get(path) !== text).map(([path]) => path);
  for (const path of changed) await writeFile(join(setup, path), written.get(path)!);
  return { changed, lines, moved, kept };
}

const SETUP = fileURLToPath(new URL("../setup/", import.meta.url));

export interface PinsCommand {
  readonly setup?: string;
  readonly follow?: FollowOptions & { readonly now?: number };
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
}

export async function pinsCommand(command: PinsCommand = {}): Promise<number> {
  const { out = console.log, err = console.error } = command;
  const run = await refreshPins(command.setup ?? SETUP, command.follow);
  for (const line of run.lines) out(line);
  out(run.changed.length ? `Changed: ${run.changed.map((path) => `setup/${path}`).join(", ")}.` : "No pin changed.");
  if (!run.kept.length) return 0;
  err(`${run.kept.length} tool${run.kept.length === 1 ? "" : "s"} kept their pins, as upstream could not be read or did not verify. Run it again, or check upstream.`);
  return 1;
}

export function githubTokenFrom(env: Readonly<Record<string, string | undefined>>): FollowOptions {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  return token ? { githubToken: token } : {};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await pinsCommand({ follow: githubTokenFrom(process.env) });
}
