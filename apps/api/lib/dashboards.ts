import { randomUUID } from "node:crypto";

import type {
  Dashboard,
  DashboardCreate,
  DashboardSummary,
  DashboardApiUpdate,
  DashboardVersion,
  DashboardWidget,
} from "@agent/shared";

import { supabaseAdmin } from "@/lib/supabase/server";

type DashboardRow = {
  id: string;
  user_id: string;
  title: string;
  description: string | null;
  created_by_agent_id: string | null;
  layout: Dashboard["layout"];
  version: number;
  created_at: string;
  updated_at: string;
};
type WidgetRow = {
  id: string;
  dashboard_id: string;
  type: DashboardWidget["type"];
  title: string;
  config: unknown;
  data_source: DashboardWidget["dataSource"] | null;
  position: DashboardWidget["position"];
  size: DashboardWidget["size"];
  created_at: string;
  updated_at: string;
};
type VersionRow = {
  id: string;
  dashboard_id: string;
  version: number;
  snapshot: Dashboard;
  created_at: string;
  created_by_agent_id: string | null;
};

const DASHBOARD_COLUMNS = "id,user_id,title,description,created_by_agent_id,layout,version,created_at,updated_at";
const WIDGET_COLUMNS = "id,dashboard_id,type,title,config,data_source,position,size,created_at,updated_at";
const VERSION_COLUMNS = "id,dashboard_id,version,snapshot,created_at,created_by_agent_id";

function toWidget(row: WidgetRow): DashboardWidget {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    config: row.config,
    dataSource: row.data_source,
    position: row.position,
    size: row.size,
  };
}

function toSummary(row: DashboardRow): DashboardSummary {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    createdByAgentId: row.created_by_agent_id,
    layout: row.layout,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toDashboard(row: DashboardRow, widgetRows: WidgetRow[]): Dashboard {
  return {
    ...toSummary(row),
    widgets: widgetRows.map(toWidget).sort((a, b) =>
      a.position.y - b.position.y || a.position.x - b.position.x || (a.id ?? "").localeCompare(b.id ?? ""),
    ),
  };
}

function widgetRows(dashboardId: string, widgets: DashboardWidget[]) {
  return widgets.map((widget) => ({
    ...(widget.id ? { id: widget.id } : {}),
    dashboard_id: dashboardId,
    type: widget.type,
    title: widget.title,
    config: widget.config,
    data_source: widget.dataSource ?? null,
    position: widget.position,
    size: widget.size,
  }));
}

async function readWidgets(dashboardId: string): Promise<WidgetRow[]> {
  const { data, error } = await supabaseAdmin()
    .from("dashboard_widgets")
    .select(WIDGET_COLUMNS)
    .eq("dashboard_id", dashboardId)
    .order("created_at", { ascending: true })
    .limit(24);
  if (error) throw new Error(`Could not load dashboard widgets: ${error.message}`);
  return (data ?? []) as WidgetRow[];
}

export async function listDashboards(userId: string, limit = 20, offset = 0): Promise<DashboardSummary[]> {
  const { data, error } = await supabaseAdmin()
    .from("dashboards")
    .select(DASHBOARD_COLUMNS)
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit - 1);
  if (error) throw new Error(`Could not load dashboards: ${error.message}`);
  return ((data ?? []) as DashboardRow[]).map(toSummary);
}

