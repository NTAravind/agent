/**
 * Live isolation assertions for the memory scopes (user | bot | task).
 *
 *   npx tsx --env-file=.env.local scripts/check-memory-scopes.ts
 *
 * Connects directly to Postgres and checks the isolation matrix of
 * `docs/bots/phase-1/migration-plan.md` §3a:
 *
 *   1. the user-level list holds user rows only (no Bot, no task rows),
 *   2. Bot A never reads Bot B's rows (and vice versa),
 *   3. a task's rows stay inside the task,
 *   4. the search RPC honours the scope (and the old call still works),
 *   5. the user-level delete never removes a Bot or task row,
 *   6. the scope CHECK rejects a malformed row,
 *   7. legacy rows (no scope column) are user-scoped and still visible.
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

/** A 768-dimension embedding — the distance does not matter, the rows do. */
const EMBEDDING = `[${new Array(768).fill(1).join(",")}]`;

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const client = new Client({ connectionString: DATABASE_URL });

type MemoryRow = { id: string; scope: string };

async function main(): Promise<void> {
  await client.connect();

  await client.query(
    `insert into auth.users (id) values ($1), ($2) on conflict (id) do nothing`,
    [USER_A, USER_B],
  );

  const agentA = (
    await client.query(
      `insert into agents (user_id, name) values ($1, 'scope check bot a') returning id`,
      [USER_A],
    )
  ).rows[0]?.id as string;
  const agentB = (
    await client.query(
      `insert into agents (user_id, name) values ($1, 'scope check bot b') returning id`,
      [USER_A],
    )
  ).rows[0]?.id as string;

  const taskId = (
    await client.query(
      `insert into work_tasks (user_id, objective) values ($1, 'scope check') returning id`,
      [USER_A],
    )
  ).rows[0]?.id as string;

  const insert = async (
    content: string,
    scope?: { scope: string; agentId?: string | null; workTaskId?: string | null },
  ): Promise<string> => {
    const row = await client.query(
      `insert into memories (user_id, kind, content, embedding, scope, agent_id, work_task_id)
       values ($1, 'fact', $2, $3::vector,
               coalesce($4, 'user'), $5, $6)
       returning id`,
      [
        USER_A,
        content,
        EMBEDDING,
        scope?.scope ?? null,
        scope?.agentId ?? null,
        scope?.workTaskId ?? null,
      ],
    );
    return row.rows[0]?.id as string;
  };

  const userMemory = await insert("the shared user level");
  const botAMemory = await insert("bot a knows this", {
    scope: "bot",
    agentId: agentA,
  });
  const botBMemory = await insert("bot b knows this", {
    scope: "bot",
    agentId: agentB,
  });
  const taskMemory = await insert("the task knows this", {
    scope: "task",
    workTaskId: taskId,
  });
  const otherUserMemory = (
    await client.query(
      `insert into memories (user_id, kind, content, embedding)
       values ($1, 'fact', 'another user', $2::vector) returning id`,
      [USER_B, EMBEDDING],
    )
  ).rows[0]?.id as string;

  // A legacy row: inserted without the scope column — it defaults to 'user'.
  const legacyMemory = (
    await client.query(
      `insert into memories (user_id, kind, content, embedding)
       values ($1, 'fact', 'a legacy memory', $2::vector) returning id, scope`,
      [USER_A, EMBEDDING],
    )
  ).rows[0] as MemoryRow;

  // 1. The user-level list.
  const userList = await client.query(
    `select id from memories where user_id = $1 and scope = 'user' order by id`,
    [USER_A],
  );
  const userIds = userList.rows.map((row) => row.id as string);
  check(
    "the user-level list holds the user rows only",
    userIds.includes(userMemory) &&
      userIds.includes(legacyMemory.id) &&
      !userIds.includes(botAMemory) &&
      !userIds.includes(botBMemory) &&
      !userIds.includes(taskMemory) &&
      !userIds.includes(otherUserMemory),
    `${userIds.length} row(s)`,
  );

  check(
    "a legacy row is user-scoped and still visible",
    legacyMemory.scope === "user" && userIds.includes(legacyMemory.id),
    `scope = ${legacyMemory.scope}`,
  );

  // 2. Bot A and Bot B.
  const botAList = await client.query(
    `select id from memories where user_id = $1 and scope = 'bot' and agent_id = $2`,
    [USER_A, agentA],
  );
  check(
    "Bot A reads its own rows only",
    botAList.rows.length === 1 && botAList.rows[0]?.id === botAMemory,
    `${botAList.rows.length} row(s)`,
  );

  const botBList = await client.query(
    `select id from memories where user_id = $1 and scope = 'bot' and agent_id = $2`,
    [USER_A, agentB],
  );
  check(
    "Bot B never reads Bot A's rows",
    botBList.rows.length === 1 && botBList.rows[0]?.id === botBMemory,
    `${botBList.rows.length} row(s)`,
  );

  // 3. The task.
  const taskList = await client.query(
    `select id from memories where user_id = $1 and scope = 'task' and work_task_id = $2`,
    [USER_A, taskId],
  );
  check(
    "a task's rows stay inside the task",
    taskList.rows.length === 1 && taskList.rows[0]?.id === taskMemory,
    `${taskList.rows.length} row(s)`,
  );

  // 4. The search RPC.
  const searchUser = await client.query(
    `select id from search_memories($1, $2::vector, 20, 'user', null, null)`,
    [USER_A, EMBEDDING],
  );
  const searchUserIds = searchUser.rows.map((row) => row.id as string);
  check(
    "the search RPC reads the user level only",
    searchUserIds.includes(userMemory) &&
      searchUserIds.includes(legacyMemory.id) &&
      !searchUserIds.includes(botAMemory) &&
      !searchUserIds.includes(botBMemory) &&
      !searchUserIds.includes(taskMemory),
    `${searchUserIds.length} row(s)`,
  );

  const searchBotA = await client.query(
    `select id from search_memories($1, $2::vector, 20, 'bot', $3, null)`,
    [USER_A, EMBEDDING, agentA],
  );
  check(
    "the search RPC reads one Bot's rows",
    searchBotA.rows.length === 1 && searchBotA.rows[0]?.id === botAMemory,
    `${searchBotA.rows.length} row(s)`,
  );

  const searchBotWithoutOwner = await client.query(
    `select id from search_memories($1, $2::vector, 20, 'bot', null, null)`,
    [USER_A, EMBEDDING],
  );
  check(
    "a Bot search without its owner reads nothing",
    searchBotWithoutOwner.rows.length === 0,
    `${searchBotWithoutOwner.rows.length} row(s)`,
  );

  const searchTask = await client.query(
    `select id from search_memories($1, $2::vector, 20, 'task', null, $3)`,
    [USER_A, EMBEDDING, taskId],
  );
  check(
    "the search RPC reads one task's rows",
    searchTask.rows.length === 1 && searchTask.rows[0]?.id === taskMemory,
    `${searchTask.rows.length} row(s)`,
  );

  // The old call (no scope parameters) still works and reads the user level.
  const searchLegacy = await client.query(
    `select id from search_memories($1, $2::vector, 20)`,
    [USER_A, EMBEDDING],
  );
  const searchLegacyIds = searchLegacy.rows.map((row) => row.id as string);
  check(
    "the old call still works and reads the user level only",
    searchLegacyIds.includes(userMemory) &&
      !searchLegacyIds.includes(botAMemory) &&
      !searchLegacyIds.includes(taskMemory),
    `${searchLegacyIds.length} row(s)`,
  );

  // 5. The user-level delete never touches a Bot or task row.
  const deleted = await client.query(
    `delete from memories where id = $1 and user_id = $2 and scope = 'user' returning id`,
    [botAMemory, USER_A],
  );
  const botSurvived = await client.query(
    `select id from memories where id = $1`,
    [botAMemory],
  );
  check(
    "the user-level delete never removes a Bot row",
    deleted.rowCount === 0 && botSurvived.rowCount === 1,
    `deleted ${deleted.rowCount} row(s), ${botSurvived.rowCount} left`,
  );

  // 6. The CHECK rejects a malformed row.
  const malformedBot = await client
    .query(
      `insert into memories (user_id, kind, content, scope) values ($1, 'fact', 'bad', 'bot')`,
      [USER_A],
    )
    .then(() => null)
    .catch((error: { code?: string }) => error);
  check(
    "a Bot row without its Bot is rejected",
    (malformedBot as { code?: string } | null)?.code === "23514",
    (malformedBot as { code?: string } | null)?.code ?? "accepted",
  );

  const malformedUser = await client
    .query(
      `insert into memories (user_id, kind, content, scope, agent_id)
       values ($1, 'fact', 'bad', 'user', $2)`,
      [USER_A, agentA],
    )
    .then(() => null)
    .catch((error: { code?: string }) => error);
  check(
    "a user row with a Bot is rejected",
    (malformedUser as { code?: string } | null)?.code === "23514",
    (malformedUser as { code?: string } | null)?.code ?? "accepted",
  );

  // The cleanup.
  await client.query(`delete from memories where user_id = any($1)`, [[USER_A, USER_B]]);
  await client.query(`delete from work_tasks where id = $1`, [taskId]);
  await client.query(`delete from agents where id = any($1)`, [[agentA, agentB]]);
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
