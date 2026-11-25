/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

let cachedBackendAvailable: boolean | null = null;
let lastProbeAt = 0;
let inflightProbe: Promise<boolean> | null = null;

const FAILURE_RECHECK_MS = 60_000;

/**
 * Checks whether the Express `/api/*` backend is reachable on the current origin.
 * Static hosts like GitHub Pages (`*.github.io`) never have a Node `/api` server,
 * so returning `false` immediately prevents thousands of pointless 404 console errors.
 */
export async function hasBackendApi(forceRefresh = false): Promise<boolean> {
  if (typeof window === 'undefined') return false;

  const hostname = window.location.hostname.toLowerCase();
  if (hostname.endsWith('.github.io')) {
    cachedBackendAvailable = false;
    return false;
  }

  const now = Date.now();
  if (!forceRefresh && cachedBackendAvailable === true) {
    return true;
  }
  if (!forceRefresh && cachedBackendAvailable === false && now - lastProbeAt < FAILURE_RECHECK_MS) {
    return false;
  }

  if (inflightProbe) {
    return inflightProbe;
  }

  inflightProbe = (async () => {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch('/api/health', {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal
      });
      clearTimeout(timeout);

      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        const isOk = data?.status === 'ok';
        cachedBackendAvailable = isOk;
        lastProbeAt = Date.now();
        return isOk;
      }
    } catch {
      // Backend unavailable or offline
    }

    cachedBackendAvailable = false;
    lastProbeAt = Date.now();
    return false;
  })().finally(() => {
    inflightProbe = null;
  });

  return inflightProbe;
}

export function isKnownStaticHost(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.hostname.toLowerCase().endsWith('.github.io');
}
