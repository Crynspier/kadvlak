import type { LiveTrainTelemetry } from '../transit/types';

export interface LiveState {
  live: Record<string, LiveTrainTelemetry>;
  updatedAt: string | null;
}

const KEEP_LAST_GOOD_MS = 10 * 60_000;

/**
 * An empty payload almost always means the upstream feed failed, not that every train vanished.
 * Keep the last good snapshot AND its original timestamp (so the UI honestly ages) for 10 minutes.
 */
export function mergeLiveState(
  prev: LiveState,
  next: { live?: Record<string, LiveTrainTelemetry>; updatedAt?: string | null },
  nowMs = Date.now(),
): LiveState {
  if (!next.live) return prev;
  if (Object.keys(next.live).length > 0) {
    return { live: next.live, updatedAt: next.updatedAt ?? prev.updatedAt };
  }
  const prevAgeMs = prev.updatedAt ? nowMs - new Date(prev.updatedAt).getTime() : Infinity;
  return prevAgeMs < KEEP_LAST_GOOD_MS ? prev : { live: {}, updatedAt: prev.updatedAt };
}