export async function getDashboard(userId: string, dashboardId: string): Promise<Dashboard | null> {
  const { data, error } = await supabaseAdmin()
    .from("dashboards")
    .select(DASHBOARD_COLUMNS)
    .eq("id", dashboardId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Could not load dashboard: ${error.message}`);
  if (!data) return null;
  const row = data as DashboardRow;
  return toDashboard(row, await readWidgets(dashboardId));
}

function withWidgetIds(widgets: DashboardWidget[]): DashboardWidget[] {
  return widgets.map((widget) => ({ ...widget, id: widget.id ?? randomUUID() }));
}

async function commitRevision(
  userId: string,
  dashboard: Dashboard,
  expectedVersion: number | null,
): Promise<void> {
  const { data, error } = await supabaseAdmin().rpc("create_dashboard_revision", {
    p_user_id: userId,
    p_dashboard_id: dashboard.id,
    p_expected_version: expectedVersion,
    p_title: dashboard.title,
    p_description: dashboard.description,
    p_created_by_agent_id: dashboard.createdByAgentId,
    p_layout: dashboard.layout,
    p_widgets: widgetRows(dashboard.id, dashboard.widgets),
    p_snapshot: dashboard,
  });
  if (error) {
    if (error.code === "P0002") throw new Error("Dashboard changed during the update. Reload it and try again.");
    if (error.code === "P0001" && error.message === "dashboard_creation_rate_limit") {
      throw Object.assign(new Error("dashboard_creation_rate_limit"), { code: "P0001" });
    }
    throw new Error(`Could not save dashboard revision: ${error.message}`);
  }
  if (data !== dashboard.version) throw new Error("Dashboard revision was not saved consistently.");
}

async function assertAgentOwned(userId: string, agentId: string | null | undefined): Promise<void> {
  if (!agentId) return;
  const { data, error } = await supabaseAdmin()
    .from("agents")
    .select("id")
    .eq("id", agentId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Could not verify dashboard agent: ${error.message}`);
  if (!data) throw new Error("Dashboard agent not found.");
}

export async function createDashboard(userId: string, input: DashboardCreate): Promise<Dashboard> {
  await assertAgentOwned(userId, input.createdByAgentId);
  const now = new Date().toISOString();
  const dashboard: Dashboard = {
    id: randomUUID(),
    title: input.title,
    description: input.description ?? null,
    createdByAgentId: input.createdByAgentId ?? null,
    layout: input.layout,
    version: 1,
    createdAt: now,
    updatedAt: now,
    widgets: withWidgetIds(input.widgets),
  };
  await commitRevision(userId, dashboard, null);
  return dashboard;
}

export async function updateDashboard(
  userId: string,
  dashboardId: string,
  input: DashboardApiUpdate,
): Promise<Dashboard | null> {
  await assertAgentOwned(userId, input.createdByAgentId);
  const existing = await getDashboard(userId, dashboardId);
  if (!existing) return null;
  const nextVersion = existing.version + 1;
  const now = new Date().toISOString();
  const nextBase: DashboardSummary = {
    ...existing,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.createdByAgentId !== undefined ? { createdByAgentId: input.createdByAgentId } : {}),
    ...(input.layout !== undefined ? { layout: input.layout } : {}),
    version: nextVersion,
    updatedAt: now,
  };
  const dashboard: Dashboard = {
    ...nextBase,
    widgets: withWidgetIds(input.widgets ?? existing.widgets),
  };
  await commitRevision(userId, dashboard, existing.version);
  return dashboard;
}

export async function deleteDashboard(userId: string, dashboardId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin()
    .from("dashboards")
    .delete()
    .eq("id", dashboardId)
    .eq("user_id", userId)
    .select("id");
  if (error) throw new Error(`Could not delete dashboard: ${error.message}`);
  return (data?.length ?? 0) > 0;
}

export async function listDashboardVersions(userId: string, dashboardId: string): Promise<DashboardVersion[] | null> {
  const { data: ownedDashboard, error: ownerError } = await supabaseAdmin()
    .from("dashboards")
    .select("id")
    .eq("id", dashboardId)
    .eq("user_id", userId)
    .maybeSingle();
  if (ownerError) throw new Error(`Could not verify dashboard ownership: ${ownerError.message}`);
  if (!ownedDashboard) return null;
  const { data, error } = await supabaseAdmin()
    .from("dashboard_versions")
    .select(VERSION_COLUMNS)
    .eq("dashboard_id", dashboardId)
    .order("version", { ascending: false })
    .limit(50);
  if (error) throw new Error(`Could not load dashboard versions: ${error.message}`);
  return ((data ?? []) as VersionRow[]).map((row) => ({
    id: row.id,
    dashboardId: row.dashboard_id,
    version: row.version,
    snapshot: row.snapshot,
    createdAt: row.created_at,
    createdByAgentId: row.created_by_agent_id,
  }));
}

