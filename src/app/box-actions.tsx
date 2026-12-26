// What the Box panel, settings' Machines and the Boxes page share for acting on boxes: the red line for a failure
// that needs action, with Dismiss (as #468 gave the desktop's); the dialog that asks before taking a box from
// threads working on it (034); and your machines' Start, Stop and Remove with settings' warnings (036), so the
// Boxes page manages machines exactly as settings does (the operator's note of 5 October 2026).

import { useRpc } from "@get-bb/plugin-sdk/app";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { BoxDialog, DialogButton, useDialogAction } from "./box-dialog.tsx";
import { PRODUCT } from "./product.ts";
import { cn } from "@/lib/utils";
import type { Contract, ThreadOnBox } from "../plugin/contract.ts";
import type { BoxView } from "../plugin/views.ts";
import { message, OPERATOR } from "./common.tsx";
import { ThreadChips, workingOnWords } from "./thread-chips.tsx";
import type { BoxAction } from "./box-menu.tsx";

/** A failure that needs action: red, and lasting until dismissed or the next action. Nothing when there is none. */
export function ProblemLine({ problem, onDismiss, className }: { problem: string | null; onDismiss: () => void; className?: string }) {
  if (!problem) return null;
  return (
    <div className={cn("flex items-start gap-2 text-xs", className)}>
      <p role="alert" className="min-w-0 flex-1 leading-snug text-destructive-text">
        {problem}
      </p>
      <Button type="button" variant="ghost" size="sm" className="-my-1 h-6 px-2 text-xs" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  );
}

/** A release, stop or remove left alone because threads work on the box, until the person says. */
export interface InUse<M extends string> {
  readonly method: M;
  readonly box: BoxView;
  readonly threads: readonly ThreadOnBox[];
  readonly deleteKept?: boolean;
  readonly deleteHome?: boolean;
}

/** "Release calm-otter anyway?": who is working on the box, and the verb's "anyway" to go on. */
export function InUseDialog<M extends string>({ inUse, words, busyWords, onClose, onForce }: { inUse: InUse<M> | null; words: Readonly<Record<M, string>>; busyWords: Readonly<Record<M, string>>; onClose: () => void; onForce: (inUse: InUse<M>) => Promise<string | null | void> | void }) {
  const verb = inUse ? words[inUse.method] : "";
  const action = useDialogAction(onClose);
  const homeVolume = inUse?.deleteHome && typeof inUse.box.homeVolume === "string" && inUse.box.homeVolume.length > 0 ? inUse.box.homeVolume : null;
  const keptDockerVolume = inUse?.deleteHome && typeof inUse.box.keptDockerVolume === "string" && inUse.box.keptDockerVolume.length > 0 ? inUse.box.keptDockerVolume : null;
  const description = inUse
    ? inUse.deleteHome
      ? homeVolume
        ? keptDockerVolume
          ? (
              <>
                {workingOnWords(inUse.threads, inUse.box.name)}. Its home volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{homeVolume}</code> and Docker data volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{keptDockerVolume}</code> will be deleted too.
              </>
            )
          : (
              <>
                {workingOnWords(inUse.threads, inUse.box.name)}. Its home volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{homeVolume}</code> will be deleted too.
              </>
            )
        : `${workingOnWords(inUse.threads, inUse.box.name)}. Its home volume will be deleted too.`
      : `${workingOnWords(inUse.threads, inUse.box.name)}.`
    : null;
  return (
    <BoxDialog
      open={inUse !== null}
      title={inUse ? `${verb} ${inUse.box.name} anyway?` : ""}
      description={description}
      busy={action.busy}
      refused={action.refused}
      clearRefused={action.clear}
      onClose={onClose}
      footer={
        <>
          <DialogButton variant="outline" onClick={onClose}>
            Cancel
          </DialogButton>
          <DialogButton danger busyWords={inUse ? busyWords[inUse.method] : undefined} onClick={() => inUse && void action.run(() => onForce(inUse))}>
            {verb} anyway
          </DialogButton>
        </>
      }
    >
      {inUse ? <ThreadChips threads={inUse.threads} /> : null}
    </BoxDialog>
  );
}

