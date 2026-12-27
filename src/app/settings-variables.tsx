import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { isGitVariableName } from "../core/variables.ts";
import type { ConfigState, Contract, ExtraProjectVariablesState, ProjectVariablesState, VariablesState } from "../plugin/contract.ts";
import { switchKey, useSettings } from "./settings-context.tsx";
import { Card, Group, RowControl, RowNote, Rows, SavedTick } from "./settings-parts.tsx";
import { variablesGitPath, variablesNamesPath } from "./settings-paths.ts";
import { plural } from "./settings-status.ts";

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

function namesCountWords(names: readonly string[]): string {
  return names.length ? plural(names.length, "variable") : "no extra variables";
}

export function variablesSummary(state: ConfigState): string {
  const entries = Object.values(state.document.variables ?? {});
  const namedProjects = entries.filter((entry) => (entry.names?.length ?? 0) > 0);
  const totalNames = namedProjects.reduce((sum, entry) => sum + (entry.names?.length ?? 0), 0);
  const gitOff = entries.filter((entry) => entry.git === false).length;
  const parts: string[] = [];
  if (totalNames > 0) parts.push(`${plural(totalNames, "name")} across ${plural(namedProjects.length, "project")}`);
  if (gitOff > 0) parts.push(`Git access off for ${plural(gitOff, "project")}`);
  return parts.length ? parts.join(", ") : "Git access only";
}

function variableOrigin(name: string, project: ProjectVariablesState): string {
  return project.projectNames.includes(name) ? "Project variable" : project.systemNames.includes(name) ? "Machine variable" : "Built-in Git";
}

