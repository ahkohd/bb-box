import { PRODUCT } from "../../brand.ts";
import type { BackendDriver } from "../types.ts";
import { PluginBackend } from "./backend.ts";
import { PLUGIN_FIELDS, PLUGIN_KEYS, PLUGIN_KINDS, parsePluginPart, type PluginConfig } from "./config.ts";
import { LONGEST_PLUGIN_BACKEND_NAME } from "./owner.ts";

export const pluginDriver: BackendDriver<PluginConfig> = {
  type: "plugin",
  label: "Provider plugin",
  description: `Machines supplied by another BB plugin through ${PRODUCT}'s provider plugin contract v1.`,
  nature: "virtual",
  form: "VM",
  kinds: PLUGIN_KINDS,
  fields: PLUGIN_FIELDS,
  setup: {
    guide: "docs/guide/plugin-backends.md",
    scripts: [],
    needs: `An installed BB plugin that implements ${PRODUCT}'s provider plugin contract v1.`,
  },
  parse: parsePluginPart,
  several: (fields) => {
    const raw = fields[PLUGIN_KEYS.pluginId];
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  },
  keepsIdentityWhileInUse: true,
  longestName: LONGEST_PLUGIN_BACKEND_NAME,
  create: (config, context) => new PluginBackend(config, context),
};
