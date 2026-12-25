import { createHash } from "node:crypto";
import { LABELS } from "./cli.ts";

export const CUSTOM_IMAGE_KEEPS = [LABELS.imageVersion, "bbbox.fork-hold"] as const;

export const IMAGE_CONTENTS_FORMAT =
  '{{json .RootFS.Layers}}{{with .Author}}Author{{json .}}{{end}}{{with .Config}}{{with .User}}User{{json .}}{{end}}{{with .ExposedPorts}}ExposedPorts{{json .}}{{end}}{{with .Env}}Env{{json .}}{{end}}{{with .Entrypoint}}Entrypoint{{json .}}{{end}}{{with .Cmd}}Cmd{{json .}}{{end}}{{with .Volumes}}Volumes{{json .}}{{end}}{{with .WorkingDir}}WorkingDir{{json .}}{{end}}{{with .OnBuild}}OnBuild{{json .}}{{end}}{{with .StopSignal}}StopSignal{{json .}}{{end}}{{with .Healthcheck}}Healthcheck{{json .}}{{end}}{{with .Shell}}Shell{{json .}}{{end}}{{range $key, $value := .Labels}}{{if not (or (eq $key "bbbox.image-record") (eq $key "bbbox.built-as") (eq $key "bbbox.built-contents"))}}{{json $key}}{{json $value}}{{end}}{{end}}{{end}}';

function fullName(ref: string): string {
  const short = ref.replace(/^docker\.io\//, "").replace(/^library\//, "");
  return /[:@][^/]*$/.test(short) ? short : `${short}:latest`;
}

export function builtByBbBox(ref: string, labels: Readonly<Record<string, unknown>>, contents: string): boolean {
  const builtContents = labels[LABELS.builtContents];
  if (typeof builtContents === "string") return builtContents === createHash("sha256").update(contents).digest("hex");
  const builtAs = labels[LABELS.builtAs];
  return typeof builtAs !== "string" || fullName(builtAs) === fullName(ref);
}