export async function restoreDashboardVersion(
  userId: string,
  dashboardId: string,
  version: number,
): Promise<Dashboard | null> {
  const dashboard = await getDashboard(userId, dashboardId);
  if (!dashboard) return null;
  const { data, error } = await supabaseAdmin()
    .from("dashboard_versions")
    .select("snapshot")
    .eq("dashboard_id", dashboardId)
    .eq("version", version)
    .maybeSingle();
  if (error) throw new Error(`Could not load dashboard version: ${error.message}`);
  if (!data) return null;
  const snapshot = (data as { snapshot: Dashboard }).snapshot;
  return updateDashboard(userId, dashboardId, {
    title: snapshot.title,
    description: snapshot.description,
    createdByAgentId: snapshot.createdByAgentId,
    layout: snapshot.layout,
    widgets: snapshot.widgets,
  });
}

// --- Widget operations (Phase 13.2) ------------------------------------------

/**
 * Adds a widget to a dashboard without replacing existing widgets.
 * Used by the add_dashboard_widget tool.
 */
export async function addWidgetToDashboard(
  userId: string,
  dashboardId: string,
  widget: DashboardWidget,
  agentId: string | null | undefined,
): Promise<{ widgetId: string; dashboard: Dashboard }> {
  // Verify dashboard ownership
  const { data: dashboardRow, error: dashError } = await supabaseAdmin()
    .from("dashboards")
    .select("id,version,layout")
    .eq("id", dashboardId)
    .eq("user_id", userId)
    .maybeSingle();
  if (dashError || !dashboardRow) throw new Error("Dashboard not found.");

  // Verify agent ownership if provided
  if (agentId) {
    const { data: agent, error: agentError } = await supabaseAdmin()
      .from("agents")
      .select("id")
      .eq("id", agentId)
      .eq("user_id", userId)
      .maybeSingle();
    if (agentError || !agent) throw new Error("Invalid dashboard agent.");
  }

  const now = new Date().toISOString();
  const widgetId = widget.id ?? randomUUID();
  const nextVersion = Number(dashboardRow.version) + 1;

  // Insert the new widget
  const { error: insertError } = await supabaseAdmin().from("dashboard_widgets").insert({
    id: widgetId,
    dashboard_id: dashboardId,
    type: widget.type,
    title: widget.title,
    config: widget.config,
    data_source: widget.dataSource ?? null,
    position: widget.position,
    size: widget.size,
    created_at: now,
    updated_at: now,
  });
  if (insertError) throw new Error(`Could not add widget: ${insertError.message}`);

  // Increment dashboard version
  const { error: versionError } = await supabaseAdmin()
    .from("dashboards")
    .update({ version: nextVersion, updated_at: now })
    .eq("id", dashboardId);
  if (versionError) throw new Error(`Could not update dashboard version: ${versionError.message}`);

  // Return updated dashboard
  const dashboard = await getDashboard(userId, dashboardId);
  if (!dashboard) throw new Error("Dashboard not found after widget add.");
  return { widgetId, dashboard };
}

/**
 * Updates an existing widget in a dashboard.
 * Used by the update_dashboard_widget tool.
 */
export async function updateDashboardWidget(
  userId: string,
  dashboardId: string,
  widgetId: string,
  widget: Partial<DashboardWidget>,
  agentId: string | null | undefined,
): Promise<{ widgetId: string; dashboard: Dashboard }> {
  // Verify dashboard ownership and widget existence
  const { data: dashboardRow, error: dashError } = await supabaseAdmin()
    .from("dashboards")
    .select("id,version")
    .eq("id", dashboardId)
    .eq("user_id", userId)
    .maybeSingle();
  if (dashError || !dashboardRow) throw new Error("Dashboard not found.");

  // Verify widget belongs to this dashboard
  const { data: existingWidget, error: widgetError } = await supabaseAdmin()
    .from("dashboard_widgets")
    .select("id")
    .eq("id", widgetId)
    .eq("dashboard_id", dashboardId)
    .maybeSingle();
  if (widgetError || !existingWidget) throw new Error("Widget not found.");

  // Verify agent ownership if provided
  if (agentId) {
    const { data: agent, error: agentError } = await supabaseAdmin()
      .from("agents")
      .select("id")
      .eq("id", agentId)
      .eq("user_id", userId)
      .maybeSingle();
    if (agentError || !agent) throw new Error("Invalid dashboard agent.");
  }

  const now = new Date().toISOString();
  const nextVersion = Number(dashboardRow.version) + 1;

  // Build update object - preserve existing values for unspecified fields
  const updateObj: Record<string, unknown> = {};
  if (widget.type !== undefined) updateObj.type = widget.type;
  if (widget.title !== undefined) updateObj.title = widget.title;
  if (widget.config !== undefined) updateObj.config = widget.config;
  if (widget.dataSource !== undefined) updateObj.data_source = widget.dataSource ?? null;
  if (widget.position !== undefined) updateObj.position = widget.position;
  if (widget.size !== undefined) updateObj.size = widget.size;
  updateObj.updated_at = now;

  const { error: updateError } = await supabaseAdmin()
    .from("dashboard_widgets")
    .update(updateObj)
    .eq("id", widgetId)
    .eq("dashboard_id", dashboardId);
  if (updateError) throw new Error(`Could not update widget: ${updateError.message}`);

  // Increment dashboard version
  await supabaseAdmin()
    .from("dashboards")
    .update({ version: nextVersion })
    .eq("id", dashboardId);

  // Return updated dashboard
  const dashboard = await getDashboard(userId, dashboardId);
  if (!dashboard) throw new Error("Dashboard not found after widget update.");
  return { widgetId, dashboard };
}

