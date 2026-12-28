import { lazy, type ComponentType } from 'react';

const RELOAD_STAMP_KEY = 'kadvlak-chunk-reload-ts';
const RELOAD_COOLDOWN_MS = 15_000;

export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? '');
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Loading chunk \d+ failed|Unable to preload CSS|Expected a JavaScript|MIME type|module script|Unexpected token ['"]?</i.test(
    msg,
  );
}

/**
 * Unregisters any stale Service Worker and purges stale code/precache caches
 * (preserving localStorage and timetable JSON caches) before reloading so the browser
 * fetches the brand-new index.html instead of looping on an old precached shell.
 */
export function forceFreshChunkReload(): void {
  if (typeof window === 'undefined') return;
  const tasks: Promise<unknown>[] = [];

  if ('serviceWorker' in navigator) {
    tasks.push(
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister().catch(() => false))))
        .catch(() => {}),
    );
  }

  if (typeof caches !== 'undefined') {
    tasks.push(
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter(
                (k) =>
                  k.startsWith('workbox-precache') ||
                  k === 'kadvlak-map-code' ||
                  k === 'kadvlak-map-code-v2',
              )
              .map((k) => caches.delete(k).catch(() => false)),
          ),
        )
        .catch(() => {}),
    );
  }

  // Cap cleanup wait at 1.5s so reload is always responsive even on slow mobile storage
  Promise.race([Promise.all(tasks), new Promise((resolve) => setTimeout(resolve, 1500))]).finally(
    () => {
      window.location.reload();
    },
  );
}

/**
 * Triggers a single safe SW-clearing reload when a newly deployed Cloudflare Pages build
 * invalidates an older hashed lazy chunk. Cooldown-guarded in sessionStorage so an
 * offline device can never enter a reload loop.
 */
export function tryChunkRecoveryReload(): boolean {
  if (typeof window === 'undefined' || navigator.onLine === false) return false;
  try {
    const last = Number(sessionStorage.getItem(RELOAD_STAMP_KEY) || '0');
    const now = Date.now();
    if (now - last < RELOAD_COOLDOWN_MS) return false;
    sessionStorage.setItem(RELOAD_STAMP_KEY, String(now));
  } catch {
    return false;
  }
  forceFreshChunkReload();
  return true;
}

export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
) {
  return lazy(async () => {
    try {
      return await factory();
    } catch (err) {
      if (isChunkLoadError(err) && tryChunkRecoveryReload()) {
        // Keep Suspense fallback visible while browser clears stale SW & reloads fresh index.html
        return new Promise<{ default: T }>(() => {});
      }
      throw err;
    }
  });
}
