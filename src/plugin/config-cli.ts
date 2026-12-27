import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { PluginCliError, cliCommand, type PluginCliContext, type PluginCliResult } from "@get-bb/plugin-sdk";
import { GPU_PARTS, type DoctorReport, type GpuPart } from "../backends/types.ts";
import { backendSecretFields, withoutSecretVersions, type BackendConfig, type ConfigDocument, type Problem , type VariablesChoice } from "../core/document.ts";
import { digestOf } from "../core/saves.ts";
import { PRESETS, type Preset } from "../core/sizes.ts";
import type { ConfigState, Configuration, DriverView, FieldView } from "./configuration.ts";
import type { VariablesState } from "./contract.ts";
import { choiceFor, choiceWords, listedNames, parseVariables, passes, unreadableVariablesLine, type ReadChoice } from "../core/variables.ts";
import {
  KINDS_FIELD,
  OPTIONS,
  addBackend,
  addHost,
  backendIdOf,
  driverOf,
  findBackend,
  kindSizeWords,
  optionCurrent,
  optionNamed,
  optionsOf,
  pairOf,
  parseDotenv,
  projectIdOf,
  projectIdsOf,
  removeBackend,
  removeHost,
  setBackend,
  setHost,
  setKind,
  setOptions,
  setVariablesChoice,
  variableNamesOf,
  type BackendEdit,
  type Change,
  type Edited,
  type FieldEdits,
  type HostEdit,
  type KindEdit,
  type ProjectChoice,
  unshownPairOf,
} from "./config-edits.ts";
import { readFailure, unnamedProblems } from "./unshown-input.ts";
import { VALUE_NOT_SHOWN, ordinal } from "../core/problems.ts";
import { doctorText, problemsText } from "./views.ts";
import { PRODUCT } from "../brand.ts";

const MOST_TRIES = 3;
const SAVED_WITH_FAILED_CHECK = 2;

const jsonOption = { json: { type: "boolean", description: "Print JSON." } } as const;

const saveOptions = {
  ...jsonOption,
  check: { type: "boolean", description: "Save nothing: say what would change and what is wrong with it, and for a backend run its checks with the change, as the settings page's Check does." },
  revision: { type: "integer", min: 0, max: Number.MAX_SAFE_INTEGER, placeholder: "n", description: "Save only while the configuration is at this revision, which bb box config show gives, and refuse otherwise. Left out, the change is made on the latest revision, trying up to 3 times." },
  operation: { type: "string", description: "An ID for this save. The same command again with the same ID, as after an answer that never came, is saved once and answers with the first save's receipt, kept 24 hours. A new ID is made when left out." },
} as const;

const secretOptions = {
  secret: { type: "string", repeatable: true, placeholder: "field=VARIABLE", description: "A secret field and the variable in the dotenv file that holds its value, such as token=HCLOUD_TOKEN. Repeat for each. The value is read from --secrets-file or --secrets-stdin, never from the command line." },
  "secrets-file": { type: "string", placeholder: "path", description: "A dotenv file, as bb secret request --write-env writes, read on the machine BB's server runs on; a relative path is from where you run bb." },
  secrets: {
    type: "string",
    stdin: true,
    placeholder: "line",
    description:
      "Only as --secrets-stdin, which reads one line: a VARIABLE=value line, as grep '^HCLOUD_TOKEN=' secrets.env | bb box backend add hetzner --secret token=HCLOUD_TOKEN --secrets-stdin, or a whole dotenv file in base64, as base64 < secrets.env | tr -d '\\n' | bb box ... --secrets-stdin, for several secrets at once. Works from any machine.",
  },
} as const;

const fieldOptions = {
  field: { type: "string", repeatable: true, placeholder: "key=value", description: "Set a field, such as host=unix:///var/run/docker.sock. Repeat for each. key= with nothing after it saves an empty value, which for an image or template field turns its kind off here. Not for secrets." },
  "field-file": { type: "string", repeatable: true, placeholder: "key=path", description: "Set a field to a file's text, for a field of several lines, such as known-hosts. Read on the machine BB's server runs on." },
  unset: { type: "string", repeatable: true, placeholder: "key", description: "Leave a field unset, so it takes its default. Also removes a stored unknown field of the host." },
  "add-line": { type: "string", repeatable: true, placeholder: "key=line", description: "Add a line to a field of lines, such as machines=\"build-1 192.0.2.21 linux\". A line already there is not added again." },
  "remove-line": { type: "string", repeatable: true, placeholder: "key=text", description: "Remove the lines of a field that are the text or start with it and a space, such as machines=build-1." },
  "secret-file": { type: "string", repeatable: true, placeholder: "field=path", description: "Set a secret field to a whole file's text, such as ssh-private-key=key.pem. Read on the machine BB's server runs on." },
  "clear-secret": { type: "string", repeatable: true, placeholder: "field", description: "Clear a secret field." },
} as const;

const switchOptions = {
  on: { type: "boolean", description: "Turn it on." },
  off: { type: "boolean", description: "Turn it off: it makes no new boxes, and its boxes keep working." },
} as const;

function out(text: string, exitCode = 0): PluginCliResult {
  return { exitCode, stdout: `${text}\n` };
}

function json(value: unknown, exitCode = 0): PluginCliResult {
  return { exitCode, stdout: `${JSON.stringify(value, null, 2)}\n` };
}

const READ_HINT = "The file is read on the machine BB's server runs on. From another machine, pipe a secret in with --secrets-stdin.";

function workingFolder(ctx: PluginCliContext): string {
  return ctx.cwd ?? process.cwd();
}

function pathFrom(path: string, ctx: PluginCliContext): string {
  return isAbsolute(path) ? path : resolve(workingFolder(ctx), path);
}

async function readSecretText(path: string, ctx: PluginCliContext, file: string): Promise<string> {
  try {
    return await readFile(pathFrom(path, ctx), "utf8");
  } catch (error) {
    throw new PluginCliError(`Cannot read ${file}: ${readFailure(error)}. Its path is not shown, as it may be a secret given by mistake.`, {
      code: "invalid_input",
      hint: `A relative path is from ${workingFolder(ctx)}. ${READ_HINT}`,
    });
  }
}

const listOf = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : value === undefined ? [] : [String(value)]);

function switchOf(options: { on?: boolean; off?: boolean }): boolean | undefined {
  if (options.on && options.off) throw new PluginCliError("Give --on or --off, not both.", { code: "invalid_input" });
  return options.on ? true : options.off ? false : undefined;
}

