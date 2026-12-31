import { assert, describe, it } from "@effect/vitest";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ThreadWorkflowState,
  WorkflowCheckResult,
  WorkflowReviewResult,
} from "@t3tools/contracts/verifiedWorkflow";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WorkflowReview } from "@t3tools/contracts/verifiedWorkflow";

import * as Effect from "effect/Effect";

import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";

import type { ProcessRunner } from "../processRunner.ts";
import {
  allWorkflowReviewsApprove,
  evaluateWorkflowFailure,
  start,
  type WorkflowThreads,
} from "./WorkflowCoordinator.ts";

const encodeReview = Schema.encodeEffect(Schema.fromJsonString(WorkflowReview));

const timestamp = "2026-08-25T12:00:00.000Z";
const agent = (id: string) => ({
  id,
  name: id,
  skills: [],
  instructions: `Act as ${id}.`,
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-4-6",
  },
});
const workflow: ThreadWorkflowState = {
  profileId: "default",
  workspaceRoot: "/workspace",
  profile: {
    version: 1,
    id: "default",
    name: "Default",
    implementer: agent("implementer"),
    reviewers: [agent("correctness"), agent("maintainability")],
    checks: [{ id: "test", name: "Tests", run: "vp test", timeoutMs: 60_000 }],
    limits: { maxRevisionCycles: 3, identicalFailureLimit: 2 },
  },
  status: "checking",
  revision: 1,
  revisionCycles: 0,
  consecutiveFailureCount: 0,
  lastFailureFingerprint: null,
  candidateRunId: RunId.make("run-1"),
  workspaceDigest: "digest",
  checks: [],
  reviews: [],
  terminalReason: null,
  updatedAt: timestamp,
};
const failedCheck: WorkflowCheckResult = {
  checkId: "test",
  name: "Tests",
  command: "vp test",
  revision: 1,
  passed: false,
  exitCode: 1,
  timedOut: false,
  stdout: "",
  stderr: "one test failed",
  startedAt: timestamp,
  completedAt: timestamp,
};

it("requires human input after the same gate failure repeats", () => {
  const first = evaluateWorkflowFailure({ workflow, checks: [failedCheck], reviews: [] });
  assert.equal(first.terminalReason, null);

  const second = evaluateWorkflowFailure({
    workflow: {
      ...workflow,
      revisionCycles: first.cycles,
      consecutiveFailureCount: first.consecutive,
      lastFailureFingerprint: first.fingerprint,
    },
    checks: [failedCheck],
    reviews: [],
  });

  assert.equal(second.consecutive, 2);
  assert.match(second.terminalReason ?? "", /same workflow failure repeated/);
});

it("enforces the configured revision budget", () => {
  const result = evaluateWorkflowFailure({
    workflow: { ...workflow, revisionCycles: 3 },
    checks: [{ ...failedCheck, stderr: "a new failure" }],
    reviews: [],
  });

  assert.match(result.terminalReason ?? "", /Revision budget of 3/);
});

it("requires every configured review result to approve", () => {
  const review = (reviewerId: string, verdict: "approve" | "request_changes") =>
    ({
      reviewerId,
      reviewerThreadId: ThreadId.make(`review-${reviewerId}`),
      revision: 1,
      status: "completed",
      review: { verdict, summary: verdict, findings: [] },
      error: null,
    }) satisfies WorkflowReviewResult;

  assert.isTrue(allWorkflowReviewsApprove([review("a", "approve"), review("b", "approve")]));
  assert.isFalse(
    allWorkflowReviewsApprove([review("a", "approve"), review("b", "request_changes")]),
  );
});

