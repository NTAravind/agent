import type {
  ApprovalsInbox,
  ApprovalsInboxQuery,
  BotOverview,
  WorkTaskDetail,
  WorkTaskListQuery,
  WorkTaskListResponse,
  WorkspaceFileContent,
  WorkspaceFilesQuery,
  WorkspaceFilesResponse,
} from '@agent/shared';

import { authedFetch } from '@/lib/api-session';

/**
 * The client of the Bot-centric reads (Phase 6A).
 *
 * One function per route, no hidden state, no caching: the screens decide
 * when to read (the Bot screen polls while it is focused), and every answer
 * comes from the server's own contract in `@agent/shared`.
 *
 * The query parameters use the **URL spelling** (`agent_id`, `root_only`) —
 * the server parses them with the shared schemas.
 */

/** `GET /api/agents/:id/overview` — everything the Bot screen shows. */
export async function fetchBotOverview(agentId: string): Promise<BotOverview> {
  return await authedFetch<BotOverview>(`/api/agents/${agentId}/overview`);
}

/** `GET /api/work-tasks` — one page of the caller's work tasks. */
export async function fetchWorkTasks(
  query: WorkTaskListQuery = { limit: 20, offset: 0, root_only: false },
): Promise<WorkTaskListResponse> {
  const params = new URLSearchParams();
  if (query.agent_id) params.set('agent_id', query.agent_id);
  if (query.status) params.set('status', query.status);
  if (query.root_only) params.set('root_only', '1');
  params.set('limit', String(query.limit));
  params.set('offset', String(query.offset));
  const search = params.toString();
  return await authedFetch<WorkTaskListResponse>(
    `/api/work-tasks${search ? `?${search}` : ''}`,
  );
}

/** `GET /api/work-tasks/:id` — the task, its tree, its attempts and its result. */
export async function fetchWorkTask(taskId: string): Promise<WorkTaskDetail> {
  return await authedFetch<WorkTaskDetail>(`/api/work-tasks/${taskId}`);
}

/** `GET /api/approvals/inbox` — the pending approvals, grouped. */
export async function fetchApprovalsInbox(
  query: ApprovalsInboxQuery = { limit: 20 },
): Promise<ApprovalsInbox> {
  const params = new URLSearchParams();
  if (query.agent_id) params.set('agent_id', query.agent_id);
  params.set('limit', String(query.limit));
  return await authedFetch<ApprovalsInbox>(`/api/approvals/inbox?${params.toString()}`);
}

/** `GET /api/workspace/files` — the caller's workspace files. */
export async function fetchWorkspaceFiles(
  query: WorkspaceFilesQuery = { limit: 50, offset: 0 },
): Promise<WorkspaceFilesResponse> {
  const params = new URLSearchParams();
  if (query.status) params.set('status', query.status);
  params.set('limit', String(query.limit));
  params.set('offset', String(query.offset));
  return await authedFetch<WorkspaceFilesResponse>(
    `/api/workspace/files?${params.toString()}`,
  );
}

/** `GET /api/workspace/files/:id/content` — the file's text, as untrusted data. */
export async function fetchWorkspaceFileContent(fileId: string): Promise<WorkspaceFileContent> {
  return await authedFetch<WorkspaceFileContent>(`/api/workspace/files/${fileId}/content`);
}

/**
 * `DELETE /api/workspace/files/:id` — the user throws a file away.
 *
 * The delete needs no approval: it frees the user's own quota. It is
 * idempotent, so a repeated delete answers "deleted" too.
 */
export async function deleteWorkspaceFile(
  fileId: string,
): Promise<{ deleted: boolean; alreadyDeleted: boolean }> {
  return await authedFetch<{ deleted: boolean; alreadyDeleted: boolean }>(
    `/api/workspace/files/${fileId}`,
    { method: 'DELETE' },
  );
}