function onlyWhenNamedOf(options: { "only-when-named"?: boolean; "no-only-when-named"?: boolean }): boolean | undefined {
  if (options["only-when-named"] && options["no-only-when-named"]) throw new PluginCliError("Give --only-when-named or --no-only-when-named, not both.", { code: "invalid_input" });
  return options["only-when-named"] ? true : options["no-only-when-named"] ? false : undefined;
}

interface SecretInput {
  readonly secret?: unknown;
  readonly "secret-file"?: unknown;
  readonly "secrets-file"?: string;
  readonly secrets?: string;
}

const DOTENV_LINE = /^\s*(export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_LENGTH_NEVER_MADE = 1;
const STDIN = "stdin";
const STDIN_LINE = "the line on stdin";
const STDIN_FILE = "the dotenv file in base64 on stdin";
const SECRETS_FILE = "the file given to --secrets-file";
const STDIN_HINT = "Pipe one line: grep '^NAME=' secrets.env | bb box ... --secrets-stdin, or base64 < secrets.env | tr -d '\\n' | bb box ... --secrets-stdin. The line is not shown, as it may hold a secret.";

function strictBase64(text: string): Buffer | null {
  if (!BASE64.test(text) || text.length % 4 === BASE64_LENGTH_NEVER_MADE) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64").replace(/=+$/, "") === text.replace(/=+$/, "") ? bytes : null;
}

function utf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function base64Dotenv(text: string): string | null {
  const bytes = strictBase64(text);
  const decoded = bytes && utf8(bytes);
  return decoded && decoded.split(/\r?\n/).some((line) => DOTENV_LINE.test(line)) ? decoded : null;
}

function stdinSecrets(line: string): { env: Map<string, string>; source: string } {
  const text = line.trim();
  const decoded = base64Dotenv(text);
  if (decoded !== null) return { env: parseDotenv(decoded, STDIN_FILE), source: STDIN_FILE };
  if (!BASE64.test(text) && DOTENV_LINE.test(text)) return { env: parseDotenv(text, STDIN), source: STDIN_LINE };
  throw new PluginCliError("The line on stdin is neither a VARIABLE=value line nor a dotenv file in base64.", { code: "invalid_input", hint: STDIN_HINT });
}

function variableCount(count: number): string {
  return count === 1 ? "1 variable" : `${count} variables`;
}

async function secretSource(options: SecretInput, ctx: PluginCliContext): Promise<{ env: Map<string, string>; source: string }> {
  const path = options["secrets-file"];
  if (path === undefined) return stdinSecrets(String(options.secrets));
  return { env: parseDotenv(await readSecretText(path, ctx, SECRETS_FILE), SECRETS_FILE), source: SECRETS_FILE };
}

interface SecretValues {
  readonly values: Map<string, string>;
  readonly unresolved: Map<string, PluginCliError>;
}

async function secretValues(options: SecretInput, ctx: PluginCliContext): Promise<SecretValues> {
  const values = new Map<string, string>();
  const unresolved = new Map<string, PluginCliError>();
  const pairs = listOf(options.secret).map((text) => unshownPairOf(text, "--secret"));
  if (pairs.length) {
    if (options["secrets-file"] !== undefined && options.secrets !== undefined) throw new PluginCliError("Give --secrets-file or --secrets-stdin, not both.", { code: "invalid_input" });
    if (options["secrets-file"] === undefined && options.secrets === undefined) {
      throw new PluginCliError("--secret names a variable; give the dotenv file that holds it with --secrets-file, or pipe its line in with --secrets-stdin.", {
        code: "missing_required",
        hint: "bb secret request HCLOUD_TOKEN --write-env secrets.env asks the person for it, then: bb box backend add hetzner --secret token=HCLOUD_TOKEN --secrets-file secrets.env",
      });
    }
    const { env, source } = await secretSource(options, ctx);
    for (const [index, [field, variable]] of pairs.entries()) {
      const value = env.get(variable);
      if (value === undefined) {
        unresolved.set(
          field,
          new PluginCliError(`The variable that the ${ordinal(index + 1)} --secret names is not in ${source}.`, {
            code: "invalid_input",
            hint: `It has ${variableCount(env.size)}. The name after the = of that --secret is not among them. Names and values are not shown, as they may hold secrets.`,
          }),
        );
      } else values.set(field, value);
    }
  } else if (options["secrets-file"] !== undefined || options.secrets !== undefined) {
    throw new PluginCliError("Name the secret fields to take from it with --secret <field>=<VARIABLE>.", { code: "missing_required" });
  }
  for (const [index, text] of listOf(options["secret-file"]).entries()) {
    const [field, path] = unshownPairOf(text, "--secret-file");
    values.set(field, (await readSecretText(path, ctx, `the file the ${ordinal(index + 1)} --secret-file gives`)).replace(/\r\n/g, "\n").replace(/\n+$/, "\n"));
  }
  return { values, unresolved };
}

function secretDigests(values: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries([...values].map(([key, value]) => [key, digestOf(value)]));
}

interface FieldInput extends SecretInput {
  readonly field?: unknown;
  readonly "field-file"?: unknown;
  readonly unset?: unknown;
  readonly "add-line"?: unknown;
  readonly "remove-line"?: unknown;
  readonly "clear-secret"?: unknown;
}

async function fieldEdits(options: FieldInput, ctx: PluginCliContext): Promise<{ edits: FieldEdits; submission: unknown }> {
  const fileFields: [string, string][] = [];
  for (const [index, text] of listOf(options["field-file"]).entries()) {
    const [key, path] = pairOf(text, "--field-file");
    fileFields.push([key, await readSecretText(path, ctx, `the file the ${ordinal(index + 1)} --field-file gives`)]);
  }
  const { values: secrets, unresolved } = await secretValues(options, ctx);
  const edits: FieldEdits = {
    set: listOf(options.field).map((text) => pairOf(text, "--field")),
    setFromFile: fileFields,
    unset: listOf(options.unset),
    addLines: listOf(options["add-line"]).map((text) => pairOf(text, "--add-line")),
    removeLines: listOf(options["remove-line"]).map((text) => pairOf(text, "--remove-line")),
    secrets,
    unresolvedSecrets: unresolved,
    clearSecrets: listOf(options["clear-secret"]),
  };
  return { edits, submission: { ...edits, setFromFile: fileFields.map(([key, text]) => [key, digestOf(text)]), secrets: secretDigests(secrets) } };
}

interface Save {
  readonly command: string;
  readonly submission: unknown;
  readonly build: (document: ConfigDocument, state: ConfigState) => Edited;
  readonly backend?: (document: ConfigDocument) => string | null;
  readonly options: { readonly json?: boolean; readonly check?: boolean; readonly revision?: number; readonly operation?: string; readonly "no-doctor"?: boolean };
  readonly next?: (document: ConfigDocument) => string | null;
  readonly report?: (document: ConfigDocument) => Promise<SaveReport>;
}

interface SaveReport {
  readonly fields: Readonly<Record<string, unknown>>;
  readonly line: string;
}

interface Outcome {
  readonly saved: boolean;
  readonly checked?: true;
  readonly revision: number;
  readonly operation: string | null;
  readonly replayed?: true;
  readonly receipt?: { readonly operation: string; readonly revision: number; readonly at: number };
  readonly changes: readonly Change[];
  readonly problems: readonly Problem[];
  readonly doctor: { readonly backend: string; readonly report: DoctorReport } | null;
}

function changesText(changes: readonly Change[]): string {
  return changes.map((change) => `  ${change.path}: ${change.words}`).join("\n");
}

function doctorWords(doctor: Outcome["doctor"], state: ConfigState): string {
  if (!doctor) return "";
  const label = state.backends.find((backend) => backend.id === doctor.backend)?.label ?? doctor.backend;
  return doctorText({ ok: doctor.report.ok, sections: [{ title: `${label} (${doctor.backend})`, report: doctor.report }] });
}

function refusal(outcome: Outcome, words: string, options: Save["options"]): PluginCliResult {
  if (options.json) return json({ ...outcome, refused: words }, 1);
  return { exitCode: 1, stderr: `${words}\n${outcome.problems.length ? `${problemsText(outcome.problems)}\n` : ""}` };
}

async function backendDoctor(configuration: Configuration, document: ConfigDocument, id: string | null, signal?: AbortSignal): Promise<Outcome["doctor"]> {
  if (!id) return null;
  const { doctor } = await configuration.check(document, id, signal);
  return doctor ? { backend: id, report: doctor } : null;
}

async function save(configuration: Configuration, request: Save, signal?: AbortSignal): Promise<PluginCliResult> {
  const { options } = request;
  const operation = options.check ? null : (options.operation ?? `cli-${randomUUID()}`);
  for (let attempt = 1; attempt <= MOST_TRIES; attempt += 1) {
    const state = await configuration.state();
    const base = withoutSecretVersions(state.document, backendSecretFields(state));
    const earlier = operation ? state.receipts.find((receipt) => receipt.operation === operation) : undefined;
    const built = earlier ? { document: base, changes: [] } : request.build(base, state);
    const tested = request.backend?.(built.document) ?? null;
    if (options.check) {
      const checked = await configuration.check(built.document, tested ?? undefined, signal, { clearUnknown: built.clearedUnknown });
      const errors = checked.problems.filter((problem) => !problem.warning);
      const warnings = checked.problems.filter((problem) => problem.warning);
      const outcome: Outcome = { saved: false, checked: true, revision: state.revision, operation: null, changes: built.changes, problems: unnamedProblems(checked.problems), doctor: tested && checked.doctor ? { backend: tested, report: checked.doctor } : null };
      const ok = !errors.length && (outcome.doctor?.report.ok ?? true);
      const report = await request.report?.(built.document);
      if (options.json) return json({ ...outcome, ...report?.fields }, ok ? 0 : 1);
      const lines = [
        `Checked against revision ${state.revision}; nothing was saved.`,
        built.changes.length ? `It would change:\n${changesText(built.changes)}` : "It would change nothing.",
        errors.length ? `Problems:\n${problemsText(errors)}` : "No problems.",
        warnings.length ? `Warnings:\n${problemsText(warnings)}` : "",
        doctorWords(outcome.doctor, state),
        report?.line ?? "",
      ].filter(Boolean);
      return out(lines.join("\n"), ok ? 0 : 1);
    }
    if (!built.changes.length && !earlier) {
      const outcome: Outcome = { saved: false, revision: state.revision, operation: null, changes: [], problems: [], doctor: null };
      const report = await request.report?.(built.document);
      return options.json ? json({ ...outcome, ...report?.fields }) : out([`Nothing to change: the configuration already has that, at revision ${state.revision}.`, report?.line ?? ""].filter(Boolean).join("\n"));
    }
    const result = await configuration.apply(built.document, options.revision ?? state.revision, { id: operation!, submission: { command: request.command, request: request.submission } }, built.clearedUnknown);
    if (result.ok) {
      const saved = withoutSecretVersions(result.state.document, backendSecretFields(result.state));
      const id = request.backend?.(saved) ?? null;
      const on = id !== null && saved.backends.some((backend) => backend.id === id && backend.enabled);
      const doctor = on && !options["no-doctor"] && !result.replayed ? await backendDoctor(configuration, configuration.exported(), id, signal) : null;
      const revision = result.receipt?.revision ?? result.state.revision;
      const outcome: Outcome = { saved: true, revision, operation, ...(result.replayed ? { replayed: true as const } : {}), ...(result.receipt ? { receipt: result.receipt } : {}), changes: result.replayed ? [] : built.changes, problems: unnamedProblems(result.problems), doctor };
      const exitCode = doctor && !doctor.report.ok ? SAVED_WITH_FAILED_CHECK : 0;
      const report = await request.report?.(saved);
      if (options.json) return json({ ...outcome, ...report?.fields }, exitCode);
      const after = await configuration.state();
      const errors = result.problems.filter((problem) => !problem.warning);
      const warnings = result.problems.filter((problem) => problem.warning);
      const lines = result.replayed
        ? [`Operation ${operation} was saved already, at revision ${revision}: nothing more changed.`]
        : [
            `Saved revision ${revision}, operation ${operation}.`,
            changesText(built.changes),
            errors.length ? `Saved with these problems, in backends that are off:\n${problemsText(errors)}` : "",
            warnings.length ? `Warnings:\n${problemsText(warnings)}` : "",
            id && !on ? `${id} is off, so it was not checked. bb box backend set ${id} --on turns it on.` : "",
            doctorWords(doctor, after),
            doctor && !doctor.report.ok ? `Its checks failed: fix what they say, then bb box backend set ${id} --check checks again without saving.` : "",
            request.next?.(saved) ?? "",
          ];
      if (report) lines.push(report.line);
      return out(lines.filter(Boolean).join("\n"), exitCode);
    }
    if (result.reason === "revision") {
      if (options.revision !== undefined) {
        return refusal(
          { saved: false, revision: result.state.revision, operation, changes: built.changes, problems: [], doctor: null },
          `Nothing was saved: the configuration changed since revision ${options.revision}, and is at revision ${result.state.revision}. Look again with bb box config show, then run the command with --revision ${result.state.revision}, or without --revision.`,
          options,
        );
      }
      continue;
    }
    const reused = result.problems.find((problem) => problem.path === "operation");
    return refusal({ saved: false, revision: state.revision, operation, changes: built.changes, problems: reused ? [] : unnamedProblems(result.problems), doctor: null }, reused ? reused.message : "Nothing was saved. Fix these first:", options);
  }
  return { exitCode: 1, stderr: `The configuration kept changing, ${MOST_TRIES} times while this saved; nothing was saved. Run the command again.\n` };
}

export function fieldLine(field: FieldView, value: unknown, replaced?: unknown): string {
  const secret = (field as { secret?: boolean }).secret === true;
  const options = (field as { options?: readonly string[] }).options;
  const kinds = [field.type === "select" ? `one of ${options?.join(", ")}` : field.type, secret ? "secret" : null, field.offWhenEmpty ? "empty turns its kind off" : null].filter(Boolean).join(", ");
  const lead = (field.description ?? "").split(/(?<=[.!?])\s/)[0] ?? "";
  const current = value === undefined && replaced !== undefined && field.replaces ? `unset, so ${JSON.stringify(replaced)} from ${field.replaces}, which it replaces` : value === undefined ? (field.default === undefined || field.default === "" ? "unset" : `unset, so ${JSON.stringify(field.default)}`) : typeof value === "object" && value !== null && "set" in value ? ((value as { set: boolean }).set ? "set" : "not set") : typeof value === "string" && value.includes("\n") ? `${value.split("\n").filter((line) => line.trim()).length} lines` : JSON.stringify(value);
  const inherits = field.inherits ? ` Empty, with the rest of ${field.inherits.set.join(", ")}, it takes ${field.inherits.label}'s.` : "";
  return `  ${field.key} (${kinds}) [${field.group}]: ${field.label}. ${lead}${inherits} Now: ${current}.`;
}

function kindsFieldLine(driver: DriverView, backend: BackendConfig | null): string {
  const now = backend?.kinds?.length ? backend.kinds.join(", ") : "unset, so every kind it can";
  return `  ${KINDS_FIELD} (kinds, separated by commas) [kinds]: Kinds it offers. It can offer ${driver.offerable.join(", ")}. Other kinds come from the next backend that offers them. Now: ${now}.`;
}

function backendLine(state: ConfigState, id: string): string {
  const backend = state.backends.find((candidate) => candidate.id === id)!;
  const stored = state.document.backends.find((candidate) => candidate.id === id)!;
  const words = { active: "ready", off: "off", misconfigured: "needs setting up" }[backend.state];
  const doctor = backend.doctor;
  const check = !doctor
    ? "not checked yet"
    : `last checked ${new Date(doctor.at).toISOString()}${doctor.revision !== null ? ` at revision ${doctor.revision}` : ""}: ${doctor.report.ok ? "passed" : "failed"}${doctor.revision !== null && backend.changed > doctor.revision ? ", and changed since" : ""}`;
  const lines = [
    `${id} (${backend.label}${backend.form ? `, ${backend.form}` : ""}): ${stored.enabled ? "on" : "off"}, ${words}${stored.onlyWhenNamed ? ", only when named" : ""}${backend.kinds.length ? `, offers ${backend.kinds.join(", ")}${stored.kinds?.length ? " (set in its kinds field)" : ""}` : ""}${backend.boxes ? `, ${backend.boxes} ${backend.boxes === 1 ? "box" : "boxes"}` : ""}; ${check}.`,
  ];
  const warm = Object.entries(stored.warm ?? {});
  if (warm.length) lines.push(`  warm: ${warm.map(([kind, count]) => `${count} ${kind}`).join(", ")}`);
  for (const host of stored.hosts ?? []) lines.push(`  host ${host.name}: ${host.enabled ? "on" : "off"}`);
  for (const problem of unnamedProblems(backend.problems)) lines.push(`  problem at ${problem.path}: ${problem.message}`);
  return lines.join("\n");
}

function driverView(state: ConfigState, type: string): DriverView {
  driverOf(state.drivers, type);
  return state.drivers.find((driver) => driver.type === type)!;
}

function backendOptions() {
  return { ...saveOptions, ...fieldOptions, unset: { ...fieldOptions.unset, description: "Leave a field unset, so it takes its default. Also removes a stored unknown field of the backend." }, ...secretOptions, ...switchOptions, label: { type: "string", description: "Its name in the settings and in box_list, such as Docker on build-1. Empty gives back the type's name." }, warm: { type: "string", repeatable: true, placeholder: "kind=count", description: "Ready boxes of a kind to keep waiting here, such as linux=1; 0 keeps none." }, projects: { type: "string", placeholder: "names", description: "The BB projects it is kept for, by name or ID, separated by commas. Only their threads see it and get boxes, spares and forks from it, before the shared backends. Empty serves every project, as by default." }, "only-when-named": { type: "boolean", description: "Offer this backend only to acquires that name it. Unnamed acquires, spares, warm boxes and fallbacks skip it." }, "no-only-when-named": { type: "boolean", description: "Let unnamed acquires, spares, warm boxes and fallbacks use this backend again." }, "no-doctor": { type: "boolean", description: "Do not run the backend's checks after saving." } } as const;
}

function warmOf(value: unknown): [string, number][] {
  return listOf(value).map((text) => {
    const [kind, count] = pairOf(text, "--warm");
    const number = Number(count);
    if (!Number.isInteger(number) || number < 0) throw new PluginCliError(`Give --warm as <kind>=<count>, a whole number. ${VALUE_NOT_SHOWN}`, { code: "invalid_input" });
    return [kind, number];
  });
}

function sizeOf(text: string | undefined, name: string, base: boolean): number | null | undefined {
  if (text === undefined) return undefined;
  if (base && text.trim() === "base") return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) throw new PluginCliError(`Give ${name} as a number above 0${base ? ', or "base" for the image\'s own disk' : ""}. ${VALUE_NOT_SHOWN}`, { code: "invalid_input" });
  return value;
}

