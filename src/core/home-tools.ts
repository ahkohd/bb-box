import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDir } from "../backends/setup-dir.ts";
import type { Arch, GuestOs } from "../transports/types.ts";
import { PRODUCT } from "../brand.ts";

export const HOME_TOOLS = ["claude-code", "codex", "pi"] as const;

export type HomeTool = (typeof HOME_TOOLS)[number];

export type MovingOs = Extract<GuestOs, "linux" | "windows">;

export const TOOL_NAMES: Readonly<Record<HomeTool, string>> = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi" };

export type HomeCopy = "kept" | "installed" | "would-install" | "busy" | "failed";

export type OldPartState = "removed" | "would-remove" | "in-use";

export interface Runner {
  readonly pid: number;
  readonly program: string;
}

export interface OldPart {
  readonly path: string;
  readonly state: OldPartState;
  readonly by: Runner | null;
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
}

export interface OldTools {
  readonly tools: readonly HomeTool[];
  readonly at: number;
}

export const MOVE_TIMEOUT_MS = 20 * 60_000;
export const OLD_TOOLS_READ_MS = 15_000;
export const OLD_TOOLS_UNREAD_WAIT_MS = 30 * 60_000;
export const OLD_TOOLS_READS_AT_ONCE = 4;

const MOVE_DONE = "moved tools read";
const READ_DONE = "tools read";
const LINUX_DIR = ".cache/bb-box/move-tools";
const WINDOWS_DIR = "C:\\bb-box\\move-tools";
const LINUX_PREFIX = "/opt/bb-box-tools";
const LINUX_BINDIR = "/usr/local/bin";
const WINDOWS_MACHINE_COPIES = "C:\\Program Files\\bb-box-tools";
const WINDOWS_FOLDER_OF: Readonly<Record<HomeTool, string>> = { "claude-code": "claude", codex: "codex", pi: "pi" };

export function movesToolsOn(os: GuestOs): os is MovingOs {
  return os === "linux" || os === "windows";
}

function isHomeTool(name: string): name is HomeTool {
  return (HOME_TOOLS as readonly string[]).includes(name);
}

export function moveFiles(os: MovingOs, arch: Arch, root: string = setupDir()): readonly (readonly [string, string])[] {
  if (os === "linux") {
    const guest = join(root, "proxmox-lxc", "template", "guest");
    return [
      [`${LINUX_DIR}/move-home-tools.sh`, readFileSync(join(guest, "move-home-tools.sh"), "utf8")],
      [`${LINUX_DIR}/install-home-tools.sh`, readFileSync(join(guest, "install-home-tools.sh"), "utf8")],
      [`${LINUX_DIR}/pins.json`, readFileSync(join(root, "proxmox-lxc", "template", "pins.json"), "utf8")],
    ];
  }
  const pins = JSON.parse(readFileSync(join(root, "windows", "pins.json"), "utf8")) as { tools: { name: string; arch: string }[] };
  const tools = pins.tools.filter((pin) => pin.arch === arch && isHomeTool(pin.name));
  return [
    [`${WINDOWS_DIR}\\move-home-tools.ps1`, readFileSync(join(root, "windows", "move-home-tools.ps1"), "utf8")],
    [`${WINDOWS_DIR}\\home-tools.ps1`, readFileSync(join(root, "windows", "home-tools.ps1"), "utf8")],
    [`${WINDOWS_DIR}\\pins.json`, `${JSON.stringify({ tools }, null, 2)}\n`],
  ];
}

export function moveCommand(os: MovingOs, check: boolean): string {
  const mode = check ? "check" : "move";
  if (os === "linux") {
    const run = `bash "$d/move-home-tools.sh" ${mode} "$d/pins.json" "$u"`;
    return `d="$HOME/${LINUX_DIR}"; u=$(id -un); if [ "$(id -u)" = 0 ]; then ${run}; else sudo -n ${run}; fi; c=$?; rm -rf "$d"; exit $c`;
  }
  return `try { & '${WINDOWS_DIR}\\move-home-tools.ps1' -Mode ${mode} -Pins '${WINDOWS_DIR}\\pins.json' } finally { Remove-Item -LiteralPath '${WINDOWS_DIR}' -Recurse -Force -ErrorAction SilentlyContinue }`;
}

function runnerOf(pid: string | undefined, program: string | undefined): Runner | null {
  const id = Number(pid);
  return Number.isInteger(id) && id > 0 ? { pid: id, program: program?.trim() || "?" } : null;
}

