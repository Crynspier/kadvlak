import { matchHzppStationToStop } from '../realtime/hzppLive';
import { classifyTrainCategory, isTripActiveOnDate, parseDateStr } from './calendar';
import type { TrainSnapshot } from './position';
import type { CompactTrip, LiveTrainTelemetry, ScheduleBundle, TrainCategory } from './types';

export type StationHoldReason =
  | 'crossing'
  | 'live_crossing'
  | 'overtake'
  | 'early_hold'
  | 'scheduled_dwell';

export type OpposingTrainStatus = 'scheduled' | 'approaching' | 'at_station' | 'cleared';

export interface OpposingTrainInfo {
  trainNumber: string;
  category: TrainCategory;
  originName: string;
  destinationName: string;
  /** Direction label (where the opposing train is coming from) */
  comingFromName: string;
  scheduledArrMin: number;
  liveArrMin: number;
  scheduledDepMin: number;
  liveDepMin: number;
  delayMin: number;
  isLiveConfirmed: boolean;
  confirmedStopName: string | null;
  status: OpposingTrainStatus;
  /** True only when official live telemetry confirmed the opposing train past this station */
  confirmedCleared: boolean;
  /** Estimated extra delay (minutes) if opposing train arrives after our scheduled departure */
  mayDelayDepartureMin: number;
}

export interface StationHoldInfo {
  stopIdx: number;
  tripPos: number;
  stopId: string;
  stopName: string;
  reason: StationHoldReason;
  scheduledDwellMin: number;
  effectiveDwellMin: number;
  scheduledArrMin: number;
  scheduledDepMin: number;
  estimatedArrMin: number;
  estimatedDepMin: number;
  opposingTrain?: OpposingTrainInfo;
}

export interface TrainStationHoldsResult {
  byPos: Map<number, StationHoldInfo>;
  /** Hold info for the station the train is currently stopped at right now (if any) */
  currentStopHold: StationHoldInfo | null;
  /** Next upcoming crossing/overtake ahead on this trip (if any) */
  nextCrossingAhead: StationHoldInfo | null;
}

// Croatia's two main double-track trunk corridors where opposing trains run on parallel tracks
// without requiring single-track crossings (ukrižanja) at stations between them.
const DOUBLE_TRACK_ZAGREB_CORRIDOR = new Set([
  'savski marof',
  'brdovečko brdo',
  'zaprešić savska',
  'zaprešić',
  'podsused stajalište',
  'podsused tvornica',
  'gajnice',
  'vrapče',
  'kustošija',
  'zagreb zapadni kolodvor',
  'zagreb glavni kolodvor',
  'maksimir',
  'trnava',
  'čulinec',
  'sesvete',
  'sesvetski kraljevec',
  'dugo selo',
]);

const DOUBLE_TRACK_SLAVONIA_CORRIDOR = new Set([
  'novska',
  'okučani',
  'dragalić',
  'nova gradiška',
  'zapolje',
  'staro petrovo selo',
  'vrbova',
  'nova kapela-batrina',
  'nova kapela batrina',
  'lužani-malino',
  'lužani malino',
  'oriovac',
  'brodski stupnik',
  'sibinj',
  'slobodnica',
  'slavonski brod',
  'garčin',
  'zadubravlje',
  'donji andrijevci',
  'andrijevci',
  'staro topolje',
  'strizivojna-vrpolje',
  'strizivojna vrpolje',
  'stari mikanovci',
  'vođinci',
  'ivankovo',
  'vinkovci',
  'jankovci',
  'đeletovci',
  'šidski banovci',
  'vinkovački banovci',
  'ilača',
  'tovarnik',
]);

function normStopName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isDoubleTrackAhead(stopNameA: string, stopNameB: string): boolean {
  const a = normStopName(stopNameA);
  const b = normStopName(stopNameB);
  if (a === 'zagreb glavni kolodvor') return true;
  if (DOUBLE_TRACK_ZAGREB_CORRIDOR.has(a) && DOUBLE_TRACK_ZAGREB_CORRIDOR.has(b)) return true;
  if (DOUBLE_TRACK_SLAVONIA_CORRIDOR.has(a) && DOUBLE_TRACK_SLAVONIA_CORRIDOR.has(b)) return true;
  return false;
}

interface ActiveStopVisit {
  trip: CompactTrip;
  pos: number;
}

// Lightweight WeakMap cache: ScheduleBundle -> dateStr -> stopIdx -> active unique trips visiting stopIdx
const activeStopIndexCache = new WeakMap<
  ScheduleBundle,
  Map<string, Map<number, ActiveStopVisit[]>>