function firstBoxWords(document: ConfigDocument, id: string): string | null {
  const backend = document.backends.find((candidate) => candidate.id === id);
  if (!backend?.enabled) return null;
  return `Next: bb box kinds lists what is on offer. To prove it, acquire a first box there: bb box acquire <kind> --on ${id}, then bb box release <box>.`;
}

async function projectsOf(value: unknown, projects: () => Promise<readonly ProjectChoice[]>): Promise<string[] | undefined> {
  if (value === undefined) return undefined;
  const text = String(value);
  return text.trim() ? projectIdsOf(text, await projects()) : [];
}

const UNANSWERED_VARIABLES_STATE: VariablesState = { readable: false, projectsReadable: false, systemNames: [], everyBoxNames: [], projects: [] };

const UNLISTED_NOT_PASSED_LINE = "BB did not answer, so the variables that do not pass are not listed.";

function everyNameIsKnown(data: VariablesState): boolean {
  return data.readable && data.projectsReadable && data.projects.every((project) => project.readable);
}

function namesPassing(choice: ReadChoice, names: readonly string[]): { readonly passes: readonly string[]; readonly doesNotPass: readonly string[]; readonly missing: readonly string[] } {
  return {
    passes: names.filter((name) => passes(choice, name)),
    doesNotPass: names.filter((name) => !passes(choice, name)),
    missing: listedNames(choice).filter((name) => !names.includes(name)),
  };
}

