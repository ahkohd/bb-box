import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APT_SNAPSHOT, PIN_FILES, pinKey, type FollowedPin, type PinMove } from "../src/backends/pin-files.ts";
import { listWords } from "../src/core/device.ts";
import { compareVersions, daysSnapshot, follower, unreadReason, type Follower, type FollowOptions } from "../src/backends/versions.ts";

export interface PinsRun {
  readonly changed: readonly string[];
  readonly lines: readonly string[];
  readonly moved: readonly string[];
  readonly current: readonly string[];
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
  const current: string[] = [];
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
    (anyMoved ? moved : current).push(name);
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
  return { changed, lines, moved, current, kept };
}

export const PINS_BRANCH = "pins/weekly";

export interface Proposal {
  readonly title: string;
  readonly commit: string;
  readonly body: string;
}

const MENTION = /@/g;
const ISSUE_REFERENCE = /#/g;
const CARRIAGE_RETURN = /\r/g;
const NOT_PRINTABLE_ASCII = /[^\t\x20-\x7e]/gu;

function quotedLines(lines: readonly string[]): string[] {
  return lines
    .flatMap((line) => line.split("\n"))
    .map((line) => line.replace(CARRIAGE_RETURN, "").replace(NOT_PRINTABLE_ASCII, "?").replace(MENTION, "(at)").replace(ISSUE_REFERENCE, "(hash)"));
}

const keptName = (line: string) => line.split(" ")[0]!;

export function proposal(run: PinsRun): Proposal {
  const kept = run.kept.map(keptName);
  const title = run.moved.length ? `Move ${listWords(run.moved)} to upstream's latest releases` : "Refresh the pins: no tool moved";
  const said = [
    run.moved.length ? `Moved ${listWords(run.moved)} to upstream's latest stable release, with the SHA-256 upstream publishes for each asset.` : "Moved no tool.",
    ...(run.current.length ? [`Nothing newer for ${listWords(run.current)}.`] : []),
    ...(kept.length ? [`Kept ${listWords(kept)} at ${kept.length === 1 ? "its pin" : "their pins"}, as upstream could not be read or did not verify. The run fails until a later run moves ${kept.length === 1 ? "it" : "them"}.`] : []),
  ];
  const output = quotedLines(run.lines);
  const commit = [title, "", ...quotedLines(said), "", ...output.map((line) => `    ${line}`), ""].join("\n");
  const body = [
    `The weekly pin refresh. ${quotedLines(said).join(" ")}`,
    "",
    "What `npm run pins` said:",
    "",
    ...output.map((line) => `    ${line}`),
    "",
    "The job that made this pull request ran `npm run reference`, the typecheck and `npm test` on these changes, and they passed. A pull request made with GITHUB_TOKEN does not start the test workflow, so its checks do not run on this pull request. To run them here, close and reopen it.",
    "",
    "Merging changes the version that new Windows images and pool Macs install, and the oldest version a Linux image build takes. Once it is merged and BB Box is updated, Windows and Android images are rebuilt with the new pins that night or the next. Check the new versions and digests before you merge: `git diff` shows each one, and docs/guide/images.md says how to check a digest.",
    "",
    `The workflow rewrites the ${PINS_BRANCH} branch each week, so commits added to it by hand are lost. To change what this pull request does, push to another branch.`,
    "",
  ].join("\n");
  return { title, commit, body };
}

const SETUP = fileURLToPath(new URL("../setup/", import.meta.url));

export interface PinsCommand {
  readonly setup?: string;
  readonly args?: readonly string[];
  readonly follow?: FollowOptions & { readonly now?: number };
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
}

export async function pinsCommand(command: PinsCommand = {}): Promise<number> {
  const { out = console.log, err = console.error } = command;
  const args = command.args ?? [];
  const at = args.indexOf("--proposal");
  const proposalDir = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && !proposalDir) {
    err("--proposal needs a folder to write the pull request's title, commit message and body to.");
    return 2;
  }
  const run = await refreshPins(command.setup ?? SETUP, command.follow);
  for (const line of run.lines) out(line);
  out(run.changed.length ? `Changed: ${run.changed.map((path) => `setup/${path}`).join(", ")}.` : "No pin changed.");
  if (proposalDir) {
    const { title, commit, body } = proposal(run);
    await mkdir(proposalDir, { recursive: true });
    await Promise.all([writeFile(join(proposalDir, "title.txt"), `${title}\n`), writeFile(join(proposalDir, "commit.txt"), commit), writeFile(join(proposalDir, "body.md"), body)]);
  }
  if (!run.kept.length) return 0;
  err(`${run.kept.length} tool${run.kept.length === 1 ? "" : "s"} kept their pins, as upstream could not be read or did not verify. Run it again, or check upstream.`);
  return 1;
}

export function githubTokenFrom(env: Readonly<Record<string, string | undefined>>): FollowOptions {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  return token ? { githubToken: token } : {};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await pinsCommand({ args: process.argv.slice(2), follow: githubTokenFrom(process.env) });
}
