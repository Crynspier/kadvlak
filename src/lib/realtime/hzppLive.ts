import { addDaysToDateStr, isTripActiveOnDate, parseDateStr } from '../transit/calendar';
import type { LiveTrainTelemetry, ScheduleBundle } from '../transit/types';

export const HZPP_LIVE_DELAYS_URL =
  'https://prodaja.hzpp.hr/hzpp-sales-middleware-web/train/delay/refresh';

export interface HzppTrainQueryItem {
  trainNumber: string;
  departureDateTime: string;
  arrivalDateTime: string;
}

export interface HzppLiveTrainRaw {
  TrainNumber?: number | string;
  Station?: string | null;
  StationCode?: number | null;
  Delay?: number | null;
  FinishedAt?: string | null;
  Status?: string | null;
}

export interface MatchedHzppStation {
  stopIdx: number;
  stopId: string;
  stopName: string;
  lat: number;
  lon: number;
  /** Index inside trip.s, or -1 if the train passed a station it does not stop at */
  tripPos: number;
}

/**
 * Guards against a known HŽPP origin/middleware quirk where a train already confirmed late
 * (e.g. +8 min at Zabok at 21:19 after scheduled 21:11 departure) suddenly flips to `Delay: 0`
 * at the EXACT SAME station without advancing to any downstream station.
 *
 * - Keeps the previously confirmed positive delay while HŽPP remains stuck on the same station
 *   reporting `0` after the delayed departure window.
 * - Immediately trusts any non-zero update OR any report from a new downstream station.
 */
export function stabilizeSameStationDelay(
  prevDelayMin: number | null | undefined,
  newDelayMin: number | null,
  schedDepMin: number,
  nowMin: number,
): number | null {
  if (newDelayMin === null) return null;
  if (
    typeof prevDelayMin === 'number' &&
    prevDelayMin >= 3 &&
    newDelayMin === 0 &&
    nowMin >= schedDepMin + prevDelayMin - 2
  ) {
    return prevDelayMin;
  }
  return newDelayMin;
}

function formatLocalDateTime(dateStr: string, minutesFromMidnight: number): string {
  const dayOffset = Math.floor(minutesFromMidnight / 1440);
  const rem = ((minutesFromMidnight % 1440) + 1440) % 1440;
  const hh = String(Math.floor(rem / 60)).padStart(2, '0');
  const mm = String(rem % 60).padStart(2, '0');
  return `${addDaysToDateStr(dateStr, dayOffset)}T${hh}:${mm}:00`;
}

/**
 * Selects unique active/nearby trips on `dateStr` (plus yesterday's overnight trips still
 * running past midnight, preferring full trips over partial GTFS duplicates and prioritizing
 * currently running trains before upcoming/trailing trains) capped at `maxTrains` (200).
 */
export function buildActiveHzppTrainQuery(
  bundle: ScheduleBundle,
  dateStr: string,
  nowMin: number,
  maxTrains = 200,
): HzppTrainQueryItem[] {
  const bestByTrain = new Map<
    string,
    { priority: number; scoreStops: number; scoreKm: number; item: HzppTrainQueryItem }
  >();

  const collectForServiceDate = (svcDate: string, effNowMin: number, overnightOnly: boolean) => {
    const { dateNum, weekdayBit } = parseDateStr(svcDate);
    for (let i = 0; i < bundle.trips.length; i++) {
      const trip = bundle.trips[i];
      if (!isTripActiveOnDate(trip, dateNum, weekdayBit)) continue;
      const start = trip.d[0];
      const end = trip.a[trip.a.length - 1];
      if (overnightOnly && end < 1440) continue;
      // Include trains departing within 20 min, currently running, or delayed up to +180 min
      if (effNowMin < start - 20 || effNowMin > end + 180) continue;

      const isCurrentlyRunning = effNowMin >= start && effNowMin <= end + 45;
      const priority = isCurrentlyRunning ? 0 : effNowMin < start ? 1 : 2;

      const prev = bestByTrain.get(trip.n);
      if (prev) {
        if (prev.priority < priority) continue;
        if (
          prev.priority === priority &&
          (prev.scoreStops > trip.s.length ||
            (prev.scoreStops === trip.s.length && prev.scoreKm >= trip.km))
        ) {
          continue;
        }
      }

      bestByTrain.set(trip.n, {
        priority,
        scoreStops: trip.s.length,
        scoreKm: trip.km,
        item: {
          trainNumber: trip.n,
          departureDateTime: formatLocalDateTime(svcDate, start),
          arrivalDateTime: formatLocalDateTime(svcDate, end),
        },
      });
    }
  };

  // Include yesterday's overnight trips that are still running after 00:00
  if (nowMin < 780) {
    collectForServiceDate(addDaysToDateStr(dateStr, -1), nowMin + 1440, true);
  }
  collectForServiceDate(dateStr, nowMin, false);

  return Array.from(bestByTrain.values())
    .sort((a, b) => a.priority - b.priority || b.scoreStops - a.scoreStops)
    .slice(0, maxTrains)
    .map((x) => x.item);
}

