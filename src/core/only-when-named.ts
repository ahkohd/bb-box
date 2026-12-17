import type { DoctorCheck } from "../backends/types.ts";
import { listWords } from "./device.ts";
import { backendOffersKind } from "./document.ts";

export interface NamedOnlyBackend {
  readonly id: string;
  readonly label: string;
  readonly onlyWhenNamed: boolean;
  readonly kinds?: readonly string[];
  readonly warm?: Readonly<Record<string, number>>;
}

export function withOnlyWhenNamed<T extends NamedOnlyBackend>(backends: readonly T[]): T[] {
  return backends.filter((backend) => backend.onlyWhenNamed);
}

export function onlyWhenNamedWords(backend: Pick<NamedOnlyBackend, "id">): string {
  return `${backend.id} is offered only when named.`;
}

function pausedWarm(backend: NamedOnlyBackend): string[] {
  return Object.entries(backend.warm ?? {})
    .filter(([kind, count]) => count > 0 && backendOffersKind({ kinds: backend.kinds }, kind))
    .map(([kind]) => kind);
}

export function onlyWhenNamedChecks(backends: readonly NamedOnlyBackend[]): DoctorCheck[] {
  return withOnlyWhenNamed(backends).map((backend): DoctorCheck => {
    const paused = pausedWarm(backend);
    const warm = paused.length ? ` Its warm ${listWords(paused)} ${paused.length === 1 ? "count is" : "counts are"} kept, unused, while it is offered only when named.` : "";
    return {
      id: `only-when-named.${backend.id}`,
      name: `Placement of ${backend.label}`,
      status: "ok",
      detail: `${backend.id} is offered only when named: unnamed acquires, spares, warm boxes and fallbacks skip it.${warm}`,
      fix: null,
    };
  });
}

export function namedOnlyRefusal(kind: string, providers: readonly string[]): { readonly person: string; readonly agent: string } {
  const names = providers.join(", ");
  const verb = providers.length === 1 ? "is" : "are";
  const agent = `No provider for ${kind} takes unnamed acquires: ${listWords([...providers])} ${verb} offered only when named.`;
  const person = `No provider for ${kind} takes unnamed acquires. ${names} ${verb} offered only when named; give --on <provider> or choose a provider in the form.`;
  return { person, agent };
}

export function namedOnlyKindLine(providers: readonly string[]): string {
  return `Offered only by naming a backend: ${providers.join(", ")}.`;
}
