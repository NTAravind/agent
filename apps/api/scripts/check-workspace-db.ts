#!/usr/bin/env node
/**
 * The real-database check for the Phase 5A workspace (step 1).
 *
 *   npm run check:workspace-db --workspace api
 *
 * Everything here is the **real** project — the real bucket, the real table,
 * the real policies, and a **real user JWT** minted through the auth server.
 * The script refuses to run when the migration was not applied.
 *
 * What it asserts:
 *
 *   A. the bucket is private and carries **one** policy — a per-user SELECT.
 *      There is no insert/update/delete policy, so a client can neither
 *      write a workspace object nor destroy one;
 *   B. `authenticated` holds no INSERT/UPDATE/DELETE privilege on
 *      `workspace_files`, and a client write fails with the exact SQLSTATE
 *      `42501` — `status = 'kept'` may only be written by the service role,
 *      through the Review Files approval;
 *   C. the owner can read their own rows and a foreign owner's row is
 *      invisible;
 *   D. a client cannot read an object under another user's folder, and
 *      cannot update or delete a storage object;
 *   E. the **Review Files** decision (step 4) on the real project: the
 *      approvals table carries every column the review row writes, the
 *      pending rows are unique per (run, tool, digest), the path and the
 *      status of a workspace file are closed, the service role (and only the
 *      service role) may write `kept`, and the real TTL purge throws an
 *      expired file away — row first, object second — and is idempotent.
 *
 * The rows and the objects it creates are removed again.
 */
import { Client, Pool } from "pg";

import { purgeExpiredWorkspaceFiles } from "../lib/workspace/service";