async function notPassedReport(variablesState: () => Promise<VariablesState>, document: ConfigDocument, projectId: string | null): Promise<SaveReport> {
  const data = await variablesState();
  const project = data.projects.find((each) => each.id === projectId);
  const known = projectId === null ? everyNameIsKnown(data) : project ? project.readable : data.readable && data.projectsReadable;
  if (!known) return { fields: { notPassed: null }, line: UNLISTED_NOT_PASSED_LINE };
  const names = project ? project.names : data.everyBoxNames;
  const { doesNotPass } = namesPassing(choiceFor({ threadId: "", projectId }, document.variables), names);
  return {
    fields: { notPassed: doesNotPass },
    line: doesNotPass.length ? `BB has these variables that do not pass: ${doesNotPass.join(", ")}.` : "Every variable BB has passes.",
  };
}

interface ListedScope {
  readonly id: string;
  readonly name: string | null;
  readonly inBb: boolean;
  readonly readable: boolean;
  readonly follows: boolean;
  readonly choice: ReadChoice;
  readonly names: readonly string[];
}

function scopeLines(heading: string, choice: ReadChoice, names: readonly string[] | null): string[] {
  if (!names || !choice) return [heading];
  const listed = namesPassing(choice, names);
  return [
    heading,
    `  passes: ${listed.passes.join(", ") || "none"}`,
    `  does not pass: ${listed.doesNotPass.join(", ") || "none"}`,
    ...(listed.missing.length ? [`  not in BB now: ${listed.missing.join(", ")}`] : []),
  ];
}

