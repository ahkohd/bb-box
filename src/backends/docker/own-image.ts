import { createHash } from "node:crypto";
import { LABELS } from "./cli.ts";

export const CUSTOM_IMAGE_KEEPS = [LABELS.imageVersion, "bbbox.fork-hold"] as const;

export const IMAGE_CONTENTS_FORMAT =
  '{{json .RootFS.Layers}}{{with .Config}}{{json .User}}{{json .ExposedPorts}}{{json .Env}}{{json .Entrypoint}}{{json .Cmd}}{{json .Volumes}}{{json .WorkingDir}}{{json .OnBuild}}{{json .StopSignal}}{{json .Healthcheck}}{{json .Shell}}{{range $key, $value := .Labels}}{{if not (or (eq $key "bbbox.image-record") (eq $key "bbbox.built-as") (eq $key "bbbox.built-contents"))}}{{json $key}}{{json $value}}{{end}}{{end}}{{end}}';

function fullName(ref: string): string {
  const short = ref.replace(/^docker\.io\//, "").replace(/^library\//, "");
  return /[:@][^/]*$/.test(short) ? short : `${short}:latest`;
}

function isUnchangedSinceItsBuild(labels: Readonly<Record<string, unknown>>, contents: string): boolean {
  return labels[LABELS.builtContents] === createHash("sha256").update(contents).digest("hex");
}

export function builtByBbBox(ref: string, labels: Readonly<Record<string, unknown>>, contents: string): boolean {
  const builtAs = labels[LABELS.builtAs];
  return typeof builtAs !== "string" || fullName(builtAs) === fullName(ref) || isUnchangedSinceItsBuild(labels, contents);
}
