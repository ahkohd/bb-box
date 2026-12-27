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

const OPERATOR_THREAD = "operator";
const SPARES_THREAD = "spare";
const GIT_VARIABLE_SET: ReadonlySet<string> = new Set(GIT_VARIABLE_NAMES);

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isGitVariableName(name: string): boolean {
  return GIT_VARIABLE_SET.has(name);
}

function allowedNamesFor(box: AccessBox, variables: unknown): Set<string> {
  if (box.threadId === SPARES_THREAD || !box.projectId) return new Set(GIT_VARIABLE_NAMES);
  if (!isPlainRecord(variables) || !Object.hasOwn(variables, box.projectId)) return new Set(GIT_VARIABLE_NAMES);
  const entry = variables[box.projectId];
  if (!isPlainRecord(entry)) return new Set(GIT_VARIABLE_NAMES);
  if (entry.git !== undefined && typeof entry.git !== "boolean") return new Set(GIT_VARIABLE_NAMES);
  if (entry.names !== undefined) {
    if (!Array.isArray(entry.names)) return new Set(GIT_VARIABLE_NAMES);
    if (!entry.names.every((item) => typeof item === "string" && VARIABLE_NAME.test(item))) return new Set(GIT_VARIABLE_NAMES);
  }
  const allowed = new Set<string>();
  if (entry.git !== false) for (const name of GIT_VARIABLE_NAMES) allowed.add(name);
  if (Array.isArray(entry.names)) for (const name of entry.names as string[]) allowed.add(name);
  return allowed;
}

export function filterAccess(box: AccessBox, access: RawAccess, variables: unknown): FilteredAccess {
  if (box.threadId === OPERATOR_THREAD || box.usersMachine === true) {
    return { ...access, notPassed: [] };
  }
  const allowed = allowedNamesFor(box, variables);
  const names = access.names.filter((name) => allowed.has(name));
  const allOf = access.allOf.map((group) => group.filter((name) => allowed.has(name))).filter((group) => group.length > 0);
  const project = access.project ? { id: access.project.id, names: access.project.names.filter((name) => allowed.has(name)) } : undefined;
  const notPassed = new Set<string>();
  for (const name of access.names) if (!allowed.has(name)) notPassed.add(name);
  for (const group of access.allOf) for (const name of group) if (!allowed.has(name)) notPassed.add(name);
  for (const name of access.project?.names ?? []) if (!allowed.has(name)) notPassed.add(name);
  return {
    names,
    allOf,
    ...(project ? { project } : {}),
    notPassed: [...notPassed].sort(),
    known: access.known,
  };
}

export function unpassedVariablesLine(names: readonly string[]): string {
  return names.length ? `BB has these variables that this box's commands do not get: ${names.join(", ")}.` : "";
}

export function variablesNoticeNames(
  configured: boolean,
  systemNames: readonly string[],
  projectOwnNames: readonly (readonly string[])[],
): string[] {
  if (configured) return [];
  const names = new Set<string>();
  for (const name of systemNames) if (!GIT_VARIABLE_SET.has(name)) names.add(name);
  for (const own of projectOwnNames) for (const name of own) if (!GIT_VARIABLE_SET.has(name)) names.add(name);
  return [...names].sort();
}

export function variablesNoticeLogLine(names: readonly string[]): string {
  return `Boxes' commands get Git access by default and only the variables named per project. BB has these variables that boxes' commands do not get: ${names.join(", ")}. Choose them in BB Box's settings under Variables, or with bb box variables set.`;
}
