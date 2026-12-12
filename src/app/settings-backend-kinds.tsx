import { useId } from "react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { BackendConfig } from "../core/document.ts";
import type { DriverView } from "../plugin/configuration.ts";
import { switchKey, useSettings } from "./settings-context.tsx";
import { Card, Group, RowControl, RowNote, Rows, SavedTick } from "./settings-parts.tsx";
import { backendKindsPath } from "./settings-paths.ts";
import { kindName } from "./settings-status.ts";

export const KINDS_DESCRIPTION = "It offers every kind it can while each is on. Turn a kind off to have the next backend in the list make it instead.";

export const LAST_KIND_STAYS_ON = "A backend offers at least one kind. Turn the backend off instead.";

export function offersWords(kinds: readonly string[], canOffer: readonly string[]): string {
  if (!kinds.length) return "every kind it can";
  return `${kinds.length} of ${canOffer.length} kinds`;
}

export function kindsAfter(offered: readonly string[], canOffer: readonly string[], kind: string, on: boolean): readonly string[] {
  const now = offered.length ? offered : canOffer;
  const next = canOffer.filter((each) => (each === kind ? on : now.includes(each)));
  return next.length === canOffer.length ? [] : next;
}

export function BackendKinds({ config, driver, label }: { config: BackendConfig; driver: DriverView; label: string }) {
  const { state, instant, writes } = useSettings();
  const lastKindId = useId();
  const key = switchKey.backendKinds(config.id);
  const offered = instant.pendingValue<readonly string[]>(key) ?? config.kinds ?? [];
  const canOffer = driver.offerable;
  const offers = (kind: string) => !offered.length || offered.includes(kind);
  const onCount = canOffer.filter(offers).length;
  const nameOf = (kind: string) => {
    const info = state.kinds.find((each) => each.id === kind);
    return info ? kindName(state.kinds, info) : kind;
  };
  const choose = (kind: string, on: boolean) => {
    const next = kindsAfter(offered, canOffer, kind, on);
    void instant.run(writes.backendKinds(state, config, next, on ? `${label} offers ${nameOf(kind)}` : `${label} no longer offers ${nameOf(kind)}`, (kinds) => offersWords(kinds, canOffer)));
  };
  if (canOffer.length < 2) return null;
  return (
    <Group title="Kinds" description={KINDS_DESCRIPTION} action={<SavedTick show={instant.isSaved(key)} />}>
      <Card>
        <Rows>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-xs" data-draft-path={backendKindsPath(config.id)}>
            <span className="text-muted-foreground">Offers</span>
            <span className="text-foreground">{offered.length ? `${offersWords(offered, canOffer)} only` : "Every kind it can"}</span>
          </div>
          {canOffer.map((kind) => {
            const on = offers(kind);
            const last = on && onCount === 1;
            return (
              <label key={kind} className="flex items-center justify-between gap-4 px-4 py-2.5 text-xs text-foreground">
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="break-words">{nameOf(kind)}</span>
                  {last ? (
                    <span id={lastKindId} className="text-muted-foreground">
                      {LAST_KIND_STAYS_ON}
                    </span>
                  ) : null}
                </span>
                <RowControl>
                  <Switch
                    aria-label={`${label} offers ${nameOf(kind)}`}
                    checked={on}
                    aria-describedby={last ? lastKindId : undefined}
                    className={cn(last && "cursor-not-allowed opacity-50")}
                    aria-disabled={last || instant.pending !== null || undefined}
                    onCheckedChange={(next) => !last && choose(kind, next)}
                  />
                </RowControl>
              </label>
            );
          })}
        </Rows>
      </Card>
      <RowNote note={instant.note(key)} />
    </Group>
  );
}