function ProjectVariablesCard({ project }: { project: ProjectVariablesState }) {
  const { state, instant, writes } = useSettings();
  const stored = state.document.variables?.[project.id];
  const namesKey = switchKey.variablesNames(project.id);
  const gitKey = switchKey.variablesGit(project.id);
  const selectedNames = instant.pendingValue<readonly string[]>(namesKey) ?? stored?.names ?? [];
  const gitOn = instant.pendingValue<boolean>(gitKey) ?? stored?.git !== false;
  const missingSet = new Set(project.missing);
  const passedByGitAccess = (name: string) => gitOn && isGitVariableName(name) && !selectedNames.includes(name);
  const bbNames = project.readable
    ? [...new Set([...project.systemNames, ...project.projectNames, ...project.passed, ...project.notPassed, ...selectedNames.filter((name) => !missingSet.has(name))])].filter((name) => !passedByGitAccess(name)).sort()
    : [];
  const staleNames = project.readable ? selectedNames.filter((name) => missingSet.has(name)) : [];
  const toggleName = (name: string, on: boolean) => {
    const next = on ? [...new Set([...selectedNames, name])].sort() : selectedNames.filter((each) => each !== name);
    void instant.run(writes.variablesNames(state, project.id, next, on ? `Pass ${name} to ${project.name}'s boxes` : `Stop passing ${name} to ${project.name}'s boxes`, namesCountWords));
  };
  const toggleGit = (on: boolean) => {
    void instant.run(writes.variablesGit(state, project.id, on, `Git access for ${project.name}`));
  };
  const note = instant.note(namesKey) ?? instant.note(gitKey);
  return (
    <Group title={project.name} action={<SavedTick show={instant.isSaved(namesKey) || instant.isSaved(gitKey)} />}>
      <Card>
        <Rows>
          <label className="flex items-start justify-between gap-4 px-4 py-2.5 text-xs text-foreground" data-draft-path={variablesGitPath(project.id)}>
            <span className="min-w-0 flex-1">
              <span className="block text-foreground">Git access</span>
              <span className="mt-0.5 block leading-snug text-subtle-foreground">GH_TOKEN and the four GIT_* identity names.</span>
            </span>
            <RowControl>
              <Switch aria-label={`Git access for ${project.name}`} checked={gitOn} aria-disabled={instant.pending !== null || undefined} onCheckedChange={toggleGit} />
            </RowControl>
          </label>
          {!project.readable ? (
            <p className="px-4 py-2.5 text-xs text-muted-foreground">BB did not answer for this project's variables.</p>
          ) : null}
          {project.readable && bbNames.length === 0 && staleNames.length === 0 ? (
            <p className="px-4 py-2.5 text-xs text-muted-foreground">BB has no other variables for this project.</p>
          ) : null}
          {bbNames.map((name) => {
            const checked = selectedNames.includes(name);
            return (
              <label key={name} className="flex items-start justify-between gap-4 px-4 py-2.5 text-xs text-foreground" data-draft-path={variablesNamesPath(project.id)}>
                <span className="min-w-0 flex-1">
                  <span className="block [overflow-wrap:anywhere] font-mono text-foreground">{name}</span>
                  <span className="mt-0.5 block leading-snug text-subtle-foreground">{variableOrigin(name, project)}</span>
                </span>
                <RowControl>
                  <Switch aria-label={`Pass ${name} to ${project.name}'s boxes`} checked={checked} aria-disabled={instant.pending !== null || undefined} onCheckedChange={(on) => toggleName(name, on)} />
                </RowControl>
              </label>
            );
          })}
          {staleNames.map((name) => (
            <div key={name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-2.5 text-xs">
              <span className="min-w-0 flex-1">
                <span className="block [overflow-wrap:anywhere] font-mono text-muted-foreground">{name}</span>
                <span className="mt-0.5 block leading-snug text-subtle-foreground">Not in BB now</span>
              </span>
              <Button type="button" variant="outline" size="sm" className="h-7 shrink-0" aria-label={`Remove ${name} from ${project.name}`} disabled={instant.pending !== null} onClick={() => toggleName(name, false)}>
                Remove
              </Button>
            </div>
          ))}
        </Rows>
      </Card>
      <RowNote note={note} />
    </Group>
  );
}

function ExtraProjectVariablesCard({ project, projectsReadable }: { project: ExtraProjectVariablesState; projectsReadable: boolean }) {
  const { state, instant, writes } = useSettings();
  const stored = state.document.variables?.[project.id];
  const namesKey = switchKey.variablesNames(project.id);
  const gitKey = switchKey.variablesGit(project.id);
  const selectedNames = instant.pendingValue<readonly string[]>(namesKey) ?? stored?.names ?? [];
  const gitOn = instant.pendingValue<boolean>(gitKey) ?? stored?.git !== false;
  const removeName = (name: string) => {
    const next = selectedNames.filter((each) => each !== name);
    void instant.run(writes.variablesNames(state, project.id, next, `Remove ${name}`, namesCountWords));
  };
  const toggleGit = (on: boolean) => {
    void instant.run(writes.variablesGit(state, project.id, on, `Git access for ${project.id}`));
  };
  const note = instant.note(namesKey) ?? instant.note(gitKey);
  return (
    <Group
      title={projectsReadable ? "A project no longer in BB" : project.id}
      description={projectsReadable ? project.id : undefined}
      action={<SavedTick show={instant.isSaved(namesKey) || instant.isSaved(gitKey)} />}
    >
      <Card>
        <Rows>
          <label className="flex items-start justify-between gap-4 px-4 py-2.5 text-xs text-foreground" data-draft-path={variablesGitPath(project.id)}>
            <span className="min-w-0 flex-1">
              <span className="block text-foreground">Git access</span>
              <span className="mt-0.5 block leading-snug text-subtle-foreground">GH_TOKEN and the four GIT_* identity names.</span>
            </span>
            <RowControl>
              <Switch aria-label={`Git access for ${project.id}`} checked={gitOn} aria-disabled={instant.pending !== null || undefined} onCheckedChange={toggleGit} />
            </RowControl>
          </label>
          {selectedNames.map((name) => (
            <div key={name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-2.5 text-xs">
              <span className="min-w-0 flex-1">
                <span className="block [overflow-wrap:anywhere] font-mono text-muted-foreground">{name}</span>
                <span className="mt-0.5 block leading-snug text-subtle-foreground">{projectsReadable ? "Not in BB now" : "Set in configuration"}</span>
              </span>
              <Button type="button" variant="outline" size="sm" className="h-7 shrink-0" aria-label={`Remove ${name} from ${project.id}`} disabled={instant.pending !== null} onClick={() => removeName(name)}>
                Remove
              </Button>
            </div>
          ))}
        </Rows>
      </Card>
      <RowNote note={note} />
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
  if (read.state === "unread") {
    return (
      <Card>
        <p className="px-4 py-3 text-xs text-muted-foreground">BB did not answer when BB Box asked for its variable names.</p>
      </Card>
    );
  }
  const { data } = read;
  return (
    <div className="space-y-6">
      {!data.projectsReadable || !data.readable ? (
        <p role="status" className="rounded-lg border border-warning/40 bg-warning/5 px-4 py-3 text-xs text-warning-text">
          {!data.projectsReadable && !data.readable
            ? "BB did not answer for its projects or variable names."
            : !data.projectsReadable
              ? "BB did not list its projects."
              : "BB did not list its variable names."}
        </p>
      ) : null}
      {data.projects.map((project) => (
        <ProjectVariablesCard key={project.id} project={project} />
      ))}
      {data.extraProjects.map((project) => (
        <ExtraProjectVariablesCard key={project.id} project={project} projectsReadable={data.projectsReadable} />
      ))}
      {data.projectsReadable && data.projects.length === 0 && data.extraProjects.length === 0 ? (
        <Card>
          <p className="px-4 py-3 text-xs text-muted-foreground">BB has no projects yet.</p>
        </Card>
      ) : null}
    </div>
  );
}
