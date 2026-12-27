import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { VariablesChoice } from "../core/document.ts";
import { EVERY_VARIABLE, GIT_VARIABLE_NAMES, choiceWithName, choiceWords, isReadableVariablesPart, listedNames, parseVariables, passes, unreadableVariablesLine, type ReadChoice } from "../core/variables.ts";
import type { ConfigState, Contract, VariablesState } from "../plugin/contract.ts";
import { switchKey, useSettings } from "./settings-context.tsx";
import { Card, Group, RowControl, RowNote, Rows, SavedTick } from "./settings-parts.tsx";
import { choiceOfText, variablesPath } from "./settings-paths.ts";
import { plural } from "./settings-status.ts";

type ChoiceKind = VariablesChoice["pass"] | "same";

const CHOICE_LABELS: Readonly<Record<ChoiceKind, string>> = {
  same: "Same as every box",
  all: "All",
  only: "Only listed",
  none: "None",
};

type VariablesRead = { readonly state: "reading" } | { readonly state: "read"; readonly data: VariablesState } | { readonly state: "unread" };

function useVariablesState(revision: number): VariablesRead {
  const rpc = useRpc<Contract>();
  const [read, setRead] = useState<VariablesRead>({ state: "reading" });
  useEffect(() => {
    let current = true;
    rpc.call("variables.state", { fresh: true }).then(
      (data) => current && setRead({ state: "read", data }),
      () => current && setRead({ state: "unread" }),
    );
    return () => {
      current = false;
    };
  }, [rpc, revision]);
  return read;
}

function chosenKind(choice: ReadChoice | undefined): ChoiceKind | "" {
  if (choice === undefined) return "same";
  return choice ? choice.pass : "";
}

function choiceOfKind(kind: ChoiceKind): VariablesChoice | undefined {
  if (kind === "same") return undefined;
  if (kind === "only") return { pass: "only", names: [...GIT_VARIABLE_NAMES].sort() };
  return { pass: kind };
}

function shortChoiceWords(choice: ReadChoice): string {
  if (!choice) return "cannot be read";
  if (choice.pass === "none") return "no variables";
  if (choice.pass === "only") return `only ${plural(choice.names.length, "variable")}`;
  return choice.except?.length ? `all but ${plural(choice.except.length, "variable")}` : "every variable";
}

export function variablesSummary(state: ConfigState): string {
  const stored = state.document.variables;
  if (unreadableVariablesLine(stored)) return "Cannot be read";
  const { everyBox, projects } = parseVariables(stored);
  const own = projects?.size ?? 0;
  if (!own) return everyBox?.pass === "all" && !everyBox.except ? "Every variable" : `Every box: ${shortChoiceWords(everyBox)}`;
  return `Every box: ${shortChoiceWords(everyBox)}, ${plural(own, "project")} with ${own === 1 ? "its" : "their"} own choice`;
}

interface ScopeProps {
  readonly projectId: string | null;
  readonly title: string;
  readonly description?: string;
  readonly names: readonly string[];
  readonly readable: boolean;
  readonly origin: (name: string) => string;
}

