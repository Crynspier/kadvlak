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
 * Triggers a single safe page reload when a newly deployed Cloudflare Pages build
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
  // Purge any legacy poisoned map-code runtime cache before reloading into the fresh deploy
  const cleanup =
    typeof caches !== 'undefined'
      ? Promise.all([
          caches.delete('kadvlak-map-code').catch(() => false),
          caches.delete('kadvlak-map-code-v2').catch(() => false),
        ])
      : Promise.resolve();
  cleanup.finally(() => {
    window.location.reload();
  });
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
        // Keep Suspense fallback visible while browser reloads fresh index.html
        return new Promise<{ default: T }>(() => {});
      }
      throw err;
    }
  });
}
