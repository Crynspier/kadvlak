import type { LiveTrainTelemetry } from '../transit/types';

export interface LiveState {
  live: Record<string, LiveTrainTelemetry>;
  updatedAt: string | null;
}

const KEEP_LAST_GOOD_MS = 10 * 60_000;
const PASSENGER_GPS_KEEP_MS = 180_000;

/**
 * An empty payload almost always means the upstream feed failed, not that every train vanished.
 * Keep the last good snapshot AND its original timestamp (so the UI honestly ages) for 10 minutes.
 * Also never rewind a freshly accepted local passengerGps fix behind a slightly older edge-cached /api/live.
 */
export function mergeLiveState(
  prev: LiveState,
  next: { live?: Record<string, LiveTrainTelemetry>; updatedAt?: string | null },
  nowMs = Date.now(),
): LiveState {
  if (!next.live) return prev;
  if (Object.keys(next.live).length > 0) {
    let merged: Record<string, LiveTrainTelemetry> | null = null;
    for (const [tn, prevEntry] of Object.entries(prev.live)) {
      const prevGps = prevEntry?.passengerGps;
      if (!prevGps) continue;
      const prevGpsMs = Date.parse(prevGps.updatedAt);
      if (Number.isNaN(prevGpsMs) || nowMs - prevGpsMs > PASSENGER_GPS_KEEP_MS) continue;
      const nextEntry = next.live[tn];
      const nextGpsMs = nextEntry?.passengerGps ? Date.parse(nextEntry.passengerGps.updatedAt) : 0;
      if (!nextEntry || Number.isNaN(nextGpsMs) || prevGpsMs > nextGpsMs) {
        if (!merged) merged = { ...next.live };
        merged[tn] = nextEntry
          ? {
              ...nextEntry,
              lat: prevGps.lat,
              lon: prevGps.lon,
              provenance: 'live_gps',
              isGpsLive: true,
              passengerGps: prevGps,
            }
          : prevEntry;
      }
    }
    return { live: merged ?? next.live, updatedAt: next.updatedAt ?? prev.updatedAt };
  }
  const prevAgeMs = prev.updatedAt ? nowMs - new Date(prev.updatedAt).getTime() : Infinity;
  return prevAgeMs < KEEP_LAST_GOOD_MS ? prev : { live: {}, updatedAt: prev.updatedAt };
}
