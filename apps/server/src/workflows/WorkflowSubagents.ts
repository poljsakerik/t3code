import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ResolvedWorkflowProfile,
  ResolvedWorkflowSubagent,
  ThreadWorkflowState,
} from "@t3tools/contracts/verifiedWorkflow";

type Workflow = ThreadWorkflowState | null | undefined;

/** Finds an assigned subagent by its catalog ID or its name. */
export function findWorkflowSubagent(
  workflow: Workflow,
  reference: string,
): ResolvedWorkflowSubagent | undefined {
  const subagents = workflow?.profile?.subagents ?? [];
  return (
    subagents.find(({ agent }) => agent.id === reference) ??
    subagents.find(({ agent }) => agent.name === reference)
  );
}

/**
 * Checks and reviewers are inspecting the checkout, so named subagents must not edit it. They stay
 * available in every other stage, including ordinary turns after the workflow ends.
 */
export function workflowIsVerifying(workflow: Workflow): boolean {
  return workflow?.status === "checking" || workflow?.status === "reviewing";
}

/** Derived, so a restart or a concurrent request always finds the same reusable thread. */
export function workflowSubagentThreadId(workflowThreadId: ThreadId, agentId: string): ThreadId {
  return ThreadId.make(
    `workflow-subagent:${encodeURIComponent(workflowThreadId)}:${encodeURIComponent(agentId)}`,
  );
}

export function workflowSubagentPrompt(subagent: ResolvedWorkflowSubagent, task: string): string {
  return `${subagent.agent.instructions}\n\nYou work in the same checkout as the agent that delegated this task. Do only this task, leave unrelated changes alone, and report the files you changed.\n\nTask:\n${task}`;
}

/** The implementer's own instructions, plus the names it may delegate to. Never their setup. */
export function workflowImplementerInstructions(profile: ResolvedWorkflowProfile): string {
  const subagents = profile.subagents ?? [];
  if (subagents.length === 0) return profile.implementer.instructions;
  const names = subagents.map(({ agent, reuseThread }) => {
    const description = agent.description === undefined ? "" : `: ${agent.description}`;
    return `- \`${agent.name}\`${description} (${reuseThread ? "keeps one thread and remembers earlier tasks" : "starts fresh for each task"})`;
  });
  return `${profile.implementer.instructions}

## Named subagents

${names.join("\n")}

When work fits one of them, including fixes that checks or reviewers ask for, delegate it: call T3's \`delegate_task\` with \`agent\` set to its name and a self-contained \`task\`. Quote the review findings it must fix. Do not set \`target\` or \`isolation\`, and skip \`orchestrator_capabilities\`: its model, instructions, skills and connections are already configured. Never replace it with a native subagent. Using one is optional when no work fits.
It edits your checkout, so do not edit the same files meanwhile. One that keeps its thread takes one task at a time. Checks and reviews start only after every delegated task ends.`;
}

/**
 * Delegated work that can still edit the checkout, or a result the implementer has yet to receive.
 * Reviewers also run as subagents, but the workflow itself waits for those.
 */
export function workflowAwaitsDelegates(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
): boolean {
  return (
    projection.subagents.some(
      (task) =>
        task.origin === "app_owned" &&
        task.role !== "Reviewer" &&
        isOrchestrationV2WorkActive(task.status),
    ) ||
    projection.runs.some(
      ({ delegatedCompletion }) =>
        delegatedCompletion?.disposition === "open" &&
        (delegatedCompletion.delivery?.taskIds.length ?? 0) > 0,
    )
  );
}
