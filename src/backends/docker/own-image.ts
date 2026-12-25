import { LABELS } from "./cli.ts";

export const CUSTOM_IMAGE_KEEPS = [LABELS.imageVersion, "bbbox.fork-hold"] as const;

function fullName(ref: string): string {
  const short = ref.replace(/^docker\.io\//, "").replace(/^library\//, "");
  return /[:@][^/]*$/.test(short) ? short : `${short}:latest`;
}

export function builtByBbBox(ref: string, labels: Readonly<Record<string, unknown>>): boolean {
  const builtAs = labels[LABELS.builtAs];
  return typeof builtAs !== "string" || fullName(builtAs) === fullName(ref);
}