describe.each(
  (["running", "completed", "unstarted"] as const).flatMap((startup) =>
    (["approve", "request_changes"] as const).map((verdict) => [startup, verdict] as const),
  ),
)("%s %s", (startup, verdict) => {
  const completedAtStartup = startup === "completed";

  it.effect(
    `collects ${startup} reviewer completions and advances to ${verdict === "approve" ? "done" : "revising"}`,
    () =>
      Effect.gen(function* () {
        const parentId = ThreadId.make("workflow-parent");
        const reviewerIds = workflow.profile!.reviewers.map((reviewer) =>
          ThreadId.make(`workflow-review:${parentId}:1:${reviewer.id}`),
        );
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const reads = yield* Queue.unbounded<ThreadId>();
        const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        let current: ThreadWorkflowState = {
          ...workflow,
          status: "reviewing",
          workspaceDigest: // sha256 of "\n--status--\n"
            "24279653f668b90cc0dd492bd1ea600ff10c08492c5951f31df1562910548de1",
          reviews: reviewerIds.map((reviewerThreadId, index) => ({
            reviewerId: workflow.profile!.reviewers[index]!.id,
            reviewerThreadId,
            revision: 1,
            status: "running",
            review: null,
            error: null,
          })),
        };
        let started = startup !== "unstarted";
        const completed = new Set<ThreadId>(completedAtStartup ? reviewerIds : []);
        const threads: WorkflowThreads = {
          getThreadProjection: (id) =>
            Effect.gen(function* () {
              const projection =
                id === parentId
                  ? { thread: { id, workflow: current }, runs: [], subagents: [] }
                  : {
                      thread: {
                        id,
                        lineage: {
                          parentThreadId: parentId,
                          relationshipToParent: "subagent",
                        },
                      },
                      runs: !started
                        ? []
                        : [
                            {
                              id: RunId.make(`run-${id}`),
                              status: completed.has(id) ? "completed" : "running",
                            },
                          ],
                      messages: [
                        {
                          runId: RunId.make(`run-${id}`),
                          role: "assistant",
                          text: yield* encodeReview({
                            verdict: id === reviewerIds[0] ? "approve" : verdict,
                            summary: "Review finished",
                            findings:
                              verdict === "request_changes" && id === reviewerIds[1]
                                ? [
                                    {
                                      id: "bug",
                                      severity: "blocking",
                                      title: "Fix bug",
                                      description: "Repair the regression",
                                    },
                                  ]
                                : [],
                          }).pipe(
                            Effect.map((json) =>
                              id === reviewerIds[0]
                                ? `Review complete.\n\n\`\`\`json\n${json}\n\`\`\``
                                : json,
                            ),
                            Effect.orDie,
                          ),
                        },
                      ],
                    };
              if (id !== parentId) yield* Queue.offer(reads, id);
              return projection as unknown as OrchestrationV2ThreadProjection;
            }),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "thread.create")
                return yield* Effect.die("Reviewers must not create top-level threads");
              if (command.type === "workflow.update") {
                if (command.commandId.endsWith(":resume-reviewers")) {
                  if (started) return { sequence: 1, storedEvents: [] };
                  started = true;
                  yield* Queue.offer(events, {
                    type: "thread.workflow-updated",
                    payload: { id: parentId, workflow: command.workflow },
                    threadId: parentId,
                  } as OrchestrationV2DomainEvent);
                }
                current = command.workflow;
                yield* Queue.offer(commands, command);
              } else if (command.type === "message.dispatch" && command.threadId !== parentId) {
                return yield* Effect.die(
                  "Reviewer startup belongs to workflow.update, not the coordinator",
                );
              } else {
                yield* Queue.offer(commands, command);
              }
              return { sequence: 1, storedEvents: [] };
            }),
          streamDomainEvents: Stream.fromQueue(events),
        };
        const processes: ProcessRunner["Service"] = {
          run: () =>
            Effect.succeed({
              stdout: "",
              stderr: "",
              code: null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        };
        yield* start(threads, processes, [parentId]);
        if (startup === "unstarted") {
          const resumed = yield* Queue.take(commands);
          assert.equal(resumed.type, "workflow.update");
          assert.isTrue(resumed.commandId.endsWith(":resume-reviewers"));
        }
        // Existing reviewer runs are collected without dispatching another turn.
        for (let index = 0; index < 2; index++) yield* Queue.take(reads);
        if (!completedAtStartup) {
          completed.add(reviewerIds[0]!);
          yield* Queue.offer(events, {
            type: "run.updated",
            threadId: reviewerIds[0]!,
          } as OrchestrationV2DomainEvent);
          const progress = yield* Queue.take(commands);
          assert.equal(progress.type, "workflow.update");
          assert.equal(current.status, "reviewing");
          assert.deepEqual(
            current.reviews.map((review) => review.status),
            ["completed", "running"],
          );

          completed.add(reviewerIds[1]!);
          yield* Queue.offer(events, {
            type: "message.updated",
            threadId: reviewerIds[1]!,
          } as OrchestrationV2DomainEvent);
        }
        yield* Queue.take(commands);
        assert.equal(current.status, verdict === "approve" ? "done" : "revising");
        assert.isTrue(current.reviews.every((review) => review.status === "completed"));
        if (verdict === "request_changes") {
          const repair = yield* Queue.take(commands);
          assert.equal(repair.type, "message.dispatch");
          if (repair.type === "message.dispatch") {
            assert.include(repair.text, "Repair the regression");
            assert.deepEqual(repair.modelSelection, workflow.profile!.implementer.modelSelection);
          }
        }
      }),
  );
});