>();

function getActiveStopIndex(
  bundle: ScheduleBundle,
  dateStr: string,
): Map<number, ActiveStopVisit[]> {
  let byDate = activeStopIndexCache.get(bundle);
  if (!byDate) {
    byDate = new Map();
    activeStopIndexCache.set(bundle, byDate);
  }
  const hit = byDate.get(dateStr);
  if (hit) return hit;

  const { dateNum, weekdayBit } = parseDateStr(dateStr);
  const bestByTrain = new Map<string, CompactTrip>();
  for (let i = 0; i < bundle.trips.length; i++) {
    const trip = bundle.trips[i];
    if (!isTripActiveOnDate(trip, dateNum, weekdayBit)) continue;
    const prev = bestByTrain.get(trip.n);
    if (!prev || trip.s.length > prev.s.length || (trip.s.length === prev.s.length && trip.km > prev.km)) {
      bestByTrain.set(trip.n, trip);
    }
  }

  const index = new Map<number, ActiveStopVisit[]>();
  for (const trip of bestByTrain.values()) {
    for (let pos = 0; pos < trip.s.length; pos++) {
      const sIdx = trip.s[pos];
      let list = index.get(sIdx);
      if (!list) {
        list = [];
        index.set(sIdx, list);
      }
      list.push({ trip, pos });
    }
  }

  // Keep cache bounded to recent dates
  if (byDate.size > 6) {
    const oldest = byDate.keys().next().value;
    if (oldest !== undefined) byDate.delete(oldest);
  }
  byDate.set(dateStr, index);
  return index;
}

function resolveOpposingLiveState(
  bundle: ScheduleBundle,
  tripB: CompactTrip,
  posB: number,
  liveB: LiveTrainTelemetry | null | undefined,
  nowMin: number,
  isToday: boolean,
  estDepA: number,
): OpposingTrainInfo {
  const isOfficial = Boolean(
    isToday &&
      liveB &&
      (liveB.provenance === 'live_hzpp' ||
        liveB.provenance === 'live_gtfs_rt' ||
        liveB.provenance === 'live_gps' ||
        liveB.provenance === 'live_npt'),
  );

  let delayMin = 0;
  let confirmedPos = -1;
  let confirmedStopName: string | null = null;
  let confirmedCleared = false;

  if (isOfficial && liveB) {
    if (typeof liveB.delayMinutes === 'number' && Number.isFinite(liveB.delayMinutes)) {
      delayMin = Math.round(liveB.delayMinutes);
    }
    if (liveB.confirmedStopName) {
      confirmedStopName = liveB.confirmedStopName;
      const matched = matchHzppStationToStop(liveB.confirmedStopName, bundle, tripB.s);
      if (matched && matched.tripPos >= 0) {
        confirmedPos = matched.tripPos;
      }
    }
    if (liveB.confirmedStops) {
      for (let k = tripB.s.length - 1; k >= 0; k--) {
        const sid = bundle.stops[tripB.s[k]]?.id;
        if (sid && liveB.confirmedStops[sid]) {
          if (k > confirmedPos) {
            confirmedPos = k;
            confirmedStopName = bundle.stops[tripB.s[k]]?.name ?? confirmedStopName;
          }
          break;
        }
      }
    }
    if (liveB.finishedAt || confirmedPos > posB) {
      confirmedCleared = true;
    }
  }

  const scheduledArrMin = tripB.a[posB];
  const scheduledDepMin = tripB.d[posB];
  const liveArrMin = scheduledArrMin + delayMin;
  const liveDepMin = Math.max(liveArrMin, scheduledDepMin + delayMin);

  let status: OpposingTrainStatus = 'scheduled';
  if (isToday) {
    if (confirmedCleared) {
      status = 'cleared';
    } else if (confirmedPos === posB) {
      status = nowMin > liveDepMin + 2 ? 'cleared' : 'at_station';
    } else if (nowMin > liveDepMin + 1) {
      status = 'cleared';
    } else if (nowMin >= liveArrMin - 0.5) {
      status = 'at_station';
    } else {
      status = 'approaching';
    }
  }

  const mayDelayDepartureMin =
    isToday && status === 'approaching'
      ? Math.max(0, Math.round(liveArrMin + 1 - estDepA))
      : 0;

  return {
    trainNumber: tripB.n,
    category: classifyTrainCategory(tripB.n),
    originName: bundle.stops[tripB.s[0]]?.name ?? '',
    destinationName: bundle.stops[tripB.s[tripB.s.length - 1]]?.name ?? '',
    comingFromName:
      bundle.stops[tripB.s[Math.max(0, posB - 1)]]?.name ??
      bundle.stops[tripB.s[0]]?.name ??
      '',
    scheduledArrMin,
    liveArrMin,
    scheduledDepMin,
    liveDepMin,
    delayMin,
    isLiveConfirmed: isOfficial,
    confirmedStopName,
    status,
    confirmedCleared,
    mayDelayDepartureMin,
  };
}

