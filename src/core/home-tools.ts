import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDir } from "../backends/setup-dir.ts";
import type { Arch, GuestOs } from "../transports/types.ts";
import { PRODUCT } from "../brand.ts";

export const HOME_TOOLS = ["claude-code", "codex", "pi"] as const;

export type HomeTool = (typeof HOME_TOOLS)[number];

export type MovingOs = Extract<GuestOs, "linux" | "windows">;

export const TOOL_NAMES: Readonly<Record<HomeTool, string>> = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi" };

export type HomeCopy = "kept" | "installed" | "would-install" | "moved" | "would-move" | "busy" | "failed";

export type OldPartState = "removed" | "would-remove" | "in-use" | "left";

export interface Runner {
  readonly pid: number;
  readonly program: string;
}

export interface OldPart {
  readonly path: string;
  readonly state: OldPartState;
  readonly by: Runner | null;
  readonly shared: boolean;
}

export type NpmSettingKind = "prefix" | "path";

export interface NpmSetting {
  readonly kind: NpmSettingKind;
  readonly path: string;
  readonly changed: boolean;
}

export type LinkKind = "command" | "open-sessions";

export interface AddedLink {
  readonly kind: LinkKind;
  readonly path: string;
  readonly target: string;
  readonly added: boolean;
}

export interface ToolMove {
  readonly tool: HomeTool;
  readonly home: HomeCopy;
  readonly version: string | null;
  readonly where: string | null;
  readonly why: string | null;
  readonly by: Runner | null;
  readonly shadows: readonly OldPart[];
  readonly old: readonly OldPart[];
  readonly settings: readonly NpmSetting[];
  readonly links: readonly AddedLink[];
}

export interface OldTools {
  readonly tools: readonly HomeTool[];
  readonly sharedNpm?: boolean;
  readonly at: number;
}

export interface OldToolsReading {
  readonly tools: readonly HomeTool[];
  readonly sharedNpm: boolean;
}

export const MOVE_TIMEOUT_MS = 20 * 60_000;
export const OLD_TOOLS_READ_MS = 15_000;
export const OLD_TOOLS_UNREAD_WAIT_MS = 30 * 60_000;
export const OLD_TOOLS_READS_AT_ONCE = 4;

const MOVE_DONE = "moved tools read";
const READ_DONE = "tools read";
const LINUX_RUNS = ".cache/bb-box/move-tools";
const WINDOWS_RUNS = "C:\\bb-box\\move-tools";
const LINUX_PREFIX = "/opt/bb-box-tools";
const LINUX_BINDIR = "/usr/local/bin";
const SHARED_NPM_PACKAGES = ["@earendil-works/pi-coding-agent"];
const SHARED_NPM = "shared npm";
const WINDOWS_MACHINE_COPIES = "C:\\Program Files\\bb-box-tools";
const WINDOWS_FOLDER_OF: Readonly<Record<HomeTool, string>> = { "claude-code": "claude", codex: "codex", pi: "pi" };

export function movesToolsOn(os: GuestOs): os is MovingOs {
  return os === "linux" || os === "windows";
}

function isHomeTool(name: string): name is HomeTool {
  return (HOME_TOOLS as readonly string[]).includes(name);
}

export function newMoveRun(): string {
  return randomBytes(6).toString("hex");
}

function runDir(os: MovingOs, run: string): string {
  return os === "linux" ? `${LINUX_RUNS}/${run}` : `${WINDOWS_RUNS}\\${run}`;
}

export function moveFiles(os: MovingOs, arch: Arch, run: string, root: string = setupDir()): readonly (readonly [string, string])[] {
  const dir = runDir(os, run);
  if (os === "linux") {
    const guest = join(root, "proxmox-lxc", "template", "guest");
    return [
      [`${dir}/move-home-tools.sh`, readFileSync(join(guest, "move-home-tools.sh"), "utf8")],
      [`${dir}/install-home-tools.sh`, readFileSync(join(guest, "install-home-tools.sh"), "utf8")],
      [`${dir}/npm-global-path.sh`, readFileSync(join(guest, "npm-global-path.sh"), "utf8")],
      [`${dir}/pins.json`, readFileSync(join(root, "proxmox-lxc", "template", "pins.json"), "utf8")],
    ];
  }
  const pins = JSON.parse(readFileSync(join(root, "windows", "pins.json"), "utf8")) as { tools: { name: string; arch: string }[] };
  const tools = pins.tools.filter((pin) => pin.arch === arch && isHomeTool(pin.name));
  return [
    [`${dir}\\move-home-tools.ps1`, readFileSync(join(root, "windows", "move-home-tools.ps1"), "utf8")],
    [`${dir}\\home-tools.ps1`, readFileSync(join(root, "windows", "home-tools.ps1"), "utf8")],
    [`${dir}\\pins.json`, `${JSON.stringify({ tools }, null, 2)}\n`],
  ];
}