/**
 * Removes a widget from a dashboard.
 * Used by the remove_dashboard_widget tool (requires approval).
 */
export async function removeDashboardWidget(
  userId: string,
  dashboardId: string,
  widgetId: string,
  agentId: string | null | undefined,
): Promise<{ widgetId: string; dashboard: Dashboard }> {
  // Verify dashboard ownership
  const { data: dashboardRow, error: dashError } = await supabaseAdmin()
    .from("dashboards")
    .select("id,version")
    .eq("id", dashboardId)
    .eq("user_id", userId)
    .maybeSingle();
  if (dashError || !dashboardRow) throw new Error("Dashboard not found.");

  // Verify widget belongs to this dashboard
  const { data: widget, error: widgetError } = await supabaseAdmin()
    .from("dashboard_widgets")
    .select("id")
    .eq("id", widgetId)
    .eq("dashboard_id", dashboardId)
    .maybeSingle();
  if (widgetError || !widget) throw new Error("Widget not found.");

  // Verify agent ownership if provided
  if (agentId) {
    const { data: agent, error: agentError } = await supabaseAdmin()
      .from("agents")
      .select("id")
      .eq("id", agentId)
      .eq("user_id", userId)
      .maybeSingle();
    if (agentError || !agent) throw new Error("Invalid dashboard agent.");
  }

  const now = new Date().toISOString();
  const nextVersion = Number(dashboardRow.version) + 1;

  // Delete the widget
  const { error: deleteError } = await supabaseAdmin()
    .from("dashboard_widgets")
    .delete()
    .eq("id", widgetId)
    .eq("dashboard_id", dashboardId);
  if (deleteError) throw new Error(`Could not delete widget: ${deleteError.message}`);

  // Increment dashboard version
  await supabaseAdmin()
    .from("dashboards")
    .update({ version: nextVersion })
    .eq("id", dashboardId);

  // Return updated dashboard
  const dashboard = await getDashboard(userId, dashboardId);
  if (!dashboard) throw new Error("Dashboard not found after widget deletion.");
  return { widgetId, dashboard };
}

// --- Dashboard refresh tracking (Phase 13.2) ------------------------------

export type DashboardRefreshRun = {
  id: string;
  dashboardId: string;
  status: "queued" | "running" | "completed" | "failed";
  result?: {
    successCount: number;
    failureCount: number;
    failedWidgetIds: string[];
  } | null;
  error?: string | null;
  createdAt: string;
  completedAt: string | null;
};

type DashboardRefreshRunRow = {
  id: string;
  dashboard_id: string;
  status: "queued" | "running" | "completed" | "failed";
  result: unknown;
  error: string | null;
  created_at: string;
  completed_at: string | null;
};

/**
 * Rate limits dashboard refresh runs per dashboard (API_SPEC.md section 13.2).
 * Returns true if the refresh should be allowed, false if rate limited.
 */
export async function canRefreshDashboard(userId: string, dashboardId: string): Promise<boolean> {
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count, error } = await supabaseAdmin()
    .from("dashboard_refresh_runs")
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("dashboard_id", dashboardId)
    .gte("created_at", oneHourAgo);

  if (error) return false; // On error, allow (fail open)
  return (count ?? 0) < 10;
}

/**
 * Creates a refresh run record and enqueues a job to process it.
 * Call after validating rate limits and ownership.
 * This function creates the refresh_run row and queues the worker job.
 */
