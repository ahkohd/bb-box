import { LABELS } from "./cli.ts";

export const STANDARD_IMAGE_NAME = /^bbbox\/linux(?:-desktop(?:-wayland)?)?:\d+(?:-arm64)?$/;

export const CUSTOM_IMAGE_KEEPS = [LABELS.imageVersion, "bbbox.fork-hold"] as const;

export function builtByBbBox(ref: string, labels: Readonly<Record<string, unknown>>): boolean {
  const builtAs = labels[LABELS.builtAs];
  return typeof builtAs === "string" ? builtAs === ref : STANDARD_IMAGE_NAME.test(ref);
}
