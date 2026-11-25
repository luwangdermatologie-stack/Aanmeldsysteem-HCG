/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { getDocs, setDoc, type DocumentReference } from 'firebase/firestore';
import { col, docRef, commitBatchedDeletes, handleFirestoreError, OperationType } from '../firebase';
import { Patient, TeamsNotification } from '../types';
import { getBelgianDateString } from './belgianTime';

/**
 * Anonymizes an individual patient's personal identifiers according to GDPR (AVG) guidelines.
 * Retained for backward compatibility.
 */
export function anonymizePatientData(patient: Patient): Partial<Patient> {
  const initial = patient.lastName && patient.lastName !== '-'
    ? `${patient.lastName.charAt(0).toUpperCase()}***`
    : '***';

  return {
    firstName: 'Patiënt',
    lastName: initial,
    nationalRegistryNum: '**-**-**',
    birthDate: '',
    idCardNum: '',
    phone: '',
    isAnonymized: true,
    anonymizedAt: new Date().toISOString()
  };
}

/**
 * Resolves the Belgian date (YYYY-MM-DD) of a Teams notification, supporting both
 * new documents (with `date`/`createdAt`) and legacy documents (timestamp embedded in `id`).
 * Returns null if no valid date can be inferred (treated as old and eligible for cleanup).
 */
export function getNotificationBelgianDate(
  notif: Partial<TeamsNotification> & { id?: string; createdAt?: string; date?: string }
): string | null {
  if (notif.date && /^\d{4}-\d{2}-\d{2}$/.test(notif.date)) {
    return notif.date;
  }
  if (notif.createdAt) {
    const parsed = new Date(notif.createdAt);
    if (!isNaN(parsed.getTime())) {
      return getBelgianDateString(parsed);
    }
  }
  if (notif.id) {
    const match = notif.id.match(/(\d{13})/);
    if (match) {
      const ms = Number(match[1]);
      if (!isNaN(ms) && ms > 1577836800000) {
        return getBelgianDateString(new Date(ms));
      }
    }
  }
  return null;
}

export interface DailyCleanupResult {
  processed: number;
  anonymized: number;
  deleted: number;
  deletedPatients: number;
  deletedNotifications: number;
}

/**
 * Executes the daily midnight cleanup strictly in the active environment:
 * 1. Permanently deletes all patients from previous Belgian calendar days (< todayStr).
 * 2. Permanently deletes all Teams log entries (notifications) from previous Belgian calendar days (< todayStr).
 * 3. Stamps config/system.lastDailyCleanupDate ONLY AFTER deletions succeed so partial failures self-heal.
 */
export async function executeDailyMidnightCleanup(options?: {
  onLocalPatientsDelete?: (deletedIds: string[]) => void;
  onLocalNotificationsDelete?: (deletedIds: string[]) => void;
}): Promise<DailyCleanupResult> {
  try {
    const todayStr = getBelgianDateString();

    // Fetch authoritative collections in active environment so nothing beyond listener caps is missed
    const [patientsSnap, notificationsSnap] = await Promise.all([
      getDocs(col('patients')),
      getDocs(col('notifications'))
    ]);

    const patientDeleteRefs: DocumentReference[] = [];
    const deletedPatientIds: string[] = [];

    patientsSnap.forEach(docSnap => {
      const data = docSnap.data() as Partial<Patient>;
      const arrivalDate = data?.arrivalDate;
      if (!arrivalDate || arrivalDate < todayStr) {
        patientDeleteRefs.push(docSnap.ref);
        deletedPatientIds.push(docSnap.id);
      }
    });

    const notificationDeleteRefs: DocumentReference[] = [];
    const deletedNotificationIds: string[] = [];

    notificationsSnap.forEach(docSnap => {
      const data = docSnap.data() as Partial<TeamsNotification>;
      const notifDate = getNotificationBelgianDate({ ...data, id: docSnap.id });
      if (!notifDate || notifDate < todayStr) {
        notificationDeleteRefs.push(docSnap.ref);
        deletedNotificationIds.push(docSnap.id);
      }
    });

    const allDeleteRefs = [...patientDeleteRefs, ...notificationDeleteRefs];
    if (allDeleteRefs.length > 0) {
      await commitBatchedDeletes(allDeleteRefs);
    }

    // Stamp centralized cleanup date AFTER deletions succeed
    try {
      await setDoc(
        docRef('config', 'system'),
        {
          lastGdprRun: new Date().toISOString(),
          lastDailyCleanupDate: todayStr
        },
        { merge: true }
      );
    } catch {}

    // Notify caller to update local React state & localStorage immediately
    if (options?.onLocalPatientsDelete && deletedPatientIds.length > 0) {
      options.onLocalPatientsDelete(deletedPatientIds);
    }
    if (options?.onLocalNotificationsDelete && deletedNotificationIds.length > 0) {
      options.onLocalNotificationsDelete(deletedNotificationIds);
    }

    return {
      processed: patientsSnap.size + notificationsSnap.size,
      anonymized: deletedPatientIds.length,
      deleted: deletedPatientIds.length,
      deletedPatients: deletedPatientIds.length,
      deletedNotifications: deletedNotificationIds.length
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, 'patients/notifications');
    throw error;
  }
}

/**
 * Backward-compatibility wrapper that cleans both old patients and old Teams logs.
 */
export async function executeDailyPatientCleanup(
  _patientsList?: Patient[],
  onLocalDelete?: (deletedIds: string[]) => void,
  onLocalNotificationsDelete?: (deletedIds: string[]) => void
): Promise<DailyCleanupResult> {
  return executeDailyMidnightCleanup({
    onLocalPatientsDelete: onLocalDelete,
    onLocalNotificationsDelete
  });
}

/**
 * Backward-compatibility wrapper for existing callers.
 */
export async function executeGdprAnonymization(
  _retentionHours: number = 24,
  patientsList?: Patient[],
  onLocalDelete?: (deletedIds: string[]) => void
): Promise<DailyCleanupResult> {
  return executeDailyPatientCleanup(patientsList, onLocalDelete);
}
