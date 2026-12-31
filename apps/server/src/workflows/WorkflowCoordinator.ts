// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous fingerprints identify repeated check failures.
import * as NodeCrypto from "node:crypto";

import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ResolvedWorkflowProfile,
  type ThreadWorkflowState,
  type WorkflowCheckResult,
  type WorkflowReviewResult,
} from "@t3tools/contracts/verifiedWorkflow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { collectReviewerResult } from "./Reviewer.ts";
import { REVIEW_ACCOUNT } from "./WorkflowPrompts.ts";
import { workflowAwaitsDelegates, workflowImplementerInstructions } from "./WorkflowSubagents.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  ThreadManagementService,
  type ThreadManagementServiceShape,
} from "../orchestration-v2/ThreadManagementService.ts";

const MAX_EVIDENCE_CHARS = 24_000;
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function bounded(text: string): string {
  return text.length <= MAX_EVIDENCE_CHARS
    ? text
    : `${text.slice(0, MAX_EVIDENCE_CHARS)}\n… output truncated by T3 Code …`;
}

function fingerprint(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function terminalRun(status: string): boolean {
  return ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(status);
}

function reviewThreadId(threadId: ThreadId, revision: number, reviewerId: string): ThreadId {
  return ThreadId.make(
    `workflow-review:${encodeURIComponent(threadId)}:${revision}:${encodeURIComponent(reviewerId)}`,
  );
}

function reviewerName(workflow: ThreadWorkflowState, reviewerId: string): string {
  return workflow.profile?.reviewers.find(({ id }) => id === reviewerId)?.name ?? reviewerId;
}

/** Everything reviewers want changed. A verdict without findings still has a reason. */
function reviewItems(workflow: ThreadWorkflowState): ReadonlyArray<string> {
  return workflow.reviews.flatMap(({ reviewerId, review }) => {
    if (review === null) return [];
    const reviewer = reviewerName(workflow, reviewerId);
    if (review.findings.length === 0) {
      return review.verdict === "approve"
        ? []
        : [`[${reviewer}] (blocking) Changes requested: ${review.summary}`];
    }
    return review.findings.map(
      (finding) =>
        `[${reviewer}/${finding.id}] (${finding.severity}) ${finding.title}: ${finding.description}${finding.file ? ` (${finding.file}${finding.line ? `:${finding.line}` : ""})` : ""}${finding.evidence ? `\nEvidence: ${finding.evidence}` : ""}`,
    );
  });
}

function revisionFeedback(input: ThreadWorkflowState): string {
  const items = input.revisedAfterReview ? reviewItems(input) : [];
  if (items.length > 0) {
    return `Independent reviewers inspected your work once. This is the only revision for their feedback: afterwards only the deterministic checks run, and no reviewer looks again. Work through every finding below, advisory ones included. Fix it, or leave it if you have a good reason. Rerun relevant local checks. ${REVIEW_ACCOUNT}\n\n${items.join("\n\n")}`;
  }
  const failedChecks = input.checks
    .filter((check) => !check.passed)
    .map(
      (check) =>
        `Check ${check.name} failed (exit ${check.exitCode ?? "unknown"}${check.timedOut ? ", timed out" : ""}).\n${check.stdout}\n${check.stderr}`,
    );
  const findings = input.reviews.flatMap((result) => {
    if (result.review === null) {
      return [
        `Reviewer ${result.reviewerId} failed to return a valid review: ${result.error ?? "unknown error"}`,
      ];
    }
    return result.review.findings
      .filter((finding) => finding.severity === "blocking")
      .map(
        (finding) =>
          `[${result.reviewerId}/${finding.id}] ${finding.title}: ${finding.description}${finding.file ? ` (${finding.file}${finding.line ? `:${finding.line}` : ""})` : ""}`,
      );
  });
  return `The verified workflow gates rejected this revision. Address every item, rerun relevant local checks, and report the fixes clearly.${input.revisedAfterReview ? ` ${REVIEW_ACCOUNT}` : ""}\n\n${[
    ...failedChecks,
    ...findings,
  ].join("\n\n")}`;
}

export function evaluateWorkflowFailure(input: {
  readonly workflow: ThreadWorkflowState;
  readonly checks: ReadonlyArray<WorkflowCheckResult>;
  readonly reviews: ReadonlyArray<WorkflowReviewResult>;
}) {
  const normalized = encodeUnknownJson({
    checks: input.checks
      .filter((check) => !check.passed)
      .map((check) => [check.checkId, check.exitCode, check.stderr]),
    reviews: input.reviews.map((review) => [review.reviewerId, review.error, review.review]),
  });
  const nextFingerprint = fingerprint(normalized);
  const consecutive =
    input.workflow.lastFailureFingerprint === nextFingerprint
      ? input.workflow.consecutiveFailureCount + 1
      : 1;
  const cycles = input.workflow.revisionCycles + 1;
  const limits = input.workflow.profile?.limits;
  const terminalReason =
    limits === undefined
      ? "The workflow profile is unavailable."
      : cycles > limits.maxRevisionCycles
        ? limits.reviewOnce
          ? `The limit of ${limits.maxRevisionCycles} repairs for failed checks was exhausted.`
          : `Revision budget of ${limits.maxRevisionCycles} was exhausted.`
        : consecutive >= limits.identicalFailureLimit
          ? `The same workflow failure repeated ${consecutive} times.`
          : null;
  return { fingerprint: nextFingerprint, consecutive, cycles, terminalReason };
}

export function allWorkflowReviewsApprove(reviews: ReadonlyArray<WorkflowReviewResult>): boolean {
  return (
    reviews.length > 0 &&
    reviews.every((result) => result.status === "completed" && result.review?.verdict === "approve")
  );
}

export type WorkflowThreads = Pick<
  ThreadManagementServiceShape,
  "dispatch" | "getThreadProjection" | "streamDomainEvents"
>;

export const start = Effect.fn("WorkflowCoordinator.start")(function* (
  threads: WorkflowThreads,
  processes: ProcessRunner.ProcessRunner["Service"],
  recovering: ReadonlyArray<ThreadId>,
) {
  // Ordinary turns and streaming message updates must never load a thread for verification.
  const active = new Set(recovering);
  const reviewers = new Map<ThreadId, ThreadId>();
  const track = (id: ThreadId, workflow: ThreadWorkflowState | null | undefined) => {
    if (
      workflow?.profile &&
      ["implementing", "checking", "revising", "reviewing"].includes(workflow.status)
    ) {
      active.add(id);
    } else {
      active.delete(id);
    }
    for (const [child, parent] of reviewers) {
      if (parent === id) reviewers.delete(child);
    }
    if (workflow?.status === "reviewing") {
      for (const review of workflow.reviews) {
        if (review.status === "running") reviewers.set(review.reviewerThreadId, id);
      }
    }
  };
  const platform = yield* HostProcess.Platform;
  const serial = yield* KeyedLock.make<ThreadId>();

  const updateWorkflow = Effect.fn("WorkflowCoordinator.updateWorkflow")(function* (input: {
    readonly threadId: ThreadId;
    readonly currentStatus: ThreadWorkflowState["status"];
    readonly workflow: ThreadWorkflowState;
    readonly key: string;
  }) {
    yield* threads.dispatch({
      type: "workflow.update",
      commandId: CommandId.make(
        `command:workflow:${encodeURIComponent(input.threadId)}:${input.workflow.revision}:${input.key}`,
      ),
      threadId: input.threadId,
      expectedStatus: input.currentStatus,
      workflow: input.workflow,
      createdBy: "system",
      creationSource: "server",
    });
  });

  const markNeedsHuman = Effect.fn("WorkflowCoordinator.markNeedsHuman")(function* (input: {
    readonly threadId: ThreadId;
    readonly workflow: ThreadWorkflowState;
    readonly reason: string;
    readonly key: string;
  }) {
    const now = yield* DateTime.now;
    yield* updateWorkflow({
      threadId: input.threadId,
      currentStatus: input.workflow.status,
      workflow: {
        ...input.workflow,
        status: "needs_human",
        terminalReason: input.reason,
        updatedAt: DateTime.formatIso(now),
      },
      key: `needs-human:${input.key}`,
    });
  });

  const runShell = (cwd: string, command: string, timeoutMs: number) =>
    platform === "win32"
      ? processes.run({
          command: "cmd.exe",
          args: ["/d", "/s", "/c", command],
          cwd,
          timeout: timeoutMs,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: MAX_EVIDENCE_CHARS,
          outputMode: "truncate",
        })
      : processes.run({
          command: "/bin/sh",
          args: ["-lc", command],
          cwd,
          timeout: timeoutMs,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: MAX_EVIDENCE_CHARS,
          outputMode: "truncate",
        });

  const workspaceDigest = Effect.fn("WorkflowCoordinator.workspaceDigest")(function* (cwd: string) {
    const [diff, status] = yield* Effect.all([
      processes.run({
        command: "git",
        args: ["diff", "--binary", "HEAD", "--"],
        cwd,
        timeout: 60_000,
        maxOutputBytes: 8 * 1024 * 1024,
        outputMode: "truncate",
      }),
      processes.run({
        command: "git",
        args: ["status", "--porcelain=v1", "--untracked-files=all"],
        cwd,
        timeout: 60_000,
        maxOutputBytes: 2 * 1024 * 1024,
        outputMode: "truncate",
      }),
    ]);
    return fingerprint(`${diff.stdout}\n--status--\n${status.stdout}`);
  });

  const runChecks = Effect.fn("WorkflowCoordinator.runChecks")(function* (input: {
    readonly workflow: ThreadWorkflowState;
    readonly profile: ResolvedWorkflowProfile;
  }) {
    const results: WorkflowCheckResult[] = [];
    for (const check of input.profile.checks) {
      const started = yield* DateTime.now;
      const output = yield* Effect.exit(
        runShell(input.workflow.workspaceRoot, check.run, check.timeoutMs),
      );
      const completed = yield* DateTime.now;
      if (output._tag === "Success") {
        results.push({
          checkId: check.id,
          name: check.name,
          command: check.run,
          revision: input.workflow.revision,
          passed: !output.value.timedOut && output.value.code === 0,
          exitCode: output.value.code === null ? null : Number(output.value.code),
          timedOut: output.value.timedOut,
          stdout: bounded(output.value.stdout),
          stderr: bounded(output.value.stderr),
          startedAt: DateTime.formatIso(started),
          completedAt: DateTime.formatIso(completed),
        });
      } else {
        results.push({
          checkId: check.id,
          name: check.name,
          command: check.run,
          revision: input.workflow.revision,
          passed: false,
          exitCode: null,
          timedOut: false,
          stdout: "",
          stderr: bounded(String(output.cause)),
          startedAt: DateTime.formatIso(started),
          completedAt: DateTime.formatIso(completed),
        });
      }
      if (!results.at(-1)!.passed) break;
    }
    return results;
  });

  const sendRevision = Effect.fn("WorkflowCoordinator.sendRevision")(function* (
    projection: OrchestrationV2ThreadProjection,
    workflow: ThreadWorkflowState,
    profile: ResolvedWorkflowProfile,
  ) {
    const threadId = projection.thread.id;
    const id = `workflow:${encodeURIComponent(threadId)}:${workflow.revision}:revision`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:${id}`),
      threadId,
      messageId: MessageId.make(`message:${id}`),
      text: `${workflowImplementerInstructions(profile)}\n\n${revisionFeedback(workflow)}`,
      attachments: [],
      modelSelection: profile.implementer.modelSelection ?? projection.thread.modelSelection,
      dispatchMode: { type: "start_immediately" },
      messageKind: "workflow_instruction",
      createdBy: "system",
      creationSource: "server",
    });
  });

  const dispatchRevision = Effect.fn("WorkflowCoordinator.dispatchRevision")(function* (input: {
    readonly projection: OrchestrationV2ThreadProjection;
    readonly workflow: ThreadWorkflowState;
    readonly checks: ReadonlyArray<WorkflowCheckResult>;
    readonly reviews: ReadonlyArray<WorkflowReviewResult>;
  }) {
    const profile = input.workflow.profile;
    if (profile === undefined) return;
    const failure = evaluateWorkflowFailure(input);
    if (failure.terminalReason !== null) {
      yield* markNeedsHuman({
        threadId: input.projection.thread.id,
        workflow: {
          ...input.workflow,
          checks: [...input.checks],
          reviews: [...input.reviews],
        },
        reason: failure.terminalReason,
        key: `${input.workflow.revision}:${failure.fingerprint}`,
      });
      return;
    }
    const now = yield* DateTime.now;
    const nextWorkflow: ThreadWorkflowState = {
      ...input.workflow,
      status: "revising",
      revision: input.workflow.revision + 1,
      revisionCycles: failure.cycles,
      consecutiveFailureCount: failure.consecutive,
      lastFailureFingerprint: failure.fingerprint,
      checks: [...input.checks],
      reviews: [...input.reviews],
      updatedAt: DateTime.formatIso(now),
    };
    yield* updateWorkflow({
      threadId: input.projection.thread.id,
      currentStatus: input.workflow.status,
      workflow: nextWorkflow,
      key: `revising:${failure.fingerprint}`,
    });
    yield* sendRevision(input.projection, nextWorkflow, profile);
  });

  const finish = Effect.fn("WorkflowCoordinator.finish")(function* (
    threadId: ThreadId,
    workflow: ThreadWorkflowState,
  ) {
    const now = yield* DateTime.now;
    yield* updateWorkflow({
      threadId,
      currentStatus: workflow.status,
      workflow: {
        ...workflow,
        status: "done",
        consecutiveFailureCount: 0,
        lastFailureFingerprint: null,
        updatedAt: DateTime.formatIso(now),
      },
      key: "done",
    });
  });

  /** The single review of a `reviewOnce` profile. Verdicts do not matter here, findings do. */
  const settleOnlyReview = Effect.fn("WorkflowCoordinator.settleOnlyReview")(function* (
    projection: OrchestrationV2ThreadProjection,
    workflow: ThreadWorkflowState,
    profile: ResolvedWorkflowProfile,
  ) {
    const threadId = projection.thread.id;
    const failed = workflow.reviews.filter((result) => result.review === null);
    const incomplete =
      failed.length === 0
        ? null
        : `No valid review from: ${failed.map((result) => reviewerName(workflow, result.reviewerId)).join(", ")}.`;
    if (reviewItems(workflow).length === 0) {
      if (incomplete === null) return yield* finish(threadId, workflow);
      // There is nothing to revise, and calling this verified would hide the missing review.
      return yield* markNeedsHuman({
        threadId,
        workflow,
        reason: incomplete,
        key: `${workflow.revision}:incomplete-review`,
      });
    }
    const now = yield* DateTime.now;
    const revising: ThreadWorkflowState = {
      ...workflow,
      status: "revising",
      revision: workflow.revision + 1,
      revisedAfterReview: true,
      consecutiveFailureCount: 0,
      lastFailureFingerprint: null,
      terminalReason: incomplete,
      updatedAt: DateTime.formatIso(now),
    };
    yield* updateWorkflow({
      threadId,
      currentStatus: workflow.status,
      workflow: revising,
      key: "revising:review",
    });
    yield* sendRevision(projection, revising, profile);
  });

  const launchReviews = Effect.fn("WorkflowCoordinator.launchReviews")(function* (input: {
    readonly projection: OrchestrationV2ThreadProjection;
    readonly workflow: ThreadWorkflowState;
  }) {
    const profile = input.workflow.profile;
    if (profile === undefined) return;
    const runningReviews: WorkflowReviewResult[] = profile.reviewers.map((reviewer) => ({
      reviewerId: reviewer.id,
      reviewerThreadId: reviewThreadId(
        input.projection.thread.id,
        input.workflow.revision,
        reviewer.id,
      ),
      revision: input.workflow.revision,
      status: "running",
      review: null,
      error: null,
    }));
    const now = yield* DateTime.now;
    const reviewing: ThreadWorkflowState = {
      ...input.workflow,
      status: "reviewing",
      reviews: runningReviews,
      updatedAt: DateTime.formatIso(now),
    };
    yield* updateWorkflow({
      threadId: input.projection.thread.id,
      currentStatus: input.workflow.status,
      workflow: reviewing,
      key: "reviewing",
    }).pipe(
      Effect.catch((cause) =>
        markNeedsHuman({
          threadId: input.projection.thread.id,
          workflow: input.workflow,
          reason: `Could not start reviewers: ${String(cause)}`,
          key: "review-start-failed",
        }),
      ),
    );
  });

  const collectReviews = Effect.fn("WorkflowCoordinator.collectReviews")(function* (input: {
    readonly projection: OrchestrationV2ThreadProjection;
    readonly workflow: ThreadWorkflowState;
  }) {
    const results = yield* Effect.forEach(
      input.workflow.reviews,
      Effect.fnUntraced(function* (pending) {
        if (pending.status !== "running") return pending;
        const childId = pending.reviewerThreadId;
        const child = yield* Effect.option(threads.getThreadProjection(childId));
        if (child._tag === "None" || child.value.runs.length === 0) {
          // Resume reviewers persisted by servers that created children before
          // queuing their turns. New review rounds launch atomically in workflow.update.
          yield* updateWorkflow({
            threadId: input.projection.thread.id,
            currentStatus: "reviewing",
            workflow: input.workflow,
            key: "resume-reviewers",
          });
          return pending;
        }
        const run = child.value.runs.at(-1)!;
        if (!terminalRun(run.status)) return pending;
        return yield* collectReviewerResult({
          pending,
          runStatus: run.status,
          text: child.value.messages.findLast(
            (message) => message.runId === run.id && message.role === "assistant",
          )?.text,
        });
      }),
      { concurrency: "unbounded" },
    );
    if (results.some((result) => result.status === "running")) {
      const progressKey = results
        .map((result) => `${result.reviewerId}:${result.status}`)
        .join(",");
      const changed = results.some((result, index) => result !== input.workflow.reviews[index]);
      if (changed) {
        const now = yield* DateTime.now;
        yield* updateWorkflow({
          threadId: input.projection.thread.id,
          currentStatus: "reviewing",
          workflow: {
            ...input.workflow,
            reviews: results,
            updatedAt: DateTime.formatIso(now),
          },
          key: `review-progress:${progressKey}`,
        });
      }
      return;
    }

    // A follow-up sent to a delegate during the review can still edit; compare once it ends.
    if (workflowAwaitsDelegates(input.projection)) return;
    const digest = yield* workspaceDigest(input.workflow.workspaceRoot);
    if (digest !== input.workflow.workspaceDigest) {
      yield* markNeedsHuman({
        threadId: input.projection.thread.id,
        workflow: { ...input.workflow, reviews: results },
        reason: "The implementation workspace changed while reviewers were running.",
        key: `workspace-mutated:${digest}`,
      });
      return;
    }
    const { profile } = input.workflow;
    if (profile?.limits.reviewOnce) {
      yield* settleOnlyReview(input.projection, { ...input.workflow, reviews: results }, profile);
      return;
    }
    const approved = allWorkflowReviewsApprove(results);
    if (!approved) {
      yield* dispatchRevision({
        projection: input.projection,
        workflow: input.workflow,
        checks: input.workflow.checks,
        reviews: results,
      });
      return;
    }
    yield* finish(input.projection.thread.id, { ...input.workflow, reviews: results });
  });

  const reconcile = Effect.fn("WorkflowCoordinator.reconcile")(function* (threadId: ThreadId) {
    const projection = yield* threads.getThreadProjection(threadId);
    const workflow = projection.thread.workflow ?? null;
    track(threadId, workflow);
    if (workflow === null || workflow.profile === undefined) return;

    if (workflow.status === "reviewing") {
      yield* collectReviews({ projection, workflow });
      return;
    }

    if (
      workflow.status !== "implementing" &&
      workflow.status !== "revising" &&
      workflow.status !== "checking"
    ) {
      return;
    }
    const candidate = projection.runs.at(-1);
    if (candidate === undefined || !terminalRun(candidate.status)) return;
    if (
      workflow.status === "revising" &&
      workflow.revisedAfterReview &&
      candidate.id === workflow.candidateRunId
    ) {
      // The server stopped before sending the feedback. Without another review, checking the old
      // candidate again would finish the workflow with every finding unread.
      yield* sendRevision(projection, workflow, workflow.profile);
      return;
    }
    if (candidate.status !== "completed") {
      yield* markNeedsHuman({
        threadId,
        workflow,
        reason: `Implementation run ended as ${candidate.status}.`,
        key: `implementation-${candidate.status}`,
      });
      return;
    }
    if (workflow.status !== "checking" && candidate.checkpointId === null) return;
    // Delegates share the checkout, and the last result starts one more implementer turn.
    if (workflowAwaitsDelegates(projection)) return;

    let checking = workflow;
    if (workflow.status !== "checking") {
      const now = yield* DateTime.now;
      checking = {
        ...workflow,
        status: "checking",
        candidateRunId: candidate.id,
        checks: [],
        reviews: [],
        workspaceDigest: yield* workspaceDigest(workflow.workspaceRoot),
        updatedAt: DateTime.formatIso(now),
      };
      yield* updateWorkflow({
        threadId,
        currentStatus: workflow.status,
        workflow: checking,
        key: `checking:${candidate.id}`,
      });
    }

    const checks = yield* runChecks({ workflow: checking, profile: workflow.profile });
    if (checks.some((check) => !check.passed)) {
      yield* dispatchRevision({ projection, workflow: checking, checks, reviews: [] });
      return;
    }
    if (checking.revisedAfterReview) {
      yield* finish(threadId, { ...checking, checks });
      return;
    }
    yield* launchReviews({
      projection,
      workflow: { ...checking, checks },
    });
  });

  const schedule = (threadId: ThreadId) =>
    serial
      .withLock(
        threadId,
        reconcile(threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Verified workflow reconciliation failed", { threadId, cause }),
          ),
        ),
      )
      .pipe(Effect.forkScoped, Effect.asVoid);

  yield* threads.streamDomainEvents.pipe(
    Stream.runForEach((event) => {
      if (event.type === "thread.deleted") {
        track(event.threadId, null);
        reviewers.delete(event.threadId);
        return Effect.void;
      }
      if (event.type === "thread.workflow-updated" || event.type === "thread.created") {
        if (event.payload.workflow != null) track(event.threadId, event.payload.workflow);
        return active.has(event.threadId) ? schedule(event.threadId) : Effect.void;
      }
      if (event.type === "run.updated" || event.type === "message.updated") {
        const parent = reviewers.get(event.threadId);
        if (parent !== undefined) return schedule(parent);
      }
      if (
        active.has(event.threadId) &&
        (event.type === "run.updated" ||
          event.type === "checkpoint.captured" ||
          (event.type === "subagent.updated" &&
            event.payload.origin === "app_owned" &&
            event.payload.role !== "Reviewer" &&
            !isOrchestrationV2WorkActive(event.payload.status)))
      ) {
        return schedule(event.threadId);
      }
      return Effect.void;
    }),
    Effect.forkScoped,
  );
  yield* Effect.forEach(recovering, schedule, { discard: true });
});

export const live = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* ProjectionStoreV2;
    yield* start(
      yield* ThreadManagementService,
      yield* ProcessRunner.ProcessRunner,
      yield* store.getRecoveryThreadIds("verified-workflows"),
    );
  }),
);
