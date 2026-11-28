/**
 * Real-user-JWT security assertions for `work_tasks` — the precondition-2 check.
 *
 *   npx tsx --env-file=.env.local scripts/check-work-tasks-rls-jwt.ts
 *
 * Two layers, both against the **real** project:
 *
 *   A. SQL as the `authenticated` role with the JWT subject of the single
 *      existing auth user set — asserts the exact SQLSTATE (`42501`).
 *   B. Real PostgREST requests with a real `Authorization: Bearer <jwt>`
 *      minted through the Auth Admin API (magic link, no email sent) — the
 *      same path the app's clients take.
 *
 * The project enforces single-account auth (`BEFORE INSERT ON auth.users`
 * raises), so a second auth user cannot be created here: cross-user
 * invisibility is asserted from the stored RLS policy definition instead,
 * and is covered end-to-end by scripts/check-work-tasks-rls.ts against a
 * database that allows two users.
 *
 * The row it creates is removed again.
 */
import { Client, Pool } from "pg";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DATABASE_URL = process.env.DATABASE_URL;
if (!SUPABASE_URL || !SERVICE_ROLE || !DATABASE_URL) {
  console.error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / DATABASE_URL must be set.");
  process.exit(2);
}

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const client = new Client({ connectionString: DATABASE_URL });
const pool = new Pool({ connectionString: DATABASE_URL });

/** Runs SQL as `authenticated` with a JWT subject, like PostgREST does. */
async function asAuthenticated(
  userId: string,
  sql: string,
): Promise<{ rows: unknown[]; error?: string; sqlState?: string }> {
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
    return {
      rows: [],
      error: code === "42501" ? "42501" : `${code}: ${message}`,
      sqlState: code,
    };
  } finally {
    scoped.release();
  }
}

/** Issues a real access token for the single existing auth user. */
async function mintAccessToken(): Promise<{ userId: string; token: string }> {
  const users = await client.query(
    `select id, email from auth.users order by created_at limit 1`,
  );
  const user = users.rows[0] as { id: string; email: string } | undefined;
  if (!user) throw new Error("no auth user exists — cannot mint a real JWT");

  const mint = await fetch(`${SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SERVICE_ROLE}`,
      apikey: SERVICE_ROLE as string,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ type: "magiclink", email: user.email }),
  });
  const body = (await mint.json()) as {
    action_link?: string;
    properties?: { action_link?: string };
    error_code?: string;
    msg?: string;
  };
  const actionLink = body.action_link ?? body.properties?.action_link;
  if (!mint.ok || !actionLink) {
    throw new Error(`generate_link failed: ${mint.status} ${body.error_code ?? body.msg}`);
  }

  const followed = await fetch(actionLink, { redirect: "manual" });
  const location = followed.headers.get("location");
  if (!location || !location.includes("#")) {
    throw new Error(`magic link did not redirect with tokens (status ${followed.status})`);
  }
  const token = new URLSearchParams(location.split("#")[1]).get("access_token");
  if (!token) throw new Error("redirect fragment carried no access_token");
  return { userId: user.id, token };
}

/** One PostgREST request with the real JWT. */
async function rest(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; ok: boolean; body: unknown }> {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: SERVICE_ROLE as string,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* keep the text */
  }
  return { status: response.status, ok: response.ok, body: parsed };
}

