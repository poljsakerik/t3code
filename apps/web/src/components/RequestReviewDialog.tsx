import { useMessages, T, useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import { reviewableRun } from "@t3tools/contracts/orchestrationV2";
import {
  agentDefinitionKey,
  type AgentDefinitionGetInput,
} from "@t3tools/contracts/agentDefinitions";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import { useRef, useState } from "react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useThreadProjection } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { projectEnvironment } from "~/state/projects";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { randomUUID } from "~/lib/utils";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { toastManager } from "./ui/toast";

const reviewThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(Atom.keepAlive);

export function openRequestReviewDialog(threadRef: ScopedThreadRef) {
  appAtomRegistry.set(reviewThreadAtom, threadRef);
}

/** Starts every reviewer of the thread's finished workflow, without opening the picker. */
export function useRerunWorkflowReviewers() {
  const gt = useGT();
  const resolve = useMessages();
  const dispatch = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const rerun = async (threadRef: ScopedThreadRef, runId: RunId) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const result = await dispatch({
      environmentId: threadRef.environmentId,
      input: {
        type: "thread.review",
        commandId: CommandId.make(randomUUID()),
        threadId: threadRef.threadId,
        runId,
        agents: "workflow_reviewers",
        createdBy: "user",
        creationSource: "web",
      },
    });
    busyRef.current = false;
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not start reviews`,
        description: formatEnvironmentQueryError(result.cause, resolve),
      });
    }
  };
  return { busy, rerun };
}

export function RequestReviewDialogHost() {
  const threadRef = useAtomValue(reviewThreadAtom);
  return threadRef ? (
    <RequestReviewDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
    />
  ) : null;
}

function RequestReviewDialog({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const projection = useThreadProjection(threadRef)?.projection;
  const run = projection ? reviewableRun(projection) : null;
  const catalog = useEnvironmentQuery(
    projection && projection.thread.projectId !== null
      ? projectEnvironment.agentCatalog({
          environmentId: threadRef.environmentId,
          input: { projectId: projection.thread.projectId },
        })
      : null,
  );
  const dispatch = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  const [selected, setSelected] = useState<ReadonlyMap<string, AgentDefinitionGetInput>>(
    () => new Map(),
  );
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const resolve = useMessages();
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    if (!busyRef.current) appAtomRegistry.set(reviewThreadAtom, null);
  };
  const start = async () => {
    if (busyRef.current || !run || selected.size === 0) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const result = await dispatch({
      environmentId: threadRef.environmentId,
      input: {
        type: "thread.review",
        commandId: CommandId.make(randomUUID()),
        threadId: threadRef.threadId,
        runId: run.id,
        agents: [...selected.values()],
        createdBy: "user",
        creationSource: "web",
      },
    });
    busyRef.current = false;
    setBusy(false);
    if (result._tag === "Success") close();
    else setError(formatEnvironmentQueryError(result.cause, resolve));
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            <T>Request a review</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Select agents to review this task in parallel. Open each reviewer in the conversation
              to read its findings.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            {!run ? (
              <p role="status" className="text-sm text-muted-foreground">
                <T>Wait for the latest task and its agents to finish.</T>
              </p>
            ) : null}
            {catalog.error ? (
              <div role="alert">
                <p>{catalog.error}</p>
                <Button variant="outline" onClick={catalog.refresh}>
                  <T>Try again</T>
                </Button>
              </div>
            ) : !catalog.data ? (
              <p role="status">
                <T>Loading agents…</T>
              </p>
            ) : catalog.data.groups.every((group) => group.agents.length === 0 && !group.error) ? (
              <p className="text-sm text-muted-foreground">
                <T>
                  No agents are configured in this environment. Add agents in the web or desktop
                  app, then return here.
                </T>
              </p>
            ) : (
              <div className="max-h-72 space-y-2 overflow-y-auto">
                {catalog.data.groups.map((group) =>
                  group.agents.length > 0 || group.error ? (
                    <section key={group.projectId ?? "global"} className="space-y-2">
                      <p className="text-sm font-medium">{group.name}</p>
                      {group.error ? (
                        <p role="alert" className="text-sm text-destructive-foreground">
                          {group.error}
                        </p>
                      ) : null}
                      {group.agents.map((agent) => {
                        const reference = {
                          ...(group.projectId === null ? {} : { projectId: group.projectId }),
                          agentId: agent.id,
                        };
                        const key = agentDefinitionKey(reference);
                        const checked = selected.has(key);
                        return (
                          <label
                            key={key}
                            className="flex cursor-pointer items-center gap-3 rounded-lg border p-3"
                          >
                            <Checkbox
                              checked={checked}
                              disabled={busy || (!checked && selected.size >= 20)}
                              onCheckedChange={(value) =>
                                setSelected((current) => {
                                  const next = new Map(current);
                                  if (value) next.set(key, reference);
                                  else next.delete(key);
                                  return next;
                                })
                              }
                            />
                            <span className="min-w-0">
                              <span className="block text-sm font-medium">{agent.name}</span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {agent.directory}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </section>
                  ) : null,
                )}
              </div>
            )}
            {error ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={busy || !run || selected.size === 0 || catalog.isPending}
            onClick={() => void start()}
          >
            {busy
              ? gt`Starting reviews…`
              : selected.size > 1
                ? gt`Start reviews (${{ count: selected.size }})`
                : gt`Start review`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
