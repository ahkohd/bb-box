import { LabelledOwner, longestSiblingName, type OwnerNaming } from "../labelled-owner.ts";

export const FIRST_PLUGIN_BACKEND_ID = "plugin";

const PLUGIN_NAMING: OwnerNaming = {
  firstBackendId: FIRST_PLUGIN_BACKEND_ID,
  firstTailnetPrefix: "bb-box-plg-",
  siblingTailnetPrefix: "bb-box-plgb-",
};

export class PluginOwner extends LabelledOwner {
  constructor(backendId: string, installId: string) {
    super(backendId, installId, PLUGIN_NAMING);
  }
}

export const LONGEST_PLUGIN_BACKEND_NAME = longestSiblingName(PLUGIN_NAMING.siblingTailnetPrefix);