it.effect("marks workflow launch failures as needs-human without launching a repair turn", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("workflow-launch-failed");
    const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
    const threads: WorkflowThreads = {
      getThreadProjection: () =>
        Effect.succeed({
          thread: { id: threadId, workflow },
          runs: [{ id: workflow.candidateRunId, status: "completed" }],
          subagents: [],
        } as unknown as OrchestrationV2ThreadProjection),
      dispatch: (command) => {
        if (command.type === "workflow.update" && command.workflow.status === "reviewing") {
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Reviewer provider unavailable",
            }),
          );
        }
        return Queue.offer(commands, command).pipe(Effect.as({ sequence: 1, storedEvents: [] }));
      },
      streamDomainEvents: Stream.never,
    };
    const processes: ProcessRunner["Service"] = {
      run: () =>
        Effect.succeed({
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    };
    yield* start(threads, processes, [threadId]);
    const result = yield* Queue.take(commands);
    assert.equal(result.type, "workflow.update");
    if (result.type !== "workflow.update") return;
    assert.equal(result.workflow.status, "needs_human");
    assert.include(result.workflow.terminalReason ?? "", "Could not start reviewers");
    assert.isEmpty(result.workflow.reviews);
  }),
);

it.effect("checks the workspace only after delegated work and its results are settled", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("workflow-delegates");
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const reads = yield* Queue.unbounded<void>();
    const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
    const profile = {
      ...workflow.profile!,
      subagents: [{ agent: { ...agent("assets"), description: "Makes art" }, reuseThread: true }],
    };
    let current: ThreadWorkflowState = { ...workflow, profile, status: "implementing" };
    let delegate = "running";
    let undelivered = false;
    const threads: WorkflowThreads = {
      getThreadProjection: () =>
        Queue.offer(reads, undefined).pipe(
          Effect.as({
            thread: { id: threadId, workflow: current },
            runs: [
              {
                id: RunId.make("run-1"),
                status: "completed",
                checkpointId: "checkpoint-1",
                delegatedCompletion: {
                  disposition: "open",
                  delivery: undelivered ? { taskIds: ["task-1"] } : null,
                },
              },
            ],
            subagents: [{ origin: "app_owned", role: null, status: delegate }],
          } as unknown as OrchestrationV2ThreadProjection),
        ),
      dispatch: (command) => {
        if (command.type === "workflow.update") current = command.workflow;
        return Queue.offer(commands, command).pipe(Effect.as({ sequence: 1, storedEvents: [] }));
      },
      streamDomainEvents: Stream.fromQueue(events),
    };
    const processes: ProcessRunner["Service"] = {
      run: () =>
        Effect.succeed({
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(1),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    };
    yield* start(threads, processes, [threadId]);
    yield* Queue.take(reads);

    // A failed delegate is settled work, but the implementer has not heard about it yet.
    delegate = "failed";
    undelivered = true;
    yield* Queue.offer(events, {
      type: "subagent.updated",
      threadId,
      payload: { origin: "app_owned", role: null, status: "failed" },
    } as unknown as OrchestrationV2DomainEvent);
    yield* Queue.take(reads);

    undelivered = false;
    yield* Queue.offer(events, { type: "run.updated", threadId } as OrchestrationV2DomainEvent);
    const first = yield* Queue.take(commands);
    assert.isTrue(first.type === "workflow.update" && first.workflow.status === "checking");
    // Three passes, and only the last one started the checks.
    assert.equal(yield* Queue.size(reads), 1);

    let command = first;
    while (command.type !== "message.dispatch") command = yield* Queue.take(commands);
    assert.include(command.text, "`assets`: Makes art");
    assert.notInclude(command.text, "Act as assets.");
  }),
);

