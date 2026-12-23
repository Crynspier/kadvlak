import { useEffect, useState } from 'react';

/**
 * Keeps the mobile screen awake while active (e.g. station departure board mode or onboard GPS tracking).
 * Fails silently on unsupported browsers, automatically reacquires on tab visibility restore,
 * and always releases cleanly on unmount or toggle off.
 */
export function useWakeLock(enabled: boolean): boolean {
  const [active, setActive] = useState(false);

  useEffect(() => {
    if (!enabled || typeof navigator === 'undefined') {
      setActive(false);
      return;
    }

    const wakeLockApi = navigator.wakeLock;
    if (!wakeLockApi || typeof wakeLockApi.request !== 'function') {
      setActive(false);
      return;
    }

    let cancelled = false;
    let sentinel: WakeLockSentinel | null = null;

    const handleRelease = () => {
      if (!cancelled) setActive(false);
    };

    const requestLock = async () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      try {
        const next = await wakeLockApi.request('screen');
        if (cancelled) {
          void next.release().catch(() => {});
          return;
        }
        sentinel = next;
        sentinel.addEventListener('release', handleRelease);
        setActive(true);
      } catch {
        if (!cancelled) setActive(false);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && (!sentinel || sentinel.released)) {
        void requestLock();
      }
    };

    void requestLock();
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (sentinel) {
        sentinel.removeEventListener('release', handleRelease);
        void sentinel.release().catch(() => {});
        sentinel = null;
      }
      setActive(false);
    };
  }, [enabled]);

  return active;
}