async function main(): Promise<void> {
  await client.connect();

  const exists = await client.query(
    `select to_regclass('public.work_tasks') as t`,
  );
  if (!exists.rows[0]?.t) {
    console.error("work_tasks does not exist — apply 0023-0026 first.");
    process.exit(2);
  }

  // ---------------------------------------------------------------- fixture
  const { userId, token } = await mintAccessToken();
  console.log(`minted a real access_token for ${userId.slice(0, 8)}… (${token.length} chars)\n`);

  const inserted = await client.query(
    `insert into work_tasks (user_id, objective) values ($1, 'real jwt check') returning id`,
    [userId],
  );
  const taskId = inserted.rows[0]?.id as string;
  const foreignUserId = "99999999-9999-4999-8999-999999999999";

  // ------------------------------------------- A. SQL with the JWT subject
  const updatePrivilege = await client.query(
    `select has_table_privilege('authenticated', 'work_tasks', 'UPDATE') as u,
            has_table_privilege('authenticated', 'work_tasks', 'INSERT') as i,
            has_table_privilege('authenticated', 'work_tasks', 'DELETE') as d`,
  );
  const privileges = updatePrivilege.rows[0] as { u: boolean; i: boolean; d: boolean };
  check(
    "authenticated holds no INSERT/UPDATE/DELETE privilege on work_tasks",
    privileges.u === false && privileges.i === false && privileges.d === false,
    `update=${privileges.u} insert=${privileges.i} delete=${privileges.d}`,
  );

  const update = await asAuthenticated(
    userId,
    `update work_tasks set status = 'completed' where id = '${taskId}'`,
  );
  check("a client UPDATE fails with 42501", update.sqlState === "42501", update.error ?? "no error");

  const remove = await asAuthenticated(
    userId,
    `delete from work_tasks where id = '${taskId}'`,
  );
  check("a client DELETE fails with 42501", remove.sqlState === "42501", remove.error ?? "no error");

  const forge = await asAuthenticated(
    userId,
    `insert into work_tasks (user_id, objective) values ('${userId}', 'forged')`,
  );
  check("a client INSERT fails with 42501", forge.sqlState === "42501", forge.error ?? "no error");

  const own = await asAuthenticated(
    userId,
    `select id from work_tasks where id = '${taskId}'`,
  );
  check("the owner can SELECT their own row", own.rows.length === 1, `${own.rows.length} row(s)`);

  const rls = await client.query(
    `select c.relrowsecurity as enabled,
            (select count(*) from pg_policies where tablename = 'work_tasks') as policies,
            (select string_agg(policyname || ' ' || cmd || ': ' || qual, '; ')
               from pg_policies where tablename = 'work_tasks') as defs
       from pg_class c
      where c.relname = 'work_tasks' and c.relnamespace = 'public'::regnamespace`,
  );
  const rlsRow = rls.rows[0] as { enabled: boolean; policies: number; defs: string };
  check(
    "RLS is enabled with exactly one SELECT-only policy",
    rlsRow.enabled === true &&
      Number(rlsRow.policies) === 1 &&
      String(rlsRow.defs).includes("SELECT"),
    `policies=${rlsRow.policies} ${rlsRow.defs}`,
  );
  check(
    "the policy is the owner check user_id = auth.uid() (cross-user rows invisible)",
    String(rlsRow.defs).includes("user_id = auth.uid()"),
    rlsRow.defs,
  );

  // --------------------------------- B. Real PostgREST requests, real JWT
  const list = await rest(token, "GET", `work_tasks?select=id&id=eq.${taskId}`);
  check(
    "real JWT: the owner's row is readable through PostgREST",
    list.ok && Array.isArray(list.body) && list.body.length === 1,
    `status=${list.status} rows=${Array.isArray(list.body) ? list.body.length : "?"}`,
  );

  const foreign = await rest(
    token,
    "GET",
    `work_tasks?select=id&user_id=eq.${foreignUserId}`,
  );
  check(
    "real JWT: a foreign owner filter returns no rows",
    foreign.ok && Array.isArray(foreign.body) && foreign.body.length === 0,
    `status=${foreign.status} rows=${Array.isArray(foreign.body) ? foreign.body.length : "?"}`,
  );

  const patch = await rest(token, "PATCH", `work_tasks?id=eq.${taskId}`, {
    status: "completed",
  });
  check(
    "real JWT: PATCH is refused",
    !patch.ok,
    `status=${patch.status} ${JSON.stringify(patch.body).slice(0, 90)}`,
  );

  const del = await rest(token, "DELETE", `work_tasks?id=eq.${taskId}`);
  check("real JWT: DELETE is refused", !del.ok, `status=${del.status}`);

  const post = await rest(token, "POST", `work_tasks`, {
    user_id: userId,
    objective: "forged via rest",
  });
  check("real JWT: POST is refused", !post.ok, `status=${post.status}`);

  // ------------------------------------------------------------- cleanup
  await client.query(`delete from work_tasks where id = $1`, [taskId]);
  await pool.end();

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
