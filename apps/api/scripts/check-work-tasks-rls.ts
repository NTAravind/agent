/**
 * Live security assertions for the Phase 2 tables (work_tasks).
 *
 *   npx tsx --env-file=.env.local scripts/check-work-tasks-rls.ts
 *
 * Connects directly to Postgres and runs every statement as the
 * `authenticated` role with a JWT subject, exactly like PostgREST does:
 *
 *   1. `authenticated` holds no UPDATE/DELETE privilege on work_tasks,
 *   2. an UPDATE fails with 42501 (permission denied),
 *   3. a DELETE fails with 42501 (permission denied),
 *   4. the owner can SELECT their own row,
 *   5. another user cannot see that row (RLS).
 *
 * The rows it creates are removed again.
 */
import { Client, Pool } from "pg";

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
/** Separate sessions for the scoped (JWT) statements. */
const pool = new Pool({ connectionString: DATABASE_URL });

/** Runs a statement as the `authenticated` role with a JWT subject set. */
async function asUser(userId: string, sql: string): Promise<{ rows: unknown[]; error?: string }> {
  const scoped = await pool.connect();
  try {
    await scoped.query("begin");
    await scoped.query("set local role authenticated");
    await scoped.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    const result = await scoped.query(sql);
    await scoped.query("commit");
    return { rows: result.rows };
  } catch (error) {
    await scoped.query("rollback").catch(() => {});
    const code = (error as { code?: string }).code ?? "";
    const message = (error as { message?: string }).message ?? String(error);
    return { rows: [], error: code === "42501" ? "42501" : `${code}: ${message}` };
  } finally {
    scoped.release();
  }
}

async function main(): Promise<void> {
  await client.connect();

  // Fixture: two users and one task owned by user A.
  await client.query(
    `insert into auth.users (id) values ($1), ($2) on conflict (id) do nothing`,
    [USER_A, USER_B],
  );
  const inserted = await client.query(
    `insert into work_tasks (user_id, objective) values ($1, 'rls check') returning id`,
    [USER_A],
  );
  const taskId = inserted.rows[0]?.id as string;

  const updatePrivilege = await client.query(
    `select has_table_privilege('authenticated', 'work_tasks', 'UPDATE') as allowed`,
  );
  check(
    "authenticated holds no UPDATE privilege on work_tasks",
    updatePrivilege.rows[0]?.allowed === false,
    `has_table_privilege = ${updatePrivilege.rows[0]?.allowed}`,
  );

  const deletePrivilege = await client.query(
    `select has_table_privilege('authenticated', 'work_tasks', 'DELETE') as allowed`,
  );
  check(
    "authenticated holds no DELETE privilege on work_tasks",
    deletePrivilege.rows[0]?.allowed === false,
    `has_table_privilege = ${deletePrivilege.rows[0]?.allowed}`,
  );

  const update = await asUser(USER_A, `update work_tasks set status = 'completed' where id = '${taskId}'`);
  check("a client UPDATE fails with 42501", update.error === "42501", update.error ?? "no error");

  const remove = await asUser(USER_A, `delete from work_tasks where id = '${taskId}'`);
  check("a client DELETE fails with 42501", remove.error === "42501", remove.error ?? "no error");

  const own = await asUser(USER_A, `select id from work_tasks where id = '${taskId}'`);
  check("the owner can SELECT their own row", own.rows.length === 1, `${own.rows.length} row(s)`);

  const other = await asUser(USER_B, `select id from work_tasks where id = '${taskId}'`);
  check("another user cannot see the row", other.rows.length === 0, `${other.rows.length} row(s)`);

  const insert = await asUser(USER_A, `insert into work_tasks (user_id, objective) values ('${USER_A}', 'forged')`);
  check("a client INSERT fails with 42501", insert.error === "42501", insert.error ?? "no error");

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
    void pool.end();
  });

