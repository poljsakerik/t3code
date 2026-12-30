import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Agent conversations belong to an agent rather than a project, so a thread's project is optional.
// Fork builds once ran this at ids 57 and 80; skip when that run already made the column nullable.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX IF NOT EXISTS orchestration_v2_running_manual_reviews
      ON orchestration_v2_projection_turn_items(thread_id)
      WHERE type = 'workflow_verification' AND status = 'running'`;
  yield* sql`CREATE INDEX IF NOT EXISTS orchestration_v2_active_verified_workflows
      ON orchestration_v2_projection_threads(thread_id)
      WHERE CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.workflow.status') IN ('planning', 'implementing', 'checking', 'revising', 'reviewing')
                  ELSE 0 END`;
  const columns = yield* sql<{ readonly name: string; readonly notnull: number }>`
    PRAGMA table_info(orchestration_v2_projection_threads)
  `;
  if (columns.find((column) => column.name === "project_id")?.notnull !== 1) return;
  yield* sql`ALTER TABLE orchestration_v2_projection_threads ALTER COLUMN project_id DROP NOT NULL`;
});
