/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  getFirestore,
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  onSnapshot,
  updateDoc,
  deleteDoc,
  writeBatch,
  type DocumentReference
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import { Patient, Doctor, ActiveStaff, SystemConfig, TeamsNotification, Timesheet, StaffMember, LeaveRequest, GeneralComment, TodoItem } from './types';
import { getISOWeekDetails, isDummyPersonnel, isDummyLeaveRequest } from './services/leaveService';
import { getDetectedEnvironment, getEnvCollectionName, AppEnvironment } from './config/environment';

export { getDetectedEnvironment, getEnvCollectionName };
export type { AppEnvironment };

const app = initializeApp(firebaseConfig);
// Initialize Firestore using the configured database ID or the default database
export const db = (firebaseConfig as any).firestoreDatabaseId
  ? getFirestore(app, (firebaseConfig as any).firestoreDatabaseId)
  : getFirestore(app);
export const auth = getAuth(app);

/**
 * Safely commits Firestore deletes in chunks <= 400 to never exceed Firestore's 500-write batch limit.
 */
export async function commitBatchedDeletes(refs: DocumentReference[]): Promise<void> {
  if (refs.length === 0) return;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < refs.length; i += CHUNK_SIZE) {
    const chunk = refs.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach(ref => batch.delete(ref));
    await batch.commit();
  }
}

/**
 * Safely executes batched operations in chunks <= 400 to never exceed Firestore's 500-write batch limit.
 */
export async function commitBatchedOps<T>(
  items: T[],
  applyFn: (batch: ReturnType<typeof writeBatch>, item: T) => void
): Promise<void> {
  if (items.length === 0) return;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    const chunk = items.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach(item => applyFn(batch, item));
    await batch.commit();
  }
}

/**
 * Returns a Firestore CollectionReference configured for the active environment.
 * If in 'test' (Google AI Studio), resolves to 'test_<baseName>'.
 * If in 'production' (GitHub active environment), resolves to '<baseName>'.
 */
export function col(baseName: string) {
  return collection(db, getEnvCollectionName(baseName));
}

/**
 * Returns a Firestore DocumentReference configured for the active environment.
 */
export function docRef(baseName: string, pathOrId: string, ...rest: string[]) {
  return doc(db, getEnvCollectionName(baseName), pathOrId, ...rest);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
  }
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!error) return false;
  const msg = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string })?.code;
  return code === 'resource-exhausted' || msg.includes('Quota exceeded') || msg.includes('resource-exhausted');
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
    },
    operationType,
    path
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  return errInfo;
}

/**
 * Recursively removes undefined properties from an object so that it can be stored in Firestore.
 */
export function sanitizeForFirestore<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

const DEFAULT_CONFIG: SystemConfig = {
  currentDagdeel: 'ochtend',
  activeStaffId: '',
  teamsWebhookUrl: 'https://defaultab36ad8b4d47498f818c594589e501.81.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/53b4ca2341fe4abe94068889ff4958bb/triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=UsqlL0aM6UGioEOBRFq6AbKvhJDSboH1prg0SJU8jdg',
  adminPin: '1234',
  kioskLocked: false,
  gdprAutoAnonymize: true,
  gdprRetentionHours: 24,
  lastGdprRun: new Date().toISOString()
};

/**
 * Validates Firestore database tables without inserting dummy doctors or nurses.
 * Updates never overwrite or add mock personnel.
 */
export async function initializeDatabaseIfEmpty() {
  // Prevent running more than once per browser session to conserve Firestore quota
  try {
    const lastInit = localStorage.getItem('hcg_last_db_init');
    if (lastInit) {
      return;
    }
    localStorage.setItem('hcg_last_db_init', Date.now().toString());
  } catch (e) {
    // ignore local storage errors
  }

  try {
    // Check if system config exists; only write default config if entirely absent
    const configDoc = await getDoc(docRef('config', 'system'));
    if (!configDoc.exists()) {
      console.log('Populating system config with initial configuration...');
      await setDoc(docRef('config', 'system'), DEFAULT_CONFIG);
    }
  } catch (err) {
    console.warn('Note on database initialization check:', err);
  }
}

/**
 * Copies real doctors and staff from the production environment (GitHub) into the test environment,
 * providing a realistic test dataset without touching production records.
 */
export async function cloneProductionStaffToTest(): Promise<{ doctorsCount: number; staffCount: number }> {
  try {
    const [prodDoctorsSnap, prodStaffSnap, prodLeaveStaffSnap] = await Promise.all([
      getDocs(collection(db, 'doctors')),
      getDocs(collection(db, 'staff')),
      getDocs(collection(db, 'leave_staff'))
    ]);

    const ops: Array<{ ref: DocumentReference; data: any }> = [];
    let doctorsCount = 0;
    let staffCount = 0;

    prodDoctorsSnap.forEach(d => {
      ops.push({ ref: doc(db, 'test_doctors', d.id), data: d.data() });
      doctorsCount++;
    });

    prodStaffSnap.forEach(s => {
      ops.push({ ref: doc(db, 'test_staff', s.id), data: s.data() });
      staffCount++;
    });

    prodLeaveStaffSnap.forEach(ls => {
      ops.push({ ref: doc(db, 'test_leave_staff', ls.id), data: ls.data() });
    });

    await commitBatchedOps(ops, (batch, op) => batch.set(op.ref, op.data));
    return { doctorsCount, staffCount };
  } catch (err) {
    console.error('Failed to clone production staff to test:', err);
    throw err;
  }
}

/**
 * Resets all test collections to a clean state. Never touches production data.
 */
export async function resetTestDatabase(): Promise<void> {
  try {
    // Only reset transient test kiosk/check-in data, NEVER touch leave planning
    const testCols = ['test_patients', 'test_timesheets', 'test_notifications'];
    for (const c of testCols) {
      const snap = await getDocs(collection(db, c));
      if (!snap.empty) {
        const refs = snap.docs.map(d => d.ref);
        await commitBatchedDeletes(refs);
      }
    }
  } catch (err) {
    console.error('Failed to reset test database:', err);
    throw err;
  }
}