/**
 * Pure parser for HŽPP's public `/train/delay/refresh` JSON map.
 */
export function parseHzppLivePayload(
  raw: Record<string, HzppLiveTrainRaw> | null | undefined,
  nowIso = new Date().toISOString(),
): Record<string, LiveTrainTelemetry> {
  const out: Record<string, LiveTrainTelemetry> = {};
  if (!raw || typeof raw !== 'object') return out;

  for (const [key, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object') continue;
    const trainNumber = String(entry.TrainNumber ?? key).trim();
    if (!trainNumber) continue;

    const stationRaw = typeof entry.Station === 'string' ? entry.Station.trim() : '';
    const delayRaw =
      typeof entry.Delay === 'number' && Number.isFinite(entry.Delay)
        ? Math.round(entry.Delay)
        : null;
    const statusRaw = typeof entry.Status === 'string' ? entry.Status.trim() : null;
    const finishedAt = typeof entry.FinishedAt === 'string' ? entry.FinishedAt.trim() : null;
    const stationCode =
      typeof entry.StationCode === 'number' && Number.isFinite(entry.StationCode)
        ? entry.StationCode
        : null;

    if (!stationRaw && delayRaw === null && !statusRaw && !finishedAt) continue;

    out[trainNumber] = {
      trainNumber,
      delayMinutes: delayRaw,
      lat: null,
      lon: null,
      ...(stationRaw ? { confirmedStopName: stationRaw } : {}),
      ...(stationCode !== null ? { confirmedStationCode: stationCode } : {}),
      ...(statusRaw ? { liveStatus: statusRaw } : {}),
      ...(finishedAt ? { finishedAt } : {}),
      provenance: 'live_hzpp',
      updatedAt: nowIso,
    };
  }

  return out;
}

/**
 * Polite single-batch fetch against HŽPP's public unauthenticated timetable delay endpoint.
 * Always fails gracefully to `{}` if upstream is slow or unavailable.
 */
export async function fetchHzppLiveDelays(
  trains: HzppTrainQueryItem[],
  endpointUrl = HZPP_LIVE_DELAYS_URL,
  timeoutMs = 6000,
): Promise<Record<string, LiveTrainTelemetry>> {
  if (!trains.length) return {};
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Language: 'hr',
          'X-device-type': 'UE9SVEFM',
          deviceType: 'WEB',
          'User-Agent': 'Kadvlak/1.0 (+https://kadvlak.pages.dev)',
        },
        body: JSON.stringify({ trains: trains.slice(0, 200) }),
        signal: controller.signal,
      });
      if (!res.ok) return {};
      const payload = (await res.json()) as Record<string, HzppLiveTrainRaw>;
      return parseHzppLivePayload(payload, new Date().toISOString());
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return {};
  }
}

const HZPP_STATION_ALIASES: Record<string, string> = {
  'zagreb borongaj': 'maksimir',
  'zagreb gk': 'zagreb glavni kolodvor',
  'zagreb glavni kol': 'zagreb glavni kolodvor',
  'zagreb zap kol': 'zagreb zapadni kolodvor',
  'zagreb zk': 'zagreb zapadni kolodvor',
};

