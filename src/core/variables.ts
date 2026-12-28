import type { VariablesChoice, VariablesConfig } from "./document.ts";

export const GIT_IDENTITY_NAMES = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

export const GIT_VARIABLE_NAMES = ["GH_TOKEN", ...GIT_IDENTITY_NAMES] as const;

export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_VARIABLE_NAMES = 200;
export const MAX_VARIABLE_PROJECTS = 200;

export const EVERY_VARIABLE: VariablesChoice = { pass: "all" };

const OPERATOR_THREAD = "operator";
const SPARES_THREAD = "spare";
const PART_KEYS: ReadonlySet<string> = new Set(["everyBox", "projects"]);
const CHOICE_KEYS: Readonly<Record<VariablesChoice["pass"], readonly string[]>> = {
  all: ["pass", "except"],
  only: ["pass", "names"],
  none: ["pass"],
};

export interface RawAccess {
  readonly names: readonly string[];
  readonly allOf: readonly (readonly string[])[];
  readonly project?: { readonly id: string; readonly names: readonly string[] };
  readonly known: boolean;
}

export interface FilteredAccess extends RawAccess {
  readonly notPassed: readonly string[];
}

export interface AccessBox {
  readonly threadId: string;
  readonly projectId: string | null;
  readonly usersMachine?: boolean;
}

export type ReadChoice = VariablesChoice | null;

export interface ReadVariables {
  readonly everyBox: ReadChoice;
  readonly projects: ReadonlyMap<string, ReadChoice> | null;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortedNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((item): item is string => typeof item === "string" && VARIABLE_NAME.test(item))) return null;
  return [...new Set(value)].sort();
}

function isChoiceKind(value: unknown): value is VariablesChoice["pass"] {
  return typeof value === "string" && Object.hasOwn(CHOICE_KEYS, value);
}

export function parseChoice(value: unknown): ReadChoice {
  if (!isPlainRecord(value) || !isChoiceKind(value.pass)) return null;
  const allowed = CHOICE_KEYS[value.pass];
  if (!Object.keys(value).every((key) => allowed.includes(key))) return null;
  if (value.pass === "none") return { pass: "none" };
  if (value.pass === "only") {
    const names = sortedNames(value.names);
    return names ? { pass: "only", names } : null;
  }
  if (value.except === undefined) return { pass: "all" };
  const except = sortedNames(value.except);
  if (!except) return null;
  return except.length ? { pass: "all", except } : { pass: "all" };
}

const NOTHING_READABLE: ReadVariables = { everyBox: null, projects: null };

export function isReadableVariablesPart(variables: unknown): boolean {
  return variables === undefined || (isPlainRecord(variables) && Object.keys(variables).every((key) => PART_KEYS.has(key)));
}

export function parseVariables(variables: unknown): ReadVariables {
  if (!isReadableVariablesPart(variables)) return NOTHING_READABLE;
  const part = (variables ?? {}) as Record<string, unknown>;
  const everyBox = part.everyBox === undefined ? EVERY_VARIABLE : parseChoice(part.everyBox);
  if (part.projects === undefined) return { everyBox, projects: new Map() };
  if (!isPlainRecord(part.projects)) return { everyBox, projects: null };
  return { everyBox, projects: new Map(Object.entries(part.projects).map(([id, choice]) => [id, parseChoice(choice)])) };
}

export function choiceFor(box: Pick<AccessBox, "threadId" | "projectId">, variables: unknown): ReadChoice {
  const read = parseVariables(variables);
  if (box.threadId === SPARES_THREAD || !box.projectId) return read.everyBox;
  if (!read.projects) return null;
  return read.projects.has(box.projectId) ? read.projects.get(box.projectId)! : read.everyBox;
}

export function passes(choice: ReadChoice, name: string): boolean {
  if (!choice || choice.pass === "none") return false;
  if (choice.pass === "only") return choice.names.includes(name);
  return !choice.except?.includes(name);
}

export function listedNames(choice: ReadChoice): readonly string[] {
  if (choice?.pass === "only") return choice.names;
  if (choice?.pass === "all") return choice.except ?? [];
  return [];
}

export function choiceWithName(choice: VariablesChoice, name: string, passed: boolean): VariablesChoice {
  if (choice.pass === "none") return choice;
  const listed = new Set(listedNames(choice));
  const list = choice.pass === "only" ? passed : !passed;
  if (list) listed.add(name);
  else listed.delete(name);
  const names = [...listed].sort();
  if (choice.pass === "only") return { pass: "only", names };
  return names.length ? { pass: "all", except: names } : { pass: "all" };
}

