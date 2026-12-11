import { PluginCliError, cliCommand, type PluginCliContext, type PluginCliResult } from "@get-bb/plugin-sdk";
import { BoxError, OPERATOR, describeError, moveOwnerOf, type BoxRecord, type BoxWithOldTools } from "../core/boxes.ts";
import { moveCommandFor, moveWords, movesToolsOn, oldToolsWords, type HomeTool, type MoveOwner, type ToolMove } from "../core/home-tools.ts";
import type { DoctorCheck } from "../backends/types.ts";
import type { BbBox } from "./setup.ts";
import { PRODUCT } from "../brand.ts";

interface MoveResult {
  readonly box: string;
  readonly ok: boolean;
  readonly check: boolean;
  readonly moves: readonly ToolMove[];
  readonly words: string;
}

const ACTION = "Moving the coding agent tools";
const YOUR_MACHINE: MoveOwner = { machine: true };

function ownerOf(options: { readonly machine?: boolean; readonly all?: boolean; readonly thread?: string }, ctx: PluginCliContext): string {
  if (options.machine || options.all) return OPERATOR;
  const threadId = options.thread ?? ctx.threadId;
  if (!threadId) throw new PluginCliError("No thread.", { code: "missing_required", hint: "Run this in a BB thread, or pass --thread <id>, --machine or --all." });
  return threadId;
}

function failedWords(error: unknown): string {
  return `${describeError(error, ACTION)}${error instanceof BoxError ? ` (${error.code})` : ""}`;
}

async function refsOf(app: BbBox, owner: string, positionals: readonly string[], all: boolean): Promise<{ readonly refs: readonly string[]; readonly stopped: readonly BoxRecord[] }> {
  if (!all) {
    if (!positionals.length) throw new PluginCliError("No box.", { code: "missing_required", hint: "Name one or more boxes, or pass --all for every one of your machines." });
    return { refs: positionals, stopped: [] };
  }
  if (positionals.length) throw new PluginCliError("Name boxes or pass --all, not both.", { code: "invalid_argument", hint: "--all moves the tools in every one of your machines." });
  const machines = (await app.boxes.list(owner)).filter((box) => movesToolsOn(box.capabilities.os) && box.capabilities.command).sort((a, b) => a.createdAt - b.createdAt);
  return { refs: machines.filter((box) => box.state === "ready").map((box) => box.name), stopped: machines.filter((box) => box.state === "stopped") };
}