const DATABASE_URL = process.env.DATABASE_URL;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!DATABASE_URL || !SUPABASE_URL || !SERVICE_ROLE) {
  console.error(
    "This check needs DATABASE_URL, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (apps/api/.env.local).",
  );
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

/** One storage request — the service role writes, the client may only read. */
async function storage(
  jwt: string,
  method: string,
  objectPath: string,
  body?: string,
): Promise<{ status: number; ok: boolean; text: string }> {
  const response = await fetch(
    `${SUPABASE_URL}/storage/v1/object/workspace/${objectPath}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        apikey: SERVICE_ROLE as string,
        "Content-Type": "text/plain",
        ...(body === undefined ? {} : { "x-upsert": "false" }),
      },
      body,
    },
  );
  return { status: response.status, ok: response.ok, text: await response.text() };
}

async function main(): Promise<void> {
  await client.connect();

  // ------------------------------------------------- the migration is applied
  const table = await client.query(`select to_regclass('public.workspace_files') as t`);
  if (!table.rows[0]?.t) {
    console.error("workspace_files does not exist — apply db/migrations/0034_workspace.sql first.");
    process.exit(2);
  }
  const bucket = await client.query(`select id, public from storage.buckets where id = 'workspace'`);
  if (bucket.rows.length === 0) {
    console.error("the `workspace` bucket does not exist — apply db/migrations/0034_workspace.sql first.");
    process.exit(2);
  }
  check("the migration is applied (table + bucket)", true, "workspace_files + workspace bucket");

  // ---------------------------------------------------------------- fixture
  const { userId, token } = await mintAccessToken();
  console.log(`minted a real access_token for ${userId.slice(0, 8)}… (${token.length} chars)\n`);

  const inserted = await client.query(
    `insert into workspace_files (user_id, path, mime, size, content_hash, status)
     values ($1, $2, 'text/plain', 5, 'deadbeef', 'temp') returning id`,
    [userId, `${userId}/root-1/.temp/note.txt`],
  );
  const fileId = inserted.rows[0]?.id as string;
  const foreignUserId = "99999999-9999-4999-8999-999999999999";

  // --- A. the bucket and its policies -------------------------------------
  const bucketRow = bucket.rows[0] as { id: string; public: boolean };
  check("the bucket is private", bucketRow.public === false, `public=${bucketRow.public}`);

  const policies = await client.query(
    `select policyname, cmd, roles::text as roles, qual
       from pg_policies
      where schemaname = 'storage' and tablename = 'objects' and policyname like 'workspace%'`,
  );
  const policyRows = policies.rows as Array<{
    policyname: string;
    cmd: string;
    roles: string;
    qual: string;
  }>;
  check(
    "the bucket carries exactly one policy — a per-user SELECT",
    policyRows.length === 1 &&
      policyRows[0]?.cmd === "SELECT" &&
      String(policyRows[0]?.qual).includes("bucket_id = 'workspace'") &&
      String(policyRows[0]?.qual).includes("auth.uid()") &&
      String(policyRows[0]?.qual).includes("storage.foldername(name)"),
    policyRows.map((row) => `${row.policyname} ${row.cmd}`).join(", ") || "(none)",
  );
  check(
    "there is no client INSERT/UPDATE/DELETE policy on the bucket",
    !policyRows.some((row) => row.cmd === "INSERT" || row.cmd === "UPDATE" || row.cmd === "DELETE"),
    policyRows.map((row) => row.cmd).join(", ") || "(none)",
  );

  // --- B. the table is server-owned ----------------------------------------
  const privileges = await client.query(
    `select has_table_privilege('authenticated', 'workspace_files', 'UPDATE') as u,
            has_table_privilege('authenticated', 'workspace_files', 'INSERT') as i,
            has_table_privilege('authenticated', 'workspace_files', 'DELETE') as d,
            has_table_privilege('authenticated', 'workspace_files', 'SELECT') as s`,
  );
  const priv = privileges.rows[0] as { u: boolean; i: boolean; d: boolean; s: boolean };
  check(
    "authenticated holds no INSERT/UPDATE/DELETE privilege on workspace_files",
    priv.u === false && priv.i === false && priv.d === false && priv.s === true,
    `update=${priv.u} insert=${priv.i} delete=${priv.d} select=${priv.s}`,
  );

  const update = await asAuthenticated(
    userId,
    `update workspace_files set status = 'kept' where id = '${fileId}'`,
  );
  check(
    "a client UPDATE (status → kept) fails with 42501",
    update.sqlState === "42501",
    update.error ?? "no error",
  );

  const remove = await asAuthenticated(
    userId,
    `delete from workspace_files where id = '${fileId}'`,
  );
  check("a client DELETE fails with 42501", remove.sqlState === "42501", remove.error ?? "no error");

  const forge = await asAuthenticated(
    userId,
    `insert into workspace_files (user_id, path, mime, size, content_hash, status)
     values ('${userId}', '${userId}/root-1/.temp/forged.txt', 'text/plain', 1, 'x', 'kept')`,
  );
  check(
    "a client INSERT (a forged kept file) fails with 42501",
    forge.sqlState === "42501",
    forge.error ?? "no error",
  );

  const rls = await client.query(
    `select c.relrowsecurity as enabled,
            (select count(*) from pg_policies where tablename = 'workspace_files') as policies,
            (select string_agg(policyname || ' ' || cmd || ': ' || qual, '; ')
               from pg_policies where tablename = 'workspace_files') as defs
       from pg_class c
      where c.relname = 'workspace_files' and c.relnamespace = 'public'::regnamespace`,
  );
  const rlsRow = rls.rows[0] as { enabled: boolean; policies: number; defs: string };
  check(
    "RLS is enabled with exactly one SELECT-only owner policy",
    rlsRow.enabled === true &&
      Number(rlsRow.policies) === 1 &&
      String(rlsRow.defs).includes("user_id = auth.uid()"),
    `policies=${rlsRow.policies} ${rlsRow.defs}`,
  );

  // --- C. what the owner may read ------------------------------------------
  const own = await asAuthenticated(userId, `select id from workspace_files where id = '${fileId}'`);
  check("the owner can SELECT their own row", own.rows.length === 1, `${own.rows.length} row(s)`);

  const foreignRead = await asAuthenticated(
    userId,
    `select id from workspace_files where user_id = '${foreignUserId}'`,
  );
  check(
    "a foreign owner's rows are invisible",
    foreignRead.rows.length === 0,
    `${foreignRead.rows.length} row(s)`,
  );

  const restOwn = await rest(token, "GET", `workspace_files?select=id&id=eq.${fileId}`);
  check(
    "real JWT: the owner's row is readable through PostgREST",
    restOwn.ok && Array.isArray(restOwn.body) && restOwn.body.length === 1,
    `status=${restOwn.status}`,
  );

  const restForeign = await rest(
    token,
    "GET",
    `workspace_files?select=id&user_id=eq.${foreignUserId}`,
  );
  check(
    "real JWT: a foreign owner filter returns no rows",
    restForeign.ok && Array.isArray(restForeign.body) && restForeign.body.length === 0,
    `status=${restForeign.status}`,
  );

  const restWrite = await rest(token, "PATCH", `workspace_files?id=eq.${fileId}`, {
    status: "kept",
  });
  check(
    "real JWT: a client PATCH is refused",
    !restWrite.ok && (restWrite.status === 401 || restWrite.status === 403 || restWrite.status === 405),
    `status=${restWrite.status}`,
  );

  // --- D. the objects -------------------------------------------------------
  const ownObject = `${userId}/root-1/.temp/note.txt`;
  const foreignObject = `${foreignUserId}/root-1/.temp/secret.txt`;

  const upload = await storage(SERVICE_ROLE as string, "POST", ownObject, "hello");
  check("the service role can write a workspace object", upload.ok, `status=${upload.status}`);

  const uploadForeign = await storage(SERVICE_ROLE as string, "POST", foreignObject, "secret");
  check("the service role can write a foreign-folder object", uploadForeign.ok, `status=${uploadForeign.status}`);

  const readOwn = await storage(token, "GET", ownObject);
  check(
    "real JWT: the owner can read their own object",
    readOwn.ok && readOwn.text === "hello",
    `status=${readOwn.status}`,
  );

  const readForeign = await storage(token, "GET", foreignObject);
  check(
    "real JWT: the owner cannot read another user's object",
    !readForeign.ok,
    `status=${readForeign.status} ${readForeign.text.slice(0, 120)}`,
  );

  const clientUpdate = await storage(token, "PUT", ownObject, "tampered");
  check(
    "real JWT: a client cannot update a storage object",
    !clientUpdate.ok,
    `status=${clientUpdate.status}`,
  );

  const clientDelete = await storage(token, "DELETE", ownObject);
  check(
    "real JWT: a client cannot delete a storage object",
    !clientDelete.ok,
    `status=${clientDelete.status}`,
  );

  const stillThere = await storage(token, "GET", ownObject);
  check(
    "the object survived the refused client delete",
    stillThere.ok && stillThere.text === "hello",
    `status=${stillThere.status}`,
  );

  // --- E. the Review Files decision on the real project ---------------------
  // The review reuses the Phase 3B approvals table: one row per file, the
  // args bound to the digest the user approved.
  const approvalColumns = await client.query(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'approvals'`,
  );
  const columnNames = (approvalColumns.rows as Array<{ column_name: string }>).map(
    (row) => row.column_name,
  );
  const needed = ["batch_id", "args_digest", "expires_at", "flagged", "flags", "consumed_at"];
  const missing = needed.filter((name) => !columnNames.includes(name));
  check(
    "the approvals table carries every column the review row writes",
    missing.length === 0,
    missing.length > 0 ? `missing: ${missing.join(", ")}` : needed.join(", "),
  );

  const pendingIndex = await client.query(
    `select indexdef from pg_indexes
      where tablename = 'approvals' and indexname = 'idx_approvals_pending_unique'`,
  );
  const indexDef = String(pendingIndex.rows[0]?.indexdef ?? "");
  check(
    "the pending rows are unique per (run, tool, digest) — two files, two rows",
    indexDef.includes("UNIQUE") &&
      indexDef.includes("run_id") &&
      indexDef.includes("tool_name") &&
      indexDef.includes("args_digest"),
    indexDef || "(no index)",
  );

  const duplicate = await client
    .query(
      `insert into workspace_files (user_id, path, mime, size, content_hash, status)
       values ($1, $2, 'text/plain', 5, 'deadbeef', 'temp')`,
      [userId, `${userId}/root-1/.temp/note.txt`],
    )
    .then(() => null, (error: { code?: string }) => error);
  check(
    "a duplicate (user_id, path) fails with 23505",
    (duplicate as { code?: string } | null)?.code === "23505",
    (duplicate as { code?: string } | null)?.code ?? "no error",
  );

  const badStatus = await client
    .query(
      `insert into workspace_files (user_id, path, mime, size, content_hash, status)
       values ($1, $2, 'text/plain', 5, 'deadbeef', 'kept_whenever')`,
      [userId, `${userId}/root-1/.temp/bad-status.txt`],
    )
    .then(() => null, (error: { code?: string }) => error);
  check(
    "an unknown status fails with 23514 — the vocabulary is closed",
    (badStatus as { code?: string } | null)?.code === "23514",
    (badStatus as { code?: string } | null)?.code ?? "no error",
  );

  const serverKeep = await client.query(
    `update workspace_files set status = 'kept', expires_at = null where id = $1 returning status`,
    [fileId],
  );
  check(
    "the service role can perform the keep's write (status → kept)",
    serverKeep.rows[0]?.status === "kept",
    `status=${serverKeep.rows[0]?.status}`,
  );

  // The TTL purge (the crash path) against the real project: an expired
  // temporary file is marked `discarded` and its object is removed; a second
  // tick finds nothing left to do.
  const expiredPath = `${userId}/root-1/.temp/expired.txt`;
  await storage(SERVICE_ROLE as string, "POST", expiredPath, "expired");
  const expiredRow = await client.query(
    `insert into workspace_files (user_id, path, mime, size, content_hash, status, expires_at)
     values ($1, $2, 'text/plain', 7, 'expiredhash', 'temp', now() - interval '1 hour')
     returning id`,
    [userId, expiredPath],
  );
  const expiredId = expiredRow.rows[0]?.id as string;
  const purge = await purgeExpiredWorkspaceFiles();
  const afterPurge = await client.query(
    `select status from workspace_files where id = $1`,
    [expiredId],
  );
  check(
    "the real purge marks the expired file discarded",
    afterPurge.rows[0]?.status === "discarded",
    `scanned=${purge.scanned} discarded=${purge.discarded} failed=${purge.failed}`,
  );
  const goneObject = await storage(SERVICE_ROLE as string, "GET", expiredPath);
  check(
    "the real purge removes the expired object",
    !goneObject.ok,
    `status=${goneObject.status}`,
  );
  const secondPurge = await purgeExpiredWorkspaceFiles();
  check(
    "a second purge tick finds nothing left to do",
    secondPurge.discarded === 0,
    `discarded=${secondPurge.discarded}`,
  );

  // ---------------------------------------------------------------- clean up
  await storage(SERVICE_ROLE as string, "DELETE", ownObject);
  await storage(SERVICE_ROLE as string, "DELETE", foreignObject);
  await storage(SERVICE_ROLE as string, "DELETE", expiredPath);
  await client.query(`delete from workspace_files where id = $1`, [fileId]);
  await client.query(`delete from workspace_files where id = $1`, [expiredId]);
  console.log("\nCleaned up: the objects and the workspace_files rows.");

  const failed = checks.filter((entry) => !entry.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
}

void main()
  .catch((error) => {
    console.error("The workspace database check failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await client.end().catch(() => {});
    await pool.end().catch(() => {});
  });
