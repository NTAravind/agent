import type { WorkspaceFile } from '@agent/shared';

import { formatRelativeAge } from '@/lib/dates';

/**
 * The workspace files — the client's own rules (Phase 6A, step 6).
 *
 * The **server** is the authority about what a workspace holds: it refuses to
 * show a file whose media type is not text-like, and it refuses a file that
 * is too big to put on a phone. The client mirrors the media types only so it
 * can answer "this file cannot be shown as text" **before** it asks — the
 * server still refuses on its own.
 */

/**
 * The media types a workspace file may have — the closed list of Phase 5A.
 *
 * Text-like only: no executables, no archives. The server writes no other
 * type and refuses to show one.
 */
export const WORKSPACE_TEXT_MIME_TYPES: readonly string[] = [
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'application/json',
  'text/json',
  'text/csv',
  'application/csv',
  'text/html',
];

/** True when the media type may be shown as text. */
export function isTextLikeMime(mime: string): boolean {
  const normalized = mime.split(';')[0]!.trim().toLowerCase();
  return WORKSPACE_TEXT_MIME_TYPES.includes(normalized);
}

/** True when the file may be opened as text. */
export function canShowAsText(file: WorkspaceFile): boolean {
  return isTextLikeMime(file.mime);
}

/** The file's name — the last part of its path. */
export function fileName(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** How long ago the file was written, in the user's words. */
export function fileAge(file: WorkspaceFile, now: Date = new Date()): string {
  return formatRelativeAge(file.createdAt, now);
}

/**
 * When the file is thrown away, in the user's words.
 *
 * A file with no expiry is kept — the user kept it, so it stays.
 */
export function fileExpiry(file: WorkspaceFile, now: Date = new Date()): string {
  if (!file.expiresAt) return 'Kept — no expiry';
  const remaining = new Date(file.expiresAt).getTime() - now.getTime();
  if (!Number.isFinite(remaining)) return '';
  if (remaining <= 0) return 'Expired — it will be thrown away';
  if (remaining < 3_600_000) return `Expires in ${Math.max(1, Math.ceil(remaining / 60_000))} min`;
  if (remaining < 86_400_000) return `Expires in ${Math.ceil(remaining / 3_600_000)} h`;
  return `Expires in ${Math.ceil(remaining / 86_400_000)} days`;
}

/**
 * The quota line — how much of the workspace is used.
 *
 * The user sees the number, so a file that is about to be thrown away is a
 * choice they can make before the quota bites.
 */
export function quotaLine(usedBytes: number, quotaBytes: number): string {
  return `${formatQuotaBytes(usedBytes)} of ${formatQuotaBytes(quotaBytes)} used`;
}

/** The bytes in the user's words. */
export function formatQuotaBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
