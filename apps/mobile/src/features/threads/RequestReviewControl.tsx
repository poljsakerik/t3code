import { useRef, useState } from "react";
import { Modal, Pressable, ScrollView, Switch, View } from "react-native";
import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { requestableReview } from "@t3tools/client-runtime/state/thread-workflows";
import {
  agentDefinitionKey,
  type AgentDefinitionGetInput,
} from "@t3tools/contracts/agentDefinitions";
import { useGT } from "gt-react-native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AppText } from "../../components/ui/AppText";
import { uuidv4 } from "../../lib/uuid";
import { orchestrationEnvironment } from "../../state/orchestration";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQuietThreadStructure } from "../../state/use-thread-detail";

export function RequestReviewControl(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  serverConfig: ServerConfig;
}) {
  const gt = useGT();
  const projection = useQuietThreadStructure({
    environmentId: props.environmentId,
    threadId: props.threadId,
  })?.projection;
  const requestable = projection ? requestableReview(projection, props.serverConfig) : null;
  const [open, setOpen] = useState(false);
  const reviews = useStartReviews(props);
  return (
    <>
      {requestable ? (
        <View className="flex-row flex-wrap items-center justify-center gap-x-6">
          <Pressable
            accessibilityRole="button"
            className="min-h-11 items-center justify-center"
            onPress={() => setOpen(true)}
          >
            <AppText className="text-sm text-foreground-secondary">{gt`Request review`}</AppText>
          </Pressable>
          {requestable.hasWorkflowReviewers ? (
            <Pressable
              accessibilityRole="button"
              disabled={reviews.busy}
              className="min-h-11 items-center justify-center disabled:opacity-50"
              onPress={() => void reviews.start(requestable.runId, "workflow_reviewers")}
            >
              <AppText className="text-sm text-foreground-secondary">
                {gt`Rerun all reviewers`}
              </AppText>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {requestable && reviews.error ? (
        <AppText accessibilityRole="alert" className="text-center text-sm">
          {reviews.error}
        </AppText>
      ) : null}
      {open && projection && projection.thread.projectId !== null ? (
        <RequestReviewModal
          environmentId={props.environmentId}
          threadId={props.threadId}
          projectId={projection.thread.projectId}
          runId={requestable?.runId ?? null}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** Dispatches a review request. `start` resolves to whether the server accepted it. */
function useStartReviews(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const gt = useGT();
  const dispatch = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const start = async (
    runId: RunId,
    agents: "workflow_reviewers" | ReadonlyArray<AgentDefinitionGetInput>,
  ) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const result = await dispatch({
      environmentId: props.environmentId,
      input: {
        type: "thread.review",
        commandId: CommandId.make(uuidv4()),
        threadId: props.threadId,
        runId,
        agents,
        createdBy: "user",
        creationSource: "mobile",
      },
    });
    busyRef.current = false;
    setBusy(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : gt`Could not start reviews. Try again.`);
    }
    return false;
  };
  return { busy, error, start };
}

function RequestReviewModal(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
  runId: RunId | null;
  onClose: () => void;
}) {
  const gt = useGT();
  const catalog = useEnvironmentQuery(
    projectEnvironment.agentCatalog({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const reviews = useStartReviews(props);
  const { busy, error } = reviews;
  const [selected, setSelected] = useState<ReadonlyMap<string, AgentDefinitionGetInput>>(
    () => new Map(),
  );
  const close = () => {
    if (!busy) props.onClose();
  };
  const start = async () => {
    if (!props.runId || selected.size === 0) return;
    if (await reviews.start(props.runId, [...selected.values()])) props.onClose();
  };
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <View className="flex-1 items-center justify-center bg-black/40 px-6">
        <ScrollView
          className="max-h-[80%] w-full max-w-md grow-0 rounded-3xl bg-screen"
          contentContainerStyle={{ padding: 24, gap: 16 }}
        >
          <AppText accessibilityRole="header" className="text-xl font-t3-semibold">
            {gt`Request a review`}
          </AppText>
          <AppText className="text-foreground-secondary">
            {gt`Select agents to review this task in parallel. Open each reviewer in the conversation to read its findings.`}
          </AppText>
          {!props.runId ? (
            <AppText>{gt`Wait for the latest task and its agents to finish.`}</AppText>
          ) : null}
          {catalog.error ? (
            <>
              <AppText accessibilityRole="alert">{catalog.error}</AppText>
              <Pressable accessibilityRole="button" onPress={catalog.refresh}>
                <AppText>{gt`Try again`}</AppText>
              </Pressable>
            </>
          ) : !catalog.data ? (
            <AppText>{gt`Loading agents…`}</AppText>
          ) : catalog.data.groups.every((group) => group.agents.length === 0 && !group.error) ? (
            <AppText>
              {gt`No agents are configured in this environment. Add agents in the web or desktop app, then return here.`}
            </AppText>
          ) : (
            catalog.data.groups.map((group) =>
              group.agents.length > 0 || group.error ? (
                <View key={group.projectId ?? "global"} className="gap-2">
                  <AppText className="font-t3-semibold">{group.name}</AppText>
                  {group.error ? <AppText accessibilityRole="alert">{group.error}</AppText> : null}
                  {group.agents.map((agent) => {
                    const reference = {
                      ...(group.projectId === null ? {} : { projectId: group.projectId }),
                      agentId: agent.id,
                    };
                    const key = agentDefinitionKey(reference);
                    const checked = selected.has(key);
                    return (
                      <View
                        key={key}
                        className="min-h-12 flex-row items-center gap-3 rounded-xl bg-subtle p-3"
                      >
                        <View className="min-w-0 flex-1">
                          <AppText>{agent.name}</AppText>
                          <AppText className="text-xs text-foreground-secondary">
                            {agent.directory}
                          </AppText>
                        </View>
                        <Switch
                          accessibilityLabel={`${agent.name}, ${group.name}`}
                          value={checked}
                          disabled={busy || (!checked && selected.size >= 20)}
                          ios_backgroundColorClassName="accent-switch-inactive-track"
                          trackColorOffClassName="accent-switch-inactive-track"
                          trackColorOnClassName="accent-switch-active-track"
                          onValueChange={(value) =>
                            setSelected((current) => {
                              const next = new Map(current);
                              if (value) next.set(key, reference);
                              else next.delete(key);
                              return next;
                            })
                          }
                        />
                      </View>
                    );
                  })}
                </View>
              ) : null,
            )
          )}
          {error ? <AppText accessibilityRole="alert">{error}</AppText> : null}
          <Pressable
            accessibilityRole="button"
            disabled={busy || !props.runId || selected.size === 0 || catalog.isPending}
            className="min-h-12 items-center justify-center rounded-xl bg-subtle disabled:opacity-50"
            onPress={() => void start()}
          >
            <AppText>
              {busy ? gt`Starting reviews…` : gt`Start reviews (${{ count: selected.size }})`}
            </AppText>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            className="min-h-11 items-center justify-center"
            onPress={close}
          >
            <AppText>{gt`Cancel`}</AppText>
          </Pressable>
        </ScrollView>
      </View>
    </Modal>
  );
}