export function toolsCommands(app: BbBox) {
  return {
    "tools move": cliCommand({
      summary:
        `Move Claude Code, Codex and Pi in a Linux or Windows box made before ${PRODUCT} installed them under the box user (113) into the layouts their own updaters use. ` +
        `For each tool not already in its updater's layout, ${PRODUCT} downloads its pinned version, checks its SHA-256, and installs it as the box user, as new images do; a tool already there is kept as it is, at whatever version it has. ` +
        "On Linux it gives npm's global packages their own folder, ~/.npm-global, on the box user's PATH after ~/.local/bin, and copies a Pi in ~/.local there at the version it has. " +
        "Then it removes what shadows the box user's copy: on Linux the links in /usr/local/bin into /opt/bb-box-tools and ~/.local/bin/pi, on Windows the machine PATH's bb-box-tools entries. " +
          "On Linux it leaves /usr/local/bin/pi leading to ~/.npm-global/bin/pi, so a shell started before the move still finds Pi. " +
        "It removes each old copy that no process runs from, and leaves one that a process runs from, for a later run. " +
        "It stops, restarts and signals nothing, and never touches the tools' settings or sign-ins. Running it again changes nothing that is done, and finishes a move that was stopped. Several boxes are moved one at a time. " +
        "It refuses a stopped box, a macOS box, and a box that gives it no root.",
      positionals: [{ name: "box", description: "The box's name or ID. Several, with spaces between, are moved one at a time.", required: false, variadic: true }],
      options: {
        thread: { type: "string", description: "The thread whose boxes to use. Defaults to the thread this runs in." },
        machine: { type: "boolean", description: "The boxes are your machines, from bb box machines, not a thread's." },
        all: { type: "boolean", description: "Every one of your machines that runs Linux or Windows. A stopped one is named and left." },
        check: { type: "boolean", description: "Only say what it would do; it changes nothing." },
        json: { type: "boolean", description: "Print JSON." },
      },
      run: ({ positionals, options }, ctx): Promise<PluginCliResult> =>
        guard(async () => {
          const owner = ownerOf(options, ctx);
          const check = options.check === true;
          const { refs, stopped } = await refsOf(app, owner, (positionals.box as string[] | undefined) ?? [], options.all === true);
          const results: MoveResult[] = [];
          for (const ref of refs) {
            try {
              const done = await app.boxes.moveTools(owner, ref, { check, signal: ctx.signal });
              const ok = done.moves.every((move) => move.home !== "failed");
              results.push({ box: done.box.name, ok, check, moves: done.moves, words: moveWords(done.box.name, done.os, moveOwnerOf(owner), check, done.moves) });
            } catch (error) {
              if (error instanceof PluginCliError) throw error;
              results.push({ box: ref, ok: false, check, moves: [], words: `${ref}: ${failedWords(error)}` });
            }
          }
          for (const box of stopped) results.push({ box: box.name, ok: true, check, moves: [], words: `${box.name}: stopped, so left as it is. Start it, then run ${moveCommandFor(box.name, YOUR_MACHINE)}.` });
          const exitCode = results.some((result) => !result.ok) ? 1 : 0;
          if (options.json) return { exitCode, stdout: `${JSON.stringify(results, null, 2)}\n` };
          const text = results.length ? results.map((result) => result.words).join("\n\n") : "You have no Linux or Windows machines.";
          return exitCode ? { exitCode, stdout: "", stderr: `${text}\n` } : { exitCode, stdout: `${text}\n` };
        }),
    }),
  };
}

async function guard(task: () => Promise<PluginCliResult>): Promise<PluginCliResult> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof PluginCliError) throw error;
    return { exitCode: 1, stderr: `${failedWords(error)}\n` };
  }
}

function readWhen(at: number, now: number): string {
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 2) return "just now";
  if (minutes < 120) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hours ago` : `${Math.round(hours / 24)} days ago`;
}

const SHARED_NPM_WORDS = "npm's global packages in ~/.local, beside Claude Code's own command, so BB takes Claude Code for an npm install and its update of Claude Code does nothing there.";

function oldToolsDetail(subject: string, when: string, tools: readonly HomeTool[], sharedNpm: boolean): string {
  if (!tools.length) return `${subject}, has ${SHARED_NPM_WORDS.replace(", beside", `${when}, beside`)}`;
  const rootOwned = `${subject}, has root-owned copies of ${oldToolsWords(tools)}${when}, so BB's updates of ${tools.length === 1 ? "it" : "them"} fail there.`;
  return sharedNpm ? `${rootOwned} It also has ${SHARED_NPM_WORDS}` : rootOwned;
}

export function oldToolsChecks(found: readonly BoxWithOldTools[], now: number): DoctorCheck[] {
  const machinesFirst = [...found].sort((a, b) => Number(b.box.threadId === OPERATOR) - Number(a.box.threadId === OPERATOR) || a.box.name.localeCompare(b.box.name));
  return machinesFirst.map(({ box, tools, sharedNpm }) => {
    const machine = box.threadId === OPERATOR;
    const whose = machine ? "one of your machines" : `a box of thread ${box.threadId}`;
    const when = box.oldTools ? `, as ${PRODUCT} read it ${readWhen(box.oldTools.at, now)}` : "";
    const command = moveCommandFor(box.name, moveOwnerOf(box.threadId));
    return {
      id: `agent-tools.${box.name}`,
      name: `Coding agent tools in ${box.name}`,
      status: "warn",
      detail: oldToolsDetail(`${box.name}, ${whose}${box.state === "stopped" ? ", stopped" : ""}`, when, tools, sharedNpm),
      fix: `${box.state === "stopped" ? "Start it, then run" : "Run"} ${command}. It keeps their settings and sign-ins, and stops nothing.`,
    };
  });
}