export function choiceWords(choice: ReadChoice): string {
  if (!choice) return "cannot be read";
  if (choice.pass === "none") return "no variables";
  if (choice.pass === "only") return choice.names.length ? `only ${choice.names.join(", ")}` : "only the listed variables, and none is listed";
  return choice.except?.length ? `every variable but ${choice.except.join(", ")}` : "every variable";
}

function partOf(everyBox: ReadChoice | undefined, projects: Record<string, unknown>): VariablesConfig | undefined {
  const read = parseChoice(everyBox);
  const isDefault = read?.pass === "all" && !read.except;
  const part = {
    ...(everyBox === undefined || isDefault ? {} : { everyBox }),
    ...(Object.keys(projects).length ? { projects } : {}),
  } as VariablesConfig;
  return Object.keys(part).length ? part : undefined;
}

export function withChoice(variables: unknown, projectId: string | null, choice: VariablesChoice | undefined): VariablesConfig | undefined {
  if (!isReadableVariablesPart(variables)) return variables as VariablesConfig;
  const part = (variables ?? {}) as Record<string, unknown>;
  if (projectId === null) {
    const projects = part.projects === undefined ? {} : (part.projects as Record<string, unknown>);
    if (!isPlainRecord(projects)) return { ...part, everyBox: choice ?? EVERY_VARIABLE } as VariablesConfig;
    return partOf(choice ?? EVERY_VARIABLE, projects);
  }
  if (part.projects !== undefined && !isPlainRecord(part.projects)) return variables as VariablesConfig;
  const projects = { ...(part.projects as Record<string, unknown> | undefined) };
  if (choice) projects[projectId] = choice;
  else delete projects[projectId];
  return partOf(part.everyBox as ReadChoice | undefined, projects);
}

const REPAIR_WHOLE_SETTING = "Put it right with bb box config show and bb box config apply.";

function repairOfOne(read: ReadVariables): string {
  if (!read.everyBox) return "Put it right with the menu for Every box on the Variables page, or with bb box variables set --every-box and --all, --only or --none.";
  const [id] = [...read.projects!].find(([, choice]) => !choice)!;
  return `Put it right with that project's menu on the Variables page, or with bb box variables set --project ${id} and --all, --only, --none or --follow.`;
}

export function unreadableVariablesLine(variables: unknown): string | null {
  const read = parseVariables(variables);
  if (!read.everyBox && !read.projects) return `BB Box cannot read the Variables setting, so boxes get none of BB's variables. ${REPAIR_WHOLE_SETTING}`;
  const broken: string[] = [];
  if (!read.everyBox) broken.push("the choice for every box");
  if (!read.projects) broken.push("the projects' choices");
  else for (const [id, choice] of read.projects) if (!choice) broken.push(`the choice of project ${id}`);
  if (!broken.length) return null;
  const oneChoice = broken.length === 1 && read.projects !== null;
  return `BB Box cannot read ${broken.join(" and ")} in the Variables setting, so the boxes under ${oneChoice ? "it" : "them"} get none of BB's variables. ${oneChoice ? repairOfOne(read) : REPAIR_WHOLE_SETTING}`;
}

export function filterAccess(box: AccessBox, access: RawAccess, variables: unknown): FilteredAccess {
  if (box.threadId === OPERATOR_THREAD || box.usersMachine === true) {
    return { ...access, notPassed: [] };
  }
  const choice = choiceFor(box, variables);
  const passed = (name: string) => passes(choice, name);
  const names = access.names.filter(passed);
  const allOf = access.allOf.map((group) => group.filter(passed)).filter((group) => group.length > 0);
  const project = access.project ? { id: access.project.id, names: access.project.names.filter(passed) } : undefined;
  const given = [...access.names, ...access.allOf.flat(), ...(access.project?.names ?? [])];
  return {
    names,
    allOf,
    ...(project ? { project } : {}),
    notPassed: [...new Set(given.filter((name) => !passed(name)))].sort(),
    known: access.known,
  };
}

export function unpassedVariablesLine(names: readonly string[]): string {
  return names.length ? `BB has these variables that this box's commands do not get: ${names.join(", ")}.` : "";
}
