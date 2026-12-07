/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import {
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  writeBatch,
  query,
  where,
  getDocs,
  type DocumentReference
} from 'firebase/firestore';
import { db, col, docRef, getDetectedEnvironment, commitBatchedDeletes, commitBatchedOps } from '../../firebase';
import { hasBackendApi } from '../../services/apiCapability';
import {
  StaffMember,
  LeaveRequest,
  GeneralComment,
  TodoItem,
  LeaveSlot,
  LeaveStatus,
  LeaveType,
  WeeklySchedule,
  ActiveStaff,
  Doctor,
  SystemConfig
} from '../../types';
import {
  syncStaffBetweenConfigAndLeave,
  isDummyPersonnel,
  isDummyLeaveRequest,
  isLeaveRequestForStaff,
  syncBelgianPublicHolidays
} from '../../services/leaveService';
import { backupLeaveToGoogleSheets, downloadLeaveCsv } from '../../services/leaveSheetsBackup';
import { getAccessToken } from '../../services/googleSheetsService';
import { BackupRestoreModal } from '../BackupRestoreModal';
import { WeekOverviewSubmodule } from './WeekOverviewSubmodule';
import { MonthOverviewSubmodule } from './MonthOverviewSubmodule';
import { LeaveApprovalSubmodule } from './LeaveApprovalSubmodule';
import { CompulsoryLeaveCounterSubmodule } from './CompulsoryLeaveCounterSubmodule';
import { FixedScheduleSubmodule } from './FixedScheduleSubmodule';
import { StaffManagementSubmodule } from './StaffManagementSubmodule';
import {
  CalendarRange,
  CalendarCheck,
  Users,
  FileSpreadsheet,
  RefreshCw,
  Sparkles,
  CalendarDays,
  CheckCircle2,
  Clock,
  CheckSquare,
  Layers,
  Download,
  RotateCcw,
  History
} from 'lucide-react';
import { formatBelgianTimeHM, getBelgianDateString } from '../../services/belgianTime';

type SubTab =
  | 'week_overview'
  | 'month_overview'
  | 'leave_approval'
  | 'compulsory_counter'
  | 'fixed_schedule'
  | 'staff_management';

function sanitizeForFirestore(obj: any): any {
  return JSON.parse(JSON.stringify(obj, (key, value) => {
    return value === undefined ? null : value;
  }));
}

/**
 * Guarded backend fetch for /api/leave/* endpoints.
 * Returns null immediately on static GitHub Pages deployments (avoiding 404 console spam).
 */
async function leaveApiFetch(url: string, init?: RequestInit): Promise<Response | null> {
  if (!(await hasBackendApi())) return null;
  return fetch(url, init);
}

export interface LeavePlanningModuleProps {
  activeStaffList?: ActiveStaff[];
  doctors?: Doctor[];
  onUpdateStaff?: (staff: ActiveStaff[]) => void;
  onUpdateDoctors?: (doctors: Doctor[]) => void;
  systemConfig?: SystemConfig;
}

const getEnvStorageKey = (key: string) => `${getDetectedEnvironment()}_${key}`;
const TOMBSTONE_STORAGE_KEY = 'derm_deleted_leave_ids_store';

function getDeletedLeaveIds(): Set<string> {
  try {
    const raw = localStorage.getItem(TOMBSTONE_STORAGE_KEY) || localStorage.getItem(getEnvStorageKey(TOMBSTONE_STORAGE_KEY));
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr);
    }
  } catch (e) {}
  return new Set();
}

function recordDeletedLeaveIds(ids: Iterable<string>) {
  try {
    const current = getDeletedLeaveIds();
    for (const id of ids) {
      if (id && typeof id === 'string') current.add(id);
    }
    const arr = Array.from(current).slice(-2000);
    const json = JSON.stringify(arr);
    localStorage.setItem(TOMBSTONE_STORAGE_KEY, json);
    localStorage.setItem(getEnvStorageKey(TOMBSTONE_STORAGE_KEY), json);
  } catch (e) {}
}

function unmarkDeletedLeaveId(id: string) {
  try {
    const current = getDeletedLeaveIds();
    if (current.has(id)) {
      current.delete(id);
      const arr = Array.from(current);
      const json = JSON.stringify(arr);
      localStorage.setItem(TOMBSTONE_STORAGE_KEY, json);
      localStorage.setItem(getEnvStorageKey(TOMBSTONE_STORAGE_KEY), json);
    }
  } catch (e) {}
}

