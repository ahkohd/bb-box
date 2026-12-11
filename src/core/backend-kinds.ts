import type { DoctorCheck } from "../backends/types.ts";
import { listWords } from "./device.ts";

export interface BackendKinds {
  readonly id: string;
  readonly label: string;
  readonly kinds: readonly string[];
  readonly warm?: Readonly<Record<string, number>>;
}

export function withKindsSet<T extends BackendKinds>(backends: readonly T[]): T[] {
  return backends.filter((backend) => backend.kinds.length > 0);
}

export function kindsSetWords(backend: BackendKinds): string {
  return `${backend.id} offers ${backend.kinds.join(", ")} (set in its kinds field).`;
}

export function kindsSetForAgent(name: string, kinds: readonly string[]): string {
  return `${name} makes only ${listWords([...kinds])} boxes.`;
}

function unusedWarm(backend: BackendKinds): string[] {
  return Object.entries(backend.warm ?? {})
    .filter(([kind, count]) => count > 0 && !backend.kinds.includes(kind))
    .map(([kind]) => kind);
}

export function kindsSetChecks(backends: readonly BackendKinds[]): DoctorCheck[] {
  return withKindsSet(backends).map((backend): DoctorCheck => {
    const unused = unusedWarm(backend);
    const warm = unused.length ? ` Its warm ${listWords(unused)} ${unused.length === 1 ? "count is" : "counts are"} kept, unused, while it does not offer ${unused.length === 1 ? "that kind" : "those kinds"}.` : "";
    return { id: `kinds.${backend.id}`, name: `Kinds of ${backend.label}`, status: "ok", detail: `${kindsSetWords(backend)} Other kinds come from the next backend that offers them.${warm}`, fix: null };
  });
}
