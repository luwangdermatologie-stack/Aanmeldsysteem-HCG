/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Patient, Doctor, ActiveStaff, SystemConfig, TeamsNotification, Timesheet, StaffMember, LeaveRequest } from './types';
import KioskApp from './components/KioskApp';
import AdminDashboard from './components/AdminDashboard';
import PinLockModal from './components/PinLockModal';
import MobileTimesheetApp from './components/MobileTimesheetApp';
import { UpdateNotificationBanner } from './components/UpdateNotificationBanner';
import { executeDailyMidnightCleanup, getNotificationBelgianDate } from './services/gdprService';
import { getAccessToken, backupTimesheetsToGoogleSheets } from './services/googleSheetsService';
import { backupLeaveToGoogleSheets } from './services/leaveSheetsBackup';
import { syncStaffBetweenConfigAndLeave, isDummyPersonnel } from './services/leaveService';
import { hasBackendApi } from './services/apiCapability';
import {
  fetchServerTimesheetsSyncData,
  postServerTimesheet,
  deleteServerTimesheet,
  syncServerTimesheetsBatch
} from './services/timesheetSync';
import { 
  getBelgianDateString, 
  formatBelgianTimeHM, 
  formatBelgianTimeHMS, 
  getBelgianHour,
  getBelgianMinutesSinceMidnight,
  getMsUntilNextBelgianMidnight
} from './services/belgianTime';
import { 
  Monitor, 
  RotateCcw, 
  Eye, 
  Tablet, 
  LayoutGrid, 
  Layers, 
  UserPlus, 
  BriefcaseMedical,
  ShieldAlert,
  ClipboardList,
  HeartPulse,
  Lock,
  Unlock,
  Smartphone
} from 'lucide-react';
import { col, docRef, getDetectedEnvironment, initializeDatabaseIfEmpty, handleFirestoreError, OperationType, sanitizeForFirestore, isQuotaExceededError, commitBatchedDeletes, commitBatchedOps } from './firebase';
import { setDoc, updateDoc, deleteDoc, onSnapshot, getDoc, getDocs, query, limit, orderBy, type DocumentReference } from 'firebase/firestore';

const DELETED_TS_STORAGE_KEY = 'hcg_deleted_timesheet_ids';

function getDeletedTimesheetIds(): Set<string> {
  if (typeof window === 'undefined' || !window.localStorage) return new Set();
  try {
    const raw = localStorage.getItem(DELETED_TS_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function recordDeletedTimesheetId(id: string) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const current = getDeletedTimesheetIds();
    current.add(id);
    const arr = Array.from(current).slice(-500);
    localStorage.setItem(DELETED_TS_STORAGE_KEY, JSON.stringify(arr));
  } catch (err) {
    console.warn("Could not record deleted timesheet tombstone", err);
  }
}

function unmarkDeletedTimesheetId(id: string) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const current = getDeletedTimesheetIds();
    if (current.has(id)) {
      current.delete(id);
      localStorage.setItem(DELETED_TS_STORAGE_KEY, JSON.stringify(Array.from(current)));
    }
  } catch {}
}

