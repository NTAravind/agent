import type {
  Dashboard,
  DashboardSummary,
  DashboardWidget,
  DashboardVersion,
} from '@agent/shared';

import { authedFetch } from '@/lib/api-session';

/* ------------------------------------------------------------------ dashboards */

export type { DashboardSummary, Dashboard, DashboardWidget, DashboardVersion };

export async function listDashboards(): Promise<DashboardSummary[]> {
  const response = await authedFetch<{ dashboards: DashboardSummary[] }>('/api/dashboards');
  return response.dashboards;
}

export async function fetchDashboard(id: string): Promise<Dashboard> {
  const response = await authedFetch<{ dashboard: Dashboard }>(`/api/dashboards/${id}`);
  return response.dashboard;
}

export async function createDashboard(input: {
  title: string;
  description?: string | null;
  widgets?: DashboardWidget[];
}): Promise<Dashboard> {
  const response = await authedFetch<{ dashboard: Dashboard }>('/api/dashboards', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return response.dashboard;
}

export async function updateDashboard(
  id: string,
  updates: Partial<{
    title: string;
    description: string | null;
    layout: { columns: number; rowHeight: number; gap: number };
    widgets: DashboardWidget[];
  }>,
): Promise<Dashboard> {
  const response = await authedFetch<{ dashboard: Dashboard }>(`/api/dashboards/${id}`, {
    method: 'PUT',
    body: JSON.stringify(updates),
  });
  return response.dashboard;
}

export async function deleteDashboard(id: string): Promise<void> {
  await authedFetch<{ deleted: boolean }>(`/api/dashboards/${id}`, { method: 'DELETE' });
}

export async function restoreDashboardVersion(
  id: string,
  version: number,
): Promise<Dashboard> {
  const response = await authedFetch<{ dashboard: Dashboard }>(
    `/api/dashboards/${id}/restore`,
    {
      method: 'POST',
      body: JSON.stringify({ version }),
    },
  );
  return response.dashboard;
}

export async function listDashboardVersions(id: string): Promise<DashboardVersion[]> {
  const response = await authedFetch<{ versions: DashboardVersion[] }>(
    `/api/dashboards/${id}/versions`,
  );
  return response.versions;
}

/* ------------------------------------------------------------------ widget operations */

export type WidgetPosition = { x: number; y: number };
export type WidgetSize = { width: number; height: number };

export async function updateWidgetPosition(
  dashboardId: string,
  widgetId: string,
  position: WidgetPosition,
): Promise<Dashboard> {
  const response = await authedFetch<{ dashboard: Dashboard }>(
    `/api/dashboards/${dashboardId}/widgets/${widgetId}`,
    {
      method: 'PUT',
      body: JSON.stringify({ position }),
    },
  );
  return response.dashboard;
}

export async function updateWidgetSize(
  dashboardId: string,
  widgetId: string,
  size: WidgetSize,
): Promise<Dashboard> {
  const response = await authedFetch<{ dashboard: Dashboard }>(
    `/api/dashboards/${dashboardId}/widgets/${widgetId}`,
    {
      method: 'PUT',
      body: JSON.stringify({ size }),
    },
  );
  return response.dashboard;
}

export async function removeWidget(dashboardId: string, widgetId: string): Promise<Dashboard> {
  const response = await authedFetch<{ dashboard: Dashboard }>(
    `/api/dashboards/${dashboardId}/widgets/${widgetId}`,
    {
      method: 'DELETE',
    },
  );
  return response.dashboard;
}