function variablesListing(data: VariablesState, variables: unknown, onlyProject: string | null, asJson: boolean): PluginCliResult {
  const read = parseVariables(variables);
  const inBb = new Set(data.projects.map((project) => project.id));
  const scopeOf = (id: string, name: string | null, readable: boolean, names: readonly string[]): ListedScope => ({
    id,
    name,
    inBb: name !== null,
    readable,
    follows: read.projects !== null && !read.projects.has(id),
    choice: choiceFor({ threadId: "", projectId: id }, variables),
    names,
  });
  const scopes = [
    ...data.projects.map((project) => scopeOf(project.id, project.name, project.readable, project.names)),
    ...[...(read.projects?.keys() ?? [])].filter((id) => !inBb.has(id)).sort().map((id) => scopeOf(id, null, false, [])),
  ].filter((scope) => onlyProject === null || scope.id === onlyProject);
  const everyNames = data.readable ? data.everyBoxNames : null;
  const problem = unreadableVariablesLine(variables);
  const shownChoice = (choice: ReadChoice) => choice ?? "unreadable";
  const shownNames = (choice: ReadChoice, names: readonly string[] | null) => (names ? namesPassing(choice, names) : { passes: null, doesNotPass: null, missing: null });
  if (asJson) {
    return json({
      readable: data.readable,
      projectsReadable: data.projectsReadable,
      problem,
      everyBox: { choice: shownChoice(read.everyBox), ...shownNames(read.everyBox, everyNames) },
      projects: scopes.map((scope) => ({
        id: scope.id,
        name: scope.name,
        inBb: scope.inBb,
        follows: scope.follows,
        choice: shownChoice(scope.choice),
        ...shownNames(scope.choice, scope.readable ? scope.names : null),
      })),
    });
  }
  const lines: string[] = [];
  if (problem) lines.push(problem);
  if (!data.projectsReadable) lines.push("BB did not list its projects.");
  if (!data.readable) lines.push("BB did not list its variable names.");
  lines.push(...scopeLines(`Every box: ${choiceWords(read.everyBox)}`, read.everyBox, everyNames));
  for (const scope of scopes) {
    const words = scope.follows ? `same as every box (${choiceWords(scope.choice)})` : choiceWords(scope.choice);
    const label = scope.name !== null ? `${scope.name} (${scope.id})` : data.projectsReadable ? `${scope.id} (not in BB now)` : scope.id;
    lines.push(...scopeLines(`${label}: ${words}`, scope.choice, scope.readable ? scope.names : null));
    if (scope.name !== null && !scope.readable) lines.push("  BB did not answer for this project's variables.");
  }
  return out(lines.join("\n"));
}

function choiceAsked(options: { readonly all?: boolean; readonly except?: string; readonly only?: string; readonly none?: boolean; readonly follow?: boolean; readonly "every-box"?: boolean; readonly project?: string }): VariablesChoice | undefined {
  if ((options.project === undefined) === !options["every-box"]) {
    throw new PluginCliError("Give exactly one of --project and --every-box.", { code: "invalid_value" });
  }
  const given = [options.all, options.only !== undefined, options.none, options.follow].filter(Boolean).length;
  if (given !== 1) throw new PluginCliError("Give exactly one of --all, --only, --none and --follow.", { code: "invalid_value" });
  if (options.except !== undefined && !options.all) throw new PluginCliError("--except goes with --all only.", { code: "invalid_value" });
  if (options.follow && options["every-box"]) throw new PluginCliError("--follow goes with --project only.", { code: "invalid_value" });
  if (options.follow) return undefined;
  if (options.none) return { pass: "none" };
  if (options.only !== undefined) return { pass: "only", names: variableNamesOf(options.only) };
  const except = variableNamesOf(options.except ?? "");
  return except.length ? { pass: "all", except } : { pass: "all" };
}

