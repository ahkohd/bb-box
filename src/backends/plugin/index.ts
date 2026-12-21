import { PRODUCT } from "../../brand.ts";
import type { BackendDriver } from "../types.ts";
import { PluginBackend } from "./backend.ts";
import { PLUGIN_FIELDS, PLUGIN_KINDS, parsePluginPart, type PluginConfig } from "./config.ts";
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
  several: () => null,
  longestName: LONGEST_PLUGIN_BACKEND_NAME,
  create: (config, context) => new PluginBackend(config, context),
};