/** "Remove build-1?", with what removing does to the machine. */
export function RemoveMachineDialog({ box, onClose, onRemove }: { box: BoxView | null; onClose: () => void; onRemove: (box: BoxView, deleteKept?: boolean, deleteHome?: boolean) => Promise<string | null | void> | void }) {
  const action = useDialogAction(onClose);
  const remembered = useRef<BoxView | null>(null);
  if (box) remembered.current = box;
  const shown = box ?? remembered.current;
  const open = box !== null;
  const [deleteHome, setDeleteHome] = useState(false);
  const homeCheckId = useId();
  const homeNoteId = useId();
  useEffect(() => {
    setDeleteHome(false);
  }, [box?.id, open]);
  const neverReady = shown !== null && shown.readyAt === null;
  const keptHomeNeverReady = neverReady && shown?.keptHome === true;
  const homeVolume = (!neverReady || keptHomeNeverReady) && typeof shown?.homeVolume === "string" && shown.homeVolume.length > 0 ? shown.homeVolume : null;
  const keptDockerVolume = (!neverReady || keptHomeNeverReady) && typeof shown?.keptDockerVolume === "string" && shown.keptDockerVolume.length > 0 ? shown.keptDockerVolume : null;
  const homeUnknown = (!neverReady || keptHomeNeverReady) && !homeVolume && shown?.homeVolumeUnknown === true;
  const canDeleteHome = !neverReady && homeVolume !== null;
  const description =
    shown?.nature === "real"
      ? "Its machine leaves BB, and it is reset and returned to its pool. Anything in the box user's home will be deleted."
      : neverReady && !keptHomeNeverReady
        ? "Its machine leaves BB, and its disk and everything on it will be deleted."
        : homeVolume
          ? canDeleteHome && deleteHome
            ? keptDockerVolume
              ? (
                  <>
                    Its machine leaves BB, and its container, its home volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{homeVolume}</code> and its Docker data volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{keptDockerVolume}</code> will be deleted.
                  </>
                )
              : (
                  <>
                    Its machine leaves BB, and its container and its home volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{homeVolume}</code> will be deleted.
                  </>
                )
            : keptDockerVolume
              ? (
                  <>
                    Its machine leaves BB, and its container and everything outside its home and Docker data volumes will be deleted. Its home volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{homeVolume}</code> and Docker data volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{keptDockerVolume}</code> are kept.
                  </>
                )
              : (
                  <>
                    Its machine leaves BB, and its container and everything outside its home volume will be deleted. Its home volume <code className="font-mono [overflow-wrap:anywhere] text-foreground">{homeVolume}</code> is kept.
                  </>
                )
          : homeUnknown
            ? "Its machine leaves BB, and its container and everything outside any home volume will be deleted. Any home volume is kept."
            : "Its machine leaves BB, and its disk and everything on it will be deleted. Copy out anything you want to keep first.";
  return (
    <BoxDialog
      open={open}
      title={`Remove ${shown?.name ?? "this machine"}?`}
      description={description}
      busy={action.busy}
      refused={action.refused}
      clearRefused={action.clear}
      onClose={onClose}
      footer={
        <>
          <DialogButton variant="outline" onClick={onClose}>
            Cancel
          </DialogButton>
          {shown?.releaseHeldForKept ? (
            <DialogButton variant="outline" onClick={() => shown && void action.run(() => onRemove(shown, true, canDeleteHome && deleteHome))}>
              Remove and delete what you kept
            </DialogButton>
          ) : null}
          <DialogButton danger busyWords="Removing…" onClick={() => shown && void action.run(() => onRemove(shown, false, canDeleteHome && deleteHome))}>
            {shown?.releaseHeldForKept ? "Remove again" : "Remove"}
          </DialogButton>
        </>
      }
    >
      {shown?.releaseHeldForKept ? <p>Its last removal stopped before deleting anything: {PRODUCT} could not copy a snapshot you kept. Remove again tries the copy again. Remove and delete what you kept deletes those snapshots with it.</p> : null}
      {!neverReady && shown?.releaseDeletesHome ? (
        <p>
          {keptDockerVolume
            ? "Its last removal asked to delete its home and Docker data volumes and is still pending. Removing again with the box unticked keeps both volumes instead."
            : "Its last removal asked to delete its home volume and is still pending. Removing again with the box unticked keeps the home volume instead."}
        </p>
      ) : null}
      {canDeleteHome ? (
        <div className="flex items-start gap-2.5">
          <input
            id={homeCheckId}
            type="checkbox"
            checked={deleteHome}
            disabled={action.busy}
            aria-describedby={homeNoteId}
            onChange={(event) => setDeleteHome(event.target.checked)}
            className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[var(--primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed"
          />
          <div className="min-w-0">
            <label htmlFor={homeCheckId} className="block cursor-pointer text-sm text-foreground">
              {keptDockerVolume ? "Also delete its home and Docker data volumes" : "Also delete its home volume"}
            </label>
            <p id={homeNoteId} className="mt-0.5 text-xs text-muted-foreground">
              {keptDockerVolume ? "Deletes both volumes with the machine. This cannot be undone." : "Deletes everything in it with the machine. This cannot be undone."}
            </p>
          </div>
        </div>
      ) : null}
    </BoxDialog>
  );
}

export type MachineMethod = "remove" | "stop";

/** Your machines' Start, Stop and Remove, as settings does them: Remove asks first, and either asks again when threads work on the machine. */
export function useMachineActions(refresh: () => Promise<unknown>): {
  act: (method: MachineMethod | "start" | "forget" | "refresh" | "enrol", box: BoxView, force?: boolean, deleteKept?: boolean, deleteHome?: boolean) => Promise<string | null>;
  busy: string | null;
  problem: string | null;
  setProblem: (problem: string | null) => void;
  askRemove: (box: BoxView) => void;
  dialogs: ReactNode;
} {
  const rpc = useRpc<Contract>();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [inUse, setInUse] = useState<InUse<MachineMethod> | null>(null);
  const [removing, setRemoving] = useState<BoxView | null>(null);
  const call = (method: MachineMethod | "start" | "forget" | "refresh" | "enrol", box: BoxView, force: boolean, deleteKept: boolean, deleteHome: boolean) => {
    const input = { box: box.id, ...((method === "remove" || method === "stop") && force ? { force: true } : {}) };
    switch (method) {
      case "remove":
        return rpc.call("machines.remove", { ...input, ...(deleteKept ? { deleteKept: true } : {}), ...(deleteHome ? { deleteHome: true } : {}) });
      case "stop":
        return rpc.call("machines.stop", input);
      case "start":
        return rpc.call("machines.start", input);
      case "forget":
        return rpc.call("forget", { threadId: OPERATOR, box: box.id });
      case "refresh":
        return rpc.call("refresh", { threadId: OPERATOR, box: box.id });
      case "enrol":
        return rpc.call("enrol", { threadId: OPERATOR, box: box.id });
    }
  };
  const act = async (method: MachineMethod | "start" | "forget" | "refresh" | "enrol", box: BoxView, force = false, deleteKept = false, deleteHome = false) => {
    setBusy(`${method}:${box.id}`);
    try {
      let refused: string | null;
      try {
        const answer = await call(method, box, force, deleteKept, deleteHome);
        if ((method === "remove" || method === "stop") && answer.threads?.length) {
          setInUse({ method, box, threads: answer.threads, deleteKept, ...(method === "remove" && deleteHome ? { deleteHome: true } : {}) });
          refused = null;
        } else refused = answer.error;
      } catch (caught) {
        refused = message(caught);
      }
      await refresh();
      const shownInDialog = force || method === "remove" || method === "forget";
      if (!refused) setProblem(null);
      else if (!shownInDialog) setProblem(refused);
      return refused;
    } finally {
      setBusy(null);
    }
  };
  const dialogs = (
    <>
      <RemoveMachineDialog box={removing} onClose={() => setRemoving(null)} onRemove={(box, deleteKept, deleteHome) => act("remove", box, false, deleteKept === true, deleteHome === true)} />
      <InUseDialog inUse={inUse} words={{ remove: "Remove", stop: "Stop" }} busyWords={{ remove: "Removing…", stop: "Stopping…" }} onClose={() => setInUse(null)} onForce={(found) => act(found.method, found.box, true, found.deleteKept === true, found.deleteHome === true)} />
    </>
  );
  return { act, busy, problem, setProblem, askRemove: setRemoving, dialogs };
}

export type GuardedMethod = "release" | "stop";

export interface ThreadBoxActions {
  readonly act: (threadId: string, method: BoxAction, box: BoxView, force?: boolean, deleteKept?: boolean) => Promise<string | null>;
  readonly busy: string | null;
  readonly problem: string | null;
  readonly setProblem: (problem: string | null) => void;
  readonly dialogs: ReactNode;
}

export function useThreadBoxActions(refresh: () => Promise<unknown>): ThreadBoxActions {
  const rpc = useRpc<Contract>();
  const [problem, setProblem] = useState<string | null>(null);
  const [inUse, setInUse] = useState<(InUse<GuardedMethod> & { readonly threadId: string }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (threadId: string, method: BoxAction, box: BoxView, force = false, deleteKept = false) => {
    const guarded = method === "release" || method === "stop";
    let refused: string | null;
    setBusy(`${method}:${box.id}`);
    try {
      const answer = await rpc.call(method, { threadId, box: box.id, ...(guarded && force ? { force: true } : {}), ...(method === "release" && deleteKept ? { deleteKept: true } : {}) });
      if (guarded && answer.threads?.length) {
        setInUse({ method, box, threads: answer.threads, threadId, deleteKept });
        refused = null;
      } else refused = answer.error;
    } catch (caught) {
      refused = message(caught);
    } finally {
      setBusy(null);
    }
    await refresh();
    const shownInDialog = force || method === "release" || method === "forget";
    if (!refused) setProblem(null);
    else if (!shownInDialog) setProblem(refused);
    return refused;
  };
  const dialogs = <InUseDialog inUse={inUse} words={{ release: "Release", stop: "Stop" }} busyWords={{ release: "Releasing…", stop: "Stopping…" }} onClose={() => setInUse(null)} onForce={(found) => act(inUse?.threadId ?? "", found.method, found.box, true, found.deleteKept === true)} />;
  return { act, busy, problem, setProblem, dialogs };
}