describe("reviewOnce", () => {
  type Reviewed = WorkflowReview | "invalid";
  const finding = (severity: "blocking" | "advisory", title: string) => ({
    id: title.toLowerCase().replaceAll(" ", "-"),
    severity,
    title,
    description: `${title} description`,
  });
  const approve = (...findings: ReadonlyArray<ReturnType<typeof finding>>): WorkflowReview => ({
    verdict: "approve",
    summary: "Fine",
    findings,
  });
  const reject = (...findings: ReadonlyArray<ReturnType<typeof finding>>): WorkflowReview => ({
    verdict: "request_changes",
    summary: "Not fine",
    findings,
  });

  /** Runs the real coordinator until the workflow ends; every implementer turn succeeds at once. */
  const simulate = Effect.fnUntraced(function* (input: {
    /** Exit code of each check run in order; later ones pass. */
    readonly checks?: ReadonlyArray<number>;
    readonly reviews: ReadonlyArray<Reviewed>;
    readonly from?: Partial<ThreadWorkflowState>;
  }) {
    const threadId = ThreadId.make("review-once");
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const ended = yield* Queue.unbounded<ThreadWorkflowState>();
    const reviewTexts = yield* Effect.forEach(input.reviews, (review) =>
      review === "invalid" ? Effect.succeed("not json") : encodeReview(review),
    );
    const checks = [...(input.checks ?? [])];
    const runs = [{ id: RunId.make("run-1"), status: "completed", checkpointId: "checkpoint-1" }];
    const prompts: string[] = [];
    let reviewRounds = 0;
    let current: ThreadWorkflowState = {
      ...workflow,
      profile: {
        ...workflow.profile!,
        limits: { reviewOnce: true, maxRevisionCycles: 1, identicalFailureLimit: 2 },
      },
      status: "implementing",
      ...input.from,
    };
    const threads: WorkflowThreads = {
      getThreadProjection: (id) => {
        const reviewer = current.reviews.findIndex((review) => review.reviewerThreadId === id);
        return Effect.succeed(
          (id === threadId
            ? { thread: { id, workflow: current }, runs: [...runs], subagents: [] }
            : {
                runs: [{ id: RunId.make("review"), status: "completed" }],
                messages: [
                  { runId: RunId.make("review"), role: "assistant", text: reviewTexts[reviewer] },
                ],
              }) as unknown as OrchestrationV2ThreadProjection,
        );
      },
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "workflow.update") {
            if (command.workflow.status === "reviewing" && current.status !== "reviewing") {
              reviewRounds++;
            }
            current = command.workflow;
            yield* Queue.offer(events, {
              type: "thread.workflow-updated",
              threadId,
              payload: { id: threadId, workflow: current },
            } as unknown as OrchestrationV2DomainEvent);
            if (current.status === "done" || current.status === "needs_human") {
              yield* Queue.offer(ended, current);
            }
          } else if (command.type === "message.dispatch") {
            prompts.push(command.text);
            const id = RunId.make(`run-${runs.length + 1}`);
            runs.push({ id, status: "completed", checkpointId: `checkpoint-${id}` });
            yield* Queue.offer(events, {
              type: "run.updated",
              threadId,
            } as OrchestrationV2DomainEvent);
          }
          return { sequence: 1, storedEvents: [] };
        }),
      streamDomainEvents: Stream.fromQueue(events),
    };
    const processes: ProcessRunner["Service"] = {
      run: (command) =>
        Effect.succeed({
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(command.command === "git" ? 0 : (checks.shift() ?? 0)),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    };
    yield* start(threads, processes, [threadId]);
    const result = yield* Queue.take(ended);
    return { result, prompts, reviewRounds };
  });

  it.effect("sends every finding back once and finishes on checks alone", () =>
    Effect.gen(function* () {
      const { result, prompts, reviewRounds } = yield* simulate({
        // The build breaks before the review and once more after it would exceed the limit of 1.
        checks: [1, 0, 0],
        reviews: [
          approve(finding("advisory", "Missing food tag")),
          reject(finding("blocking", "Crash on load")),
        ],
      });
      assert.equal(result.status, "done");
      assert.isTrue(result.revisedAfterReview);
      assert.isEmpty(result.reviews);
      assert.equal(reviewRounds, 1);
      assert.lengthOf(prompts, 2);
      assert.include(prompts[0], "Check Tests failed");
      assert.include(prompts[1], "[correctness/missing-food-tag] (advisory)");
      assert.include(prompts[1], "[maintainability/crash-on-load] (blocking)");
      assert.include(prompts[1], "explicitly why you did not");
    }),
  );

  it.effect("revises for advisories even when every reviewer approves", () =>
    Effect.gen(function* () {
      const { result, prompts, reviewRounds } = yield* simulate({
        reviews: [approve(finding("advisory", "Missing food tag")), approve()],
      });
      assert.equal(result.status, "done");
      assert.isTrue(result.revisedAfterReview);
      assert.lengthOf(prompts, 1);
      assert.equal(reviewRounds, 1);
    }),
  );

  it.effect("stays verified when reviewers have nothing to report", () =>
    Effect.gen(function* () {
      const { result, prompts } = yield* simulate({ reviews: [approve(), approve()] });
      assert.equal(result.status, "done");
      assert.isUndefined(result.revisedAfterReview);
      assert.isEmpty(prompts);
    }),
  );

  it.effect("bounds check repairs after the review without another review", () =>
    Effect.gen(function* () {
      const { result, prompts, reviewRounds } = yield* simulate({
        checks: [0, 1, 1],
        reviews: [approve(finding("advisory", "Missing food tag")), approve()],
      });
      assert.equal(result.status, "needs_human");
      assert.match(result.terminalReason ?? "", /limit of 1 repairs for failed checks/);
      assert.equal(reviewRounds, 1);
      assert.lengthOf(prompts, 2);
      // The account of the findings must survive in the response that is finally published.
      assert.include(prompts[1], "explicitly why you did not");
    }),
  );

  it.effect("asks for help when an invalid review leaves nothing to revise", () =>
    Effect.gen(function* () {
      const { result, prompts } = yield* simulate({ reviews: [approve(), "invalid"] });
      assert.equal(result.status, "needs_human");
      assert.equal(result.terminalReason, "No valid review from: maintainability.");
      assert.isUndefined(result.revisedAfterReview);
      assert.isEmpty(prompts);
    }),
  );

  it.effect("still revises for the valid reviews and names the missing one at the end", () =>
    Effect.gen(function* () {
      const { result, prompts } = yield* simulate({ reviews: [reject(), "invalid"] });
      assert.equal(result.status, "done");
      assert.isTrue(result.revisedAfterReview);
      assert.equal(result.terminalReason, "No valid review from: maintainability.");
      assert.include(prompts[0], "[correctness] (blocking) Changes requested: Not fine");
    }),
  );

  it.effect("sends the feedback after a restart instead of finishing with it unread", () =>
    Effect.gen(function* () {
      const { result, prompts, reviewRounds } = yield* simulate({
        reviews: [],
        from: {
          status: "revising",
          revision: 2,
          revisedAfterReview: true,
          candidateRunId: RunId.make("run-1"),
          reviews: [
            {
              reviewerId: "correctness",
              reviewerThreadId: ThreadId.make("review-correctness"),
              revision: 1,
              status: "completed",
              review: approve(finding("advisory", "Missing food tag")),
              error: null,
            },
          ],
        },
      });
      assert.equal(result.status, "done");
      assert.lengthOf(prompts, 1);
      assert.include(prompts[0], "Missing food tag");
      assert.equal(reviewRounds, 0);
    }),
  );
});
