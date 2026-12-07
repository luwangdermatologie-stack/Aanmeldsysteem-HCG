import { useEffect, useState, useCallback, useRef } from 'react';

export function useAutoUpdate() {
  const [hasUpdate, setHasUpdate] = useState(false);
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const lastInteractionRef = useRef<number>(Date.now());
  const baselineVersionRef = useRef<string | null>(null);
  const lastCheckAtRef = useRef<number>(0);
  const isReloadingRef = useRef<boolean>(false);

  const reloadApp = useCallback(async () => {
    if (isReloadingRef.current) return;
    isReloadingRef.current = true;

    const forceCleanReload = async () => {
      try {
        if ('serviceWorker' in navigator) {
          const registrations = await navigator.serviceWorker.getRegistrations();
          await Promise.all(registrations.map(reg => reg.unregister().catch(() => {})));
        }
        if ('caches' in window) {
          const cacheKeys = await caches.keys();
          await Promise.all(cacheKeys.map(k => caches.delete(k).catch(() => {})));
        }
      } catch (e) {
        console.warn('Cache clear error during reload:', e);
      }
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('_hcg_r', String(Date.now()));
        window.location.replace(url.toString());
      } catch {
        window.location.reload();
      }
    };

    try {
      // 1. If a waiting Service Worker is ready, let Workbox activate & reload atomically
      const applySw = (window as any).__hcgApplySwUpdate;
      if (typeof applySw === 'function') {
        const fallbackTimer = setTimeout(() => {
          forceCleanReload();
        }, 2500);
        try {
          await applySw();
        } catch {
          clearTimeout(fallbackTimer);
          await forceCleanReload();
        }
        return;
      }

      // 2. Otherwise check if an updated SW is available, and fall back to a clean unregister + cache-bust reload
      await forceCleanReload();
    } catch {
      window.location.reload();
    }
  }, []);

  useEffect(() => {
    let isMounted = true;
    const baseUrl = (import.meta as any).env?.BASE_URL || '/';
    const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

    const checkVersion = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastCheckAtRef.current < 45_000) return;
      lastCheckAtRef.current = now;

      try {
        const res = await fetch(`${normalizedBase}version.json?t=${now}`, { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (!isMounted || !data?.buildTime) return;

        if (!baselineVersionRef.current) {
          baselineVersionRef.current = data.buildTime;
          setCurrentVersion(data.buildTime);
        } else if (baselineVersionRef.current !== data.buildTime) {
          console.log('[AutoUpdate] Nieuwe build gedetecteerd:', data.buildTime);
          setHasUpdate(true);
        }
      } catch {
        // Offline or transient network error
      }
    };

    checkVersion(true);

    // Periodic check every 5 minutes for screens open 24/7
    const interval = setInterval(() => checkVersion(true), 5 * 60 * 1000);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        checkVersion(false);
      }
    };

    const handleSwUpdate = () => {
      if (isMounted) setHasUpdate(true);
    };

    const markInteraction = () => {
      lastInteractionRef.current = Date.now();
    };

    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('hcg_sw_update_available', handleSwUpdate);
    window.addEventListener('pointerdown', markInteraction, { passive: true });
    window.addEventListener('keydown', markInteraction, { passive: true });

    return () => {
      isMounted = false;
      clearInterval(interval);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('hcg_sw_update_available', handleSwUpdate);
      window.removeEventListener('pointerdown', markInteraction);
      window.removeEventListener('keydown', markInteraction);
    };
  }, []);

  // Safe unattended auto-reload: if an update is pending and the PC/tablet has had no interaction for 60s, reload automatically
  useEffect(() => {
    if (!hasUpdate) return;
    const idleCheck = setInterval(() => {
      const idleMs = Date.now() - lastInteractionRef.current;
      if (idleMs >= 60_000) {
        console.log('[AutoUpdate] Scherm inactief gedurende 60s — automatisch updaten naar nieuwste versie.');
        reloadApp();
      }
    }, 10_000);
    return () => clearInterval(idleCheck);
  }, [hasUpdate, reloadApp]);

  return {
    hasUpdate,
    currentVersion,
    reloadApp
  };
}