export function moveCommand(os: MovingOs, check: boolean, run: string): string {
  const mode = check ? "check" : "move";
  const dir = runDir(os, run);
  if (os === "linux") {
    const script = `bash "$d/move-home-tools.sh" ${mode} "$d/pins.json" "$u"`;
    return `d="$HOME/${dir}"; u=$(id -un); if [ "$(id -u)" = 0 ]; then ${script}; else sudo -n ${script}; fi; c=$?; rm -rf "$d"; exit $c`;
  }
  return `try { & '${dir}\\move-home-tools.ps1' -Mode ${mode} -Pins '${dir}\\pins.json' } finally { Remove-Item -LiteralPath '${dir}' -Recurse -Force -ErrorAction SilentlyContinue }`;
}

function runnerOf(pid: string | undefined, program: string | undefined): Runner | null {
  const id = Number(pid);
  return Number.isInteger(id) && id > 0 ? { pid: id, program: program?.trim() || "?" } : null;
}

const HOME_COPIES = new Set<string>(["kept", "installed", "would-install", "moved", "would-move", "busy", "failed"]);
const PART_STATES = new Set<string>(["removed", "would-remove", "in-use", "left"]);
const SETTING_STATES = new Set<string>(["changed", "would-change"]);
const SETTING_KINDS = new Set<string>(["prefix", "path"]);
const LINK_STATES = new Set<string>(["added", "would-add"]);
const LINK_KIND_OF: Readonly<Record<string, LinkKind>> = { link: "command", bridge: "open-sessions" };
const DONE_COPIES = new Set<HomeCopy>(["kept", "installed", "moved"]);

export function parseMove(output: string): ToolMove[] | null {
  const lines = output.split(/\r?\n/);
  if (!lines.some((line) => line.trim() === MOVE_DONE)) return null;
  const moves = new Map<HomeTool, { -readonly [K in keyof ToolMove]: ToolMove[K] }>();
  for (const line of lines) {
    const [type, name, state, ...rest] = line.split("\t");
    if (!name || !isHomeTool(name) || !state) continue;
    if (type === "tool" && HOME_COPIES.has(state)) {
      const [version, where, pid, program] = rest;
      const failed = state === "failed";
      moves.set(name, {
        tool: name,
        home: state as HomeCopy,
        version: version || null,
        where: failed ? null : where || null,
        why: failed ? where || "it gave no reason" : null,
        by: state === "busy" ? runnerOf(pid, program) : null,
        shadows: [],
        old: [],
        settings: [],
        links: [],
      });
      continue;
    }
    const move = moves.get(name);
    if (!move) continue;
    if (type === "setting") {
      const [kind, path] = rest;
      if (SETTING_STATES.has(state) && kind && SETTING_KINDS.has(kind) && path) move.settings = [...move.settings, { kind: kind as NpmSettingKind, path, changed: state === "changed" }];
      continue;
    }
    const linkKind = LINK_KIND_OF[type];
    if (linkKind) {
      const [path, target] = rest;
      if (LINK_STATES.has(state) && path && target) move.links = [...move.links, { kind: linkKind, path, target, added: state === "added" }];
      continue;
    }
    if (!PART_STATES.has(state)) continue;
    const [path, pid, program] = rest;
    if (!path) continue;
    const shared = type.startsWith("shared-");
    const part: OldPart = { path, state: state as OldPartState, by: state === "in-use" ? runnerOf(pid, program) : null, shared };
    if (type === "shadow" || type === "shared-shadow") move.shadows = [...move.shadows, part];
    if (type === "old" || type === "shared-old") move.old = [...move.old, part];
  }
  return [...moves.values()];
}

function partsLeft(move: ToolMove, shared: boolean): boolean {
  return [...move.shadows, ...move.old].some((part) => part.shared === shared && part.state !== "removed");
}

export function toolsLeftOld(moves: readonly ToolMove[]): HomeTool[] {
  return moves.filter((move) => !DONE_COPIES.has(move.home) || partsLeft(move, false)).map((move) => move.tool);
}

function movesNpm(move: ToolMove): boolean {
  return move.settings.length > 0 || [...move.shadows, ...move.old].some((part) => part.shared);
}

