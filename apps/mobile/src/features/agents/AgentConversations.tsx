import {
  buildAgentConversationData,
  buildAgentConversationScopes,
} from "@t3tools/client-runtime/state/agent-conversations";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  squashAtomCommandFailure,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { useEnvironmentScope } from "../../state/session";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import type { AgentCatalogResult } from "@t3tools/contracts/agentDefinitions";
import {
  CommandId,
  ThreadId,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useNavigationThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { uuidv4 } from "../../lib/uuid";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

export const conversationModeAtom = Atom.make<"code" | "agents">("code").pipe(Atom.keepAlive);
export const conversationSelectionsAtom = Atom.make<{
  code: ScopedThreadRef | null;
  agents: ScopedThreadRef | null;
}>({ code: null, agents: null }).pipe(Atom.keepAlive);
export function rememberConversation(mode: "code" | "agents", thread: ScopedThreadRef) {
  appAtomRegistry.set(conversationSelectionsAtom, {
    ...appAtomRegistry.get(conversationSelectionsAtom),
    [mode]: thread,
  });
}
export function selectConversationMode(mode: "code" | "agents") {
  appAtomRegistry.set(conversationModeAtom, mode);
}
export function AgentModeTabs({ restoreSelection = true }: { restoreSelection?: boolean }) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const mode = useAtomValue(conversationModeAtom);
  return (
    <View
      className="mx-4 my-2 flex-row gap-1 rounded-xl bg-sidebar-search p-1"
      accessibilityRole="tablist"
    >
      {(["code", "agents"] as const).map((value) => (
        <Pressable
          key={value}
          accessibilityRole="tab"
          accessibilityState={{ selected: mode === value }}
          onPress={() => {
            selectConversationMode(value);
            const last = appAtomRegistry.get(conversationSelectionsAtom)[value];
            if (restoreSelection && last)
              selectDetail({
                name: "Thread",
                params: {
                  environmentId: String(last.environmentId),
                  threadId: String(last.threadId),
                },
              });
          }}
          className={`min-h-10 flex-1 justify-center rounded-lg px-4 py-2 ${mode === value ? "bg-card" : ""}`}
        >
          <Text
            className={`text-center text-sm font-medium ${mode === value ? "text-foreground" : "text-foreground-muted"}`}
          >
            {value === "code" ? gt`Code` : gt`Agents`}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function AgentScope({
  environmentId,
  sourceProjectId,
  label,
  group,
  canOperate,
  threads,
  refreshArchive,
}: {
  environmentId: EnvironmentId;
  sourceProjectId: ProjectId | null;
  label: string;
  group: AgentCatalogResult["groups"][number] | undefined;
  canOperate: boolean;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  refreshArchive: () => void;
}) {
  const gt = useGT();
  const launch = useAtomCommand(
    orchestrationEnvironment.v2.launchThread,
    "start agent conversation",
  );
  const archiveThread = useAtomCommand(threadEnvironment.archive, "archive conversation");
  const restoreThread = useAtomCommand(threadEnvironment.unarchive, "restore conversation");
  const selectDetail = useSelectWorkspaceDetail();
  const selectThread = (thread: { environmentId: EnvironmentId; id: ThreadId }) =>
    selectDetail({
      name: "Thread",
      params: { environmentId: String(thread.environmentId), threadId: String(thread.id) },
    });
  const [pending, setPending] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const selection = useAtomValue(conversationSelectionsAtom).agents;
  const [error, setError] = useState<string | null>(null);
  const { conversations, definitions, owners } = buildAgentConversationData({
    environmentId,
    sourceProjectId,
    threads,
    catalog: group
      ? { scope: sourceProjectId === null ? "global" : "project", agents: group.agents }
      : null,
  });
  if (owners.size === 0 && !group?.error) return null;
  return (
    <View className="gap-2 px-4 py-3">
      <Text className="text-xs text-foreground-muted">{label}</Text>
      {error || group?.error ? (
        <Text accessibilityRole="alert" className="text-sm text-destructive">
          {error ?? group?.error}
        </Text>
      ) : null}
      {[...owners.values()].map((owner) => {
        const definition = definitions.find((definition) => definition.id === owner.agentId);
        const exists = definition !== undefined;
        const needsModel = definition?.configurationPath === null;
        const expanded = !collapsed.has(owner.agentId);
        const canStart = canOperate && exists && !needsModel && !pending;
        const history = conversations
          .filter((thread) => thread.agent?.agentId === owner.agentId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return (
          <View key={owner.agentId} className="pb-3">
            <View className="flex-row items-center gap-2">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded }}
                className="min-h-11 min-w-0 flex-1 flex-row items-center gap-2"
                onPress={() =>
                  setCollapsed((previous) => {
                    const next = new Set(previous);
                    if (next.has(owner.agentId)) next.delete(owner.agentId);
                    else next.add(owner.agentId);
                    return next;
                  })
                }
              >
                <SymbolView
                  name="person.crop.circle"
                  size={18}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text
                  numberOfLines={1}
                  className="min-w-0 flex-1 text-sm font-semibold text-foreground"
                >
                  {owner.name}
                </Text>
                <SymbolView
                  name={expanded ? "chevron.down" : "chevron.right"}
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
              <Pressable
                className="size-11 items-center justify-center"
                accessibilityLabel={gt`New conversation with ${{ name: owner.name }}`}
                accessibilityRole="button"
                disabled={!canStart}
                accessibilityState={{ disabled: !canStart }}
                onPress={() => {
                  setPending(true);
                  setError(null);
                  const threadId = ThreadId.make(uuidv4());
                  void launch({
                    environmentId,
                    input: {
                      commandId: CommandId.make(uuidv4()),
                      threadId,
                      title: gt`Conversation with ${{ name: owner.name }}`,
                      agent: { agentId: owner.agentId, sourceProjectId },
                      creationSource: "mobile",
                    },
                  })
                    .then((result) => {
                      if (result._tag === "Success") selectThread({ environmentId, id: threadId });
                      else if (!isAtomCommandInterrupted(result)) {
                        const cause = squashAtomCommandFailure(result);
                        setError(
                          cause instanceof Error
                            ? cause.message
                            : gt`Could not start this conversation. Check the agent configuration and connection.`,
                        );
                      }
                    })
                    .finally(() => setPending(false));
                }}
              >
                <SymbolView
                  name="square.and.pencil"
                  size={19}
                  tintColorClassName={!canStart ? "accent-foreground-muted" : "accent-foreground"}
                />
              </Pressable>
            </View>
            {needsModel || !exists ? (
              <Text className="pb-2 text-xs text-foreground-muted">
                {needsModel
                  ? gt`Add a model in agent.ts to start chatting.`
                  : gt`Agent unavailable. Saved conversations are still here.`}
              </Text>
            ) : null}
            {expanded && history.length === 0 && exists && !needsModel ? (
              <Text className="py-2 pl-7 text-xs text-foreground-muted">{gt`No conversations yet`}</Text>
            ) : null}
            {expanded &&
              history.map((thread) => (
                <View
                  key={thread.id}
                  className={`ml-5 flex-row items-center rounded-lg px-2 ${selection?.environmentId === environmentId && selection.threadId === thread.id ? "bg-sidebar-search" : ""}`}
                >
                  <Pressable
                    className="min-h-11 min-w-0 flex-1 justify-center py-2"
                    accessibilityRole="button"
                    disabled={!canOperate && thread.archivedAt !== null}
                    onPress={() => {
                      if (thread.archivedAt === null)
                        selectThread({ environmentId, id: thread.id });
                      else
                        void restoreThread({ environmentId, input: { threadId: thread.id } }).then(
                          (result) => {
                            if (result._tag === "Success")
                              selectThread({ environmentId, id: thread.id });
                            refreshArchive();
                          },
                        );
                    }}
                  >
                    <Text numberOfLines={1} className="text-sm text-foreground">
                      {thread.title}
                    </Text>
                  </Pressable>
                  <Pressable
                    className="size-11 items-center justify-center"
                    disabled={!canOperate}
                    accessibilityLabel={
                      thread.archivedAt === null
                        ? gt`Archive conversation`
                        : gt`Restore conversation`
                    }
                    accessibilityRole="button"
                    onPress={() => {
                      void (thread.archivedAt === null ? archiveThread : restoreThread)({
                        environmentId,
                        input: { threadId: thread.id },
                      }).then(() => refreshArchive());
                    }}
                  >
                    <SymbolView
                      name={thread.archivedAt === null ? "archivebox" : "arrow.uturn.backward"}
                      size={16}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                </View>
              ))}
          </View>
        );
      })}
    </View>
  );
}

export function AgentConversations({ restoreSelection = true }: { restoreSelection?: boolean }) {
  const { environments } = useEnvironments();
  const gt = useGT();
  const [archived, setArchived] = useState(false);
  return (
    <ScrollView className="flex-1 bg-screen" contentInsetAdjustmentBehavior="automatic">
      <AgentModeTabs restoreSelection={restoreSelection} />
      {environments.map((environment) => (
        <AgentEnvironment
          key={environment.environmentId}
          environment={environment}
          archived={archived}
          showEnvironmentLabel={environments.length > 1}
        />
      ))}
      <Pressable
        className="px-4 py-3"
        accessibilityRole="button"
        onPress={() => setArchived(!archived)}
      >
        <Text className="text-sm text-primary">
          {archived ? gt`Hide archived` : gt`Show archived`}
        </Text>
      </Pressable>
    </ScrollView>
  );
}

function AgentEnvironment({
  environment,
  archived,
  showEnvironmentLabel,
}: {
  environment: ReturnType<typeof useEnvironments>["environments"][number];
  archived: boolean;
  showEnvironmentLabel: boolean;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environment.environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environment.environmentId, AuthOrchestrationReadScope);
  const supported = environment.serverConfig?.agentConversations === true;
  const projects = useProjects();
  const threads = useNavigationThreadShells();
  const catalog = useEnvironmentQuery(
    supported && canRead
      ? projectEnvironment.agentCatalog({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  const groups = new Map(catalog.data?.groups.map((group) => [group.projectId, group]));
  const archive = useEnvironmentQuery(
    archived && canRead
      ? orchestrationEnvironment.archivedShellSnapshot({
          environmentId: environment.environmentId,
          input: {},
        })
      : null,
  );
  const allThreads = archive.data
    ? [
        ...threads,
        ...archive.data.threads.map((thread) =>
          presentThreadShell(environment.environmentId, thread),
        ),
      ]
    : threads;
  const resolve = useMessages();
  const scopes = buildAgentConversationScopes({
    environmentId: environment.environmentId,
    projects,
    threads,
    archivedThreads: archive.data?.threads ?? [],
    resolve,
  });
  return (
    <View key={environment.environmentId}>
      {environment.serverConfig && !supported ? (
        <Text className="px-4 py-2 text-sm text-foreground-muted">
          {gt`Update ${{ environment: environment.label }} to start agent conversations.`}
        </Text>
      ) : null}
      {catalog.error ? (
        <Pressable accessibilityRole="button" onPress={catalog.refresh} className="px-4 py-2">
          <Text accessibilityRole="alert" className="text-sm text-destructive">
            {catalog.error}
          </Text>
          <Text className="text-sm text-primary">{gt`Try again`}</Text>
        </Pressable>
      ) : catalog.isPending && !catalog.data ? (
        <Text className="px-4 py-2 text-sm text-foreground-muted">{gt`Loading agents…`}</Text>
      ) : catalog.data?.groups.every((group) => !group.error && !group.agents.length) &&
        !allThreads.some(
          (thread) => thread.environmentId === environment.environmentId && thread.agent,
        ) ? (
        <Text className="px-4 py-2 text-sm text-foreground-muted">{gt`No agents are configured in this environment. Add agents in the web or desktop app, then return here.`}</Text>
      ) : null}
      {archive.error ? (
        <Text accessibilityRole="alert" className="px-4 text-sm text-destructive">
          {archive.error}
        </Text>
      ) : null}
      {[...scopes].map(([sourceProjectId, scope]) => {
        const label = scope.label;
        return (
          <AgentScope
            key={sourceProjectId ?? "global"}
            environmentId={environment.environmentId}
            sourceProjectId={sourceProjectId}
            label={showEnvironmentLabel ? `${label} · ${environment.label}` : label}
            group={scope.available ? groups.get(sourceProjectId) : undefined}
            canOperate={canOperate && supported}
            threads={allThreads}
            refreshArchive={archive.refresh}
          />
        );
      })}
    </View>
  );
}