export async function enqueueDashboardRefresh(
  userId: string,
  dashboardId: string,
  agentId: string | null | undefined,
): Promise<{ refreshRunId: string; status: "queued" }> {
  // Verify dashboard ownership
  const { data: dashboard, error: dashError } = await supabaseAdmin()
    .from("dashboards")
    .select("id")
    .eq("id", dashboardId)
    .eq("user_id", userId)
    .maybeSingle();
  if (dashError || !dashboard) throw new Error("Dashboard not found.");

  // Check rate limit (max 10 refresh runs per hour per dashboard)
  const canRefresh = await canRefreshDashboard(userId, dashboardId);
  if (!canRefresh) {
    throw Object.assign(new Error("dashboard_refresh_rate_limit"), { code: "P0001" });
  }

  // Verify agent ownership if provided
  if (agentId) {
    const { data: agent, error: agentError } = await supabaseAdmin()
      .from("agents")
      .select("id")
      .eq("id", agentId)
      .eq("user_id", userId)
      .maybeSingle();
    if (agentError || !agent) throw new Error("Invalid dashboard agent.");
  }

  const refreshRunId = randomUUID();
  const now = new Date().toISOString();

  const { error } = await supabaseAdmin().from("dashboard_refresh_runs").insert({
    id: refreshRunId,
    dashboard_id: dashboardId,
    user_id: userId,
    status: "queued",
    result: { successCount: 0, failureCount: 0, failedWidgetIds: [] },
    error: null,
    created_at: now,
    completed_at: null,
  });

  if (error) throw new Error(`Could not enqueue dashboard refresh: ${error.message}`);

  // Enqueue the job for the worker to process (using the imported function from jobs.ts)
  await enqueueJobFromDashboardRefresh({
    userId,
    dashboardId,
    refreshRunId,
  });

  return { refreshRunId, status: "queued" };
}

/**
 * Enqueues a dashboard refresh job via the worker system.
 */
async function enqueueJobFromDashboardRefresh(input: {
  userId: string;
  dashboardId: string;
  refreshRunId: string;
}): Promise<{ jobId: string }> {
  const runAt = new Date();
  const { data, error } = await supabaseAdmin().rpc("enqueue_job", {
    p_type: "dashboard_refresh",
    p_payload: {
      userId: input.userId,
      dashboardId: input.dashboardId,
      refreshRunId: input.refreshRunId,
    },
    p_user_id: input.userId,
    p_run_at: runAt,
    p_unique_key: `dashboard_refresh:${input.dashboardId}:${input.refreshRunId}`,
  });

  if (error) {
    throw new Error(`Could not enqueue dashboard refresh job: ${error.message}`);
  }

  return { jobId: data };
}

/**
 * Updates a refresh run's status and result.
 */
export async function updateDashboardRefreshStatus(
  refreshRunId: string,
  status: "queued" | "running" | "completed" | "failed",
  result?: { successCount: number; failureCount: number; failedWidgetIds: string[] } | null,
  error?: string | null,
): Promise<void> {
  const now = new Date().toISOString();
  const updateObj: Record<string, unknown> = {};

  if (status === "running") updateObj.status = status;
  if (status === "completed" || status === "failed") {
    updateObj.status = status;
    updateObj.completed_at = now;
  }
  if (result !== undefined) updateObj.result = result;
  if (error !== undefined) updateObj.error = error;

  const { error: updateError } = await supabaseAdmin()
    .from("dashboard_refresh_runs")
    .update(updateObj)
    .eq("id", refreshRunId);

  if (updateError) throw new Error(`Could not update refresh status: ${updateError.message}`);
}

/**
 * Gets a refresh run by ID.
 */
export async function getDashboardRefreshRun(refreshRunId: string): Promise<DashboardRefreshRun | null> {
  const { data, error } = await supabaseAdmin()
    .from("dashboard_refresh_runs")
    .select("id,dashboard_id,status,result,error,created_at,completed_at")
    .eq("id", refreshRunId)
    .maybeSingle();

  if (error || !data) return null;

  const row = data as DashboardRefreshRunRow;
  return {
    id: row.id,
    dashboardId: row.dashboard_id,
    status: row.status,
    result: row.result as { successCount: number; failureCount: number; failedWidgetIds: string[] } | null,
    error: row.error,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