export function npmLeftShared(moves: readonly ToolMove[]): boolean {
  return moves.some((move) => move.settings.some((setting) => !setting.changed) || partsLeft(move, true) || (movesNpm(move) && !DONE_COPIES.has(move.home)));
}

export function oldToolsRead(os: MovingOs): string {
  if (os === "linux") {
    const tools = HOME_TOOLS.join(" ");
    const packages = SHARED_NPM_PACKAGES.map((name) => `"$HOME/.local/lib/node_modules/${name}"`).join(" ");
    return (
      `r=\${BB_BOX_ROOT:-}; for n in ${tools}; do for d in "$r${LINUX_PREFIX}/$n"-[0-9]*; do [ -d "$d" ] && echo "old $n"; done; ` +
      `for l in "$r${LINUX_BINDIR}"/*; do [ -L "$l" ] || continue; case "$(readlink "$l")" in "$r${LINUX_PREFIX}/$n"-[0-9]*) echo "old $n" ;; esac; done; done; ` +
      `for d in ${packages}; do [ -e "$d" ] && echo '${SHARED_NPM}'; done; ` +
      `for f in "$r${LINUX_PREFIX}"/node-*/etc/npmrc; do grep -qxF "prefix=$HOME/.local" "$f" 2>/dev/null && echo '${SHARED_NPM}'; done; echo '${READ_DONE}'`
    );
  }
  const pairs = HOME_TOOLS.map((tool) => `@('${tool}', '${WINDOWS_FOLDER_OF[tool]}')`).join(", ");
  return (
    `$machine = @([Environment]::GetEnvironmentVariable('Path', 'Machine') -split ';'); ` +
    `foreach ($t in @(${pairs})) { $dir = '${WINDOWS_MACHINE_COPIES}\\' + $t[1]; ` +
    `if ((Test-Path -LiteralPath $dir) -or @($machine | Where-Object { $_ -and ($_.TrimEnd('\\') -eq $dir -or $_.StartsWith("$dir\\", 'OrdinalIgnoreCase')) }).Count) { "old $($t[0])" } }; '${READ_DONE}'`
  );
}

export function parseOldTools(output: string): OldToolsReading | null {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  if (!lines.includes(READ_DONE)) return null;
  return { tools: HOME_TOOLS.filter((tool) => lines.includes(`old ${tool}`)), sharedNpm: lines.includes(SHARED_NPM) };
}

