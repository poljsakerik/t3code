import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ModelSelection } from "./modelSelection.ts";
import { AgentSkillName, ResolvedAgentDefinition } from "./agentDefinitions.ts";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const WORKFLOW_STATUSES = [
  "draft",
  "implementing",
  "checking",
  "reviewing",
  "revising",
  "done",
  "needs_human",
] as const;

// Workflows once planned before implementing. Saved threads still in those
// stages have no implementation yet, so they read back as drafts.
export const WorkflowStatus = Schema.Literals([...WORKFLOW_STATUSES, "planning", "planned"]).pipe(
  Schema.decodeTo(
    Schema.Literals(WORKFLOW_STATUSES),
    SchemaTransformation.transform({
      decode: (status) => (status === "planning" || status === "planned" ? "draft" : status),
      encode: (status) => status,
    }),
  ),
);
export type WorkflowStatus = typeof WorkflowStatus.Type;

// Keep the workflow wire shape compatible with existing persisted snapshots.
export const WorkflowSkillName = AgentSkillName;
export type WorkflowSkillName = typeof WorkflowSkillName.Type;
export const ResolvedWorkflowAgent = Schema.Struct({
  ...ResolvedAgentDefinition.fields,
  // Older persisted workflows predate agent-owned model selection.
  modelSelection: Schema.optional(ModelSelection),
});
export type ResolvedWorkflowAgent = typeof ResolvedWorkflowAgent.Type;

/** An agent the implementer may delegate to, frozen with the profile. */
export const ResolvedWorkflowSubagent = Schema.Struct({
  agent: ResolvedAgentDefinition,
  /** One child thread per workflow and agent, instead of a new one for each task. */
  reuseThread: Schema.Boolean,
});
export type ResolvedWorkflowSubagent = typeof ResolvedWorkflowSubagent.Type;

export const WorkflowCheckDefinition = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  run: TrimmedNonEmptyString,
  timeoutMs: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(600_000))),
});
export type WorkflowCheckDefinition = typeof WorkflowCheckDefinition.Type;

export const WorkflowLimits = Schema.Struct({
  /**
   * Reviewers run once, and all their findings go back in one revision that nobody re-reviews.
   * `maxRevisionCycles` then counts only repairs of failed checks.
   */
  reviewOnce: Schema.optional(Schema.Boolean),
  maxRevisionCycles: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(3))),
  identicalFailureLimit: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(2))),
});
export type WorkflowLimits = typeof WorkflowLimits.Type;

export const WorkflowProfileDefinition = Schema.Struct({
  version: Schema.Literal(1),
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  implementer: TrimmedNonEmptyString,
  reviewers: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
  checks: Schema.Array(WorkflowCheckDefinition).check(Schema.isMinLength(1)),
  limits: WorkflowLimits,
});
export type WorkflowProfileDefinition = typeof WorkflowProfileDefinition.Type;

export const WorkflowProfileSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  scope: Schema.Literals(["project", "global"]),
});
export type WorkflowProfileSummary = typeof WorkflowProfileSummary.Type;

export const WorkflowListProfilesInput = Schema.Struct({ projectId: Schema.optional(ProjectId) });
export const WorkflowListProfilesResult = Schema.Array(WorkflowProfileSummary);

export class WorkflowConfigError extends Schema.TaggedError<WorkflowConfigError>()(
  "WorkflowConfigError",
  {
    profileId: Schema.String,
    path: Schema.optional(Schema.String),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Workflow profile ${this.profileId} is invalid: ${this.detail}`;
  }
}

export const ResolvedWorkflowProfile = Schema.Struct({
  version: Schema.Literal(1),
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  implementer: ResolvedWorkflowAgent,
  subagents: Schema.optional(Schema.Array(ResolvedWorkflowSubagent)),
  reviewers: Schema.Array(ResolvedWorkflowAgent).check(Schema.isMinLength(1)),
  checks: Schema.Array(WorkflowCheckDefinition).check(Schema.isMinLength(1)),
  limits: WorkflowLimits,
});
export type ResolvedWorkflowProfile = typeof ResolvedWorkflowProfile.Type;

export const WorkflowCheckResult = Schema.Struct({
  checkId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  passed: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  stdout: Schema.String,
  stderr: Schema.String,
  startedAt: IsoDateTime,
  completedAt: IsoDateTime,
});
export type WorkflowCheckResult = typeof WorkflowCheckResult.Type;

export const WorkflowReviewFinding = Schema.Struct({
  id: TrimmedNonEmptyString,
  severity: Schema.Literals(["blocking", "advisory"]),
  title: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  file: Schema.optional(TrimmedNonEmptyString),
  line: Schema.optional(PositiveInt),
  evidence: Schema.optional(TrimmedNonEmptyString),
});
export type WorkflowReviewFinding = typeof WorkflowReviewFinding.Type;

export const WorkflowReview = Schema.Struct({
  verdict: Schema.Literals(["approve", "request_changes"]),
  summary: TrimmedNonEmptyString,
  findings: Schema.Array(WorkflowReviewFinding),
});
export type WorkflowReview = typeof WorkflowReview.Type;

export const WorkflowReviewResult = Schema.Struct({
  reviewerId: TrimmedNonEmptyString,
  reviewerThreadId: ThreadId,
  revision: NonNegativeInt,
  status: Schema.Literals(["running", "completed", "failed"]),
  review: Schema.NullOr(WorkflowReview),
  error: Schema.NullOr(Schema.String),
});
export type WorkflowReviewResult = typeof WorkflowReviewResult.Type;

export const ThreadWorkflowState = Schema.Struct({
  profileId: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  profile: Schema.optional(ResolvedWorkflowProfile),
  status: WorkflowStatus,
  revision: NonNegativeInt,
  revisionCycles: NonNegativeInt,
  consecutiveFailureCount: NonNegativeInt,
  lastFailureFingerprint: Schema.NullOr(Schema.String),
  candidateRunId: Schema.NullOr(RunId),
  workspaceDigest: Schema.NullOr(Schema.String),
  checks: Schema.Array(WorkflowCheckResult),
  reviews: Schema.Array(WorkflowReviewResult),
  terminalReason: Schema.NullOr(Schema.String),
  /**
   * A `reviewOnce` profile has sent its findings back, so no later revision is reviewed. A field
   * and not a status, because clients that predate it cannot decode an unknown status.
   */
  revisedAfterReview: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});
export type ThreadWorkflowState = typeof ThreadWorkflowState.Type;

export const ThreadWorkflowSummary = Schema.Struct({
  profileId: TrimmedNonEmptyString,
  status: WorkflowStatus,
  revision: NonNegativeInt,
  blockingFindingCount: NonNegativeInt,
  terminalReason: Schema.NullOr(Schema.String),
  revisedAfterReview: ThreadWorkflowState.fields.revisedAfterReview,
  updatedAt: IsoDateTime,
});
export type ThreadWorkflowSummary = typeof ThreadWorkflowSummary.Type;

export function summarizeThreadWorkflow(
  workflow: ThreadWorkflowState | null | undefined,
): ThreadWorkflowSummary | null {
  if (workflow === null || workflow === undefined) return null;
  return {
    profileId: workflow.profileId,
    status: workflow.status,
    revision: workflow.revision,
    blockingFindingCount: workflow.reviews.reduce(
      (count, result) =>
        count +
        (result.review?.findings.filter((finding) => finding.severity === "blocking").length ?? 0),
      0,
    ),
    terminalReason: workflow.terminalReason,
    ...(workflow.revisedAfterReview ? { revisedAfterReview: true } : {}),
    updatedAt: workflow.updatedAt,
  };
}
