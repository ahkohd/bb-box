import { PRODUCT } from "../../brand.ts";
import type { BackendPart, FieldDescriptor, FieldProblem, ParsedBackend } from "../types.ts";
import { PLUGIN_SUPPORTED_KINDS } from "./contract.ts";

export const PLUGIN_KINDS = PLUGIN_SUPPORTED_KINDS;

export interface PluginConfig {
  readonly pluginId: string;
  readonly waitLimitSeconds: number;
}

export const PLUGIN_DEFAULTS = {
  waitLimitSeconds: 600,
} as const;

export const PLUGIN_WAIT_LIMIT_RANGE = { least: 1, most: 86_400 } as const;

export const PLUGIN_KEYS = {
  pluginId: "plugin-id",
  waitLimitSeconds: "wait-limit-seconds",
} as const;

export const PLUGIN_FIELDS: Readonly<Record<string, FieldDescriptor>> = {
  [PLUGIN_KEYS.pluginId]: {
    type: "string",
    label: "Provider plugin",
    description: `The BB plugin ID that supplies machines to ${PRODUCT} through provider plugin contract v1.`,
    group: "connection",
  },
  [PLUGIN_KEYS.waitLimitSeconds]: {
    type: "number",
    label: "Queue wait limit (seconds)",
    description: `How long ${PRODUCT} waits for a queued machine before cancelling the ticket and refusing the acquire.`,
    group: "boxes",
    default: PLUGIN_DEFAULTS.waitLimitSeconds,
  },
};

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

function text(values: Readonly<Record<string, unknown>>, key: string): string {
  const value = values[key];
  return typeof value === "string" ? value.trim() : "";
}

function number(values: Readonly<Record<string, unknown>>, key: string, fallback: number): number {
  const value = values[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

export function parsePluginPart(part: BackendPart): ParsedBackend<PluginConfig> {
  const values = part.fields;
  const problems: FieldProblem[] = [];
  const problem = (path: string, message: string) => problems.push({ path, message });

  const pluginId = text(values, PLUGIN_KEYS.pluginId);
  if (!pluginId) {
    problem(PLUGIN_KEYS.pluginId, "Provider plugin: set the provider plugin ID.");
  } else if (pluginId === "bb-box") {
    problem(PLUGIN_KEYS.pluginId, "Provider plugin: BB Box cannot be its own provider plugin.");
  } else if (!PLUGIN_ID_PATTERN.test(pluginId)) {
    problem(PLUGIN_KEYS.pluginId, "Provider plugin: use a valid BB plugin ID with lower-case letters, digits and hyphens.");
  }

  const waitLimitSeconds = number(values, PLUGIN_KEYS.waitLimitSeconds, PLUGIN_DEFAULTS.waitLimitSeconds);
  if (!Number.isInteger(waitLimitSeconds) || waitLimitSeconds < PLUGIN_WAIT_LIMIT_RANGE.least || waitLimitSeconds > PLUGIN_WAIT_LIMIT_RANGE.most) {
    problem(
      PLUGIN_KEYS.waitLimitSeconds,
      `Provider plugin: queue wait limit must be a whole number of seconds from ${PLUGIN_WAIT_LIMIT_RANGE.least} to ${PLUGIN_WAIT_LIMIT_RANGE.most}.`,
    );
  }

  if (problems.length) return { ok: false, problems };
  return { ok: true, config: { pluginId, waitLimitSeconds } };
}