const HOME_COPIES = new Set<string>(["kept", "installed", "would-install", "busy", "failed"]);
const PART_STATES = new Set<string>(["removed", "would-remove", "in-use"]);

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
      });
      continue;
    }
    const move = moves.get(name);
    if (!move || !PART_STATES.has(state)) continue;
    const [path, pid, program] = rest;
    if (!path) continue;
    const part: OldPart = { path, state: state as OldPartState, by: state === "in-use" ? runnerOf(pid, program) : null };
    if (type === "shadow") move.shadows = [...move.shadows, part];
    if (type === "old") move.old = [...move.old, part];
  }
  return [...moves.values()];
}

export function toolsLeftOld(moves: readonly ToolMove[]): HomeTool[] {
  return moves
    .filter((move) => (move.home !== "kept" && move.home !== "installed") || [...move.shadows, ...move.old].some((part) => part.state !== "removed"))
    .map((move) => move.tool);
}

export function oldToolsRead(os: MovingOs): string {
  if (os === "linux") {
    const tools = HOME_TOOLS.join(" ");
    return (
      `r=\${BB_BOX_ROOT:-}; for n in ${tools}; do for d in "$r${LINUX_PREFIX}/$n"-[0-9]*; do [ -d "$d" ] && echo "old $n"; done; ` +
      `for l in "$r${LINUX_BINDIR}"/*; do [ -L "$l" ] || continue; case "$(readlink "$l")" in "$r${LINUX_PREFIX}/$n"-[0-9]*) echo "old $n" ;; esac; done; done; echo '${READ_DONE}'`
    );
  }
  const pairs = HOME_TOOLS.map((tool) => `@('${tool}', '${WINDOWS_FOLDER_OF[tool]}')`).join(", ");
  return (
    `$machine = @([Environment]::GetEnvironmentVariable('Path', 'Machine') -split ';'); ` +
    `foreach ($t in @(${pairs})) { $dir = '${WINDOWS_MACHINE_COPIES}\\' + $t[1]; ` +
    `if ((Test-Path -LiteralPath $dir) -or @($machine | Where-Object { $_ -and ($_.TrimEnd('\\') -eq $dir -or $_.StartsWith("$dir\\", 'OrdinalIgnoreCase')) }).Count) { "old $($t[0])" } }; '${READ_DONE}'`
  );
}

export function parseOldTools(output: string): HomeTool[] | null {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  if (!lines.includes(READ_DONE)) return null;
  return HOME_TOOLS.filter((tool) => lines.includes(`old ${tool}`));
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
    busy: `not installed: ${runnerWords(move.by)} runs from ${move.where ?? "its updater's folder"}, so ${PRODUCT} left it as it is.`,
    failed: `not installed${version}: ${(move.why ?? "").replace(/\.$/, "")}. Its old copy stays.`,
  }[move.home];
  const parts = [
    ...move.shadows.map((part) => (part.state === "removed" ? `Removed ${shadowWords(os, part.path)}.` : `Would remove ${shadowWords(os, part.path)}.`)),
    ...move.old.map((part) =>
      part.state === "removed"
        ? `Removed the old copy ${part.path}.`
        : part.state === "would-remove"
          ? `Would remove the old copy ${part.path}.`
          : `${check ? "Would leave" : "Left"} the old copy ${part.path}, as ${runnerWords(part.by)} runs from it.`,
    ),
  ];
  return `  ${name}: ${[home, ...parts].join(" ")}`;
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
    const todo = toolsLeftOld(moves).length > 0;
    if (!todo) return "Nothing to do: Claude Code, Codex and Pi are in their updaters' layouts.";
    return `Next: run ${again} to do it.${waiting ? " What runs from an old copy keeps running, and that copy stays until a later run finds nothing running from it." : ""}`;
  }
  if (waiting) return `Next: run ${again} again once those programs have ended, to remove what is left. Until then they keep running from their old copies.`;
  return "Next: BB's Update all, or each tool's own updater run as the box user (claude update, codex update, pi update --self), now updates them.";
}

export function moveWords(box: string, os: MovingOs, owner: MoveOwner, check: boolean, moves: readonly ToolMove[]): string {
  const head = `${box}:${check ? " changes nothing (--check)." : ""}`;
  return [head, ...moves.map((move) => toolLine(os, check, move)), nextWords(box, owner, check, moves)].join("\n");
}

export function moveFailedWords(box: string, output: string, exitCode: number | null): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const said = lines.find((line) => /sudo|password|not permitted|denied/i.test(line));
  if (said) return `${PRODUCT} could not move the tools in box ${box}: it lets ${PRODUCT} run nothing as root (${said.replace(/\.$/, "")}). Nothing changed.`;
  const last = lines.at(-1)?.replace(/^move-home-tools: /, "").replace(/\.$/, "");
  return `${PRODUCT} could not move the tools in box ${box}: ${last || `exit code ${exitCode ?? "unknown"}`}.`;
}

export function oldToolsWords(tools: readonly HomeTool[]): string {
  return listWords(tools.map((tool) => TOOL_NAMES[tool]));
}
