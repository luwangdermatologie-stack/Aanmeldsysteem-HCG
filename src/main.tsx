import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import ErrorBoundary from './ErrorBoundary.tsx';
import './index.css';
import { registerSW } from 'virtual:pwa-register';

if (typeof window !== 'undefined') {
  // Clean up temporary cache-busting query param after automatic recovery reload
  try {
    const currentUrl = new URL(window.location.href);
    if (currentUrl.searchParams.has('_hcg_r')) {
      currentUrl.searchParams.delete('_hcg_r');
      window.history.replaceState({}, '', currentUrl.toString());
    }
  } catch {}

  // Remove legacy separate HTML cache from older versions so stale index.html can never cause a 404 white screen
  try {
    if ('caches' in window) {
      caches.delete('html-pages-cache').catch(() => {});
    }
  } catch {}

  // Automatically recover once if Vite fails to load a dynamic chunk after a fresh deploy
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    try {
      const lastTs = Number(sessionStorage.getItem('hcg_preload_recover_ts') || '0');
      if (Date.now() - lastTs > 60_000) {
        sessionStorage.setItem('hcg_preload_recover_ts', String(Date.now()));
        window.location.reload();
      }
    } catch {
      window.location.reload();
    }
  });

  // Register Service Worker with safe update notification & periodic check for permanently open PCs
  if ('serviceWorker' in navigator) {
    try {
      const updateSW = registerSW({
        immediate: true,
        onNeedRefresh() {
          console.log('[PWA] Nieuwe versie gedetecteerd, wacht op veilig moment of bevestiging om te herladen.');
          (window as any).__hcgApplySwUpdate = () => updateSW(true);
          window.dispatchEvent(new CustomEvent('hcg_sw_update_available'));
        },
        onRegisteredSW(_swUrl, registration) {
          if (registration) {
            // Controleer periodiek (elke 5 minuten) of er een nieuwe build op GitHub staat
            setInterval(() => {
              registration.update().catch(() => {});
            }, 5 * 60 * 1000);
          }
        },
        onRegisterError(error) {
          console.warn('[PWA] Service worker registratie overgeslagen:', error);
        }
      });
    } catch (err) {
      console.warn('[PWA] Service worker initialisatie fout:', err);
    }
  }
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
  if (typeof window !== 'undefined') {
    (window as any).__hcgAppBooted = true;
  }
}