function listWords(items: readonly string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function runnerWords(by: Runner | null): string {
  return by ? `${by.program} (${by.pid})` : "a program";
}

function shadowWords(os: MovingOs, path: string): string {
  return os === "linux" ? `the link ${path}` : `the machine PATH's entry ${path}`;
}

function toolLine(os: MovingOs, check: boolean, move: ToolMove): string {
  const name = TOOL_NAMES[move.tool];
  const version = move.version ? ` ${move.version}` : "";
  const home = {
    kept: `kept${version}, already in its updater's layout${move.where ? ` at ${move.where}` : ""}.`,
    installed: `installed${version} in the box user's home, in its updater's layout${move.where ? ` at ${move.where}` : ""}.`,
    "would-install": `would install${version} in the box user's home, in its updater's layout.`,
    moved: `moved${version} from ~/.local, as it was, to npm's own folder${move.where ? ` at ${move.where}` : ""}.`,
    "would-move": `would move${version} from ~/.local, as it is, to npm's own folder, ~/.npm-global.`,
    busy: `not installed: ${runnerWords(move.by)} runs from ${move.where ?? "its updater's folder"}, so ${PRODUCT} left it as it is.`,
    failed: `not installed${version}: ${(move.why ?? "").replace(/\.$/, "")}. Its old copy stays.`,
  }[move.home];
  const parts = [
    ...move.links.filter((link) => link.kind === "command").map((link) => linkWords(name, link, false)),
    ...move.settings.map((setting) => settingWords(setting)),
    ...move.shadows.map((part) => (part.state === "removed" ? `Removed ${shadowWords(os, part.path)}.` : `Would remove ${shadowWords(os, part.path)}.`)),
    ...move.links.filter((link) => link.kind === "open-sessions").map((link) => linkWords(name, link, move.shadows.some((part) => part.shared))),
    ...move.old.map((part) =>
      part.state === "removed"
        ? `Removed the old copy ${part.path}.`
        : part.state === "would-remove"
          ? `Would remove the old copy ${part.path}.`
          : part.state === "left"
            ? `Left the old copy ${part.path}, as ${PRODUCT} could not move it aside. A later run tries again.`
            : `${check ? "Would leave" : "Left"} the old copy ${part.path}, as ${runnerWords(part.by)} runs from it.`,
    ),
  ];
  return `  ${name}: ${[home, ...parts].join(" ")}`;
}

const SETTING_WORDS: Readonly<Record<NpmSettingKind, { readonly done: string; readonly would: string }>> = {
  prefix: { done: "Set npm's global prefix to ~/.npm-global in", would: "Would set npm's global prefix to ~/.npm-global in" },
  path: { done: "Put ~/.npm-global/bin on the box user's PATH in", would: "Would put ~/.npm-global/bin on the box user's PATH in" },
};

function settingWords(setting: NpmSetting): string {
  const words = SETTING_WORDS[setting.kind];
  return `${setting.changed ? words.done : words.would} ${setting.path}.`;
}

function linkWords(name: string, link: AddedLink, leftHomeBin: boolean): string {
  const linked = `${link.added ? "Linked" : "Would link"} ${link.path} to ${link.target}`;
  if (link.kind === "command") return `${linked}, as its command was missing.`;
  const remembered = leftHomeBin ? ` A shell that already ran ${name} remembers ~/.local/bin/${link.path.split("/").at(-1)}: run hash -r in it, or open a new one.` : "";
  return `${linked}. A shell or program started before the move finds ${name} there; one started after it finds ${name} in ~/.npm-global/bin first.${remembered}`;
}

export type MoveOwner = { readonly machine: true } | { readonly thread: string };

export function moveCommandFor(box: string, owner: MoveOwner): string {
  return `bb box tools move ${box} ${"machine" in owner ? "--machine" : `--thread ${owner.thread}`}`;
}

export function nextWords(box: string, owner: MoveOwner, check: boolean, moves: readonly ToolMove[]): string {
  const again = moveCommandFor(box, owner);
  if (moves.some((move) => move.home === "failed")) return `Next: fix what stopped it, then run ${again} again.`;
  const waiting = moves.some((move) => move.home === "busy" || move.old.some((part) => part.state === "in-use"));
  if (check) {
    const todo = toolsLeftOld(moves).length > 0 || npmLeftShared(moves);
    if (!todo) return "Nothing to do: Claude Code, Codex and Pi are in their updaters' layouts.";
    return `Next: run ${again} to do it.${waiting ? " What runs from an old copy keeps running, and that copy stays until a later run finds nothing running from it." : ""}`;
  }
  if (waiting) return `Next: run ${again} again once those programs have ended, to remove what is left. Until then they keep running from their old copies.`;
  if (moves.some((move) => move.old.some((part) => part.state === "left"))) return `Next: run ${again} again to remove what is left. BB's Update all already updates the tools.`;
  return "Next: BB's Update all, or each tool's own updater run as the box user (claude update, codex update, pi update --self), now updates them.";
}

export function moveWords(box: string, os: MovingOs, owner: MoveOwner, check: boolean, moves: readonly ToolMove[]): string {
  const head = `${box}:${check ? " changes nothing (--check)." : ""}`;
  return [head, ...moves.map((move) => toolLine(os, check, move)), nextWords(box, owner, check, moves)].join("\n");
}

const SCRIPT_SAYS = "move-home-tools: ";
const TIMED_OUT = 124;
const KILLED_BY_A_SIGNAL = 128;

export interface MoveEnd {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

function stoppedBeforeTheEnd(end: MoveEnd): boolean {
  return end.timedOut || end.exitCode === null || end.exitCode === TIMED_OUT || end.exitCode > KILLED_BY_A_SIGNAL;
}

export function moveFailedWords(box: string, owner: MoveOwner, output: string, end: MoveEnd): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.includes("\t"));
  const said = lines.find((line) => /sudo|password|not permitted|denied/i.test(line));
  if (said) return `${PRODUCT} could not move the tools in box ${box}: it lets ${PRODUCT} run nothing as root (${said.replace(/\.$/, "")}). Nothing changed.`;
  const scriptSaid = lines.filter((line) => line.startsWith(SCRIPT_SAYS)).at(-1)?.slice(SCRIPT_SAYS.length);
  if (!scriptSaid && stoppedBeforeTheEnd(end)) {
    return `The move of the tools in box ${box} was stopped before it finished. What it did stays done. Run ${moveCommandFor(box, owner)} again to finish it.`;
  }
  const last = (scriptSaid ?? lines.at(-1))?.replace(/\.$/, "");
  return `${PRODUCT} could not move the tools in box ${box}: ${last || `exit code ${end.exitCode}`}.`;
}

export function oldToolsWords(tools: readonly HomeTool[]): string {
  return listWords(tools.map((tool) => TOOL_NAMES[tool]));
}