/**
 * Analyzes intermediate stops on a train's trip to distinguish:
 * 1. Single-track crossings (`crossing` / `live_crossing`): train waits for an opposing train
 *    approaching from the single-track corridor ahead (both scheduled and shifted by live delays).
 * 2. Overtakes (`overtake`): slower train dwells while a faster same-direction train passes.
 * 3. Early arrival holds (`early_hold`): train arrived early and holds strictly until scheduled departure.
 * 4. Normal scheduled dwells (`scheduled_dwell`): multi-minute timetable wait with no opposing train.
 */
export function detectTrainStationHolds(
  bundle: ScheduleBundle,
  tripIndex: number,
  dateStr: string,
  nowMin: number,
  isToday: boolean,
  snapshot: TrainSnapshot,
  liveByTrain: Record<string, LiveTrainTelemetry> = {},
): TrainStationHoldsResult {
  const byPos = new Map<number, StationHoldInfo>();
  const tripA = bundle.trips[tripIndex];
  if (!tripA || tripA.s.length < 3) {
    return { byPos, currentStopHold: null, nextCrossingAhead: null };
  }

  const stopIndex = getActiveStopIndex(bundle, dateStr);
  const timeline = snapshot.timeline;

  for (let i = 1; i < tripA.s.length - 1; i++) {
    const entry = timeline[i];
    if (!entry) continue;
    const sIdx = tripA.s[i];
    const nextIdx = tripA.s[i + 1];
    const stopA = bundle.stops[sIdx];
    const nextStopA = bundle.stops[nextIdx];
    if (!stopA || !nextStopA) continue;

    const schedArrA = tripA.a[i];
    const schedDepA = tripA.d[i];
    const schedDwell = Math.max(0, schedDepA - schedArrA);
    const estArrA = entry.estimatedArrMin;
    const estDepA = entry.estimatedDepMin;
    const effDwell = Math.max(0, Math.round(estDepA - estArrA));

    const doubleTrackAhead = isDoubleTrackAhead(stopA.name, nextStopA.name);
    const visits = stopIndex.get(sIdx) ?? [];

    const aheadSetA = new Set<number>(tripA.s.slice(i + 1, Math.min(tripA.s.length, i + 16)));

    let bestCrossing: {
      reason: 'crossing' | 'live_crossing';
      info: OpposingTrainInfo;
      score: number;
    } | null = null;
    let bestOvertake: OpposingTrainInfo | null = null;

    if (visits.length > 1) {
      for (const { trip: tripB, pos: posB } of visits) {
        if (tripB.n === tripA.n || posB <= 0) continue;

        const bBefore = tripB.s.slice(Math.max(0, posB - 16), posB);
        const comesFromAhead = bBefore.some((x) => aheadSetA.has(x));

        if (comesFromAhead && !doubleTrackAhead) {
          const schedArrB = tripB.a[posB];
          const isScheduledCrossing =
            schedDwell >= 3 && schedArrB >= schedArrA - 2 && schedArrB <= schedDepA + 2;

          // Quick time filter before looking up live telemetry
          const liveB = isToday ? liveByTrain[tripB.n] : null;
          const approxDelayB =
            isToday && typeof liveB?.delayMinutes === 'number' ? liveB.delayMinutes : 0;
          const approxLiveArrB = schedArrB + approxDelayB;

          const isPotentialLiveCrossing =
            isToday &&
            snapshot.runState === 'running' &&
            entry.status !== 'passed' &&
            approxLiveArrB >= estArrA - 2 &&
            approxLiveArrB <= estDepA + 15 &&
            (schedDwell >= 3 || approxLiveArrB > estDepA - 1);

          if (!isScheduledCrossing && !isPotentialLiveCrossing) continue;

          const opposing = resolveOpposingLiveState(
            bundle,
            tripB,
            posB,
            liveB,
            nowMin,
            isToday,
            estDepA,
          );

          // For dynamic non-scheduled crossings (short dwell < 3m), only trigger if the opposing
          // train actually hasn't cleared the station yet and conflicts with our departure.
          if (
            !isScheduledCrossing &&
            (opposing.status === 'cleared' || opposing.liveArrMin <= estDepA - 1)
          ) {
            continue;
          }

          const reason: 'crossing' | 'live_crossing' = isScheduledCrossing
            ? 'crossing'
            : 'live_crossing';
          const score =
            (isScheduledCrossing ? 100 : 50) +
            (opposing.status === 'approaching' ? 20 : opposing.status === 'at_station' ? 10 : 0) -
            Math.abs(opposing.liveArrMin - estDepA);

          if (!bestCrossing || score > bestCrossing.score) {
            bestCrossing = { reason, info: opposing, score };
          }
          continue;
        }

        // Check same-direction overtake (slower train dwells >= 4m while faster train passes through)
        if (!comesFromAhead && schedDwell >= 4 && posB < tripB.s.length - 1) {
          const bAfter = tripB.s.slice(posB + 1, Math.min(tripB.s.length, posB + 16));
          const sameDirection = bAfter.some((x) => aheadSetA.has(x));
          if (
            sameDirection &&
            tripB.a[posB] >= schedArrA &&
            tripB.d[posB] <= schedDepA &&
            tripB.d[posB] - tripB.a[posB] < schedDwell
          ) {
            const opposing = resolveOpposingLiveState(
              bundle,
              tripB,
              posB,
              isToday ? liveByTrain[tripB.n] : null,
              nowMin,
              isToday,
              estDepA,
            );
            if (!bestOvertake) {
              bestOvertake = opposing;
            }
          }
        }
      }
    }

    if (bestCrossing) {
      byPos.set(i, {
        stopIdx: sIdx,
        tripPos: i,
        stopId: entry.stopId,
        stopName: entry.stopName,
        reason: bestCrossing.reason,
        scheduledDwellMin: schedDwell,
        effectiveDwellMin: effDwell,
        scheduledArrMin: schedArrA,
        scheduledDepMin: schedDepA,
        estimatedArrMin: estArrA,
        estimatedDepMin: estDepA,
        opposingTrain: bestCrossing.info,
      });
    } else if (bestOvertake) {
      byPos.set(i, {
        stopIdx: sIdx,
        tripPos: i,
        stopId: entry.stopId,
        stopName: entry.stopName,
        reason: 'overtake',
        scheduledDwellMin: schedDwell,
        effectiveDwellMin: effDwell,
        scheduledArrMin: schedArrA,
        scheduledDepMin: schedDepA,
        estimatedArrMin: estArrA,
        estimatedDepMin: estDepA,
        opposingTrain: bestOvertake,
      });
    } else if (entry.delayMin <= -2 && effDwell >= 2) {
      byPos.set(i, {
        stopIdx: sIdx,
        tripPos: i,
        stopId: entry.stopId,
        stopName: entry.stopName,
        reason: 'early_hold',
        scheduledDwellMin: schedDwell,
        effectiveDwellMin: effDwell,
        scheduledArrMin: schedArrA,
        scheduledDepMin: schedDepA,
        estimatedArrMin: estArrA,
        estimatedDepMin: estDepA,
      });
    } else if (effDwell >= 3) {
      byPos.set(i, {
        stopIdx: sIdx,
        tripPos: i,
        stopId: entry.stopId,
        stopName: entry.stopName,
        reason: 'scheduled_dwell',
        scheduledDwellMin: schedDwell,
        effectiveDwellMin: effDwell,
        scheduledArrMin: schedArrA,
        scheduledDepMin: schedDepA,
        estimatedArrMin: estArrA,
        estimatedDepMin: estDepA,
      });
    }
  }

  let currentStopHold: StationHoldInfo | null = null;
  let nextCrossingAhead: StationHoldInfo | null = null;

  for (let i = 1; i < timeline.length - 1; i++) {
    const entry = timeline[i];
    const hold = byPos.get(i);
    if (!hold) continue;
    if (entry.status === 'current' && !currentStopHold) {
      currentStopHold = hold;
    }
    if (
      !nextCrossingAhead &&
      entry.status !== 'passed' &&
      (hold.reason === 'crossing' || hold.reason === 'live_crossing' || hold.reason === 'overtake')
    ) {
      nextCrossingAhead = hold;
    }
  }

  return { byPos, currentStopHold, nextCrossingAhead };
}