function ScopeCard({ projectId, title, description, names, readable, origin }: ScopeProps) {
  const { state, instant, writes } = useSettings();
  const stored = parseVariables(state.document.variables);
  const key = switchKey.variablesChoice(projectId);
  const pending = instant.pendingValue<string>(key);
  const everyBoxPending = instant.pendingValue<string>(switchKey.variablesChoice(null));
  const everyBox: ReadChoice = everyBoxPending === undefined ? stored.everyBox : (choiceOfText(everyBoxPending) ?? EVERY_VARIABLE);
  const storedOwn = stored.projects?.has(projectId ?? "") ? stored.projects.get(projectId!)! : undefined;
  const own: ReadChoice | undefined = projectId === null ? everyBox : pending === undefined ? storedOwn : choiceOfText(pending);
  const scope = projectId === null ? "every box" : title;
  const save = (choice: VariablesChoice | undefined, what: string) => void instant.run(writes.variablesChoice(state, projectId, choice, what));
  const listed = own ? listedNames(own) : [];
  const shown = readable ? names : [];
  const others = listed.filter((name) => !shown.includes(name));
  const listing = own && own.pass !== "none" ? own : null;
  return (
    <Group title={title} description={description} action={<SavedTick show={instant.isSaved(key)} />}>
      <Card>
        <Rows>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-2.5 text-xs text-foreground">
            <span className="min-w-0 flex-1">Variables that pass</span>
            <Select value={chosenKind(own)} disabled={instant.pending !== null} onValueChange={(kind) => kind !== chosenKind(own) && save(choiceOfKind(kind as ChoiceKind), `The variables for ${scope}`)}>
              <SelectTrigger className="h-8 w-full text-xs sm:w-44" aria-label={`Variables for ${scope}`} data-draft-path={variablesPath(projectId)}>
                <SelectValue placeholder="Cannot be read" />
              </SelectTrigger>
              <SelectContent>
                {(projectId === null ? (["all", "only", "none"] as const) : (["same", "all", "only", "none"] as const)).map((kind) => (
                  <SelectItem key={kind} value={kind} className="text-xs">
                    {CHOICE_LABELS[kind]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {own === undefined ? <p className="px-4 py-2.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">Same as every box: {choiceWords(everyBox)}.</p> : null}
          {own?.pass === "none" ? <p className="px-4 py-2.5 text-xs text-muted-foreground">None of BB's variables pass, the Git names included.</p> : null}
          {listing && !readable ? <p className="px-4 py-2.5 text-xs text-muted-foreground">BB did not answer for these variable names.</p> : null}
          {listing && readable && !shown.length && !others.length ? <p className="px-4 py-2.5 text-xs text-muted-foreground">BB has no variables here.</p> : null}
          {listing
            ? shown.map((name) => (
                <label key={name} className="flex items-start justify-between gap-4 px-4 py-2.5 text-xs text-foreground">
                  <span className="min-w-0 flex-1">
                    <span className="block [overflow-wrap:anywhere] font-mono text-foreground">{name}</span>
                    <span className="mt-0.5 block leading-snug text-subtle-foreground">{origin(name)}</span>
                  </span>
                  <RowControl>
                    <Switch
                      aria-label={`Pass ${name} to ${scope}`}
                      checked={passes(listing, name)}
                      aria-disabled={instant.pending !== null || undefined}
                      onCheckedChange={(on) => save(choiceWithName(listing, name, on), on ? `Pass ${name} to ${scope}` : `Stop passing ${name} to ${scope}`)}
                    />
                  </RowControl>
                </label>
              ))
            : null}
          {listing
            ? others.map((name) => (
                <div key={name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-2.5 text-xs">
                  <span className="min-w-0 flex-1">
                    <span className="block [overflow-wrap:anywhere] font-mono text-muted-foreground">{name}</span>
                    <span className="mt-0.5 block leading-snug text-subtle-foreground">
                      {readable ? "Not in BB now" : listing.pass === "only" ? "Listed to pass" : "Left out"}
                    </span>
                  </span>
                  <Button type="button" variant="outline" size="sm" className="h-7 shrink-0" aria-label={`Remove ${name} from ${scope}`} disabled={instant.pending !== null} onClick={() => save(choiceWithName(listing, name, listing.pass === "all"), `Remove ${name}`)}>
                    Remove
                  </Button>
                </div>
              ))
            : null}
        </Rows>
      </Card>
      <RowNote note={instant.note(key)} />
    </Group>
  );
}

export function VariablesOptions() {
  const { state } = useSettings();
  const read = useVariablesState(state.document.revision);
  if (read.state === "reading") {
    return (
      <Card>
        <p className="px-4 py-3 text-xs text-muted-foreground">Reading BB's projects and variables.</p>
      </Card>
    );
  }
  const data = read.state === "read" ? read.data : null;
  const stored = state.document.variables;
  const unreadable = unreadableVariablesLine(stored);
  const projects = data?.projects ?? [];
  const listedProjects = new Set(projects.map((project) => project.id));
  const storedProjects = parseVariables(stored).projects;
  const extra = [...(storedProjects?.keys() ?? [])].filter((id) => !listedProjects.has(id)).sort();
  const projectsReadable = data?.projectsReadable ?? false;
  const unanswered = !data || !data.readable ? "BB did not list its variable names." : !projectsReadable ? "BB did not list its projects." : null;
  const gitNames: ReadonlySet<string> = new Set(GIT_VARIABLE_NAMES);
  const originOf = (name: string, projectNames: readonly string[]) =>
    projectNames.includes(name) ? "Project variable" : data?.systemNames.includes(name) ? "Machine variable" : gitNames.has(name) ? "Built-in Git" : "Project variable";
  return (
    <div className="space-y-6">
      {[unreadable, unanswered].map((line) =>
        line ? (
          <p key={line} role="status" className="rounded-lg border border-warning/40 bg-warning/5 px-4 py-3 text-xs text-warning-text [overflow-wrap:anywhere]">
            {line}
          </p>
        ) : null,
      )}
      {isReadableVariablesPart(stored) ? (
        <>
          <ScopeCard projectId={null} title="Every box" names={data?.everyBoxNames ?? []} readable={data?.readable ?? false} origin={(name) => originOf(name, [])} />
          {storedProjects
            ? projects.map((project) => (
                <ScopeCard key={project.id} projectId={project.id} title={project.name} names={project.names} readable={project.readable} origin={(name) => originOf(name, project.projectNames)} />
              ))
            : null}
          {extra.map((id) => (
            <ScopeCard key={id} projectId={id} title={projectsReadable ? "A project no longer in BB" : id} description={projectsReadable ? id : undefined} names={[]} readable={projectsReadable} origin={() => ""} />
          ))}
        </>
      ) : null}
    </div>
  );
}
