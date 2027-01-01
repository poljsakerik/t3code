import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { ResolvedWorkflowProfile } from "@t3tools/contracts/verifiedWorkflow";

import { workflowImplementerInstructions } from "./WorkflowSubagents.ts";

/** Only the last response of a workflow is published, so each one has to stand on its own. */
export const REVIEW_ACCOUNT =
  "The user sees only your last final response. In it, list every review finding by its ID and title, advisory ones included, and say either how you fixed it or explicitly why you did not.";

const STAGE_INSTRUCTIONS = {
  start:
    "Implement the request below completely. Do not stop at a proposed plan. If a material choice blocks you, ask with your question tool instead of ending the turn. T3 Code will run the configured deterministic checks and independent reviewers after this turn.\n\nUser request:\n",
  resume:
    "The workflow required human guidance. Apply the user's guidance and finish the implementation; all deterministic checks and reviewers will run again.\n\nUser guidance:\n",
  resumeAfterReview: `The workflow required human guidance. Apply the user's guidance and finish the implementation, including any review finding you have not dealt with yet. Only the deterministic checks will run again; no reviewer will look at the result. ${REVIEW_ACCOUNT}\n\nUser guidance:\n`,
} as const;

export function implementerPromptPrefix(
  profile: ResolvedWorkflowProfile,
  stage: keyof typeof STAGE_INSTRUCTIONS,
): string {
  return `${workflowImplementerInstructions(profile)}\n\n${STAGE_INSTRUCTIONS[stage]}`;
}

/** What the user asked for, without the implementer prompt stored ahead of their words. */
export function workflowRequest(
  profile: ResolvedWorkflowProfile,
  messages: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      "role" | "createdBy" | "notification" | "text" | "attachments"
    >
  >,
): string {
  const prefixes = [
    implementerPromptPrefix(profile, "start"),
    implementerPromptPrefix(profile, "resume"),
    implementerPromptPrefix(profile, "resumeAfterReview"),
  ];
  return messages
    .filter(
      (message) =>
        message.role === "user" &&
        message.createdBy !== "system" &&
        message.notification === undefined,
    )
    .map((message) => {
      const prefix = prefixes.find((candidate) => message.text.startsWith(candidate)) ?? "";
      const names = message.attachments.map((attachment) => attachment.name).join(", ");
      return [
        message.text.slice(prefix.length),
        names && `(Attached for the implementer, not included here: ${names})`,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
}
