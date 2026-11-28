/**
 * Live assertions for the work-task storage and the conditional update the
 * status writer performs.
 *
 *   npx tsx --env-file=.env.local scripts/check-work-tasks-store.ts
 *
 * Connects directly to Postgres and checks the behaviour the status writer
 * relies on:
 *
 *   1. one task per (user, idempotency key) — the unique index holds,
 *   2. the conditional update applies once and matches nothing afterwards,
 *   3. a stale expectation matches nothing (a no-op, never an error),
 *   4. the revision counter moves with the transition,
 *   5. the status CHECK rejects an unknown status,
 *   6. the user filter hides another user's task.
 *
 * The rows it creates are removed again.
 */
import { Client } from "pg";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL is not set — nothing to check.");
  process.exit(2);
}

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const client = new Client({ connectionString: DATABASE_URL });

async function main(): Promise<void> {
  await client.connect();

  await client.query(
    `insert into auth.users (id) values ($1), ($2) on conflict (id) do nothing`,
    [USER_A, USER_B],
  );

  const idempotencyKey = "live-check-key";
  const inserted = await client.query(
    `insert into work_tasks (user_id, objective, idempotency_key)
     values ($1, 'live check', $2) returning id`,
    [USER_A, idempotencyKey],
  );
  const taskId = inserted.rows[0]?.id as string;

  // 1. The unique index: the same (user, key) cannot be inserted twice.
  const duplicate = await client
    .query(
      `insert into work_tasks (user_id, objective, idempotency_key)
       values ($1, 'live check again', $2)`,
      [USER_A, idempotencyKey],
    )
    .then(() => null)
    .catch((error: { code?: string }) => error);
  check(
    "a second task with the same idempotency key is rejected",
    (duplicate as { code?: string } | null)?.code === "23505",
    (duplicate as { code?: string } | null)?.code ?? "inserted twice",
  );

  // 2. The conditional update applies once.
  const firstUpdate = await client.query(
    `update work_tasks
        set status = 'running', started_at = now()
      where id = $1 and status = any(array['pending']::text[])
      returning id, status, started_at`,
    [taskId],
  );
  check(
    "the conditional update applies the transition",
    firstUpdate.rowCount === 1,
    `${firstUpdate.rowCount} row(s)`,
  );

  const secondUpdate = await client.query(
    `update work_tasks
        set status = 'running'
      where id = $1 and status = any(array['pending']::text[])
      returning id`,
    [taskId],
  );
  check(
    "the same transition does not apply twice",
    secondUpdate.rowCount === 0,
    `${secondUpdate.rowCount} row(s)`,
  );

  // 3. A stale expectation matches nothing.
  const stale = await client.query(
    `update work_tasks
        set status = 'completed'
      where id = $1 and status = any(array['pending']::text[])
      returning id`,
    [taskId],
  );
  check(
    "a stale source status matches nothing",
    stale.rowCount === 0,
    `${stale.rowCount} row(s)`,
  );

  // 4. The revision counter moves with the transition.
  await client.query(
    `update work_tasks set status = 'failed', revision_count = 1 where id = $1`,
    [taskId],
  );
  const revision = await client.query(
    `update work_tasks
        set status = 'running', revision_count = revision_count + 1
      where id = $1 and status = any(array['failed']::text[])
      returning revision_count`,
    [taskId],
  );
  check(
    "a revision increments the counter in the same update",
    revision.rows[0]?.revision_count === 2,
    `revision_count = ${revision.rows[0]?.revision_count}`,
  );

  // 5. The CHECK constraint still holds.
  const invalid = await client
    .query(`update work_tasks set status = 'nonsense' where id = $1`, [taskId])
    .then(() => null)
    .catch((error: { code?: string }) => error);
  check(
    "the status CHECK rejects an unknown status",
    (invalid as { code?: string } | null)?.code === "23514",
    (invalid as { code?: string } | null)?.code ?? "accepted",
  );

  // 6. The user filter hides another user's task.
  const own = await client.query(
    `select id from work_tasks where id = $1 and user_id = $2`,
    [taskId, USER_A],
  );
  check("the owner finds the task", own.rowCount === 1, `${own.rowCount} row(s)`);

  const other = await client.query(
    `select id from work_tasks where id = $1 and user_id = $2`,
    [taskId, USER_B],
  );
  check(
    "another user does not find the task",
    other.rowCount === 0,
    `${other.rowCount} row(s)`,
  );

  await client.query(`delete from work_tasks where id = $1`, [taskId]);
  await client.query(`delete from auth.users where id = any($1)`, [[USER_A, USER_B]]);

  const failed = checks.filter((entry) => !entry.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    void client.end();
  });