export function configCommands(
  configuration: Configuration,
  projects: () => Promise<readonly ProjectChoice[]> = async () => [],
  variablesState: () => Promise<VariablesState> = async () => UNANSWERED_VARIABLES_STATE,
) {
  return {
    "backend list": cliCommand({
      summary: "List the configuration's backends, in the order a new box tries them: each one's switch, state, kinds, boxes and last check.",
      options: jsonOption,
      async run({ options }) {
        const state = await configuration.state();
        if (options.json) return json(state.backends.map((backend) => ({ ...backend, enabled: state.document.backends.find((candidate) => candidate.id === backend.id)?.enabled ?? false })));
        if (!state.backends.length) return out("There are no backends yet. bb box backend types lists the types, and bb box backend add <type> adds one; bb box setup docker sets up Docker on the machine that runs BB.");
        return out(state.backends.map((backend) => backendLine(state, backend.id)).join("\n"));
      },
    }),
    "backend types": cliCommand({
      summary: `List the types of backend ${PRODUCT} has: what each is for, what setting it up needs, the kinds it makes, and its setup guide and scripts in ${PRODUCT}'s repository.`,
      options: jsonOption,
      async run({ options }) {
        const state = await configuration.state();
        const types = state.drivers.map((driver) => ({ type: driver.type, label: driver.label, description: driver.description, kinds: driver.kinds, setup: driver.setup, backends: state.document.backends.filter((backend) => backend.type === driver.type).map((backend) => backend.id) }));
        if (options.json) return json(types);
        return out(
          types
            .map((type) => `${type.type}: ${type.label}. ${type.description}${type.setup.needs ? ` You need: ${type.setup.needs}` : ""} Kinds: ${type.kinds.join(", ")}. Guide: ${type.setup.guide}${type.setup.scripts.length ? `; scripts ${type.setup.scripts.join(", ")}` : ""}.${type.backends.length ? ` Added: ${type.backends.join(", ")}.` : ""}`)
            .join("\n"),
        );
      },
    }),
    "backend fields": cliCommand({
      summary: "List a backend type's fields, or a backend's with their values now: each key, what it takes, whether it is a secret, and the first line of its help. Secrets show only as set or not.",
      positionals: [{ name: "backend", description: "A type, from bb box backend types, or a backend's ID, from bb box backend list.", required: true }],
      options: jsonOption,
      async run({ positionals, options }) {
        const state = await configuration.state();
        const document = withoutSecretVersions(state.document, backendSecretFields(state));
        const backend = document.backends.find((candidate) => candidate.id === positionals.backend) ?? null;
        const driver = driverView(state, backend?.type ?? positionals.backend);
        if (options.json) return json({ type: driver.type, backend: backend?.id ?? null, fields: driver.fields.map((field) => ({ ...field, value: backend?.fields[field.key] })), kinds: { offers: driver.offerable, value: backend?.kinds ?? [] }, hostFields: driver.hostFields, hosts: backend?.hosts ?? [] });
        const lines = [`${backend ? `Backend ${backend.id}, ` : ""}${driver.label} (${driver.type}). Its guide: ${driver.setup.guide}.`, "Fields:", ...driver.fields.map((field) => fieldLine(field, backend?.fields[field.key], field.replaces ? backend?.fields[field.replaces] : undefined)), kindsFieldLine(driver, backend)];
        if (driver.hostFields.length) {
          lines.push("Each host's fields, with bb box backend host add:", ...driver.hostFields.map((field) => fieldLine(field, undefined).replace(/ Now: [^\n]*$/, "")));
          for (const host of backend?.hosts ?? []) lines.push(`Host ${host.name}: ${host.enabled ? "on" : "off"}${Object.entries(host.fields).map(([key, value]) => `, ${key} ${JSON.stringify(value)}`).join("")}.`);
        }
        return out(lines.join("\n"));
      },
    }),
    "backend add": cliCommand({
      summary:
        "Add a backend, on unless --off, through the same checked save as the settings page, then run its checks. Secrets come only from a dotenv file or stdin. Exits 2 when it saved and its checks failed.",
      positionals: [{ name: "type", description: "The type, from bb box backend types, such as docker or ssh-pool.", required: true }],
      options: { ...backendOptions(), id: { type: "string", description: "Its ID, for a second backend of a type that allows several, such as docker:build-1 for another Docker host, namespace:team-b for another Namespace workspace, boat:team-b for another boat.dev account, or plugin:farm-b for another provider plugin, or just build-1 or team-b. The type by default." } },
      run: async ({ positionals, options }, ctx) => {
        const id = backendIdOf(positionals.type, options.id);
        const enabled = options.off ? false : true;
        if (options.on && options.off) throw new PluginCliError("Give --on or --off, not both.", { code: "invalid_input" });
        const { edits, submission } = await fieldEdits(options, ctx);
        const kept = await projectsOf(options.projects, projects);
        const onlyWhenNamed = onlyWhenNamedOf(options);
        const edit: BackendEdit = { ...edits, enabled, ...(options.label !== undefined ? { label: options.label } : {}), warm: warmOf(options.warm), ...(kept !== undefined ? { projects: kept } : {}), ...(onlyWhenNamed !== undefined ? { onlyWhenNamed } : {}) };
        return save(
          configuration,
          {
            command: "backend add",
            submission: { type: positionals.type, id, enabled, label: options.label, warm: edit.warm, projects: kept, onlyWhenNamed, fields: submission },
            build: (document, state) => addBackend(document, state.drivers, positionals.type, id, edit),
            backend: () => id,
            options,
            next: (document) => firstBoxWords(document, id),
          },
          ctx.signal,
        );
      },
    }),
    "backend set": cliCommand({
      summary: "Change a backend: its fields, secrets, switch, name, warm boxes, the projects it is kept for, whether it is offered only when named, or the kinds it offers with --field kinds=, through the same checked save as the settings page, then run its checks. Exits 2 when it saved and its checks failed.",
      positionals: [{ name: "backend", description: "The backend's ID, from bb box backend list.", required: true }],
      options: backendOptions(),
      run: async ({ positionals, options }, ctx) => {
        const enabled = switchOf(options);
        const onlyWhenNamed = onlyWhenNamedOf(options);
        const { edits, submission } = await fieldEdits(options, ctx);
        const kept = await projectsOf(options.projects, projects);
        const edit: BackendEdit = { ...edits, ...(enabled !== undefined ? { enabled } : {}), ...(options.label !== undefined ? { label: options.label || null } : {}), warm: warmOf(options.warm), ...(kept !== undefined ? { projects: kept } : {}), ...(onlyWhenNamed !== undefined ? { onlyWhenNamed } : {}) };
        let id: string | null = null;
        return save(
          configuration,
          {
            command: "backend set",
            submission: { backend: positionals.backend, enabled, label: options.label, warm: edit.warm, projects: kept, onlyWhenNamed, fields: submission },
            build: (document, state) => {
              id = findBackend(document, positionals.backend).id;
              return setBackend(document, state.drivers, positionals.backend, edit);
            },
            backend: () => id,
            options,
            next: (document) => (enabled === true && id ? firstBoxWords(document, id) : null),
          },
          ctx.signal,
        );
      },
    }),
    "backend remove": cliCommand({
      summary: "Remove a backend: its settings, its secrets, which cannot be got back, and its warm boxes. Refused while it has boxes, as on the settings page. Asks for --yes.",
      positionals: [{ name: "backend", description: "The backend's ID, from bb box backend list.", required: true }],
      options: { ...saveOptions, yes: { type: "boolean", description: "Remove it. Without it, the command says what would go and removes nothing." } },
      run: async ({ positionals, options }, ctx) => {
        if (!options.yes && !options.check) {
          const state = await configuration.state();
          const backend = findBackend(withoutSecretVersions(state.document, backendSecretFields(state)), positionals.backend);
          const boxes = state.backends.find((candidate) => candidate.id === backend.id)?.boxes ?? 0;
          return {
            exitCode: 1,
            stderr: `Nothing was removed. Removing ${backend.id} deletes its settings and its secrets, which cannot be got back, and its warm boxes go; there is no undo.${boxes ? ` It has ${boxes} ${boxes === 1 ? "box" : "boxes"}, so it is refused until they are released: turn it off with bb box backend set ${backend.id} --off, and release them first.` : ""} Run it again with --yes to remove it, or turn it off instead with bb box backend set ${backend.id} --off.\n`,
          };
        }
        return save(configuration, { command: "backend remove", submission: { backend: positionals.backend }, build: (document) => removeBackend(document, positionals.backend), options }, ctx.signal);
      },
    }),
    "backend host add": cliCommand({
      summary: "Add a host to a backend whose hosts are set up alike, such as a Mac to Tart. The SSH host pool lists its machines in its machines field instead: bb box backend set ssh-pool --add-line.",
      positionals: [
        { name: "backend", description: "The backend's ID, such as tart.", required: true },
        { name: "host", description: "The host's name: lower-case letters, digits and \"-\", such as mac-1.", required: true },
      ],
      options: { ...saveOptions, field: fieldOptions.field, "field-file": fieldOptions["field-file"], unset: fieldOptions.unset, ...switchOptions, "no-doctor": { type: "boolean", description: "Do not run the backend's checks after saving." } },
      run: async ({ positionals, options }, ctx) => {
        if (options.on && options.off) throw new PluginCliError("Give --on or --off, not both.", { code: "invalid_input" });
        const { edits, submission } = await fieldEdits(options, ctx);
        const edit: HostEdit = { ...edits, enabled: !options.off };
        let id: string | null = null;
        return save(
          configuration,
          {
            command: "backend host add",
            submission: { ...positionals, enabled: edit.enabled, fields: submission },
            build: (document, state) => {
              id = findBackend(document, positionals.backend).id;
              return addHost(document, state.drivers, positionals.backend, positionals.host, edit);
            },
            backend: () => id,
            options,
          },
          ctx.signal,
        );
      },
    }),
    "backend host set": cliCommand({
      summary: "Change a backend's host: its fields, or its switch. Off, it takes no new boxes, and its boxes keep working.",
      positionals: [
        { name: "backend", description: "The backend's ID, such as tart.", required: true },
        { name: "host", description: "The host's name, from bb box backend list.", required: true },
      ],
      options: { ...saveOptions, field: fieldOptions.field, "field-file": fieldOptions["field-file"], unset: fieldOptions.unset, ...switchOptions, "no-doctor": { type: "boolean", description: "Do not run the backend's checks after saving." } },
      run: async ({ positionals, options }, ctx) => {
        const enabled = switchOf(options);
        const { edits, submission } = await fieldEdits(options, ctx);
        const edit: HostEdit = { ...edits, ...(enabled !== undefined ? { enabled } : {}) };
        let id: string | null = null;
        return save(
          configuration,
          {
            command: "backend host set",
            submission: { ...positionals, enabled, fields: submission },
            build: (document, state) => {
              id = findBackend(document, positionals.backend).id;
              return setHost(document, state.drivers, positionals.backend, positionals.host, edit);
            },
            backend: () => id,
            options,
          },
          ctx.signal,
        );
      },
    }),
    "backend host remove": cliCommand({
      summary: "Remove a host from a backend. Refused while it has boxes, as on the settings page.",
      positionals: [
        { name: "backend", description: "The backend's ID, such as tart.", required: true },
        { name: "host", description: "The host's name, from bb box backend list.", required: true },
      ],
      options: saveOptions,
      run: async ({ positionals, options }, ctx) =>
        save(configuration, { command: "backend host remove", submission: positionals, build: (document, state) => removeHost(document, state.drivers, positionals.backend, positionals.host), options }, ctx.signal),
    }),
    "kind set": cliCommand({
      summary:
        "Change a kind: whether it is offered, its presets' sizes, its default preset, its largest custom size, its spare boxes, its GPU when not asked for, or make it the default kind, through the same checked save as the settings page. Sizes and the GPU change new boxes only.",
      positionals: [{ name: "kind", description: "The kind, such as linux. bb box kinds lists those on offer.", required: true }],
      options: {
        ...saveOptions,
        ...switchOptions,
        "make-default": { type: "boolean", description: "Make it the kind a thread gets when it asks for none." },
        "default-preset": { type: "enum", values: PRESETS, description: "The preset a box gets when it asks for no size." },
        preset: { type: "enum", values: PRESETS, description: "The preset that --cores, --memory-gib and --disk-gib change. The kind's default preset by default." },
        cores: { type: "integer", min: 1, max: 1024, description: "The preset's cores." },
        "memory-gib": { type: "string", description: "The preset's memory in GiB, such as 8 or 0.5." },
        "disk-gib": { type: "string", description: 'The preset\'s disk in GiB, or "base" for the size the image comes with.' },
        "largest-cores": { type: "integer", min: 1, max: 1024, description: "The most cores a custom size may ask for." },
        "largest-memory-gib": { type: "string", description: "The most memory in GiB a custom size may ask for." },
        "largest-disk-gib": { type: "string", description: "The most disk in GiB a custom size may ask for." },
        spares: { type: "integer", min: 0, max: 100, description: "Spare boxes to keep ready, enrolled and owned by no thread; 0 keeps none." },
        gpu: { type: "enum", values: GPU_PARTS, description: "The GPU a box of the kind gets when a request leaves gpu out, and the New box form's first choice: none, shared or whole. linux and linux-desktop only." },
        reset: { type: "boolean", description: `Go back to ${PRODUCT}'s own sizes and switch for the kind first.` },
      },
      run: async ({ positionals, options }, ctx) => {
        const enabled = switchOf(options);
        const size = { cores: options.cores, memoryGiB: sizeOf(options["memory-gib"], "--memory-gib", false) ?? undefined, diskGiB: sizeOf(options["disk-gib"], "--disk-gib", true) };
        const largest = { cores: options["largest-cores"], memoryGiB: sizeOf(options["largest-memory-gib"], "--largest-memory-gib", false) ?? undefined, diskGiB: sizeOf(options["largest-disk-gib"], "--largest-disk-gib", false) ?? undefined };
        const edit: KindEdit = {
          ...(enabled !== undefined ? { enabled } : {}),
          ...(options["make-default"] ? { makeDefault: true } : {}),
          ...(options["default-preset"] ? { defaultPreset: options["default-preset"] as Preset } : {}),
          ...(options.preset ? { preset: options.preset as Preset } : {}),
          size,
          largest,
          ...(options.spares !== undefined ? { spares: options.spares } : {}),
          ...(options.gpu ? { gpu: options.gpu as GpuPart } : {}),
          ...(options.reset ? { reset: true } : {}),
        };
        return save(
          configuration,
          {
            command: "kind set",
            submission: { kind: positionals.kind, edit },
            build: (document, state) => setKind(document, state.kinds.map((kind) => kind.id), positionals.kind, edit),
            options,
            next: (document) => `Now ${kindSizeWords(positionals.kind, document)} Boxes made before keep their size.`,
          },
          ctx.signal,
        );
      },
    }),
    "option list": cliCommand({
      summary: "List the general and Monitor options: each one's value now, its default, and what it does.",
      options: jsonOption,
      async run({ options }) {
        const state = await configuration.state();
        const document = withoutSecretVersions(state.document, backendSecretFields(state));
        const rows = optionsOf(document).map((option) => ({ name: option.name, value: optionCurrent(document, option) ?? null, default: option.default, help: option.help }));
        if (options.json) return json(rows);
        return out(rows.map((row) => `${row.name} = ${row.value === null ? `${JSON.stringify(row.default)} (the default)` : JSON.stringify(row.value)}: ${row.help}`).join("\n"));
      },
    }),
    "option get": cliCommand({
      summary: "Show one general or Monitor option: its value now, its default, and what it does.",
      positionals: [{ name: "option", description: "The option's name, such as monitor.enabled or defaultKind.", required: true }],
      options: jsonOption,
      async run({ positionals, options }) {
        const option = optionNamed(positionals.option);
        const state = await configuration.state();
        const value = optionCurrent(withoutSecretVersions(state.document, backendSecretFields(state)), option);
        if (options.json) return json({ name: option.name, value: value ?? null, default: option.default, help: option.help });
        return out(`${option.name} = ${value === undefined ? `${JSON.stringify(option.default)} (the default)` : JSON.stringify(value)}: ${option.help}`);
      },
    }),
    "option set": cliCommand({
      summary:
        "Set general and Monitor options, such as monitor.enabled=false, defaultKind=linux or general.snapshots.ceilings.<backend>=7.50, a ceiling on a backend's paid snapshots, in one checked save, as the settings page saves them. bb box option list lists them.",
      positionals: [{ name: "options", description: "Each as <name>=<value>, such as monitor.enabled=false; or one name and its value as two words.", required: false, variadic: true }],
      options: { ...saveOptions, ...secretOptions },
      run: async ({ positionals, options }, ctx) => {
        const words = (positionals.options ?? []) as string[];
        const pairs = words.length === 2 && !words[0]!.includes("=") ? [[words[0]!, words[1]!] as [string, string]] : words.map((text) => pairOf(text, "an option"));
        const { values: secrets, unresolved } = await secretValues(options, ctx);
        if (!pairs.length && !secrets.size && !unresolved.size) throw new PluginCliError("Give an option and its value, such as monitor.enabled=false.", { code: "missing_required", hint: "bb box option list lists the options." });
        for (const [name] of pairs) optionNamed(name);
        return save(
          configuration,
          {
            command: "option set",
            submission: { pairs, secrets: secretDigests(secrets) },
            build: (document) => setOptions(document, pairs, secrets, [], unresolved),
            options,
            next: (document) => (pairs.some(([name]) => optionNamed(name).name === "monitor.enabled") ? `The Monitor is ${document.monitor?.enabled === false ? "off" : "on"}. BB's sidebar shows the change when BB next loads.` : null),
          },
          ctx.signal,
        );
      },
    }),
    "option unset": cliCommand({
      summary: "Give general and Monitor options back their defaults, in one checked save. general.tailnet.mode turns the tailnet off and clears its client.",
      positionals: [{ name: "options", description: "The options' names, such as monitor.refreshIntervalSeconds.", required: true, variadic: true }],
      options: saveOptions,
      run: async ({ positionals, options }, ctx) => {
        const names = (positionals.options ?? []) as string[];
        for (const name of names) optionNamed(name);
        return save(configuration, { command: "option unset", submission: { names }, build: (document) => setOptions(document, [], new Map(), names), options }, ctx.signal);
      },
    }),
    "variables list": cliCommand({
      summary: "List which of BB's variables pass to commands in boxes: the choice for every box, and each project's own choice.",
      options: {
        ...jsonOption,
        project: { type: "string", placeholder: "project", description: "One BB project, by name or ID." },
      },
      async run({ options }) {
        const [data, current] = await Promise.all([variablesState(), configuration.state()]);
        const variables = current.document.variables;
        const projectId = options.project === undefined ? null : projectIdOf(String(options.project), data.projects, [...(parseVariables(variables).projects?.keys() ?? [])]);
        return variablesListing(data, variables, projectId, options.json === true);
      },
    }),
    "variables set": cliCommand({
      summary: "Set which of BB's variables pass to commands, for every box or for one project's boxes. A project's choice replaces the one for every box.",
      options: {
        ...saveOptions,
        project: { type: "string", placeholder: "project", description: "The BB project to set, by name or ID." },
        "every-box": { type: "boolean", description: "Set the choice for every box." },
        all: { type: "boolean", description: "Every variable passes, one added in BB later too." },
        except: { type: "string", placeholder: "names", description: "With --all: variable names, separated by commas, that do not pass." },
        only: { type: "string", placeholder: "names", description: "Only these variable names pass, separated by commas. An empty value passes none." },
        none: { type: "boolean", description: "No variable passes, the Git names included." },
        follow: { type: "boolean", description: "With --project: remove the project's own choice, so it follows the one for every box." },
      },
      async run({ options }, ctx) {
        const choice = choiceAsked(options);
        let projectId: string | null = null;
        if (options.project !== undefined) {
          const [knownProjects, current] = await Promise.all([projects(), configuration.state()]);
          projectId = projectIdOf(String(options.project), knownProjects, [...(parseVariables(current.document.variables).projects?.keys() ?? [])]);
        }
        return save(
          configuration,
          {
            command: "variables set",
            submission: { projectId, choice: choice ?? null },
            build: (document) => setVariablesChoice(document, projectId, choice),
            report: (document) => notPassedReport(variablesState, document, projectId),
            options,
          },
          ctx.signal,
        );
      },
    }),
  };
}
