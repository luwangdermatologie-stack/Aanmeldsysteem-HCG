/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Timesheet } from '../types';
import { getBelgianDateString } from './belgianTime';
import { hasBackendApi } from './apiCapability';

/**
 * Robust staff identity matching between disparate collections, mobile URLs, and prefix conventions.
 * Matches by exact ID, stripped prefix (e.g. "staff-sarah" vs "sarah"), or normalized name.
 */
export function isMatchingStaff(
  tsStaffId?: string | null,
  tsStaffName?: string | null,
  targetStaffId?: string | null,
  targetStaffName?: string | null
): boolean {
  if (!tsStaffId && !targetStaffId) return false;

  // 1. Exact ID equality
  if (tsStaffId && targetStaffId && tsStaffId === targetStaffId) {
    return true;
  }

  // 2. Strip common prefixes like "staff-" or "dr-" and compare
  if (tsStaffId && targetStaffId) {
    const cleanTs = tsStaffId.replace(/^staff-/, '').trim().toLowerCase();
    const cleanTarget = targetStaffId.replace(/^staff-/, '').trim().toLowerCase();
    if (cleanTs && cleanTarget && cleanTs === cleanTarget) {
      return true;
    }
  }

  // 3. Name normalization matching (removes Dr./Dokter and trims)
  if (tsStaffName && targetStaffName) {
    const normTs = tsStaffName.toLowerCase().replace(/^(dr\.|dokter)\s*/, '').trim();
    const normTarget = targetStaffName.toLowerCase().replace(/^(dr\.|dokter)\s*/, '').trim();
    if (normTs && normTarget) {
      if (normTs === normTarget || normTs.includes(normTarget) || normTarget.includes(normTs)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Finds an unclosed (active) clock-in for a staff member.
 * Checks if clockOut is empty AND the shift belongs to today or was started in the past 24 hours.
 */
export function findActiveOpenTimesheet(
  timesheets: Timesheet[],
  targetStaffId: string,
  targetStaffName?: string
): Timesheet | null {
  if (!targetStaffId && !targetStaffName) return null;
  const todayStr = getBelgianDateString();
  const nowMs = Date.now();

  return timesheets.find(ts => {
    if (!ts || ts.clockOut) return false;

    const matches = isMatchingStaff(ts.staffId, ts.staffName, targetStaffId, targetStaffName);
    if (!matches) return false;

    // Check if recorded for today in Belgian local time
    if (ts.date === todayStr) return true;

    // Check if the shift clockIn was initiated within the last 24 hours
    if (ts.clockIn) {
      const startMs = new Date(ts.clockIn).getTime();
      const diffHours = (nowMs - startMs) / (1000 * 60 * 60);
      if (diffHours >= 0 && diffHours < 24) {
        return true;
      }
    }

    return false;
  }) || null;
}

/**
 * Helper to check if staff member is currently clocked in
 */
export function isStaffCurrentlyClockedIn(
  timesheets: Timesheet[],
  targetStaffId: string,
  targetStaffName?: string
): boolean {
  return !!findActiveOpenTimesheet(timesheets, targetStaffId, targetStaffName);
}

/**
 * Direct REST API client returning both active timesheets and shared deletedIds tombstones
 */
export async function fetchServerTimesheetsSyncData(): Promise<{ timesheets: Timesheet[]; deletedIds: string[] }> {
  try {
    if (!(await hasBackendApi())) return { timesheets: [], deletedIds: [] };
    const res = await fetch('/api/timesheets', { cache: 'no-store' });
    if (!res.ok) return { timesheets: [], deletedIds: [] };
    const data = await res.json();
    if (data && data.success && Array.isArray(data.timesheets)) {
      return {
        timesheets: data.timesheets,
        deletedIds: Array.isArray(data.deletedIds) ? data.deletedIds : []
      };
    }
  } catch (err) {
    console.warn("[TimesheetSync] Server fetch warning:", err);
  }
  return { timesheets: [], deletedIds: [] };
}

/**
 * Direct REST API client for server timesheets store (no-op on static GitHub Pages)
 */
export async function fetchServerTimesheets(): Promise<Timesheet[]> {
  const { timesheets } = await fetchServerTimesheetsSyncData();
  return timesheets;
}

/**
 * Direct REST API post for server timesheets store (no-op on static GitHub Pages)
 */
export async function postServerTimesheet(timesheet: Timesheet): Promise<boolean> {
  try {
    if (!(await hasBackendApi())) return false;
    const res = await fetch('/api/timesheets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(timesheet)
    });
    return res.ok;
  } catch (err) {
    console.warn("[TimesheetSync] Server POST warning:", err);
    return false;
  }
}

/**
 * Direct REST API batch sync for server timesheets store (no-op on static GitHub Pages)
 */
export async function syncServerTimesheetsBatch(timesheets: Timesheet[]): Promise<boolean> {
  try {
    if (timesheets.length === 0 || !(await hasBackendApi())) return false;
    const res = await fetch('/api/timesheets/sync-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timesheets })
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Direct REST API delete for server timesheets store (no-op on static GitHub Pages)
 */
export async function deleteServerTimesheet(id: string): Promise<boolean> {
  try {
    if (!(await hasBackendApi())) return false;
    const res = await fetch(`/api/timesheets/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    });
    return res.ok;
  } catch (err) {
    console.warn("[TimesheetSync] Server DELETE warning:", err);
    return false;
  }
}
