const HAPTICS_KEY = 'kadvlak-haptics-v1';

export function getHapticsEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return localStorage.getItem(HAPTICS_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setHapticsEnabledStorage(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(HAPTICS_KEY, enabled ? 'on' : 'off');
  } catch {
    // ignore
  }
}

/**
 * Subtle tactile haptic pulse for Android/supported mobile browsers on key micro-actions
 * (station swap, saving favorites, alarm confirmation). Respects user's Settings toggle
 * and is a safe no-op on unsupported browsers.
 */
export function triggerHaptic(durationMs = 8, force = false): void {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
  if (!force && !getHapticsEnabled()) return;
  try {
    navigator.vibrate(durationMs);
  } catch {
    // Ignore when blocked by browser autoplay/gesture policies
  }
}