export default function App() {
  const [viewMode, setViewMode] = useState<'split' | 'kiosk' | 'admin' | 'tiktijden'>(() => {
    if (typeof window === 'undefined') return 'kiosk';
    const params = new URLSearchParams(window.location.search);
    const hash = (window.location.hash || '').toLowerCase();
    const pathname = (window.location.pathname || '').toLowerCase();
    const view = (params.get('view') || params.get('app') || '').toLowerCase();

    // Direct match for dedicated smartphone timesheet app
    if (
      view === 'tiktijden' || 
      view === 'clockin' || 
      view === 'timesheet' || 
      view === 'timesheets' ||
      hash.includes('tiktijden') || 
      hash.includes('clockin') ||
      pathname.endsWith('/tiktijden')
    ) {
      return 'tiktijden';
    }

    if (view === 'kiosk' || view === 'admin' || view === 'split') {
      return view;
    }
    
    try {
      const stored = localStorage.getItem('derm_reception_viewmode');
      if (stored === 'kiosk' || stored === 'admin' || stored === 'split' || stored === 'tiktijden') {
        return stored;
      }
    } catch (e) {
      console.warn("localStorage not accessible", e);
    }
    return 'kiosk';
  });

  const [isLocked] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('lock') === 'true' || params.get('hideHeader') === 'true';
  });

  // Persist viewMode
  useEffect(() => {
    try {
      localStorage.setItem('derm_reception_viewmode', viewMode);
    } catch (e) {
      // Ignore
    }
  }, [viewMode]);
  
  const [quotaExceeded, setQuotaExceeded] = useState(false);
  const [currentEnv, setCurrentEnv] = useState<string>(getDetectedEnvironment());

  useEffect(() => {
    const handleEnvChange = (e: any) => {
      const newEnv = e.detail?.environment || getDetectedEnvironment();
      setCurrentEnv(newEnv);
    };
    window.addEventListener('hcg_environment_changed', handleEnvChange);
    return () => window.removeEventListener('hcg_environment_changed', handleEnvChange);
  }, []);

  // State synchronized with Firebase Firestore & environment-scoped localStorage resilient backup
  const [patients, setPatients] = useState<Patient[]>(() => {
    try {
      const todayStr = getBelgianDateString();
      const env = getDetectedEnvironment();
      const cached = localStorage.getItem(`derm_patients_store_${env}`) || localStorage.getItem('derm_patients_store');
      if (cached) {
        const list = JSON.parse(cached);
        if (Array.isArray(list)) {
          // Automatically start with an empty waiting list on a new day by filtering out prior dates
          return list.filter((p: Patient) => p && p.arrivalDate === todayStr);
        }
      }
    } catch {
      return [];
    }
    return [];
  });
  const [doctors, setDoctors] = useState<Doctor[]>(() => {
    try {
      const env = getDetectedEnvironment();
      const cached = localStorage.getItem(`derm_doctors_store_${env}`) || localStorage.getItem('derm_doctors_store');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) return parsed.filter((d: Doctor) => d && typeof d === 'object' && !!d.id);
      }
    } catch {
      return [];
    }
    return [];
  });
  const [staff, setStaff] = useState<ActiveStaff[]>(() => {
    try {
      const env = getDetectedEnvironment();
      const cached = localStorage.getItem(`derm_staff_store_${env}`) || localStorage.getItem('derm_staff_store');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) return parsed.filter((s: ActiveStaff) => s && typeof s === 'object' && !!s.id);
      }
    } catch {
      return [];
    }
    return [];
  });
  const [timesheets, setTimesheets] = useState<Timesheet[]>(() => {
    try {
      const deletedIds = getDeletedTimesheetIds();
      const env = getDetectedEnvironment();
      const cached = localStorage.getItem(`derm_timesheets_store_${env}`) || localStorage.getItem('derm_timesheets_store');
      if (cached) {
        const list = JSON.parse(cached);
        if (Array.isArray(list)) {
          return list.filter((ts: Timesheet) => ts && ts.id && !deletedIds.has(ts.id));
        }
      }
    } catch (e) {
      console.warn("Could not read local timesheets store", e);
    }
    return [];
  });
  const [systemConfig, setSystemConfig] = useState<SystemConfig>(() => {
    const fallbackConfig: SystemConfig = {
      currentDagdeel: 'ochtend',
      activeStaffId: '',
      teamsWebhookUrl: ''
    };
    try {
      const env = getDetectedEnvironment();
      const cached = localStorage.getItem(`derm_config_store_${env}`) || localStorage.getItem('derm_config_store');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ...fallbackConfig, ...parsed };
        }
      }
    } catch {
      return fallbackConfig;
    }
    return fallbackConfig;
  });
  const [notifications, setNotifications] = useState<TeamsNotification[]>(() => {
    try {
      const todayStr = getBelgianDateString();
      const env = getDetectedEnvironment();
      const cached = localStorage.getItem(`derm_notifications_store_${env}`) || localStorage.getItem('derm_notifications_store');
      if (cached) {
        const list = JSON.parse(cached);
        if (Array.isArray(list)) {
          // Automatically start each day with clean Teams logs by excluding previous days
          return list.filter((n: TeamsNotification) => n && getNotificationBelgianDate(n) === todayStr);
        }
      }
      return [];
    } catch {
      return [];
    }
  });

  // Keep refs for security enforcement inside popstate/hashchange without restarting listeners
  const kioskLockedRef = useRef<boolean>(!!systemConfig.kioskLocked);
  const viewModeRef = useRef(viewMode);
  useEffect(() => {
    kioskLockedRef.current = !!systemConfig.kioskLocked;
  }, [systemConfig.kioskLocked]);
  useEffect(() => {
    viewModeRef.current = viewMode;
  }, [viewMode]);

  // Listen for back/forward navigation and hash change (with strict PIN lock enforcement!)
  useEffect(() => {
    const handlePopOrHashChange = () => {
      const params = new URLSearchParams(window.location.search);
      const hash = (window.location.hash || '').toLowerCase();
      const pathname = (window.location.pathname || '').toLowerCase();
      const view = (params.get('view') || params.get('app') || '').toLowerCase();

      let targetView: 'split' | 'kiosk' | 'admin' | 'tiktijden' | null = null;
      if (
        view === 'tiktijden' ||
        view === 'clockin' ||
        view === 'timesheet' ||
        view === 'timesheets' ||
        hash.includes('tiktijden') ||
        hash.includes('clockin') ||
        pathname.endsWith('/tiktijden')
      ) {
        targetView = 'tiktijden';
      } else if (view === 'kiosk' || view === 'admin' || view === 'split') {
        targetView = view;
      }

      if (!targetView) return;

      // Prevent browser Back/Forward button from bypassing Kiosk PIN lock
      if (kioskLockedRef.current && (viewModeRef.current === 'kiosk' || targetView === 'admin' || targetView === 'split')) {
        try {
          const url = new URL(window.location.href);
          url.searchParams.set('view', viewModeRef.current);
          window.history.replaceState({}, '', url.toString());
        } catch {}
        return;
      }

      setViewMode(targetView);
    };

    window.addEventListener('popstate', handlePopOrHashChange);
    window.addEventListener('hashchange', handlePopOrHashChange);
    return () => {
      window.removeEventListener('popstate', handlePopOrHashChange);
      window.removeEventListener('hashchange', handlePopOrHashChange);
    };
  }, []);

  // Initialize DB once on mount
  useEffect(() => {
    initializeDatabaseIfEmpty();
  }, []);

  // Daily Midnight Automatic Cleanup (00:00 Europe/Brussels):
  // Permanently deletes ALL previous-day patients from the live overview AND ALL previous-day Teams logs.
  // Self-healing across multiple clinic PCs: if old items still remain in Firestore, they are always purged
  // even if another PC stamped lastDailyCleanupDate earlier; once clean, 0 extra reads/writes happen all day.
  const patientsRef = useRef<Patient[]>(patients);
  const notificationsRef = useRef<TeamsNotification[]>(notifications);
  const systemConfigRef = useRef<SystemConfig>(systemConfig);
  const configLoadedRef = useRef<boolean>(false);
  const isPurgingDailyDataRef = useRef<boolean>(false);
  const lastObservedDateRef = useRef<string>(getBelgianDateString());

  useEffect(() => {
    patientsRef.current = patients;
  }, [patients]);
  useEffect(() => {
    notificationsRef.current = notifications;
  }, [notifications]);
  useEffect(() => {
    systemConfigRef.current = systemConfig;
  }, [systemConfig]);
  useEffect(() => {
    configLoadedRef.current = false;
  }, [currentEnv]);

  const removeLocalPatientsByIds = useCallback((deletedIds: string[]) => {
    if (deletedIds.length === 0) return;
    const idSet = new Set(deletedIds);
    setPatients(prev => {
      const next = prev.filter(p => !idSet.has(p.id));
      try {
        localStorage.setItem(`derm_patients_store_${currentEnv}`, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, [currentEnv]);

  const removeLocalNotificationsByIds = useCallback((deletedIds: string[]) => {
    if (deletedIds.length === 0) return;
    const idSet = new Set(deletedIds);
    setNotifications(prev => {
      const next = prev.filter(n => !idSet.has(n.id));
      try {
        localStorage.setItem(`derm_notifications_store_${currentEnv}`, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, [currentEnv]);

  const checkAndPurgeDailyData = useCallback(async (forceFullSweep: boolean = false) => {
    if (systemConfigRef.current?.gdprAutoAnonymize === false) return;
    if (isPurgingDailyDataRef.current) return;

    const todayStr = getBelgianDateString();
    lastObservedDateRef.current = todayStr;

    const oldPatients = patientsRef.current.filter(p => !p.arrivalDate || p.arrivalDate < todayStr);
    const oldNotifications = notificationsRef.current.filter(n => {
      const notifDate = getNotificationBelgianDate(n);
      return !notifDate || notifDate < todayStr;
    });

    const needsDailySweep =
      forceFullSweep ||
      (configLoadedRef.current && systemConfigRef.current?.lastDailyCleanupDate !== todayStr);

    if (oldPatients.length === 0 && oldNotifications.length === 0 && !needsDailySweep) {
      return;
    }

    isPurgingDailyDataRef.current = true;
    try {
      // 1. Instantly clean local state & localStorage so the live overview and Teams logs are empty right away
      if (oldPatients.length > 0) {
        removeLocalPatientsByIds(oldPatients.map(p => p.id));
      }
      if (oldNotifications.length > 0) {
        removeLocalNotificationsByIds(oldNotifications.map(n => n.id));
      }

      // 2. Skip Firestore writes while offline (will automatically retry on 'online' / next check)
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }

      // 3. Authoritative Firestore sweep of BOTH patients and Teams notifications from prior days
      const result = await executeDailyMidnightCleanup({
        onLocalPatientsDelete: removeLocalPatientsByIds,
        onLocalNotificationsDelete: removeLocalNotificationsByIds
      });

      if (result.deletedPatients > 0 || result.deletedNotifications > 0) {
        console.log(
          `[Middernacht Opschoning] ${result.deletedPatients} patiënt(en) en ${result.deletedNotifications} Teams-log(s) van voorgaande dagen definitief verwijderd.`
        );
      }
    } catch (err) {
      console.warn("Dagelijkse middernacht-opschoning uitgesteld door netwerk-/databasefout:", err);
    } finally {
      isPurgingDailyDataRef.current = false;
    }
  }, [removeLocalPatientsByIds, removeLocalNotificationsByIds]);

  // Trigger cleanup whenever prior-day patients, prior-day Teams logs, or a new day's config state appear
  useEffect(() => {
    const todayStr = getBelgianDateString();
    const hasOldPatients = patients.some(p => !p.arrivalDate || p.arrivalDate < todayStr);
    const hasOldNotifications = notifications.some(n => {
      const notifDate = getNotificationBelgianDate(n);
      return !notifDate || notifDate < todayStr;
    });
    const needsFirstSweepOfDay =
      configLoadedRef.current && systemConfig.lastDailyCleanupDate !== todayStr;

    if (hasOldPatients || hasOldNotifications || needsFirstSweepOfDay) {
      // Small stagger (300ms-1500ms) avoids simultaneous burst if multiple PCs wake at once
      const delayMs = hasOldPatients || hasOldNotifications ? 400 : 800 + Math.floor(Math.random() * 1200);
      const t = setTimeout(() => {
        checkAndPurgeDailyData();
      }, delayMs);
      return () => clearTimeout(t);
    }
  }, [patients, notifications, systemConfig.lastDailyCleanupDate, systemConfig.gdprAutoAnonymize, checkAndPurgeDailyData]);

  // Exact Belgian-midnight (00:00 Europe/Brussels) timer + 60s date-rollover heartbeat + wake/online triggers
  useEffect(() => {
    let midnightTimeout: ReturnType<typeof setTimeout> | null = null;

    const scheduleNextMidnight = () => {
      const msUntilMidnight = getMsUntilNextBelgianMidnight();
      // Add 0-3.5s jitter across clinic PCs so only one PC performs the midnight batch first
      const jitterMs = Math.floor(Math.random() * 3500);
      midnightTimeout = setTimeout(() => {
        checkAndPurgeDailyData(true);
        scheduleNextMidnight();
      }, msUntilMidnight + jitterMs);
    };

    scheduleNextMidnight();

    // Lightweight 60s local clock check (0 Firestore reads unless midnight just passed or old items remain)
    const minuteInterval = setInterval(() => {
      const todayStr = getBelgianDateString();
      if (todayStr !== lastObservedDateRef.current) {
        checkAndPurgeDailyData(true);
      } else {
        checkAndPurgeDailyData(false);
      }
    }, 60 * 1000);

    // Trigger immediately when a sleeping PC/tablet wakes up or reconnects in the morning
    const handleWakeOrFocus = () => {
      if (document.visibilityState === 'hidden') return;
      const todayStr = getBelgianDateString();
      if (todayStr !== lastObservedDateRef.current) {
        checkAndPurgeDailyData(true);
      } else {
        checkAndPurgeDailyData(false);
      }
    };

    window.addEventListener('focus', handleWakeOrFocus);
    window.addEventListener('online', handleWakeOrFocus);
    document.addEventListener('visibilitychange', handleWakeOrFocus);

    return () => {
      if (midnightTimeout) clearTimeout(midnightTimeout);
      clearInterval(minuteInterval);
      window.removeEventListener('focus', handleWakeOrFocus);
      window.removeEventListener('online', handleWakeOrFocus);
      document.removeEventListener('visibilitychange', handleWakeOrFocus);
    };
  }, [checkAndPurgeDailyData]);

  // Automated Weekly Backup of Timesheets & Leave Planning to Google Sheets on Sunday (with catch-up if PC was off)
  useEffect(() => {
    const checkAndRunGoogleSheetsBackup = async () => {
      // If auto-backup is disabled, skip
      if (systemConfig.googleSheetsBackupEnabled === false) return;

      const token = getAccessToken();
      if (!token) return; // Requires active Google session

      const now = new Date();
      const currentDay = now.getDay(); // 0 is Sunday
      const currentHour = getBelgianHour(now); // 0-23 in Belgian time
      const targetHour = systemConfig.googleSheetsBackupHour ?? 22; // Default 22:00
      const todayStr = getBelgianDateString(now);

      // Compute date of most recent Sunday (today if Sunday, else preceding Sunday)
      const mostRecentSundayDate = new Date(now);
      mostRecentSundayDate.setDate(now.getDate() - currentDay);
      const mostRecentSundayStr = getBelgianDateString(mostRecentSundayDate);

      const lastRunSunday = systemConfig.lastGoogleSheetsBackupSunday || '';
      const lastRunAtDate = systemConfig.lastGoogleSheetsBackupAt ? systemConfig.lastGoogleSheetsBackupAt.slice(0, 10) : '';

      // Determine if we should run:
      // Condition A: Today IS Sunday, it's at or past targetHour, and hasn't run yet this Sunday
      const isSundayRunTime = currentDay === 0 && currentHour >= targetHour && lastRunSunday !== todayStr && lastRunAtDate !== todayStr;

      // Condition B: Today is NOT Sunday (e.g. Monday morning), but the most recent Sunday's backup was missed (e.g. clinic PC was off on Sunday)
      const isMissedSundayCatchUp = currentDay !== 0 && (!lastRunSunday || lastRunSunday < mostRecentSundayStr);

      if (isSundayRunTime || isMissedSundayCatchUp) {
        const triggerReason = isSundayRunTime
          ? `Wekelijkse zondagavondrun om ${targetHour}:00 gestart`
          : `Inhaalrun voor gemiste zondag (${mostRecentSundayStr}) gestart`;
        console.log(`[Google Sheets Auto-Backup] ${triggerReason}...`);

        try {
          // 1. Synchronize Timesheets (Tiktijden)
          const timesheetResult = await backupTimesheetsToGoogleSheets(
            token,
            timesheets,
            staff,
            systemConfig.googleSheetsSpreadsheetId
          );

          // 2. Synchronize Leave Planning (Verlofplanning)
          let leaveResult: { spreadsheetId: string; spreadsheetUrl: string; timestamp: string } | null = null;
          let leaveCount = 0;
          try {
            let leaveStaffList: StaffMember[] = [];
            let leaveRequestsList: LeaveRequest[] = [];
            // Prefer authoritative Firestore leave data first; only fall back to local backend JSON if Firestore returned empty
            try {
              const [leaveStaffSnap, leaveReqSnap] = await Promise.all([
                getDocs(col('leave_staff')),
                getDocs(col('leave_requests'))
              ]);
              leaveStaffSnap.forEach(d => leaveStaffList.push({ ...(d.data() as StaffMember), id: d.id }));
              leaveReqSnap.forEach(d => leaveRequestsList.push({ ...(d.data() as LeaveRequest), id: d.id }));
            } catch {}

            if (leaveStaffList.length === 0 && leaveRequestsList.length === 0) {
              try {
                if (await hasBackendApi()) {
                  const res = await fetch('/api/leave/data');
                  if (res.ok) {
                    const srv = await res.json();
                    if (srv) {
                      leaveStaffList = Array.isArray(srv.staff) ? srv.staff : [];
                      leaveRequestsList = Array.isArray(srv.requests) ? srv.requests : [];
                    }
                  }
                }
              } catch {}
            }
            leaveCount = leaveRequestsList.length;

            leaveResult = await backupLeaveToGoogleSheets(
              token,
              leaveStaffList,
              leaveRequestsList,
              systemConfig.leaveGoogleSheetsSpreadsheetId || systemConfig.googleSheetsSpreadsheetId
            );
          } catch (leaveErr) {
            console.warn('[Google Sheets Auto-Backup] Verlofplanning sync waarschuwing:', leaveErr);
          }

          const nowTimestamp = new Date().toISOString();
          handleUpdateConfig({
            googleSheetsSpreadsheetId: timesheetResult.spreadsheetId,
            googleSheetsSpreadsheetUrl: timesheetResult.spreadsheetUrl,
            leaveGoogleSheetsSpreadsheetId: leaveResult?.spreadsheetId || systemConfig.leaveGoogleSheetsSpreadsheetId,
            leaveGoogleSheetsSpreadsheetUrl: leaveResult?.spreadsheetUrl || systemConfig.leaveGoogleSheetsSpreadsheetUrl,
            lastGoogleSheetsBackupAt: nowTimestamp,
            lastGoogleSheetsBackupSunday: mostRecentSundayStr,
            lastGoogleSheetsBackupStatus: 'Success',
            lastGoogleSheetsBackupCount: timesheetResult.count,
            lastLeaveBackupAt: nowTimestamp,
            lastLeaveBackupCount: leaveCount,
            lastGoogleSheetsBackupMessage: `Wekelijkse zondagbackup voltooid: ${timesheetResult.count} tiktijden en ${leaveCount} verlofaanvragen gearchiveerd.`
          });
          console.log(`[Google Sheets Auto-Backup] Succesvol voltooid: ${timesheetResult.count} tiktijden & ${leaveCount} verloven.`);
        } catch (err: any) {
          console.error('[Google Sheets Auto-Backup] Fout tijdens wekelijkse synchronisatie:', err);
          handleUpdateConfig({
            lastGoogleSheetsBackupStatus: 'Failed',
            lastGoogleSheetsBackupMessage: err.message || 'Fout tijdens wekelijkse backup op zondag.'
          });
        }
      }
    };

    // Check shortly after boot and every 60 seconds
    const timeout = setTimeout(checkAndRunGoogleSheetsBackup, 5000);
    const interval = setInterval(checkAndRunGoogleSheetsBackup, 60 * 1000);
    return () => {
      clearTimeout(timeout);
      clearInterval(interval);
    };
  }, [
    systemConfig.googleSheetsBackupEnabled,
    systemConfig.googleSheetsBackupHour,
    systemConfig.googleSheetsSpreadsheetId,
    systemConfig.leaveGoogleSheetsSpreadsheetId,
    systemConfig.lastGoogleSheetsBackupAt,
    systemConfig.lastGoogleSheetsBackupSunday,
    timesheets,
    staff
  ]);

  // Fullscreen state & handler
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  const handleToggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        if (document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
        }
      } else {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        }
      }
    } catch (err) {
      console.warn("Fullscreen toggle failed (e.g. within iframe):", err);
    }
  };

  // PIN-Lock & RBAC security modal state
  const [isPinModalOpen, setIsPinModalOpen] = useState(false);
  const [pinModalContext, setPinModalContext] = useState<{
    title: string;
    subtitle: string;
    onSuccess: () => void;
  } | null>(null);

  const handleOpenPinModal = (options: { title: string; subtitle: string; onSuccess: () => void }) => {
    setPinModalContext(options);
    setIsPinModalOpen(true);
  };

  const handleRequestViewChange = (targetView: 'split' | 'kiosk' | 'admin' | 'tiktijden') => {
    // If kiosk is currently locked, leaving kiosk or opening admin requires PIN verification
    if (systemConfig.kioskLocked && (viewMode === 'kiosk' || targetView === 'admin')) {
      handleOpenPinModal({
        title: 'Beveiligde Toegang (Admin)',
        subtitle: 'Voer de 4-cijferige balie-pincode in om van weergave te wisselen of het beheerportaal te openen.',
        onSuccess: () => {
          setViewMode(targetView);
          try {
            const url = new URL(window.location.href);
            url.searchParams.set('view', targetView);
            window.history.pushState({}, '', url.toString());
          } catch {}
        }
      });
      return;
    }
    setViewMode(targetView);
    try {
      const url = new URL(window.location.href);
      if (targetView === 'kiosk') {
        url.searchParams.delete('view');
      } else {
        url.searchParams.set('view', targetView);
      }
      window.history.pushState({}, '', url.toString());
    } catch {}
  };

  const handleKioskStaffUnlock = () => {
    handleOpenPinModal({
      title: 'Kiosk Ontgrendelen / Instellingen',
      subtitle: 'Voer de 4-cijferige pincode in om de kiosk-vergrendeling in of uit te schakelen.',
      onSuccess: () => {
        const newLockState = !systemConfig.kioskLocked;
        handleUpdateConfig({ kioskLocked: newLockState });
      }
    });
  };

  const handleLockAdmin = () => {
    handleUpdateConfig({ kioskLocked: true });
    setViewMode('kiosk');
  };

  const handleOpenAdminWithPin = () => {
    handleOpenPinModal({
      title: 'Beheerder Toegang (Backend)',
      subtitle: 'Voer de 4-cijferige balie-pincode in om naar de admin modus te gaan.',
      onSuccess: () => {
        setViewMode('admin');
      }
    });
  };



  // Sync Patients
  useEffect(() => {
    const unsubscribe = onSnapshot(col('patients'), (snapshot) => {
      const patientList: Patient[] = [];
      snapshot.forEach((docSnap) => {
        patientList.push({ ...(docSnap.data() as Patient), id: docSnap.id });
      });
      // Sort patients descending based on arrivalTime or id so newer show up first
      patientList.sort((a, b) => b.id.localeCompare(a.id));
      setPatients(patientList);
      try {
        localStorage.setItem(`derm_patients_store_${currentEnv}`, JSON.stringify(patientList));
      } catch (e) {
        // ignore
      }
    }, (error) => {
      if (isQuotaExceededError(error)) {
        setQuotaExceeded(true);
      }
      handleFirestoreError(error, OperationType.GET, 'patients');
    });

    return () => {
      unsubscribe();
    };
  }, [currentEnv]);

  // Full timesheet history on-demand state (conserves Firestore daily read quota by defaulting real-time stream to 400 shifts)
  const [hasFullTimesheetHistory, setHasFullTimesheetHistory] = useState(false);
  const [isLoadingFullTimesheetHistory, setIsLoadingFullTimesheetHistory] = useState(false);
  const hasFullTimesheetHistoryRef = useRef(false);
  useEffect(() => {
    hasFullTimesheetHistoryRef.current = hasFullTimesheetHistory;
  }, [hasFullTimesheetHistory]);
  useEffect(() => {
    hasFullTimesheetHistoryRef.current = false;
    setHasFullTimesheetHistory(false);
  }, [currentEnv]);

  // Sync Timesheets (capped at 400 most recent shifts in real time to protect read quota over time)
  const lastBatchSyncSigRef = useRef<string>('');
  useEffect(() => {
    const timesheetsQuery = query(col('timesheets'), orderBy('clockIn', 'desc'), limit(400));
    const unsubscribe = onSnapshot(timesheetsQuery, (snapshot) => {
      const newlyDeletedIds: string[] = [];
      const firestoreTs: Timesheet[] = [];

      snapshot.forEach((docSnap) => {
        const data = docSnap.data() as Timesheet & { deleted?: boolean };
        const id = docSnap.id || data.id;

        if (data?.deleted === true) {
          recordDeletedTimesheetId(id);
          newlyDeletedIds.push(id);
          return;
        }

        const deletedIds = getDeletedTimesheetIds();
        if (deletedIds.has(id)) {
          return;
        }

        if (data && data.clockIn) {
          firestoreTs.push({ ...data, id });
        }
      });

      const deletedIds = getDeletedTimesheetIds();
      newlyDeletedIds.forEach(id => deletedIds.add(id));

      // Sort newest clock-ins first
      firestoreTs.sort((a, b) => (b.clockIn || '').localeCompare(a.clockIn || ''));

      setTimesheets(prev => {
        let nextList: Timesheet[];
        if (hasFullTimesheetHistoryRef.current) {
          const map = new Map<string, Timesheet>();
          const oldestSnapClockIn = firestoreTs.length >= 400
            ? (firestoreTs[firestoreTs.length - 1]?.clockIn || '')
            : '';
          prev.forEach(ts => {
            if (!ts || !ts.id || deletedIds.has(ts.id) || ts.deleted) return;
            if (oldestSnapClockIn && (ts.clockIn || '') < oldestSnapClockIn) {
              map.set(ts.id, ts);
            }
          });
          firestoreTs.forEach(ts => {
            map.set(ts.id, ts);
          });
          nextList = Array.from(map.values());
          nextList.sort((a, b) => (b.clockIn || '').localeCompare(a.clockIn || ''));
        } else {
          nextList = firestoreTs;
        }

        try {
          localStorage.setItem(`derm_timesheets_store_${currentEnv}`, JSON.stringify(nextList));
        } catch (e) {
          // ignore error
        }
        return nextList;
      });

      // Sync batch with server store only if Express backend exists and list actually changed
      if (firestoreTs.length > 0) {
        const sig = firestoreTs.slice(0, 50).map(t => `${t.id}:${t.clockIn}:${t.clockOut || ''}`).join('|') + `#${firestoreTs.length}`;
        if (sig !== lastBatchSyncSigRef.current) {
          lastBatchSyncSigRef.current = sig;
          syncServerTimesheetsBatch(firestoreTs).catch(() => {});
        }
      }
    }, (error) => {
      if (isQuotaExceededError(error)) {
        setQuotaExceeded(true);
      }
      handleFirestoreError(error, OperationType.GET, 'timesheets');
    });
    return () => unsubscribe();
  }, [currentEnv]);

  // On-demand fetch of complete historical timesheet archive (older than the 400-shift live window)
  const handleLoadFullTimesheetHistory = useCallback(async (): Promise<number> => {
    setIsLoadingFullTimesheetHistory(true);
    try {
      const fullQuery = query(col('timesheets'), orderBy('clockIn', 'desc'));
      const snapshot = await getDocs(fullQuery);
      const deletedIds = getDeletedTimesheetIds();
      const allTs: Timesheet[] = [];

      snapshot.forEach(docSnap => {
        const data = docSnap.data() as Timesheet & { deleted?: boolean };
        const id = docSnap.id || data.id;
        if (data?.deleted === true) {
          recordDeletedTimesheetId(id);
          deletedIds.add(id);
          return;
        }
        if (deletedIds.has(id)) return;
        if (data && data.clockIn) {
          allTs.push({ ...data, id });
        }
      });

      allTs.sort((a, b) => (b.clockIn || '').localeCompare(a.clockIn || ''));
      hasFullTimesheetHistoryRef.current = true;
      setHasFullTimesheetHistory(true);
      setTimesheets(allTs);
      try {
        localStorage.setItem(`derm_timesheets_store_${currentEnv}`, JSON.stringify(allTs));
      } catch {}
      return allTs.length;
    } catch (err) {
      console.error('Fout bij laden van volledig tiktijden-historiek:', err);
      if (isQuotaExceededError(err)) {
        setQuotaExceeded(true);
      }
      throw err;
    } finally {
      setIsLoadingFullTimesheetHistory(false);
    }
  }, [currentEnv]);

  // Robust cross-device & mobile synchronization via server REST store (/api/timesheets, active only when Express backend is present)
  const syncServerTimesheetsNow = useCallback(async () => {
    try {
      const { timesheets: serverItems, deletedIds: serverDeletedIds } = await fetchServerTimesheetsSyncData();
      if (serverDeletedIds.length > 0) {
        serverDeletedIds.forEach(id => {
          if (id) recordDeletedTimesheetId(id);
        });
      }

      const deletedIds = getDeletedTimesheetIds();
      const serverList: Timesheet[] = serverItems.filter(
        (ts: any) => ts && ts.id && !ts.deleted && !deletedIds.has(ts.id) && ts.clockIn
      );

      if (serverList.length === 0 && serverDeletedIds.length === 0) return;

      setTimesheets(prev => {
        const map = new Map<string, Timesheet>();
        let changed = false;
        prev.forEach(ts => {
          if (ts && ts.id && !deletedIds.has(ts.id) && !ts.deleted) {
            map.set(ts.id, ts);
          } else if (ts && ts.id) {
            changed = true;
          }
        });
        serverList.forEach(srv => {
          const existing = map.get(srv.id);
          if (!existing) {
            map.set(srv.id, srv);
            changed = true;
          } else {
            const srvClockOut = srv.clockOut || null;
            const extClockOut = existing.clockOut || null;
            const srvUpdated = (srv as any).updated_at || '';
            const extUpdated = (existing as any).updated_at || '';

            if (
              (srvClockOut && !extClockOut) ||
              (srvUpdated && extUpdated && srvUpdated > extUpdated) ||
              srv.clockIn !== existing.clockIn ||
              srv.date !== existing.date ||
              (srvClockOut !== extClockOut && !!srvClockOut)
            ) {
              map.set(srv.id, {
                ...existing,
                ...srv,
                clockOut: srvClockOut ?? extClockOut
              });
              changed = true;
            }
          }
        });
        if (!changed && map.size === prev.length) {
          return prev;
        }
        const merged = Array.from(map.values());
        merged.sort((a, b) => (b.clockIn || '').localeCompare(a.clockIn || ''));
        try {
          localStorage.setItem(`derm_timesheets_store_${currentEnv}`, JSON.stringify(merged));
        } catch {}
        return merged;
      });
    } catch {
      // server might be unavailable
    }
  }, [currentEnv]);

  useEffect(() => {
    let isMounted = true;
    let interval: ReturnType<typeof setInterval> | null = null;

    const handleFocus = () => {
      if (document.visibilityState === 'visible') {
        syncServerTimesheetsNow();
      }
    };

    hasBackendApi().then(available => {
      if (!isMounted || !available) return;
      syncServerTimesheetsNow();
      interval = setInterval(syncServerTimesheetsNow, 5000);
      window.addEventListener('focus', handleFocus);
      document.addEventListener('visibilitychange', handleFocus);
    });

    return () => {
      isMounted = false;
      if (interval) clearInterval(interval);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleFocus);
    };
  }, [syncServerTimesheetsNow]);

  // Track whether doctors and staff snapshots have been confirmed by Firestore server
  const [doctorsServerLoaded, setDoctorsServerLoaded] = useState(false);
  const [staffServerLoaded, setStaffServerLoaded] = useState(false);

  // Sync Doctors
  useEffect(() => {
    setDoctorsServerLoaded(false);
    const unsubscribe = onSnapshot(col('doctors'), (snapshot) => {
      const doctorsList: Doctor[] = [];
      snapshot.forEach((doc) => {
        const d = doc.data() as Doctor;
        // Strictly ignore and exclude dummy doctors and placeholder "De verpleegkundige"
        if (
          d.id !== 'nurse-verpleegkundige' &&
          d.name?.toLowerCase().trim() !== 'de verpleegkundige' &&
          d.name?.toLowerCase().trim() !== 'verpleegkundige' &&
          !isDummyPersonnel(d.id, d.name)
        ) {
          doctorsList.push(d);
        }
      });
      // Keep doctors in order or sort by id
      doctorsList.sort((a, b) => a.id.localeCompare(b.id));
      setDoctors(doctorsList);
      if (!snapshot.metadata.fromCache) {
        setDoctorsServerLoaded(true);
      }
      try {
        localStorage.setItem(`derm_doctors_store_${currentEnv}`, JSON.stringify(doctorsList));
      } catch (e) {
        // ignore
      }
    }, (error) => {
      if (isQuotaExceededError(error)) {
        setQuotaExceeded(true);
      }
      handleFirestoreError(error, OperationType.GET, 'doctors');
    });
    return () => unsubscribe();
  }, [currentEnv]);

  // Sync Staff
  useEffect(() => {
    setStaffServerLoaded(false);
    const unsubscribe = onSnapshot(col('staff'), (snapshot) => {
      const staffList: ActiveStaff[] = [];
      snapshot.forEach((doc) => {
        const s = doc.data() as ActiveStaff;
        if (
          s.id !== 'nurse-verpleegkundige' &&
          s.name?.toLowerCase().trim() !== 'de verpleegkundige' &&
          s.name?.toLowerCase().trim() !== 'verpleegkundige' &&
          !isDummyPersonnel(s.id, s.name)
        ) {
          staffList.push(s);
        }
      });
      staffList.sort((a, b) => a.id.localeCompare(b.id));
      setStaff(staffList);
      if (!snapshot.metadata.fromCache) {
        setStaffServerLoaded(true);
      }
      try {
        localStorage.setItem(`derm_staff_store_${currentEnv}`, JSON.stringify(staffList));
      } catch (e) {
        // ignore
      }
    }, (error) => {
      if (isQuotaExceededError(error)) {
        setQuotaExceeded(true);
      }
      handleFirestoreError(error, OperationType.GET, 'staff');
    });
    return () => unsubscribe();
  }, [currentEnv]);

  // Automatic Staff Synchronization between Configuratie & Reset and Verlofplanning
  // Only runs AFTER both doctors and staff are confirmed by Firestore server (never from stale localStorage on update reload)
  const initialSyncTriggeredEnvRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      initialSyncTriggeredEnvRef.current === currentEnv ||
      !doctorsServerLoaded ||
      !staffServerLoaded ||
      staff.length === 0 ||
      doctors.length === 0
    ) {
      return;
    }
    initialSyncTriggeredEnvRef.current = currentEnv;

    try {
      const syncKey = `hcg_last_staff_sync_${currentEnv}`;
      const lastSyncMs = Number(localStorage.getItem(syncKey) || '0');
      if (Date.now() - lastSyncMs < 24 * 60 * 60 * 1000) {
        return;
      }
      localStorage.setItem(syncKey, Date.now().toString());
    } catch {}

    syncStaffBetweenConfigAndLeave(staff, doctors).catch(err => {
      console.warn("Background initial sync staff warning:", err);
    });
  }, [staff, doctors, doctorsServerLoaded, staffServerLoaded, currentEnv]);

  // Sync Config
  useEffect(() => {
    const unsubscribe = onSnapshot(docRef('config', 'system'), (snapshot) => {
      configLoadedRef.current = true;
      if (snapshot.exists()) {
        const conf = snapshot.data() as SystemConfig;
        setSystemConfig(conf);
        try {
          localStorage.setItem(`derm_config_store_${currentEnv}`, JSON.stringify(conf));
        } catch (e) {
          // ignore
        }
      }
    }, (error) => {
      if (isQuotaExceededError(error)) {
        setQuotaExceeded(true);
      }
      handleFirestoreError(error, OperationType.GET, 'config/system');
    });
    return () => unsubscribe();
  }, [currentEnv]);

  // Sync Notifications (capped at 100 per day; cleared automatically every night at 00:00)
  useEffect(() => {
    const unsubscribe = onSnapshot(query(col('notifications'), limit(100)), (snapshot) => {
      const notificationsList: TeamsNotification[] = [];
      snapshot.forEach((docSnap) => {
        notificationsList.push({ ...(docSnap.data() as TeamsNotification), id: docSnap.id });
      });
      notificationsList.sort((a, b) => {
        const aKey = a.createdAt || a.id;
        const bKey = b.createdAt || b.id;
        return bKey.localeCompare(aKey);
      });
      setNotifications(notificationsList);
      try {
        localStorage.setItem(`derm_notifications_store_${currentEnv}`, JSON.stringify(notificationsList));
      } catch (e) {
        // ignore
      }
    }, (error) => {
      if (isQuotaExceededError(error)) {
        setQuotaExceeded(true);
      }
      handleFirestoreError(error, OperationType.GET, 'notifications');
    });
    return () => unsubscribe();
  }, [currentEnv]);

  // Handle register from Kiosk
  const handlePatientRegister = async (newPatientData: Omit<Patient, 'id' | 'arrivalTime' | 'arrivalDate' | 'waitingRoom' | 'status'>) => {
    const now = new Date();
    const timeStr = formatBelgianTimeHMS(now);
    const dateStr = getBelgianDateString(now);

    const doctor = doctors.find(d => d.id === newPatientData.doctorId);
    const isNurse = (doctor?.id === 'nurse-verpleegkundige') || (newPatientData.doctorName?.toLowerCase().includes('verpleegkundige'));
    const resolvedRoom = isNurse ? 'Gelijkvloers' : (doctor ? doctor.waitingRoom : 'Gelijkvloers');

    const fullPatient: Patient = {
      ...newPatientData,
      id: `pat-${Date.now()}`,
      arrivalTime: timeStr,
      arrivalDate: dateStr,
      waitingRoom: resolvedRoom,
      status: 'Waiting'
    };

    // 1. Immediately update local state and localStorage so the patient appears instantly without delay
    setPatients(prev => {
      const updated = [fullPatient, ...prev.filter(p => p.id !== fullPatient.id)];
      try {
        localStorage.setItem(`derm_patients_store_${currentEnv}`, JSON.stringify(updated));
      } catch (e) {
        // ignore
      }
      return updated;
    });

    // 2. Persist to Firestore
    try {
      await setDoc(docRef('patients', fullPatient.id), sanitizeForFirestore(fullPatient));
    } catch (err) {
      console.error("Error adding patient to firestore:", err);
      if (isQuotaExceededError(err)) {
        setQuotaExceeded(true);
      }
    }
  };

  // Dispatch MS Teams Notification & Save
  const handleTeamsNotify = async (messageText: string, target?: string, payload?: any): Promise<boolean> => {
    const now = new Date();
    const timeStr = formatBelgianTimeHMS(now);
    const dateStr = getBelgianDateString(now);

    const newLogItem: TeamsNotification = {
      id: `notif-${Date.now()}`,
      timestamp: timeStr,
      date: dateStr,
      createdAt: now.toISOString(),
      targetDoctor: target,
      sender: payload?.sender || 'Kiosk Balie',
      category: payload?.category || (payload?.type === 'Chatbericht' ? 'chat' : 'aanmelding'),
      payload,
      messagePreview: messageText,
      status: 'Simulated'
    };

    // Optimistically update notifications in state
    setNotifications(prev => {
      const updated = [newLogItem, ...prev.filter(n => n.id !== newLogItem.id)];
      try {
        localStorage.setItem(`derm_notifications_store_${currentEnv}`, JSON.stringify(updated));
      } catch (e) {
        // ignore
      }
      return updated;
    });

    let targetWebhookUrl = systemConfig.teamsWebhookUrl;

    if (target) {
      const docMatch = doctors.find(d => d.name === target);
      if (docMatch && docMatch.teamsWebhookUrl && docMatch.teamsWebhookUrl.startsWith('http')) {
        targetWebhookUrl = docMatch.teamsWebhookUrl;
      }
    }

    let isSuccess = false;

    if (targetWebhookUrl && targetWebhookUrl.startsWith('http')) {
      try {
        if (await hasBackendApi()) {
          const response = await fetch('/api/teams-notify', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              webhookUrl: targetWebhookUrl,
              messageText,
              title: payload?.title || (payload?.type === 'Chatbericht' ? "Huidcentrum Gent - Balie Teams Chat" : "Huidcentrum Gent - Kiosk Aanmelding"),
              payload
            })
          });

          if (response.ok) {
            newLogItem.status = 'Success';
            isSuccess = true;
          } else {
            newLogItem.status = 'Failed';
            console.error("Teams proxy dispatch returned error status");
          }
        } else {
          // Static hosting (GitHub Pages): dispatch directly to Power Automate / Teams webhook
          const directPayload = {
            messageText,
            title: payload?.title || (payload?.type === 'Chatbericht' ? "Huidcentrum Gent - Balie Teams Chat" : "Huidcentrum Gent - Kiosk Aanmelding"),
            naam: payload?.Naam || payload?.naam || "Onbekend",
            dokter: payload?.Dokter || payload?.dokter || "Geen specifieke arts",
            type: payload?.Type || payload?.type || "Aanmelding",
            tijdstip: payload?.Tijdstip || payload?.tijdstip || "-",
            geboortedatum: payload?.Geboortedatum || payload?.birthDate || "-",
            nationalRegistryNum: payload?.["Rijksregisternummer"] || payload?.nationalRegistryNum || "-",
            reason: payload?.["Inlichting / Levering"] || payload?.reason || "-",
            rawPayload: payload || {},
            "@type": "MessageCard",
            "@context": "http://schema.org/extensions",
            text: messageText
          };
          try {
            const directRes = await fetch(targetWebhookUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(directPayload)
            });
            newLogItem.status = directRes.ok ? 'Success' : 'Failed';
            isSuccess = directRes.ok;
          } catch {
            // Browser CORS blocks reading response headers/status on Power Automate; fire opaque POST
            await fetch(targetWebhookUrl, {
              method: 'POST',
              mode: 'no-cors',
              headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
              body: JSON.stringify(directPayload)
            });
            newLogItem.status = 'Success';
            isSuccess = true;
          }
        }
      } catch (err) {
        newLogItem.status = 'Failed';
        console.error("Teams webhook dispatch failed due to networking. Logged as failed.", err);
      }
    } else {
      // If no webhook URL configured, it is logged as Simulated in the logbook
      isSuccess = true;
    }

    try {
      await setDoc(docRef('notifications', newLogItem.id), sanitizeForFirestore(newLogItem));
    } catch (err) {
      console.error("Error adding notification to firestore:", err);
      if (isQuotaExceededError(err)) {
        setQuotaExceeded(true);
      }
    }

    return isSuccess;
  };

  // Consistent system configuration updates (sync with Firestore and local State)
  const handleUpdateConfig = async (conf: Partial<SystemConfig>) => {
    try {
      setSystemConfig(prev => {
        const next = { ...prev, ...conf };
        try {
          localStorage.setItem(`derm_config_store_${currentEnv}`, JSON.stringify(next));
        } catch {}
        return next;
      });
      await setDoc(docRef('config', 'system'), sanitizeForFirestore(conf), { merge: true });
    } catch (err) {
      console.error("Error updating system config in firestore:", err);
      if (isQuotaExceededError(err)) {
        setQuotaExceeded(true);
      }
    }
  };

  // Patient manual status transition from table
  const handleUpdatePatientStatus = async (patientId: string, newStatus: Patient['status']) => {
    setPatients(prev => {
      const updated = prev.map(p => p.id === patientId ? { ...p, status: newStatus } : p);
      try {
        localStorage.setItem(`derm_patients_store_${currentEnv}`, JSON.stringify(updated));
      } catch (e) {
        // ignore
      }
      return updated;
    });

    try {
      await updateDoc(docRef('patients', patientId), { status: newStatus });
    } catch (err) {
      console.error("Error updating patient status in firestore:", err);
      if (isQuotaExceededError(err)) {
        setQuotaExceeded(true);
      }
    }
  };

  // Half-day dagdeel transition reset
  const handleResetDagdeel = async (options: {
    clearPatients: boolean;
    reassignRooms: Record<string, 'Gelijkvloers' | 'Bovenverdieping'>;
    supportStaffId: string;
    nextPeriod: 'ochtend' | 'middag';
  }) => {
    try {
      if (options.clearPatients) {
        const activePatients = patients.filter(p => p.status !== 'Archived');
        await commitBatchedOps(activePatients, (batch, p) => {
          batch.update(docRef('patients', p.id), { status: 'Archived' });
        });
      }

      const docsToUpdate = doctors.filter(dr => !!options.reassignRooms[dr.id]);
      await commitBatchedOps(docsToUpdate, (batch, dr) => {
        batch.update(docRef('doctors', dr.id), { waitingRoom: options.reassignRooms[dr.id] });
      });

      await setDoc(docRef('config', 'system'), {
        currentDagdeel: options.nextPeriod,
        activeStaffId: options.supportStaffId
      }, { merge: true });
    } catch (err) {
      console.error("Error resetting dagdeel in firestore:", err);
    }
  };

  const handleClearNotifications = async () => {
    try {
      setNotifications([]);
      try {
        localStorage.setItem(`derm_notifications_store_${currentEnv}`, JSON.stringify([]));
      } catch {}
      // Fetch all documents in active environment so logs beyond the listener cap are also removed
      const snap = await getDocs(col('notifications'));
      if (!snap.empty) {
        await commitBatchedDeletes(snap.docs.map(d => d.ref));
      }
    } catch (err) {
      console.error("Error clearing notifications in firestore:", err);
    }
  };

  const handleUpdateDoctors = async (updatedDoctors: Doctor[]) => {
    try {
      const deleted = doctors.filter(dr => !updatedDoctors.some(u => u.id === dr.id));
      for (const dr of deleted) {
        await deleteDoc(docRef('doctors', dr.id)).catch(() => {});
        await deleteDoc(docRef('leave_staff', dr.id)).catch(() => {});
        await deleteDoc(docRef('leave_staff', `staff-${dr.id}`)).catch(() => {});
      }
      await commitBatchedOps(updatedDoctors, (batch, dr) => {
        batch.set(docRef('doctors', dr.id), sanitizeForFirestore(dr));
      });

      // Automatically sync with Verlofplanning
      syncStaffBetweenConfigAndLeave(staff, updatedDoctors).catch(err => {
        console.warn("Auto sync doctors after update warning:", err);
      });
    } catch (err) {
      console.error("Error updating doctors in firestore:", err);
    }
  };

  const handleUpdateStaff = async (updatedStaff: ActiveStaff[]) => {
    try {
      const deleted = staff.filter(st => !updatedStaff.some(u => u.id === st.id));
      for (const st of deleted) {
        await deleteDoc(docRef('staff', st.id)).catch(() => {});
        await deleteDoc(docRef('leave_staff', st.id)).catch(() => {});
      }
      await commitBatchedOps(updatedStaff, (batch, st) => {
        batch.set(docRef('staff', st.id), sanitizeForFirestore(st));
      });

      // Automatically sync with Verlofplanning
      syncStaffBetweenConfigAndLeave(updatedStaff, doctors).catch(err => {
        console.warn("Auto sync staff after update warning:", err);
      });
    } catch (err) {
      console.error("Error updating staff in firestore:", err);
    }
  };

  const handleUpdateTimesheet = async (timesheet: Timesheet) => {
    // 0. If this timesheet was previously marked deleted, unmark it and clear deleted flags
    unmarkDeletedTimesheetId(timesheet.id);
    const cleanTs: Timesheet = { ...timesheet, deleted: false };
    delete cleanTs.deletedAt;

    // 1. Instantly update local state and localStorage
    setTimesheets(prev => {
      const next = prev.filter(t => t.id !== cleanTs.id);
      next.push(cleanTs);
      next.sort((a, b) => (b.clockIn || '').localeCompare(a.clockIn || ''));
      try {
        localStorage.setItem(`derm_timesheets_store_${currentEnv}`, JSON.stringify(next));
      } catch (e) {
        // ignore error
      }
      return next;
    });

    // 2. Direct server REST store persistence (instant cross-client sync when backend exists)
    postServerTimesheet(cleanTs).catch(() => {});

    // 3. Persist strictly to the active environment's Firestore timesheets collection (never cross-env)
    try {
      const sanitized = sanitizeForFirestore(cleanTs);
      await setDoc(docRef('timesheets', cleanTs.id), sanitized);
    } catch (err) {
      console.error("Error updating timesheet in firestore:", err);
    }
  };

  const handleDeleteTimesheet = async (id: string) => {
    // 1. Record in tombstones so no background tab or snapshot can ever resurrect it
    recordDeletedTimesheetId(id);

    // 2. Instantly update local state and localStorage
    setTimesheets(prev => {
      const next = prev.filter(t => t.id !== id);
      try {
        localStorage.setItem(`derm_timesheets_store_${currentEnv}`, JSON.stringify(next));
      } catch (e) {
        // ignore error
      }
      return next;
    });

    // 3. Delete from server store immediately (records server tombstone if backend exists)
    deleteServerTimesheet(id).catch(() => {});

    // 4. Soft-delete strictly in the active environment's timesheets collection so other PCs receive the deletion via onSnapshot
    try {
      const deletedAt = new Date().toISOString();
      const tombstonePayload = { id, deleted: true, deletedAt };
      await setDoc(docRef('timesheets', id), tombstonePayload, { merge: true });
    } catch (err) {
      console.error("Error soft-deleting timesheet in firestore:", err);
    }
  };

  const handleRestoreTimesheets = async (restoredList: Timesheet[]): Promise<void> => {
    const normalizedList: Timesheet[] = restoredList.map(ts => {
      const clean: Timesheet = { ...ts, deleted: false };
      delete clean.deletedAt;
      return clean;
    });

    // 1. Clear tombstones for restored IDs
    normalizedList.forEach(ts => unmarkDeletedTimesheetId(ts.id));

    // 2. Update state & localStorage
    setTimesheets(normalizedList);
    try {
      localStorage.setItem(`derm_timesheets_store_${currentEnv}`, JSON.stringify(normalizedList));
    } catch (e) {
      // ignore
    }

    // 3. Sync restored batch to server store (if backend exists)
    syncServerTimesheetsBatch(normalizedList).catch(() => {});

    // 4. Overwrite strictly in the active environment's timesheets collection in safe chunks <= 400
    try {
      const snap = await getDocs(col('timesheets'));
      const deleteRefs: DocumentReference[] = snap.docs.map(d => d.ref);
      await commitBatchedDeletes(deleteRefs);

      const writeItems: Timesheet[] = normalizedList.map(ts => sanitizeForFirestore(ts));
      await commitBatchedOps(writeItems, (batch, item) => {
        batch.set(docRef('timesheets', item.id), item);
      });
    } catch (err) {
      console.error("Error restoring timesheets to Firestore:", err);
      throw err;
    }
  };

  const handleResetEntireData = async () => {
    try {
      const refsToDelete: DocumentReference[] = [
        ...patients.map(p => docRef('patients', p.id)),
        ...doctors.map(d => docRef('doctors', d.id)),
        ...staff.map(s => docRef('staff', s.id)),
        ...notifications.map(n => docRef('notifications', n.id))
      ];
      await commitBatchedDeletes(refsToDelete);

      await setDoc(docRef('config', 'system'), {
        currentDagdeel: 'ochtend',
        activeStaffId: 'staff-karina',
        teamsWebhookUrl: ''
      });

      await initializeDatabaseIfEmpty();
    } catch (err) {
      console.error("Error resetting database:", err);
    }
  };

  const checkIsLate = (enteredTime: string): boolean => {
    if (!enteredTime) return false;
    const [entHours, entMins] = enteredTime.split(':').map(Number);
    if (isNaN(entHours) || isNaN(entMins)) return false;

    // Compare Belgian hour and minute of today only (consistent across all devices/timezones)
    const currentMinutesSinceMidnight = getBelgianMinutesSinceMidnight();
    const enteredMinutesSinceMidnight = entHours * 60 + entMins;

    // A patient is only humanly/clinically late if they arrive MORE THAN 5 minutes after their appointment time.
    // This 5-minute grace period prevents false webhook triggers for patients checking in "on-time" or within a normal window.
    const gracePeriodMinutes = 5;
    return currentMinutesSinceMidnight > (enteredMinutesSinceMidnight + gracePeriodMinutes);
  };

  // Simulated rapid checkin assistant for easy demoing
  const handleAddRandomSimulatedPatient = () => {
    if (doctors.length === 0) return;
    const firstNames = ['Matthias', 'Charlotte', 'Lina', 'Daan', 'Fatima', 'Yusuf', 'Jean-Pierre'];
    const lastNames = ['Claes', 'Vermeersch', 'Dewilde', 'El Amrani', 'Dumoulin', 'Kose', 'Stynen'];
    const randomFirst = firstNames[Math.floor(Math.random() * firstNames.length)];
    const randomLast = lastNames[Math.floor(Math.random() * lastNames.length)];
    const randomDr = doctors[Math.floor(Math.random() * doctors.length)];
    const now = new Date();
    const offset = Math.random() > 0.5 ? 15 : -15; 
    now.setMinutes(now.getMinutes() + offset);
    const mockApptHour = formatBelgianTimeHM(now);
    const mockReg = `${Math.floor(Math.random() * 25 + 75)}.06.14-${Math.floor(Math.random() * 800 + 100)}.${Math.floor(Math.random() * 80 + 10)}`;

    const isNew = Math.random() > 0.4;
    handlePatientRegister({
      firstName: randomFirst,
      lastName: randomLast,
      birthDate: '15/06/1988',
      isNewPatient: isNew,
      appointmentTime: mockApptHour,
      doctorId: randomDr.id,
      doctorName: randomDr.name,
      hasAppointment: true,
      flowType: 'appointment'
    });

    const isLate = checkIsLate(mockApptHour);
    if (isLate) {
      const teamsMessage = `⚠️ **Patiënt is te laat (Simulatie)**: ${randomFirst} ${randomLast} is zojuist aangemeld voor de afspraak van **${mockApptHour}** bij **${randomDr.name}** (Status: <strong style="color:#d50000; font-size:15px; font-weight:bold;">⚠️ TE LAAT</strong>).`;
      handleTeamsNotify(teamsMessage, randomDr.name, {
        Naam: `${randomFirst} ${randomLast}`,
        Dokter: randomDr.name,
        Type: "Te late patiënt (Simulatie)",
        Tijdstip: mockApptHour,
        Geboortedatum: '15/06/1988',
        "Rijksregisternummer": mockReg,
        "Status": "⚠️ TE LAAT (ROOD/VET/OPVALLEND)",
        "Wachtzaal": randomDr.waitingRoom === 'Gelijkvloers' ? 'Gelijkvloers (G)' : 'Bovenverdieping (B)',
        simulated: true
      });
    }
  };

  return (
    <div className="min-h-screen font-sans flex flex-col selection:bg-[#0071E3] selection:text-white relative bg-[#f7f9fc] text-slate-800" id="applet-root">
      
      {/* FIRESTORE QUOTA EXCEEDED RESILIENT NOTIFICATION BANNER */}
      {quotaExceeded && (
        <div className="bg-amber-600 text-white px-4 py-3 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs shadow-md z-50">
          <div className="flex items-center gap-2">
            <span className="text-base shrink-0">⚠️</span>
            <div>
              <p className="font-bold">Firestore Dagelijks Quota Bereikt (Free Tier limiet)</p>
              <p className="text-amber-100">
                Het gratis dagquotum van Firebase Firestore is voor vandaag bereikt. De app toont momenteel de lokaal gecachete gegevens. Het quotum wordt vannacht automatisch gereset.
              </p>
            </div>
          </div>
          <a
            href="https://console.firebase.google.com/project/gen-lang-client-0338487005/firestore/databases/ai-studio-hcgkioskwerkendg-9d3a8632-5d90-4817-8122-31e8f0a62f97/data?openUpgradeDialog=true"
            target="_blank"
            rel="noopener noreferrer"
            className="px-3.5 py-1.5 rounded-lg bg-white text-amber-900 font-bold hover:bg-amber-50 transition shrink-0 whitespace-nowrap shadow-sm text-center"
          >
            Upgrade Quota in Firebase Console →
          </a>
        </div>
      )}

      {/* CORE WORKSPACE CONTENT PANEL - FULL SCREEN EDGE-TO-EDGE */}
      <main className="relative z-10 flex-1 w-full flex flex-col justify-stretch p-0 m-0 max-w-none h-full min-h-screen">
        
        {/* VIEW 1: DUAL-VIEW SPLIT LIVE SYNC SIMULATION (EDGE-TO-EDGE) */}
        {viewMode === 'split' && (
          <div className="flex-1 w-full h-full min-h-screen flex flex-col p-0 m-0 bg-slate-100">
            <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-0 items-stretch w-full">
              {/* LEFT 5 COLUMNS: THE TABLET KIOSK (CLEAN BORDERLESS VIEW) */}
              <div className="lg:col-span-5 flex flex-col bg-white border-r border-slate-200 overflow-hidden">
                <KioskApp 
                  doctors={doctors}
                  onPatientRegister={handlePatientRegister}
                  onTeamsNotify={handleTeamsNotify}
                  isKioskLocked={systemConfig.kioskLocked ?? false}
                  onRequestStaffUnlock={handleKioskStaffUnlock}
                  onToggleFullscreen={handleToggleFullscreen}
                  isFullscreen={isFullscreen}
                  onOpenAdmin={() => handleRequestViewChange('admin')}
                  onOpenAdminWithPin={handleOpenAdminWithPin}
                  onOpenSplit={() => handleRequestViewChange('split')}
                />
              </div>

              {/* RIGHT 7 COLUMNS: SECRETARIAAT ADMIN (CLEAN BORDERLESS VIEW) */}
              <div className="lg:col-span-7 flex flex-col bg-white overflow-hidden">
                <AdminDashboard 
                  patients={patients}
                  doctors={doctors}
                  activeStaffList={staff}
                  timesheets={timesheets}
                  systemConfig={systemConfig}
                  notifications={notifications}
                  onUpdateConfig={handleUpdateConfig}
                  onUpdateDoctors={handleUpdateDoctors}
                  onUpdateStaff={handleUpdateStaff}
                  onUpdatePatientStatus={handleUpdatePatientStatus}
                  onResetDagdeel={handleResetDagdeel}
                  onClearNotificationLog={handleClearNotifications}
                  onAddSimulatedPatient={handleAddRandomSimulatedPatient}
                  onUpdateTimesheet={handleUpdateTimesheet}
                  onDeleteTimesheet={handleDeleteTimesheet}
                  onLockAdmin={handleLockAdmin}
                  onRunGdprAnonymize={() =>
                    executeDailyMidnightCleanup({
                      onLocalPatientsDelete: removeLocalPatientsByIds,
                      onLocalNotificationsDelete: removeLocalNotificationsByIds
                    })
                  }
                  onTeamsNotify={handleTeamsNotify}
                  onSwitchView={(v) => handleRequestViewChange(v)}
                  onRestoreTimesheets={handleRestoreTimesheets}
                  hasFullTimesheetHistory={hasFullTimesheetHistory}
                  isLoadingFullTimesheetHistory={isLoadingFullTimesheetHistory}
                  onLoadFullTimesheetHistory={handleLoadFullTimesheetHistory}
                />
              </div>
            </div>
          </div>
        )}

        {/* VIEW 2: FULLSCREEN TABLET TERMINAL (EDGE-TO-EDGE) */}
        {viewMode === 'kiosk' && (
          <div className="w-full flex-1 flex flex-col items-stretch h-full min-h-screen">
            <KioskApp 
              doctors={doctors}
              onPatientRegister={handlePatientRegister}
              onTeamsNotify={handleTeamsNotify}
              isKioskLocked={systemConfig.kioskLocked ?? false}
              onRequestStaffUnlock={handleKioskStaffUnlock}
              onToggleFullscreen={handleToggleFullscreen}
              isFullscreen={isFullscreen}
              onOpenAdmin={() => handleRequestViewChange('admin')}
              onOpenAdminWithPin={handleOpenAdminWithPin}
              onOpenSplit={() => handleRequestViewChange('split')}
            />
          </div>
        )}

        {/* VIEW 3: FULLSCREEN WEB RECEPTION SYSTEM (EDGE-TO-EDGE) */}
        {viewMode === 'admin' && (
          <div className="w-full flex-1 flex flex-col items-stretch h-full min-h-screen">
            <AdminDashboard 
              patients={patients}
              doctors={doctors}
              activeStaffList={staff}
              timesheets={timesheets}
              systemConfig={systemConfig}
              notifications={notifications}
              onUpdateConfig={handleUpdateConfig}
              onUpdateDoctors={handleUpdateDoctors}
              onUpdateStaff={handleUpdateStaff}
              onUpdatePatientStatus={handleUpdatePatientStatus}
              onResetDagdeel={handleResetDagdeel}
              onClearNotificationLog={handleClearNotifications}
              onAddSimulatedPatient={handleAddRandomSimulatedPatient}
              onUpdateTimesheet={handleUpdateTimesheet}
              onDeleteTimesheet={handleDeleteTimesheet}
              onLockAdmin={handleLockAdmin}
              onRunGdprAnonymize={() =>
                executeDailyMidnightCleanup({
                  onLocalPatientsDelete: removeLocalPatientsByIds,
                  onLocalNotificationsDelete: removeLocalNotificationsByIds
                })
              }
              onTeamsNotify={handleTeamsNotify}
              onSwitchView={(v) => handleRequestViewChange(v)}
              onRestoreTimesheets={handleRestoreTimesheets}
              hasFullTimesheetHistory={hasFullTimesheetHistory}
              isLoadingFullTimesheetHistory={isLoadingFullTimesheetHistory}
              onLoadFullTimesheetHistory={handleLoadFullTimesheetHistory}
              onSyncStaff={async () => {
                await syncStaffBetweenConfigAndLeave(staff, doctors);
              }}
            />
          </div>
        )}

        {/* VIEW 4: DEDICATED SMARTPHONE TIKTIJDEN APP (EDGE-TO-EDGE) */}
        {viewMode === 'tiktijden' && (
          <div className="w-full flex-1 flex flex-col items-stretch h-full min-h-screen">
            <MobileTimesheetApp 
              activeStaffList={staff}
              timesheets={timesheets}
              systemConfig={systemConfig}
              onUpdateTimesheet={handleUpdateTimesheet}
              onDeleteTimesheet={handleDeleteTimesheet}
              onSyncNow={syncServerTimesheetsNow}
              onOpenAdmin={() => handleRequestViewChange('admin')}
              onOpenAdminWithPin={handleOpenAdminWithPin}
              onSwitchView={(v) => handleRequestViewChange(v)}
            />
          </div>
        )}

      </main>

      {/* AUTO UPDATE NOTIFICATION BANNER */}
      <UpdateNotificationBanner />

      {/* PIN LOCK SECURITY MODAL */}
      <PinLockModal
        isOpen={isPinModalOpen}
        expectedPin={systemConfig.adminPin || '1234'}
        title={pinModalContext?.title || 'Balie Beveiliging'}
        subtitle={pinModalContext?.subtitle || 'Voer de 4-cijferige pincode in om toegang te krijgen.'}
        onSuccess={() => {
          setIsPinModalOpen(false);
          if (pinModalContext?.onSuccess) {
            pinModalContext.onSuccess();
          }
        }}
        onCancel={() => {
          setIsPinModalOpen(false);
          setPinModalContext(null);
        }}
      />
    </div>
  );
}