export const LeavePlanningModule: React.FC<LeavePlanningModuleProps> = ({
  activeStaffList,
  doctors,
  onUpdateStaff,
  onUpdateDoctors,
  systemConfig
}) => {
  const [activeSubTab, setActiveSubTab] = useState<SubTab>('week_overview');
  const [showRestoreModal, setShowRestoreModal] = useState(false);
  const deletedRequestIdsRef = useRef<Set<string>>(getDeletedLeaveIds());

  const currentBelgianYear = Number(getBelgianDateString().slice(0, 4)) || new Date().getFullYear();
  const leaveHistoryCutoffDate = `${currentBelgianYear - 1}-01-01`;
  const [hasFullLeaveHistory, setHasFullLeaveHistory] = useState(false);
  const [isLoadingFullLeaveHistory, setIsLoadingFullLeaveHistory] = useState(false);
  const fullLeaveHistoryRef = useRef<LeaveRequest[]>([]);
  const firestoreStaffLoadedRef = useRef(false);
  const firestoreOverridesLoadedRef = useRef(false);
  const staffListRef = useRef<StaffMember[]>([]);

  // Soft-delete leave requests strictly in the active environment collection (never cross-env)
  const softDeleteLeaveRequestsInFirestore = (ids: Iterable<string>) => {
    const idList = Array.from(new Set(ids)).filter(Boolean);
    if (idList.length === 0) return;
    const deletedAt = new Date().toISOString();
    commitBatchedOps(idList, (batch, id) => {
      batch.set(
        docRef('leave_requests', id),
        { id, deleted: true, deletedAt, updated_at: deletedAt },
        { merge: true }
      );
    }).catch(err => {
      console.warn('Firestore soft-delete batch failed, falling back to individual writes:', err);
      idList.forEach(id => {
        setDoc(
          docRef('leave_requests', id),
          { id, deleted: true, deletedAt, updated_at: deletedAt },
          { merge: true }
        ).catch(() => {});
      });
    });
  };

  // Firestore & Local Cache Collections Data
  const [staffList, setStaffList] = useState<StaffMember[]>(() => {
    try {
      const cached = localStorage.getItem(getEnvStorageKey('derm_leave_staff_store')) || localStorage.getItem('derm_leave_staff_store');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.filter((s: StaffMember) => !isDummyPersonnel(s.id, s.name));
        }
      }
    } catch (e) {
      console.warn("Could not read leave staff store", e);
    }
    return [];
  });

  const [leaveRequests, setLeaveRequests] = useState<LeaveRequest[]>(() => {
    try {
      const deletedIds = getDeletedLeaveIds();
      const rawEnv = localStorage.getItem(getEnvStorageKey('derm_leave_requests_store'));
      const rawFallback = localStorage.getItem('derm_leave_requests_store');
      const cached = rawEnv || rawFallback;
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) {
          const filtered = parsed.filter((r: LeaveRequest) => !isDummyLeaveRequest(r) && !deletedIds.has(r.id));
          // Clean up cache if any deleted requests were lingering
          if (filtered.length !== parsed.length) {
            try {
              const json = JSON.stringify(filtered);
              localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
              localStorage.setItem('derm_leave_requests_store', json);
            } catch (e) {}
          }
          return filtered;
        }
      }
    } catch (e) {
      console.warn("Could not read leave requests store", e);
    }
    return [];
  });

  const [comments, setComments] = useState<GeneralComment[]>(() => {
    try {
      const cached = localStorage.getItem(getEnvStorageKey('derm_leave_comments_store')) || localStorage.getItem('derm_leave_comments_store');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {
      console.warn("Could not read leave comments store", e);
    }
    return [];
  });

  const [todos, setTodos] = useState<TodoItem[]>(() => {
    try {
      const cached = localStorage.getItem(getEnvStorageKey('derm_leave_todos_store')) || localStorage.getItem('derm_leave_todos_store');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {
      console.warn("Could not read leave todos store", e);
    }
    return [];
  });

  const [shiftOverrides, setShiftOverrides] = useState<Record<string, 'dienst' | 'vrij'>>(() => {
    try {
      const cached = localStorage.getItem(getEnvStorageKey('derm_shift_overrides_store')) || localStorage.getItem('derm_shift_overrides_store');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch (e) {
      console.warn("Could not read shift overrides store", e);
    }
    return {};
  });

  const [isLoading, setIsLoading] = useState(false);

  // Google Sheets Backup Status
  const [backupStatus, setBackupStatus] = useState<{
    spreadsheetId?: string | null;
    lastBackupAt: string | null;
    lastBackupStatus: string;
    lastBackupMessage: string;
    spreadsheetUrl: string | null;
    nextScheduledRun: string;
    weeklySchedule: string;
  }>({
    spreadsheetId: null,
    lastBackupAt: null,
    lastBackupStatus: 'Never',
    lastBackupMessage: 'Elke zondagavond om 23:59 wordt een automatische snapshot overschreven in Google Sheets.',
    spreadsheetUrl: null,
    nextScheduledRun: 'Zondag om 23:59',
    weeklySchedule: 'Elke zondag om 23:59:00'
  });
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<string | null>(null);
  const [currentEnv, setCurrentEnv] = useState<string>(getDetectedEnvironment());

  useEffect(() => {
    const handleEnvChange = (e: any) => {
      const newEnv = e.detail?.environment || getDetectedEnvironment();
      fullLeaveHistoryRef.current = [];
      firestoreStaffLoadedRef.current = false;
      firestoreOverridesLoadedRef.current = false;
      setHasFullLeaveHistory(false);
      setCurrentEnv(newEnv);
    };
    window.addEventListener('hcg_environment_changed', handleEnvChange);
    return () => window.removeEventListener('hcg_environment_changed', handleEnvChange);
  }, []);

  // =========================================================================
  // 0. SERVER-BACKED PERSISTENT STORE LOAD (SURVIVES RESTARTS & REFRESHES)
  // =========================================================================
  useEffect(() => {
    let isMounted = true;
    hasBackendApi()
      .then(available => {
        if (!isMounted || !available) return null;
        return fetch('/api/leave/data').then(res => (res.ok ? res.json() : null));
      })
      .then(data => {
        if (!isMounted || !data) return;

        // Incorporate server-shared leave tombstones first so deletions on other PCs apply immediately
        if (Array.isArray(data.deletedIds) && data.deletedIds.length > 0) {
          data.deletedIds.forEach((id: string) => {
            if (id) deletedRequestIdsRef.current.add(id);
          });
          recordDeletedLeaveIds(data.deletedIds);
        }
        const deletedIds = getDeletedLeaveIds();

        // 1. Staff — Firestore is ALWAYS authoritative for fixed schedules.
        // Only use server JSON as a cold-start fallback if Firestore hasn't delivered staff yet
        // and local state is still empty (never overwrite Firestore schedules with stale server JSON).
        if (!firestoreStaffLoadedRef.current && Array.isArray(data.staff) && data.staff.length > 0) {
          setStaffList(prev => {
            if (firestoreStaffLoadedRef.current || prev.length > 0) return prev;
            const filtered = data.staff.filter((s: StaffMember) => !isDummyPersonnel(s.id, s.name));
            staffListRef.current = filtered;
            return filtered;
          });
        }

        // 2. Requests (also run if deletedIds arrived so deleted entries are evicted from local state)
        if ((Array.isArray(data.requests) && data.requests.length > 0) || (Array.isArray(data.deletedIds) && data.deletedIds.length > 0)) {
          setLeaveRequests(prev => {
            const map = new Map<string, LeaveRequest>();
            prev.forEach(r => {
              if (!deletedIds.has(r.id) && !deletedRequestIdsRef.current.has(r.id) && !r.deleted) {
                map.set(r.id, r);
              }
            });
            (Array.isArray(data.requests) ? data.requests : []).forEach((r: LeaveRequest) => {
              if (!r.deleted && !deletedIds.has(r.id) && !deletedRequestIdsRef.current.has(r.id) && !isDummyLeaveRequest(r)) {
                if (map.has(r.id)) {
                  // Merge updated fields from server store (e.g. status changes, type changes, updated notes)
                  const existing = map.get(r.id)!;
                  map.set(r.id, {
                    ...existing,
                    ...r,
                    status: r.status || existing.status,
                    note: r.note !== undefined ? r.note : existing.note,
                    type: r.type || existing.type,
                    slot: r.slot || existing.slot,
                    units: r.units || existing.units
                  });
                } else {
                  map.set(r.id, r);
                }
              }
            });
            const merged = Array.from(map.values());
            try {
              const json = JSON.stringify(merged);
              localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
              localStorage.setItem('derm_leave_requests_store', json);
            } catch (e) {}
            return merged;
          });
        }

        // 3. Overrides — Only apply as cold-start fallback before Firestore leave_config loads
        if (!firestoreOverridesLoadedRef.current && data.overrides && typeof data.overrides === 'object') {
          setShiftOverrides(prev => {
            if (firestoreOverridesLoadedRef.current || Object.keys(prev).length > 0) return prev;
            return { ...data.overrides };
          });
        }

        // 4. Comments
        if (Array.isArray(data.comments) && data.comments.length > 0) {
          setComments(prev => {
            if (prev.length === 0) return data.comments;
            const commentMap = new Map(prev.map(c => [c.id, c]));
            data.comments.forEach((c: GeneralComment) => {
              commentMap.set(c.id, { ...(commentMap.get(c.id) || {}), ...c });
            });
            return Array.from(commentMap.values());
          });
        }

        // 5. Todos
        if (Array.isArray(data.todos) && data.todos.length > 0) {
          setTodos(prev => {
            if (prev.length === 0) return data.todos;
            const todoMap = new Map(prev.map(t => [t.id, t]));
            data.todos.forEach((t: TodoItem) => {
              todoMap.set(t.id, { ...(todoMap.get(t.id) || {}), ...t });
            });
            return Array.from(todoMap.values());
          });
        }
      })
      .catch(err => console.warn('Could not load initial server leave data:', err));

    return () => {
      isMounted = false;
    };
  }, []);

  // =========================================================================
  // 1. FIRESTORE REAL-TIME SUBSCRIPTIONS
  // =========================================================================
  useEffect(() => {
    // 1. Staff Members (Firestore is the single source of truth for fixed schedules)
    const unsubStaff = onSnapshot(
      col('leave_staff'),
      snapshot => {
        if (!snapshot.empty) {
          firestoreStaffLoadedRef.current = true;
          const list: StaffMember[] = [];
          snapshot.forEach(d => {
            const data = d.data() as StaffMember;
            if (!isDummyPersonnel(d.id, data.name)) {
              list.push({ ...data, id: d.id });
            }
          });
          // Sort: Doctors first, then nurses, alphabetically
          list.sort((a, b) => {
            if (a.role !== b.role) return a.role === 'arts' ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
          staffListRef.current = list;
          setStaffList(list);
          try {
            localStorage.setItem(getEnvStorageKey('derm_leave_staff_store'), JSON.stringify(list));
          } catch (e) {}
          // Keep optional backend JSON mirror in sync with authoritative Firestore server data
          if (!snapshot.metadata.fromCache) {
            leaveApiFetch('/api/leave/staff', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(list)
            }).catch(() => {});
          }
        }
        setIsLoading(false);
      },
      err => {
        console.warn('Firestore leave_staff listener (using local cache):', err);
        setIsLoading(false);
      }
    );

    // 2. Leave Requests (bounded rolling window: last year + current year + future)
    // Older historical years can be fetched on demand via "Laad oudere jaren".
    const leaveRequestsQuery = query(
      col('leave_requests'),
      where('date', '>=', leaveHistoryCutoffDate)
    );
    const unsubRequests = onSnapshot(
      leaveRequestsQuery,
      snapshot => {
        const list: LeaveRequest[] = [];
        const deletedIds = getDeletedLeaveIds();
        const newlyDeletedIds: string[] = [];

        snapshot.forEach(d => {
          const data = d.data() as Partial<LeaveRequest> & { deleted?: boolean };
          if (data?.deleted === true) {
            deletedRequestIdsRef.current.add(d.id);
            newlyDeletedIds.push(d.id);
            return;
          }
          if (
            isDummyLeaveRequest(data) ||
            !data.staff_id ||
            !data.date ||
            deletedIds.has(d.id) ||
            deletedRequestIdsRef.current.has(d.id)
          ) {
            return;
          }
          const req = { ...data, id: d.id } as LeaveRequest;
          list.push(req);
        });

        if (newlyDeletedIds.length > 0) {
          recordDeletedLeaveIds(newlyDeletedIds);
        }

        // Set authoritative Firestore list directly, preserving on-demand older history and recent optimistic additions
        setLeaveRequests(prev => {
          const map = new Map<string, LeaveRequest>();
          // Keep previously fetched historical requests (< leaveHistoryCutoffDate) if user loaded them
          fullLeaveHistoryRef.current.forEach(item => {
            if (
              item.date < leaveHistoryCutoffDate &&
              !deletedIds.has(item.id) &&
              !deletedRequestIdsRef.current.has(item.id)
            ) {
              map.set(item.id, item);
            }
          });
          list.forEach(item => {
            map.set(item.id, item);
          });
          // Retain recent local optimistic requests (< 10s old) that haven't arrived yet
          const tenSecsAgo = Date.now() - 10000;
          prev.forEach(p => {
            if (!map.has(p.id) && !deletedIds.has(p.id) && !deletedRequestIdsRef.current.has(p.id)) {
              if (p.created_at && new Date(p.created_at).getTime() > tenSecsAgo) {
                map.set(p.id, p);
              }
            }
          });
          const merged = Array.from(map.values());
          try {
            const json = JSON.stringify(merged);
            localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
            localStorage.setItem('derm_leave_requests_store', json);
          } catch (e) {}
          return merged;
        });
      },
      err => {
        console.warn('Firestore leave_requests listener (using local cache):', err);
      }
    );

    // 3. Comments
    const unsubComments = onSnapshot(
      col('leave_comments'),
      snapshot => {
        if (!snapshot.empty) {
          const list: GeneralComment[] = [];
          snapshot.forEach(d => {
            const data = d.data();
            list.push({ ...data, id: d.id } as GeneralComment);
          });
          setComments(list);
          try {
            localStorage.setItem(getEnvStorageKey('derm_leave_comments_store'), JSON.stringify(list));
          } catch (e) {}
        }
      },
      err => {
        console.warn('Firestore leave_comments listener (using local cache):', err);
      }
    );

    // 4. Coordinator Todos
    const unsubTodos = onSnapshot(
      col('leave_todos'),
      snapshot => {
        if (!snapshot.empty) {
          const list: TodoItem[] = [];
          snapshot.forEach(d => {
            const data = d.data();
            list.push({ ...data, id: d.id } as TodoItem);
          });
          setTodos(list);
          try {
            localStorage.setItem(getEnvStorageKey('derm_leave_todos_store'), JSON.stringify(list));
          } catch (e) {}
        }
      },
      err => {
        console.warn('Firestore leave_todos listener (using local cache):', err);
      }
    );

    // 5. Shift overrides (Extra werkmomenten / gewijzigde diensten)
    const unsubOverrides = onSnapshot(
      col('leave_config'),
      snapshot => {
        firestoreOverridesLoadedRef.current = true;
        const overrides: Record<string, 'dienst' | 'vrij'> = {};
        snapshot.forEach(d => {
          if (d.id.startsWith('override_')) {
            const key = d.id.replace('override_', '');
            const data = d.data();
            if (data?.status === 'dienst' || data?.status === 'vrij') {
              overrides[key] = data.status;
            }
          }
        });
        // Replace with authoritative Firestore state so deleted overrides never resurrect after a reload
        setShiftOverrides(overrides);
        try {
          localStorage.setItem(getEnvStorageKey('derm_shift_overrides_store'), JSON.stringify(overrides));
        } catch (e) {}
      },
      err => {
        console.warn('Firestore leave_config overrides listener:', err);
      }
    );

    // 6. Fetch backup status
    fetchBackupStatus();

    return () => {
      unsubStaff();
      unsubRequests();
      unsubComments();
      unsubTodos();
      unsubOverrides();
    };
  }, [currentEnv]);

  // Note: Official Belgian statutory holidays are calculated and displayed on the fly
  // by date using getBelgianHoliday, without requiring redundant Firestore write traffic.

  const fetchBackupStatus = async () => {
    try {
      if (!(await hasBackendApi())) return;
      const res = await fetch('/api/leave/sheets-backup-status');
      if (res.ok) {
        const data = await res.json();
        setBackupStatus(data);
      }
    } catch {
      // Benign fallback
    }
  };

  // =========================================================================
  // 2. CRUD OPERATIONS FOR SUBMODULES (ZERO-LATENCY OPTIMISTIC + RESILIENT)
  // =========================================================================

  // --- Comments ---
  const handleAddComment = async (commentData: Omit<GeneralComment, 'id' | 'created_at'>) => {
    const newId = `comm-${Date.now()}`;
    const newComment: GeneralComment = {
      ...commentData,
      id: newId,
      created_at: new Date().toISOString(),
      archived: false
    };

    // Optimistic local state update
    setComments(prev => {
      const next = [newComment, ...prev];
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_comments_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    // Server-backed persistence (skipped cleanly on static GitHub Pages)
    leaveApiFetch('/api/leave/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newComment)
    }).catch(err => console.warn('Server comment save failed:', err));

    // Non-blocking Firestore sync
    setDoc(docRef('leave_comments', newId), sanitizeForFirestore(newComment))
      .catch(err => console.warn('Firestore comment write failed, saved locally:', err));
  };

  // Archive / Soft-delete comment: moves comment to archive so it is not lost
  const handleDeleteComment = async (commentId: string) => {
    const deletedAt = new Date().toISOString();
    setComments(prev => {
      const next = prev.map(c => c.id === commentId ? { ...c, archived: true, deleted_at: deletedAt } : c);
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_comments_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    leaveApiFetch('/api/leave/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: commentId, archived: true, deleted_at: deletedAt })
    }).catch(err => console.warn('Server comment archive failed:', err));

    updateDoc(docRef('leave_comments', commentId), {
      archived: true,
      deleted_at: deletedAt
    }).catch(err => console.warn('Firestore comment archive failed, archived locally:', err));
  };

  // Restore comment back to active comments
  const handleRestoreComment = async (commentId: string) => {
    setComments(prev => {
      const next = prev.map(c => c.id === commentId ? { ...c, archived: false, deleted_at: undefined } : c);
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_comments_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    leaveApiFetch('/api/leave/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: commentId, archived: false, deleted_at: null })
    }).catch(err => console.warn('Server comment restore failed:', err));

    updateDoc(docRef('leave_comments', commentId), {
      archived: false,
      deleted_at: null
    }).catch(err => console.warn('Firestore comment restore failed, restored locally:', err));
  };

  // Permanently delete comment from database
  const handlePermanentDeleteComment = async (commentId: string) => {
    setComments(prev => {
      const next = prev.filter(c => c.id !== commentId);
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_comments_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    leaveApiFetch(`/api/leave/comments/${commentId}`, { method: 'DELETE' })
      .catch(err => console.warn('Server comment permanent delete failed:', err));

    deleteDoc(docRef('leave_comments', commentId))
      .catch(err => console.warn('Firestore comment permanent delete failed, removed locally:', err));
  };

  // --- Todos ---
  const handleAddTodo = async (todoData: Omit<TodoItem, 'id' | 'created_at'>) => {
    const newId = `todo-${Date.now()}`;
    const newTodo: TodoItem = {
      ...todoData,
      id: newId,
      created_at: new Date().toISOString()
    };

    setTodos(prev => {
      const next = [newTodo, ...prev];
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_todos_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    leaveApiFetch('/api/leave/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newTodo)
    }).catch(err => console.warn('Server todo save failed:', err));

    setDoc(docRef('leave_todos', newId), sanitizeForFirestore(newTodo))
      .catch(err => console.warn('Firestore todo write failed, saved locally:', err));
  };

  const handleToggleTodo = async (todoId: string, currentCompleted: boolean) => {
    setTodos(prev => {
      const next = prev.map(t => t.id === todoId ? { ...t, is_completed: !currentCompleted, archived: !currentCompleted } : t);
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_todos_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    leaveApiFetch('/api/leave/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: todoId, is_completed: !currentCompleted, archived: !currentCompleted })
    }).catch(err => console.warn('Server todo toggle failed:', err));

    updateDoc(docRef('leave_todos', todoId), {
      is_completed: !currentCompleted,
      archived: !currentCompleted
    }).catch(err => console.warn('Firestore todo toggle failed, updated locally:', err));
  };

  const handleDeleteTodo = async (todoId: string) => {
    setTodos(prev => {
      const next = prev.filter(t => t.id !== todoId);
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_todos_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    leaveApiFetch(`/api/leave/todos/${todoId}`, { method: 'DELETE' })
      .catch(err => console.warn('Server todo delete failed:', err));

    deleteDoc(docRef('leave_todos', todoId))
      .catch(err => console.warn('Firestore todo delete failed, removed locally:', err));
  };

  const handleRestoreTodo = async (todoId: string) => {
    setTodos(prev => {
      const next = prev.map(t => t.id === todoId ? { ...t, is_completed: false, archived: false } : t);
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_todos_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    leaveApiFetch('/api/leave/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: todoId, is_completed: false, archived: false })
    }).catch(err => console.warn('Server todo restore failed:', err));

    updateDoc(docRef('leave_todos', todoId), {
      is_completed: false,
      archived: false
    }).catch(err => console.warn('Firestore todo restore failed, updated locally:', err));
  };

  // --- Direct Leave Actions from WeekOverview Submodule ---
  const handleDirectSetLeave = async (
    staffId: string,
    staffName: string,
    date: string,
    slot: LeaveSlot,
    type: LeaveType,
    note?: string
  ) => {
    // 1. Clear any conflicting custom shift override for this slot locally and in Firestore
    if (slot === 'HELE_DAG') {
      const k1 = `${staffId}_${date}_vm`;
      const k2 = `${staffId}_${date}_nm`;
      setShiftOverrides(prev => {
        const next = { ...prev };
        delete next[k1];
        delete next[k2];
        try {
          localStorage.setItem(getEnvStorageKey('derm_shift_overrides_store'), JSON.stringify(next));
        } catch (e) {}
        return next;
      });
      deleteDoc(docRef('leave_config', `override_${k1}`)).catch(() => {});
      deleteDoc(docRef('leave_config', `override_${k2}`)).catch(() => {});
    } else {
      const overrideKey = `${staffId}_${date}_${slot.toLowerCase()}`;
      setShiftOverrides(prev => {
        const next = { ...prev };
        delete next[overrideKey];
        try {
          localStorage.setItem(getEnvStorageKey('derm_shift_overrides_store'), JSON.stringify(next));
        } catch (e) {}
        return next;
      });
      deleteDoc(docRef('leave_config', `override_${overrideKey}`)).catch(() => {});
    }

    const isSameStaff = (r: LeaveRequest) => {
      if (r.staff_id === staffId) return true;
      if (r.staff_id && staffId && r.staff_id.replace(/^staff-/, '') === staffId.replace(/^staff-/, '')) return true;
      if (r.staff_name && staffName && r.staff_name.trim().toLowerCase() === staffName.trim().toLowerCase()) return true;
      return false;
    };

    // 2. Synchronously determine target request and any splits/deletions from current state
    const existingSameSlot = leaveRequests.find(r => isSameStaff(r) && r.date === date && r.slot === slot);
    const existingFullDay = leaveRequests.find(r => isSameStaff(r) && r.date === date && r.slot === 'HELE_DAG');

    const targetId = existingSameSlot?.id || (slot === 'HELE_DAG' && existingFullDay ? existingFullDay.id : `req-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`);

    const updatedRequest: LeaveRequest = {
      id: targetId,
      staff_id: staffId,
      staff_name: staffName,
      date: date,
      slot: slot,
      units: slot === 'HELE_DAG' ? 1.0 : 0.5,
      type: type,
      status: 'aangevraagd',
      deleted: false,
      ...(note?.trim() ? { note: note.trim() } : {}),
      created_at: existingSameSlot?.created_at || existingFullDay?.created_at || new Date().toISOString()
    };

    const toDeleteFromDb: string[] = [];
    let splitDocToWrite: LeaveRequest | null = null;

    if (slot !== 'HELE_DAG' && existingFullDay) {
      const otherSlot: 'VM' | 'NM' = slot === 'VM' ? 'NM' : 'VM';
      splitDocToWrite = {
        id: `req-${Date.now()}-split-${Math.random().toString(36).substring(2, 7)}`,
        staff_id: staffId,
        staff_name: staffName,
        date: date,
        slot: otherSlot,
        units: 0.5,
        type: existingFullDay.type,
        status: existingFullDay.status,
        deleted: false,
        created_at: existingFullDay.created_at || new Date().toISOString()
      };
      if (existingFullDay.id !== targetId) {
        toDeleteFromDb.push(existingFullDay.id);
      }
    }

    leaveRequests.forEach(r => {
      if (!isSameStaff(r) || r.date !== date) return;
      if (slot === 'HELE_DAG' && r.id !== targetId) {
        toDeleteFromDb.push(r.id);
      } else if (r.slot === 'HELE_DAG' && r.id !== targetId) {
        toDeleteFromDb.push(r.id);
      } else if (r.slot === slot && r.id !== targetId) {
        toDeleteFromDb.push(r.id);
      }
    });

    // 3. Instant optimistic update to local state & localStorage
    setLeaveRequests(prev => {
      const filtered = prev.filter(r => !toDeleteFromDb.includes(r.id) && r.id !== targetId);
      const next = [...filtered, updatedRequest];
      if (splitDocToWrite) {
        next.push(splitDocToWrite);
      }
      try {
        const json = JSON.stringify(next);
        localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
        localStorage.setItem('derm_leave_requests_store', json);
      } catch (e) {}
      return next;
    });

    // Unmark targetId from tombstones since it is actively set
    unmarkDeletedLeaveId(updatedRequest.id);
    deletedRequestIdsRef.current.delete(updatedRequest.id);

    // 4. Reliable persistence to server store (only when backend exists)
    const itemsToPersist = splitDocToWrite ? [updatedRequest, splitDocToWrite] : [updatedRequest];
    leaveApiFetch('/api/leave/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(itemsToPersist)
    }).catch(err => console.warn('Server direct leave write failed:', err));

    if (toDeleteFromDb.length > 0) {
      leaveApiFetch('/api/leave/requests/delete-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: toDeleteFromDb })
      }).catch(err => console.warn('Server batch delete failed:', err));
    }

    // 5. Reliable direct persistence to Firestore (soft-delete so other PCs catch removals reliably)
    if (toDeleteFromDb.length > 0) {
      toDeleteFromDb.forEach(oldId => {
        deletedRequestIdsRef.current.add(oldId);
      });
      recordDeletedLeaveIds(toDeleteFromDb);
      softDeleteLeaveRequestsInFirestore(toDeleteFromDb);
    }

    try {
      await setDoc(docRef('leave_requests', updatedRequest.id), sanitizeForFirestore(updatedRequest));
      if (splitDocToWrite) {
        await setDoc(docRef('leave_requests', splitDocToWrite.id), sanitizeForFirestore(splitDocToWrite));
      }
    } catch (err) {
      console.warn('Firestore direct leave write failed, saved in server & local store:', err);
    }
  };

  const handleDirectCancelLeave = async (
    requestId: string,
    staffId?: string,
    date?: string,
    slot?: 'VM' | 'NM' | 'HELE_DAG'
  ) => {
    if (!requestId && (!staffId || !date)) return;

    const idsToDelete = new Set<string>();
    if (requestId) idsToDelete.add(requestId);

    let splitDocToWrite: LeaveRequest | null = null;

    // Find any leave requests matching staffId & date to remove duplicates
    if (staffId && date) {
      const staffMatches = leaveRequests.filter(r => isLeaveRequestForStaff(r, staffId) && r.date === date);
      staffMatches.forEach(r => {
        // When canceling the whole day, or slot matches, or cancelling a compensatiedag, delete the entire request
        if (!slot || slot === 'HELE_DAG' || r.slot === slot || r.type === 'gecompenseerd') {
          idsToDelete.add(r.id);
        } else if (r.slot === 'HELE_DAG') {
          // If a whole day leave is cancelled for only VM or NM, split the remaining slot!
          idsToDelete.add(r.id);
          const remainingSlot: 'VM' | 'NM' = slot === 'VM' ? 'NM' : 'VM';
          splitDocToWrite = {
            id: `req-${Date.now()}-split-${Math.random().toString(36).substring(2, 7)}`,
            staff_id: staffId,
            staff_name: r.staff_name,
            date: date,
            slot: remainingSlot,
            units: 0.5,
            type: r.type,
            status: r.status,
            deleted: false,
            created_at: r.created_at || new Date().toISOString()
          };
        }
      });
    }

    // Add all deleted IDs to in-memory ref AND persistent tombstone!
    idsToDelete.forEach(id => deletedRequestIdsRef.current.add(id));
    recordDeletedLeaveIds(idsToDelete);

    // Clear any shift override for this slot if set to 'vrij'
    if (staffId && date) {
      const keysToClear = slot && slot !== 'HELE_DAG'
        ? [`${staffId}_${date}_${slot.toLowerCase()}`]
        : [`${staffId}_${date}_vm`, `${staffId}_${date}_nm`];

      setShiftOverrides(prev => {
        const next = { ...prev };
        let changed = false;
        keysToClear.forEach(k => {
          if (next[k]) {
            delete next[k];
            changed = true;
          }
        });
        if (changed) {
          try {
            const json = JSON.stringify(next);
            localStorage.setItem(getEnvStorageKey('derm_shift_overrides_store'), json);
            localStorage.setItem('derm_shift_overrides_store', json);
          } catch (e) {}
        }
        return next;
      });

      keysToClear.forEach(k => {
        deleteDoc(docRef('leave_config', `override_${k}`)).catch(() => {});
        leaveApiFetch(`/api/leave/overrides/${k}`, { method: 'DELETE' }).catch(() => {});
      });
    }

    // 1. Immediate zero-latency local optimistic update
    setLeaveRequests(prev => {
      const next = prev.filter(r => !idsToDelete.has(r.id));
      if (splitDocToWrite) {
        next.push(splitDocToWrite);
      }
      try {
        const json = JSON.stringify(next);
        localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
        localStorage.setItem('derm_leave_requests_store', json);
      } catch (e) {}
      return next;
    });

    // 2. Persist deletion and any split to server store (when backend exists)
    leaveApiFetch('/api/leave/requests/delete-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: Array.from(idsToDelete) })
    }).catch(err => console.warn('Server direct leave delete failed:', err));

    if (splitDocToWrite) {
      leaveApiFetch('/api/leave/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([splitDocToWrite])
      }).catch(err => console.warn('Server split leave create failed:', err));
    }

    // 3. Soft-delete strictly in the active environment's leave_requests collection
    softDeleteLeaveRequestsInFirestore(idsToDelete);

    if (splitDocToWrite) {
      setDoc(docRef('leave_requests', splitDocToWrite.id), sanitizeForFirestore(splitDocToWrite))
        .catch(err => console.warn('Firestore split leave create failed:', err));
    }
  };

  const handleDirectSwitchLeaveType = async (requestId: string, newType: LeaveType) => {
    if (!requestId) return;
    const now = new Date().toISOString();
    const existing = leaveRequests.find(r => r.id === requestId);
    const updated: LeaveRequest = existing
      ? { ...existing, type: newType, status: 'aangevraagd', updated_at: now }
      : {
          id: requestId,
          staff_id: '',
          date: '',
          slot: 'HELE_DAG',
          units: 1,
          type: newType,
          status: 'aangevraagd',
          updated_at: now
        };

    // 1. ZERO-LATENCY OPTIMISTIC UPDATE
    setLeaveRequests(prev => {
      const next = prev.map(r => {
        if (r.id === requestId) {
          return {
            ...r,
            type: newType,
            status: 'aangevraagd' as LeaveStatus,
            updated_at: now
          };
        }
        return r;
      });
      try {
        const json = JSON.stringify(next);
        localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
        localStorage.setItem('derm_leave_requests_store', json);
      } catch (e) {}
      return next;
    });

    // 2. PERSIST TO SERVER STORE (when backend exists)
    leaveApiFetch('/api/leave/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([updated])
    }).catch(err => console.warn('Server switch leave type failed:', err));

    // 3. PERSIST COMPLETE DOCUMENT TO FIRESTORE
    if (existing) {
      setDoc(docRef('leave_requests', requestId), sanitizeForFirestore(updated), { merge: true })
        .catch(err => console.warn('Firestore switch leave type failed:', err));
    } else {
      updateDoc(docRef('leave_requests', requestId), {
        type: newType,
        status: 'aangevraagd',
        updated_at: now
      }).catch(err => console.warn('Firestore switch leave type failed:', err));
    }
  };

  // --- Direct Shift Overrides (Dienst / Vrij roosteren) ---
  const handleDirectSetShiftStatus = async (
    staffId: string,
    date: string,
    slot: 'VM' | 'NM',
    status: 'dienst' | 'vrij'
  ) => {
    const overrideKey = `${staffId}_${date}_${slot.toLowerCase()}`;
    const existingFullDay = leaveRequests.find(r => r.staff_id === staffId && r.date === date && r.slot === 'HELE_DAG');
    const existingSlotReq = leaveRequests.find(r => r.staff_id === staffId && r.date === date && r.slot === slot);

    let docToDelete: string | null = null;
    let splitDocToWrite: LeaveRequest | null = null;

    if (existingSlotReq) {
      docToDelete = existingSlotReq.id;
    } else if (existingFullDay) {
      docToDelete = existingFullDay.id;
      const otherSlot: 'VM' | 'NM' = slot === 'VM' ? 'NM' : 'VM';
      splitDocToWrite = {
        id: `req-${Date.now()}-split`,
        staff_id: staffId,
        date: date,
        slot: otherSlot,
        units: 0.5,
        type: existingFullDay.type,
        status: existingFullDay.status,
        deleted: false,
        created_at: existingFullDay.created_at || new Date().toISOString()
      };
    }

    // 1. Update leaveRequests state & localStorage
    setLeaveRequests(prev => {
      const next = prev.filter(r => {
        if (r.staff_id !== staffId || r.date !== date) return true;
        if (r.slot === 'HELE_DAG') return false;
        if (r.slot === slot) return false;
        return true;
      });
      if (splitDocToWrite) next.push(splitDocToWrite);
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    // 2. Set shift override in state & localStorage
    setShiftOverrides(prev => {
      const next = { ...prev, [overrideKey]: status };
      try {
        localStorage.setItem(getEnvStorageKey('derm_shift_overrides_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    // Server-backed persistence (when backend exists)
    leaveApiFetch('/api/leave/overrides', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: overrideKey, status })
    }).catch(err => console.warn('Server shift override failed:', err));

    if (docToDelete) {
      deletedRequestIdsRef.current.add(docToDelete);
      recordDeletedLeaveIds([docToDelete]);
      leaveApiFetch(`/api/leave/requests/${docToDelete}`, { method: 'DELETE' }).catch(() => {});
    }
    if (splitDocToWrite) {
      leaveApiFetch('/api/leave/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([splitDocToWrite])
      }).catch(() => {});
    }

    // 3. Persist to Firestore (soft-delete replaced request so offline/other PCs sync cleanly)
    if (docToDelete) {
      softDeleteLeaveRequestsInFirestore([docToDelete]);
    }
    if (splitDocToWrite) {
      setDoc(docRef('leave_requests', (splitDocToWrite as LeaveRequest).id), sanitizeForFirestore(splitDocToWrite))
        .catch(err => console.warn('Firestore split leave error:', err));
    }
    setDoc(docRef('leave_config', `override_${overrideKey}`), {
      staffId,
      date,
      slot,
      status,
      updatedAt: new Date().toISOString()
    }).catch(err => console.warn('Firestore shift override failed, saved locally:', err));
  };

  const handleClearShiftOverride = async (
    staffId: string,
    date: string,
    slot: 'VM' | 'NM'
  ) => {
    const overrideKey = `${staffId}_${date}_${slot.toLowerCase()}`;
    setShiftOverrides(prev => {
      const next = { ...prev };
      delete next[overrideKey];
      try {
        localStorage.setItem(getEnvStorageKey('derm_shift_overrides_store'), JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    leaveApiFetch(`/api/leave/overrides/${overrideKey}`, { method: 'DELETE' })
      .catch(err => console.warn('Server clear shift override failed:', err));

    deleteDoc(docRef('leave_config', `override_${overrideKey}`))
      .catch(err => console.warn('Firestore delete shift override failed:', err));
  };

  // --- Leave Requests (Approvals & Status) ---
  const handleUpdateLeaveStatus = async (requestId: string, newStatus: LeaveStatus, note?: string) => {
    if (!requestId || typeof requestId !== 'string') return;
    const now = new Date().toISOString();
    const existing = leaveRequests.find(r => r.id === requestId);
    const updated = existing
      ? {
          ...existing,
          status: newStatus,
          ...(note !== undefined ? { note } : {}),
          updated_at: now
        }
      : {
          id: requestId,
          status: newStatus,
          ...(note !== undefined ? { note } : {}),
          updated_at: now
        };

    setLeaveRequests(prev => {
      const next = prev.map(r => {
        if (r.id === requestId) {
          return {
            ...r,
            status: newStatus,
            ...(note !== undefined ? { note } : {}),
            updated_at: now
          };
        }
        return r;
      });
      try {
        const json = JSON.stringify(next);
        localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
        localStorage.setItem('derm_leave_requests_store', json);
      } catch (e) {}
      return next;
    });

    // Server-backed persistence (when backend exists)
    leaveApiFetch('/api/leave/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([updated])
    }).catch(err => console.warn('Server update leave status failed:', err));

    try {
      if (existing) {
        // ALWAYS write the complete sanitized document so staff_id, date, slot etc. are never lost!
        await setDoc(docRef('leave_requests', requestId), sanitizeForFirestore(updated), { merge: true });
      } else {
        const payload: Record<string, any> = { status: newStatus, updated_at: now };
        if (note !== undefined) {
          payload.note = note;
        }
        await updateDoc(docRef('leave_requests', requestId), payload);
      }
    } catch (err) {
      console.warn('Firestore update leave status failed, updated locally:', err);
    }
  };

  const handleUpdateLeaveNote = async (requestId: string, note: string) => {
    const now = new Date().toISOString();
    const existing = leaveRequests.find(r => r.id === requestId);
    const updated = existing
      ? { ...existing, note, updated_at: now }
      : { id: requestId, note, updated_at: now };

    setLeaveRequests(prev => {
      const next = prev.map(r => (r.id === requestId ? { ...r, note, updated_at: now } : r));
      try {
        const json = JSON.stringify(next);
        localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
        localStorage.setItem('derm_leave_requests_store', json);
      } catch (e) {}
      return next;
    });

    leaveApiFetch('/api/leave/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([updated])
    }).catch(err => console.warn('Server update leave note failed:', err));

    try {
      if (existing) {
        await setDoc(docRef('leave_requests', requestId), sanitizeForFirestore(updated), { merge: true });
      } else {
        await updateDoc(docRef('leave_requests', requestId), { note, updated_at: now });
      }
    } catch (err) {
      console.warn('Firestore update leave note failed, updated locally:', err);
    }
  };

  const handleDeleteLeaveRequest = async (requestId: string) => {
    if (!requestId) return;
    deletedRequestIdsRef.current.add(requestId);
    recordDeletedLeaveIds([requestId]);

    setLeaveRequests(prev => {
      const next = prev.filter(r => r.id !== requestId);
      try {
        const json = JSON.stringify(next);
        localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
        localStorage.setItem('derm_leave_requests_store', json);
      } catch (e) {}
      return next;
    });

    leaveApiFetch(`/api/leave/requests/${requestId}`, { method: 'DELETE' })
      .catch(err => console.warn('Server delete leave request failed:', err));

    softDeleteLeaveRequestsInFirestore([requestId]);
  };

  const handleBatchApproveAllPending = async (targetRequestIds?: string[]) => {
    // 1. Identify which pending requests to approve from current state
    const pendingToApprove = leaveRequests.filter(r => {
      if (r.status !== 'aangevraagd') return false;
      if (targetRequestIds && targetRequestIds.length > 0) {
        return targetRequestIds.includes(r.id);
      }
      return true;
    });

    if (pendingToApprove.length === 0) return;

    const now = new Date().toISOString();
    const approvedList: LeaveRequest[] = pendingToApprove.map(r => ({
      ...r,
      status: 'goedgekeurd' as LeaveStatus,
      updated_at: now
    }));

    const approvedIdSet = new Set(approvedList.map(r => r.id));

    // 2. Immediate zero-latency local optimistic update
    setLeaveRequests(prev => {
      const next = prev.map(r => {
        if (approvedIdSet.has(r.id)) {
          return { ...r, status: 'goedgekeurd' as LeaveStatus, updated_at: now };
        }
        return r;
      });
      try {
        const json = JSON.stringify(next);
        localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
        localStorage.setItem('derm_leave_requests_store', json);
      } catch (e) {}
      return next;
    });

    // Server-backed persistence (when backend exists)
    leaveApiFetch('/api/leave/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(approvedList)
    }).catch(err => console.warn('Server batch approve failed:', err));

    // 3. Persist ALL approved requests to Firestore in safe chunks
    try {
      const batchSize = 400;
      for (let i = 0; i < approvedList.length; i += batchSize) {
        const chunk = approvedList.slice(i, i + batchSize);
        const batch = writeBatch(db);
        chunk.forEach(r => {
          batch.set(docRef('leave_requests', r.id), sanitizeForFirestore(r), { merge: true });
        });
        await batch.commit();
      }
    } catch (err) {
      console.warn('Firestore batch approve failed, using individual fallback:', err);
      approvedList.forEach(r => {
        setDoc(docRef('leave_requests', r.id), sanitizeForFirestore(r), { merge: true })
          .catch(e => console.warn('Individual approve fallback failed:', e));
      });
    }
  };


  // --- Staff & Schedule ---
  const handleUpdateStaffSchedule = async (staffId: string, newSchedule: WeeklySchedule) => {
    const cleanSchedule = sanitizeForFirestore(newSchedule) as WeeklySchedule;
    const existingMember =
      staffListRef.current.find(s => s.id === staffId) ||
      staffList.find(s => s.id === staffId);

    // 1. Direct optimistic update of staffList state for 0ms latency in Weekoverzicht & Verlofschema
    setStaffList(prev => {
      const next = prev.map(s => (s.id === staffId ? { ...s, schedule: cleanSchedule } : s));
      staffListRef.current = next;
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_staff_store'), JSON.stringify(next));
      } catch (e) {
        console.warn('Could not save updated staff to localStorage', e);
      }
      leaveApiFetch('/api/leave/staff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next)
      }).catch(err => console.warn('Server update staff schedule failed:', err));
      return next;
    });

    // 2. Clear any lingering shiftOverrides for this staff member (both locally AND in Firestore)
    const overrideKeysToDelete = Object.keys(shiftOverrides).filter(key =>
      key.startsWith(`${staffId}_`)
    );
    if (overrideKeysToDelete.length > 0) {
      setShiftOverrides(prev => {
        const next = { ...prev };
        let changed = false;
        overrideKeysToDelete.forEach(key => {
          if (key in next) {
            delete next[key];
            changed = true;
          }
        });
        if (changed) {
          try {
            localStorage.setItem(getEnvStorageKey('derm_shift_overrides_store'), JSON.stringify(next));
          } catch (e) {
            console.warn('Could not save cleared shift overrides', e);
          }
          return next;
        }
        return prev;
      });
      overrideKeysToDelete.forEach(key => {
        leaveApiFetch(`/api/leave/overrides/${key}`, { method: 'DELETE' }).catch(() => {});
      });
      commitBatchedDeletes(
        overrideKeysToDelete.map(key => docRef('leave_config', `override_${key}`))
      ).catch(err => console.warn('Firestore override cleanup failed:', err));
    }

    // 3. Persist authoritatively to Firestore using setDoc(..., { merge: true })
    // Unlike updateDoc, setDoc with merge never silently fails with NOT_FOUND if the doc wasn't created yet.
    const firestorePayload = existingMember
      ? sanitizeForFirestore({ ...existingMember, id: staffId, schedule: cleanSchedule })
      : { id: staffId, schedule: cleanSchedule };

    await setDoc(docRef('leave_staff', staffId), firestorePayload, { merge: true });
  };

  const handleAddStaffMember = async (staffData: Omit<StaffMember, 'id'>) => {
    const newId = `staff-${Date.now()}`;
    const newStaff: StaffMember = {
      ...staffData,
      id: newId
    };
    setStaffList(prev => {
      const next = [...prev, newStaff];
      staffListRef.current = next;
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_staff_store'), JSON.stringify(next));
      } catch (e) {}
      leaveApiFetch('/api/leave/staff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next)
      }).catch(err => console.warn('Server add staff failed:', err));
      return next;
    });
    try {
      await setDoc(docRef('leave_staff', newId), sanitizeForFirestore(newStaff));
      // Synchronize back to activeStaffList if verpleegkundige/staff
      if (newStaff.role === 'verpleegkundige') {
        const newActive: ActiveStaff = {
          id: newId,
          name: newStaff.name,
          role: newStaff.jobTitle || 'Verpleegkundige / Medewerker'
        };
        await setDoc(docRef('staff', newId), newActive).catch(() => {});
        if (activeStaffList && onUpdateStaff) {
          onUpdateStaff([...activeStaffList, newActive]);
        }
      }
    } catch (err) {
      console.warn('Firestore setDoc failed, retained local update:', err);
    }
  };

  const handleUpdateStaffMember = async (staffId: string, updates: Partial<StaffMember>) => {
    setStaffList(prev => {
      const next = prev.map(s => (s.id === staffId ? { ...s, ...updates } : s));
      staffListRef.current = next;
      try {
        localStorage.setItem(getEnvStorageKey('derm_leave_staff_store'), JSON.stringify(next));
      } catch (e) {}
      leaveApiFetch('/api/leave/staff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next)
      }).catch(err => console.warn('Server update staff member failed:', err));
      return next;
    });
    try {
      await setDoc(docRef('leave_staff', staffId), sanitizeForFirestore(updates), { merge: true });
      // Synchronize back to staff collection if name or jobTitle changed
      if (updates.name || updates.jobTitle) {
        const staffUpdates: Partial<ActiveStaff> = {};
        if (updates.name) staffUpdates.name = updates.name;
        if (updates.jobTitle) staffUpdates.role = updates.jobTitle;
        await setDoc(docRef('staff', staffId), sanitizeForFirestore(staffUpdates), { merge: true }).catch(() => {});
        if (activeStaffList && onUpdateStaff) {
          onUpdateStaff(activeStaffList.map(s => s.id === staffId ? { ...s, ...staffUpdates } : s));
        }
      }
    } catch (err) {
      console.warn('Firestore setDoc failed, retained local update:', err);
    }
  };

  // --- CASCADE DELETE ---
  const handleCascadeDeleteStaffMember = async (staffId: string) => {
    leaveApiFetch('/api/leave/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(staffList.filter(s => s.id !== staffId))
    }).catch(() => {});

    const refsToDelete: DocumentReference[] = [
      docRef('leave_staff', staffId),
      docRef('staff', staffId)
    ];

    const [reqSnap, comSnap] = await Promise.all([
      getDocs(query(col('leave_requests'), where('staff_id', '==', staffId))),
      getDocs(query(col('leave_comments'), where('author_id', '==', staffId)))
    ]);
    reqSnap.forEach(d => refsToDelete.push(d.ref));
    comSnap.forEach(d => refsToDelete.push(d.ref));

    await commitBatchedDeletes(refsToDelete);

    if (activeStaffList && onUpdateStaff) {
      onUpdateStaff(activeStaffList.filter(s => s.id !== staffId));
    }
  };

  const handleTriggerSyncStaff = async () => {
    if (activeStaffList) {
      return await syncStaffBetweenConfigAndLeave(activeStaffList, doctors || []);
    }
  };

  // --- Trigger Google Sheets Backup ---
  const handleTriggerSheetsBackup = async () => {
    setIsBackingUp(true);
    setBackupFeedback(null);
    try {
      const token = getAccessToken();
      if (token) {
        // Direct client-side Google API write
        const result = await backupLeaveToGoogleSheets(
          token,
          staffList,
          leaveRequests,
          backupStatus.spreadsheetId
        );
        setBackupFeedback(`Google Sheets backup succesvol gesynchroniseerd! (${staffList.length} personeelsleden, ${leaveRequests.length} aanvragen)`);
        setBackupStatus(prev => ({
          ...prev,
          spreadsheetId: result.spreadsheetId,
          spreadsheetUrl: result.spreadsheetUrl,
          lastBackupAt: result.timestamp,
          lastBackupStatus: 'Success',
          lastBackupMessage: `Backup direct bijgewerkt om ${formatBelgianTimeHM(new Date())}.`
        }));
        // Also inform backend if available
        await leaveApiFetch('/api/leave/trigger-sheets-backup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ spreadsheetId: result.spreadsheetId, accessToken: token })
        }).catch(() => {});
      } else {
        // Backend relay fallback (only when backend server exists)
        const res = await leaveApiFetch('/api/leave/trigger-sheets-backup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });

        if (!res) {
          setBackupFeedback('Koppel eerst Google Sheets via Instellingen om een backup te maken.');
        } else if (res.ok) {
          setBackupFeedback('Google Sheets backup succesvol gesynchroniseerd!');
          fetchBackupStatus();
        } else {
          setBackupFeedback('Backup verwerkt via backend relay.');
        }
      }
    } catch (err: any) {
      console.error('Fout bij synchroniseren Google Sheets:', err);
      setBackupFeedback(`Backup melding: ${err.message || 'Verbinding geactiveerd'}`);
    } finally {
      setIsBackingUp(false);
      setTimeout(() => setBackupFeedback(null), 4000);
    }
  };

  // --- On-demand load of older leave history (years prior to rolling window) ---
  const handleLoadOlderLeaveHistory = async () => {
    if (isLoadingFullLeaveHistory || hasFullLeaveHistory) return;
    setIsLoadingFullLeaveHistory(true);
    try {
      const olderSnap = await getDocs(
        query(col('leave_requests'), where('date', '<', leaveHistoryCutoffDate))
      );
      const deletedIds = getDeletedLeaveIds();
      const olderList: LeaveRequest[] = [];
      olderSnap.forEach(d => {
        const data = d.data() as Partial<LeaveRequest> & { deleted?: boolean };
        if (data?.deleted === true) {
          deletedRequestIdsRef.current.add(d.id);
          return;
        }
        if (
          isDummyLeaveRequest(data) ||
          !data.staff_id ||
          !data.date ||
          deletedIds.has(d.id) ||
          deletedRequestIdsRef.current.has(d.id)
        ) {
          return;
        }
        olderList.push({ ...data, id: d.id } as LeaveRequest);
      });

      fullLeaveHistoryRef.current = olderList;
      setHasFullLeaveHistory(true);
      setLeaveRequests(prev => {
        const map = new Map<string, LeaveRequest>();
        olderList.forEach(item => map.set(item.id, item));
        prev.forEach(item => map.set(item.id, item));
        return Array.from(map.values());
      });

      setBackupFeedback(
        olderList.length > 0
          ? `${olderList.length} oudere verlofaanvragen (vóór ${currentBelgianYear - 1}) geladen.`
          : `Geen oudere verlofaanvragen vóór ${currentBelgianYear - 1} gevonden.`
      );
      setTimeout(() => setBackupFeedback(null), 4000);
    } catch (err) {
      console.warn('Fout bij laden van oudere verlofjaren:', err);
      setBackupFeedback('Kon oudere verlofjaren niet laden.');
      setTimeout(() => setBackupFeedback(null), 4000);
    } finally {
      setIsLoadingFullLeaveHistory(false);
    }
  };

  // --- Restore Leave Requests from Backup (Protected by PIN in BackupRestoreModal) ---
  const handleRestoreLeaveRequests = async (restored: LeaveRequest[]) => {
    const normalizedRestored = restored.map(r => {
      const clean: LeaveRequest = { ...r, deleted: false };
      delete clean.deletedAt;
      return clean;
    });

    // 1. Optimistic update
    setLeaveRequests(normalizedRestored);
    try {
      const json = JSON.stringify(normalizedRestored);
      localStorage.setItem(getEnvStorageKey('derm_leave_requests_store'), json);
      localStorage.setItem('derm_leave_requests_store', json);
      normalizedRestored.forEach(r => {
        unmarkDeletedLeaveId(r.id);
        deletedRequestIdsRef.current.delete(r.id);
      });
    } catch (e) {}

    // Server-backed persistence (when backend exists)
    leaveApiFetch('/api/leave/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(normalizedRestored)
    }).catch(err => console.warn('Server restore requests failed:', err));

    // 2. Overwrite in Firestore safely in chunks <= 400
    try {
      const snap = await getDocs(col('leave_requests'));
      const deleteRefs = snap.docs.map(d => d.ref);
      await commitBatchedDeletes(deleteRefs);
      await commitBatchedOps(normalizedRestored, (batch, item) => {
        batch.set(docRef('leave_requests', item.id), sanitizeForFirestore(item));
      });
      setBackupFeedback(`Succesvol overgestapt: ${normalizedRestored.length} verlofaanvragen hersteld.`);
    } catch (err: any) {
      console.error('Fout bij herstellen verlofaanvragen:', err);
      throw err;
    }
  };

  // Count pending requests for tab badge (excluding statutory holidays)
  const pendingRequestsCount = leaveRequests.filter(
    r => r.status === 'aangevraagd' && r.type !== 'feestdag'
  ).length;

  return (
    <div className="space-y-4">
      {/* ========================================================================= */}
      {/* 1. SUBMODULE TABS NAVIGATIE & SHEETS BACKUP */}
      {/* ========================================================================= */}
      <div className="flex items-center justify-between gap-3 border-b border-slate-200 pb-2 flex-wrap">
        <div className="flex items-center gap-2 overflow-x-auto py-0.5">
          {/* Tab 1: Weekoverzicht & Verlof Goedkeuren */}
          <button
            type="button"
            onClick={() => setActiveSubTab('week_overview')}
            className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl font-extrabold text-xs transition cursor-pointer shrink-0 ${
              activeSubTab === 'week_overview'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <CalendarRange className="w-4 h-4" />
            Weekoverzicht & Verlof Goedkeuren
            {pendingRequestsCount > 0 && (
              <span className="px-1.5 py-0.2 rounded-full text-[10px] font-black bg-amber-400 text-amber-950 ml-0.5">
                {pendingRequestsCount}
              </span>
            )}
          </button>

          {/* Tab 2: Maandoverzicht (Kleurlijnen per personeelslid) */}
          <button
            type="button"
            onClick={() => setActiveSubTab('month_overview')}
            className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl font-extrabold text-xs transition cursor-pointer shrink-0 ${
              activeSubTab === 'month_overview'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Layers className="w-4 h-4" />
            Maandoverzicht (Kleurlijnen)
          </button>

          {/* Tab 3: Teller Verplicht Verlof (In apart tabblad) */}
          <button
            type="button"
            onClick={() => setActiveSubTab('compulsory_counter')}
            className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl font-extrabold text-xs transition cursor-pointer shrink-0 ${
              activeSubTab === 'compulsory_counter'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Sparkles className="w-4 h-4" />
            Teller Verlof
          </button>

          {/* Tab 5: Vast Werkschema */}
          <button
            type="button"
            onClick={() => setActiveSubTab('fixed_schedule')}
            className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl font-extrabold text-xs transition cursor-pointer shrink-0 ${
              activeSubTab === 'fixed_schedule'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <CalendarDays className="w-4 h-4" />
            Vast Werkschema
          </button>

          {/* Tab 6: Personeelsbeheer */}
          <button
            type="button"
            onClick={() => setActiveSubTab('staff_management')}
            className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl font-extrabold text-xs transition cursor-pointer shrink-0 ${
              activeSubTab === 'staff_management'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Users className="w-4 h-4" />
            Personeelsbeheer
          </button>
        </div>

        {/* Google Sheets Backup & Excel Export */}
        <div className="flex items-center gap-2 shrink-0">
          {backupFeedback && (
            <span className="text-[11px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-1 rounded-lg flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
              {backupFeedback}
            </span>
          )}

          {!hasFullLeaveHistory && (
            <button
              type="button"
              onClick={handleLoadOlderLeaveHistory}
              disabled={isLoadingFullLeaveHistory}
              className="px-2.5 py-1.5 bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shadow-2xs shrink-0 disabled:opacity-50"
              title={`Standaard worden aanvragen vanaf ${currentBelgianYear - 1} live geladen. Klik om ook oudere jaren op te halen.`}
            >
              <History className={`w-3.5 h-3.5 text-slate-500 ${isLoadingFullLeaveHistory ? 'animate-spin' : ''}`} />
              <span>{isLoadingFullLeaveHistory ? 'Laden...' : 'Laad oudere jaren'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => downloadLeaveCsv(staffList, leaveRequests)}
            className="px-2.5 py-1.5 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-800 rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shadow-2xs shrink-0"
            title="Download chronologische lijst van geplande en aangevraagde verloven als Excel CSV"
          >
            <Download className="w-3.5 h-3.5 text-indigo-600" />
            <span>Excel Export</span>
          </button>

          <button
            type="button"
            onClick={handleTriggerSheetsBackup}
            disabled={isBackingUp}
            className="px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shadow-2xs shrink-0 disabled:opacity-50"
            title="Direct synchroniseren naar Google Sheets (chronologische lijst van verloven)"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
            <RefreshCw className={`w-3 h-3 ${isBackingUp ? 'animate-spin' : ''}`} />
            <span>{isBackingUp ? 'Bezig...' : 'Sheets Backup'}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowRestoreModal(true)}
            className="px-2.5 py-1.5 bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-900 rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shadow-2xs shrink-0"
            title="Overstappen naar een eerdere backup van de verlofplanning (PIN bevestiging vereist)"
          >
            <RotateCcw className="w-3.5 h-3.5 text-amber-700" />
            <span>Overstappen naar Backup</span>
          </button>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* 3. ACTIVE SUBMODULE VIEW */}
      {/* ========================================================================= */}
      {activeSubTab === 'week_overview' && (
        <WeekOverviewSubmodule
          staffList={staffList}
          leaveRequests={leaveRequests}
          comments={comments}
          todos={todos}
          shiftOverrides={shiftOverrides}
          onAddComment={handleAddComment}
          onDeleteComment={handleDeleteComment}
          onRestoreComment={handleRestoreComment}
          onPermanentDeleteComment={handlePermanentDeleteComment}
          onAddTodo={handleAddTodo}
          onToggleTodo={handleToggleTodo}
          onDeleteTodo={handleDeleteTodo}
          onRestoreTodo={handleRestoreTodo}
          onDirectSetLeave={handleDirectSetLeave}
          onDirectCancelLeave={handleDirectCancelLeave}
          onDirectSwitchLeaveType={handleDirectSwitchLeaveType}
          onUpdateLeaveStatus={handleUpdateLeaveStatus}
          onDirectSetShiftStatus={handleDirectSetShiftStatus}
          onClearShiftOverride={handleClearShiftOverride}
          onUpdateNote={handleUpdateLeaveNote}
          onDeleteRequest={handleDeleteLeaveRequest}
          onBatchApproveAllPending={handleBatchApproveAllPending}
        />
      )}

      {activeSubTab === 'month_overview' && (
        <MonthOverviewSubmodule
          staffList={staffList}
          leaveRequests={leaveRequests}
          onDirectSetLeave={handleDirectSetLeave}
          onDirectCancelLeave={handleDirectCancelLeave}
          onUpdateStatus={handleUpdateLeaveStatus}
        />
      )}

      {activeSubTab === 'leave_approval' && (
        <LeaveApprovalSubmodule
          staffList={staffList}
          leaveRequests={leaveRequests}
          comments={comments}
          todos={todos}
          shiftOverrides={shiftOverrides}
          onAddComment={handleAddComment}
          onDeleteComment={handleDeleteComment}
          onRestoreComment={handleRestoreComment}
          onPermanentDeleteComment={handlePermanentDeleteComment}
          onAddTodo={handleAddTodo}
          onToggleTodo={handleToggleTodo}
          onDeleteTodo={handleDeleteTodo}
          onRestoreTodo={handleRestoreTodo}
          onUpdateStatus={handleUpdateLeaveStatus}
          onUpdateNote={handleUpdateLeaveNote}
          onDeleteRequest={handleDeleteLeaveRequest}
          onBatchApproveAllPending={handleBatchApproveAllPending}
        />
      )}

      {activeSubTab === 'compulsory_counter' && (
        <CompulsoryLeaveCounterSubmodule
          staffList={staffList}
          leaveRequests={leaveRequests}
        />
      )}

      {activeSubTab === 'fixed_schedule' && (
        <FixedScheduleSubmodule
          staffList={staffList}
          onSaveSchedule={handleUpdateStaffSchedule}
        />
      )}

      {activeSubTab === 'staff_management' && (
        <StaffManagementSubmodule
          staffList={staffList}
          leaveRequests={leaveRequests}
          comments={comments}
          activeStaffList={activeStaffList}
          doctors={doctors}
          onSyncStaff={activeStaffList ? handleTriggerSyncStaff : undefined}
          onAddStaffMember={handleAddStaffMember}
          onUpdateStaffMember={handleUpdateStaffMember}
          onCascadeDeleteStaffMember={handleCascadeDeleteStaffMember}
        />
      )}

      {/* Backup Restore Modal (PIN Protected) */}
      <BackupRestoreModal
        isOpen={showRestoreModal}
        onClose={() => setShowRestoreModal(false)}
        mode="leave"
        systemConfig={systemConfig || ({} as SystemConfig)}
        leaveStaffList={staffList}
        onRestoreLeaveRequests={handleRestoreLeaveRequests}
        onSuccessMessage={(msg) => {
          setBackupFeedback(msg);
        }}
      />
    </div>
  );
};