function normalizeStationKey(name: string, stripDiacritics = false, stripHaltSuffix = false): string {
  let s = name
    .toLowerCase()
    .trim()
    .replace(/\s+dg$/i, '') // Border points like "Buzet DG" / "Savski Marof DG"
    .replace(/[-–—]/g, ' ') // Unify hyphen vs space ("Pakrac-Grad" <-> "Pakrac Grad", "Blacko-Jakšić" <-> "Blacko Jakšić")
    .replace(/\bgk(?=\s|$)/g, 'glavni kolodvor')
    .replace(/\bgl\.?\s*kol\.?(?=\s|$)/g, 'glavni kolodvor')
    .replace(/\bzap\.?\s*kol\.?(?=\s|$)/g, 'zapadni kolodvor')
    .replace(/\bkol\.?(?=\s|$)/g, 'kolodvor')
    .replace(/\bstajalište(?=\s|$)/g, 'stajaliste')
    .replace(/\bstaj\.?(?=\s|$)/g, 'stajaliste')
    .replace(/\bstj\.?(?=\s|$)/g, 'stajaliste')
    .replace(/\bst\.?(?=\s|$)/g, 'stajaliste')
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (stripHaltSuffix) {
    s = s.replace(/\s+stajaliste$/, '').trim();
  }

  if (stripDiacritics) {
    s = s
      .replace(/č/g, 'c')
      .replace(/ć/g, 'c')
      .replace(/đ/g, 'd')
      .replace(/š/g, 's')
      .replace(/ž/g, 'z');
  }

  return HZPP_STATION_ALIASES[s] ?? s;
}

/**
 * Matches an official HŽPP reported station name (e.g. "Nova Gradiška", "Zagreb Glavni kol.",
 * "Zagreb GK", "Zagreb Borongaj", "Buzet DG", "Sesvetska Sopnica stj.") against this train's
 * stops first, then falls back to any GTFS stop in Croatia (e.g. when an IC/ICN/B express train
 * passes through a smaller kolodvor like Draganići without stopping).
 */
export function matchHzppStationToStop(
  stationName: string | null | undefined,
  bundle: ScheduleBundle,
  tripStopIndices: number[],
): MatchedHzppStation | null {
  if (!stationName || !stationName.trim()) return null;

  const targetExact = normalizeStationKey(stationName, false, false);
  const targetAscii = normalizeStationKey(stationName, true, false);
  const targetNoHalt = normalizeStationKey(stationName, true, true);
  if (!targetAscii) return null;

  // Pass 1: exact normalized match inside this trip's stop list
  for (let pos = 0; pos < tripStopIndices.length; pos++) {
    const idx = tripStopIndices[pos];
    const stop = bundle.stops[idx];
    if (normalizeStationKey(stop.name, false, false) === targetExact) {
      return {
        stopIdx: idx,
        stopId: stop.id,
        stopName: stop.name,
        lat: stop.lat,
        lon: stop.lon,
        tripPos: pos,
      };
    }
  }

  // Pass 2: diacritic-insensitive / halt-suffix-insensitive match inside this trip's stop list
  for (let pos = 0; pos < tripStopIndices.length; pos++) {
    const idx = tripStopIndices[pos];
    const stop = bundle.stops[idx];
    const stopAscii = normalizeStationKey(stop.name, true, false);
    const stopNoHalt = normalizeStationKey(stop.name, true, true);
    if (stopAscii === targetAscii || (targetNoHalt && stopNoHalt === targetNoHalt)) {
      return {
        stopIdx: idx,
        stopId: stop.id,
        stopName: stop.name,
        lat: stop.lat,
        lon: stop.lon,
        tripPos: pos,
      };
    }
  }

  // Pass 3: match against any GTFS stop (express train passing a station it doesn't stop at)
  for (let idx = 0; idx < bundle.stops.length; idx++) {
    const stop = bundle.stops[idx];
    const stopAscii = normalizeStationKey(stop.name, true, false);
    const stopNoHalt = normalizeStationKey(stop.name, true, true);
    if (
      normalizeStationKey(stop.name, false, false) === targetExact ||
      stopAscii === targetAscii ||
      (targetNoHalt && stopNoHalt === targetNoHalt)
    ) {
      return {
        stopIdx: idx,
        stopId: stop.id,
        stopName: stop.name,
        lat: stop.lat,
        lon: stop.lon,
        tripPos: -1,
      };
    }
  }

  return null;
}
