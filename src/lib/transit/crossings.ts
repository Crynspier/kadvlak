import { matchHzppStationToStop } from '../realtime/hzppLive';
import { computeBaselineDelayAtTarget } from '../realtime/learning';
import { classifyTrainCategory, isTripActiveOnDate, parseDateStr } from './calendar';
import type { RailSegmentsMap } from './geometry';
import {
  computeTrainSnapshot,
  type ActiveMapTrain,
  type TrainSnapshot,
} from './position';
import { haversineKm } from './raptor';
import type {
  CompactTrip,
  LearnedProfilesBundle,
  LiveTrainTelemetry,
  ScheduleBundle,
  ServiceAlert,
  TrainCategory,
} from './types';

export type StationHoldReason =
  | 'crossing'
  | 'live_crossing'
  | 'overtake'
  | 'junction_connection'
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
  /** True when official live telemetry confirmed the opposing train at this exact crossing station */
  confirmedAtThisStation: boolean;
  /** True only when official live telemetry confirmed the opposing train past this station */
  confirmedCleared: boolean;
  /** Minimum scheduled run time remaining from the last confirmed earlier stop to this station */
  minRemainingRunMin: number;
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

export interface IncomingTurnaroundInfo {
  tripIndex: number;
  trainNumber: string;
  category: TrainCategory;
  originName: string;
  stationId: string;
  stationName: string;
  scheduledArrMin: number;
  liveArrMin: number;
  delayMin: number;
  turnaroundGapMin: number;
  confidence: 'confirmed' | 'probable';
  /** Distinguishes same physical trainset turnaround vs incompatible-traction hub feeder connection */
  relation: 'turnaround' | 'feeder';
  unitCode: string | null;
  confirmedStopName: string | null;
  isLiveConfirmed: boolean;
  /** True ONLY when live telemetry officially confirmed arrival at this station (or finished) */
  arrivalConfirmed: boolean;
  /** True when live feed still places the train at an earlier station even past its expected arrival */
  isOverdueUnconfirmed: boolean;
  /** True while the incoming trainset/feeder is still en route to our origin station */
  isApproaching: boolean;
  /** True once the incoming trainset/feeder has reached our origin station */
  hasArrived: boolean;
}

export interface ActiveHoldPin {
  tripPos: number;
  stopId: string;
  stopName: string;
  lat: number;
  lon: number;
  reason: 'junction_connection' | 'crossing' | 'live_crossing' | 'turnaround';
  waitingForTrainNumber: string;
  waitingForCategory: TrainCategory;
  waitingForEtaMin: number;
  waitingForDelayMin: number;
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

// Major multi-platform urban hubs where unrelated suburban trains arrive constantly
// from every direction (not single-junction timed branch transfers like Kloštar/Perković/Zabok).
const MAJOR_HUB_EXCLUDE_JUNCTION = new Set([
  'zagreb glavni kolodvor',
  'zagreb zapadni kolodvor',
  'sesvete',
  'maksimir',
  'zaprešić',
  'dugo selo',
  'vinkovci',
]);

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
  tripIndex: number;
  pos: number;
}

interface ActiveStopIndex {
  visitsByStop: Map<number, ActiveStopVisit[]>;
  /** Stops that physically support passing/crossing (kolodvori: max scheduled dwell >= 2m or terminus) */
  passingStops: Set<number>;
}

// Lightweight WeakMap cache: ScheduleBundle -> dateStr -> ActiveStopIndex
const activeStopIndexCache = new WeakMap<
  ScheduleBundle,
  Map<string, ActiveStopIndex>
>();

const passingStopsCache = new WeakMap<ScheduleBundle, Set<number>>();

function getPassingStops(bundle: ScheduleBundle): Set<number> {
  const hit = passingStopsCache.get(bundle);
  if (hit) return hit;

  const passing = new Set<number>();
  for (let i = 0; i < bundle.trips.length; i++) {
    const trip = bundle.trips[i];
    if (trip.s.length === 0) continue;
    passing.add(trip.s[0]);
    passing.add(trip.s[trip.s.length - 1]);
    for (let p = 0; p < trip.s.length; p++) {
      if (trip.d[p] - trip.a[p] >= 2) {
        passing.add(trip.s[p]);
      }
    }
  }
  passingStopsCache.set(bundle, passing);
  return passing;
}

function getActiveStopIndex(
  bundle: ScheduleBundle,
  dateStr: string,
): ActiveStopIndex {
  let byDate = activeStopIndexCache.get(bundle);
  if (!byDate) {
    byDate = new Map();
    activeStopIndexCache.set(bundle, byDate);
  }
  const hit = byDate.get(dateStr);
  if (hit) return hit;

  const { dateNum, weekdayBit } = parseDateStr(dateStr);
  const bestByTrain = new Map<string, { trip: CompactTrip; tripIndex: number }>();
  for (let i = 0; i < bundle.trips.length; i++) {
    const trip = bundle.trips[i];
    if (!isTripActiveOnDate(trip, dateNum, weekdayBit)) continue;
    const prev = bestByTrain.get(trip.n);
    if (
      !prev ||
      trip.s.length > prev.trip.s.length ||
      (trip.s.length === prev.trip.s.length && trip.km > prev.trip.km)
    ) {
      bestByTrain.set(trip.n, { trip, tripIndex: i });
    }
  }

  const visitsByStop = new Map<number, ActiveStopVisit[]>();
  for (const { trip, tripIndex } of bestByTrain.values()) {
    for (let pos = 0; pos < trip.s.length; pos++) {
      const sIdx = trip.s[pos];
      let list = visitsByStop.get(sIdx);
      if (!list) {
        list = [];
        visitsByStop.set(sIdx, list);
      }
      list.push({ trip, tripIndex, pos });
    }
  }

  const result: ActiveStopIndex = {
    visitsByStop,
    passingStops: getPassingStops(bundle),
  };

  // Keep cache bounded to recent dates
  if (byDate.size > 6) {
    const oldest = byDate.keys().next().value;
    if (oldest !== undefined) byDate.delete(oldest);
  }
  byDate.set(dateStr, result);
  return result;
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
    if (liveB.confirmedStopId) {
      for (let k = tripB.s.length - 1; k >= 0; k--) {
        if (bundle.stops[tripB.s[k]]?.id === liveB.confirmedStopId) {
          if (k > confirmedPos) {
            confirmedPos = k;
            confirmedStopName = bundle.stops[tripB.s[k]]?.name ?? confirmedStopName;
          }
          break;
        }
      }
    }
    if (liveB.stopTimeUpdates && liveB.stopTimeUpdates.length > 0) {
      const seqOffset = liveB.stopTimeUpdates.some((u) => u.stopSequence === 0) ? 0 : 1;
      for (let k = tripB.s.length - 1; k >= 0; k--) {
        const sid = bundle.stops[tripB.s[k]]?.id;
        const hit = liveB.stopTimeUpdates.find(
          (u) => (u.stopId && u.stopId === sid) || (!u.stopId && u.stopSequence === k + seqOffset),
        );
        if (hit) {
          if (k > confirmedPos) {
            confirmedPos = k;
            confirmedStopName = bundle.stops[tripB.s[k]]?.name ?? confirmedStopName;
          }
          if (typeof hit.departureDelayMin === 'number') delayMin = hit.departureDelayMin;
          else if (typeof hit.arrivalDelayMin === 'number') delayMin = hit.arrivalDelayMin;
          break;
        }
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
  const propagatedDelay =
    confirmedPos >= 0 && confirmedPos < posB
      ? computeBaselineDelayAtTarget(tripB, confirmedPos, delayMin, posB)
      : delayMin;
  const liveArrMin = scheduledArrMin + propagatedDelay;
  const liveDepMin = Math.max(liveArrMin, scheduledDepMin + propagatedDelay);

  const confirmedAtThisStation = confirmedPos === posB;
  const minRemainingRunMin =
    confirmedPos >= 0 && confirmedPos < posB
      ? Math.max(2, tripB.a[posB] - tripB.d[confirmedPos])
      : 0;
  // Check if fresh passenger GPS proves tripB is STILL approaching posB (hasn't arrived yet)
  const liveBGps = isToday ? liveB?.passengerGps : null;
  const liveBGpsFresh = Boolean(
    liveBGps &&
      !Number.isNaN(Date.parse(liveBGps.updatedAt)) &&
      Date.now() - Date.parse(liveBGps.updatedAt) <= 180_000,
  );
  const posBApproxFrac = posB / Math.max(1, tripB.s.length - 1);
  const liveBGpsStillApproaching = Boolean(
    liveBGpsFresh && liveBGps && liveBGps.alongFrac < posBApproxFrac - 0.015,
  );

  let status: OpposingTrainStatus = 'scheduled';
  if (isToday) {
    if (confirmedCleared) {
      status = 'cleared';
    } else if (confirmedAtThisStation) {
      // Once HŽPP confirms the opposing train at this station, it has entered the siding/platform
      // and cleared the incoming single-track block; mark cleared shortly after arrival.
      status = nowMin > liveArrMin + 2 ? 'cleared' : 'at_station';
    } else if (liveBGpsStillApproaching) {
      status = 'approaching';
    } else if (nowMin > Math.min(liveDepMin + 1, liveArrMin + 6)) {
      // Never linger past +6 min after estimated arrival (even if opposing train has a long 8-min dwell
      // and HŽPP hasn't updated past the previous station yet).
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
    confirmedAtThisStation,
    confirmedCleared,
    minRemainingRunMin,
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

  const { visitsByStop, passingStops } = getActiveStopIndex(bundle, dateStr);
  const timeline = snapshot.timeline;
  const confirmedPastOrigin =
    isToday &&
    (timeline.slice(1).some((st) => Boolean(st.confirmed)) ||
      Boolean(snapshot.confirmedLastStopIsPassing));

  for (let i = 0; i < tripA.s.length - 1; i++) {
    const isOrigin = i === 0;
    const entry = timeline[i];
    if (!entry) continue;
    const sIdx = tripA.s[i];
    const nextIdx = tripA.s[i + 1];
    const stopA = bundle.stops[sIdx];
    const nextStopA = bundle.stops[nextIdx];
    if (!stopA || !nextStopA) continue;

    // At origin (i === 0), only evaluate dynamic single-track departure crossings
    // while the train has NOT been confirmed past its origin station (e.g. 3617 holding
    // in Varaždin while late 3620 clears the single track from Ludbreg/Zbelava).
    if (isOrigin && (!isToday || confirmedPastOrigin)) continue;

    const schedArrA = tripA.a[i];
    const schedDepA = tripA.d[i];
    const schedDwell = Math.max(0, schedDepA - schedArrA);
    const estArrA = entry.estimatedArrMin;
    const estDepA = entry.estimatedDepMin;
    const effDwell = Math.max(0, Math.round(estDepA - estArrA));

    const doubleTrackAhead = isDoubleTrackAhead(stopA.name, nextStopA.name);
    const isPassingStation = isOrigin || passingStops.has(sIdx);
    const visits = visitsByStop.get(sIdx) ?? [];

    // Map downstream & upstream stops of A for exact conflict & distinct-branch junction checks
    const aheadPosByStopA = new Map<number, number>();
    const aheadLimit = Math.min(tripA.s.length, i + 16);
    for (let k = i + 1; k < aheadLimit; k++) {
      aheadPosByStopA.set(tripA.s[k], k);
    }
    const behindSetA = new Set<number>(tripA.s.slice(Math.max(0, i - 16), i));
    const isMajorHub = MAJOR_HUB_EXCLUDE_JUNCTION.has(normStopName(stopA.name));

    let bestCrossing: {
      reason: 'crossing' | 'live_crossing';
      info: OpposingTrainInfo;
      score: number;
    } | null = null;
    let bestOvertake: OpposingTrainInfo | null = null;
    let bestJunctionFeeder: { info: OpposingTrainInfo; score: number } | null = null;

    if (visits.length > 1 && isPassingStation) {
      for (const { trip: tripB, pos: posB } of visits) {
        if (tripB.n === tripA.n || posB <= 0) continue;

        // Find the nearest shared PASSING station (or terminal) ahead of A from which B is arriving,
        // proving opposite travel on the same single-track block between passing loops!
        // Never stop early at an unstaffed single-track halt (like Zbelava) where trains cannot pass!
        let nearestSharedPosB = -1;
        let nearestSharedPosA = -1;
        let fallbackSharedPosB = -1;
        let fallbackSharedPosA = -1;
        const bStart = Math.max(0, posB - 16);
        for (let kb = posB - 1; kb >= bStart; kb--) {
          const sharedStopIdx = tripB.s[kb];
          const posA = aheadPosByStopA.get(sharedStopIdx);
          if (posA !== undefined) {
            if (fallbackSharedPosB < 0) {
              fallbackSharedPosB = kb;
              fallbackSharedPosA = posA;
            }
            if (passingStops.has(sharedStopIdx) || kb === 0 || posA === tripA.s.length - 1) {
              nearestSharedPosB = kb;
              nearestSharedPosA = posA;
              break;
            }
          }
        }
        if (nearestSharedPosB < 0 && fallbackSharedPosB >= 0) {
          nearestSharedPosB = fallbackSharedPosB;
          nearestSharedPosA = fallbackSharedPosA;
        }
        const comesFromAhead = nearestSharedPosB >= 0;

        if (comesFromAhead && !doubleTrackAhead) {
          const schedArrB = tripB.a[posB];
          const isScheduledCrossing =
            !isOrigin && schedDwell >= 3 && schedArrB >= schedArrA - 2 && schedArrB <= schedDepA + 2;

          // Quick time & physical time-space conflict filter for dynamic (live-shifted) crossings:
          // 1. Only within a realistic live horizon (stop within next 60 min or current)
          // 2. At least one of the two trains must actually have a real live delay (>= 2 min)
          // 3. True physical head-on conflict on the block [S -> sharedStop]:
          //    B must depart `sharedStop` BEFORE A reaches `sharedStop` (liveDepB_shared < estArrA_shared),
          //    AND B must arrive at S AFTER A wants to depart S (liveArrB > estDepA - 1).
          const liveB = isToday ? liveByTrain[tripB.n] : null;
          const approxDelayB =
            isToday && typeof liveB?.delayMinutes === 'number' ? liveB.delayMinutes : 0;
          const approxLiveArrB = schedArrB + approxDelayB;
          const approxLiveDepBAtShared = tripB.d[nearestSharedPosB] + approxDelayB;
          const estArrAAtShared =
            timeline[nearestSharedPosA]?.estimatedArrMin ?? tripA.a[nearestSharedPosA];
          const hasRealLiveShift =
            (snapshot.isLiveConfirmed && Math.abs(entry.delayMin) >= 2) ||
            (Boolean(liveB) && Math.abs(approxDelayB) >= 2);
          const blocksPhysicallyOverlap =
            approxLiveDepBAtShared < estArrAAtShared && approxLiveArrB > estDepA - 1;
          // Guard against express trains skipping intermediate passing stations where the opposing local
          // train can cleanly cross in between (multi-block span > 25 min with an intermediate passing loop).
          const blockDurationMin = Math.max(0, tripA.a[nearestSharedPosA] - tripA.d[i]);
          let hasIntermediatePassingLoop = false;
          if (blockDurationMin > 25 && posB - nearestSharedPosB > 1) {
            for (let kb = nearestSharedPosB + 1; kb < posB; kb++) {
              if (passingStops.has(tripB.s[kb])) {
                hasIntermediatePassingLoop = true;
                break;
              }
            }
          }

          // If our train is still confirmed at stopA (or at origin without downstream confirmation)
          // past its estimated departure time, keep evaluating dynamic crossings so a live hold
          // banner stays visible for the entire wait (e.g. 780 at Đurđenovac, 3617 at Varaždin).
          const isConfirmedAtStopA =
            isToday &&
            snapshot.runState === 'running' &&
            ((isOrigin && !confirmedPastOrigin) ||
              (snapshot.confirmedLastStopName !== null &&
                normStopName(snapshot.confirmedLastStopName) === normStopName(stopA.name))) &&
            nowMin >= estArrA - 2 &&
            nowMin <= estDepA + 40;

          const maxArrivalAheadMin = isOrigin || isConfirmedAtStopA ? 35 : 25;
          const isPotentialLiveCrossing =
            isToday &&
            (snapshot.runState === 'running' || (isOrigin && nowMin >= estDepA - 10)) &&
            (entry.status !== 'passed' || isConfirmedAtStopA) &&
            estArrA - nowMin <= 60 &&
            hasRealLiveShift &&
            blocksPhysicallyOverlap &&
            !hasIntermediatePassingLoop &&
            approxLiveArrB <= estDepA + maxArrivalAheadMin;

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

          // For dynamic non-scheduled crossings, require that the opposing train has not cleared S yet
          // and genuinely still conflicts with A's departure from S.
          if (
            !isScheduledCrossing &&
            (opposing.status === 'cleared' ||
              (!isConfirmedAtStopA && opposing.liveArrMin <= estDepA - 1) ||
              (isConfirmedAtStopA && opposing.confirmedCleared))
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

        if (isOrigin) continue;

        // Check same-direction overtake (slower train dwells >= 4m while faster train passes through)
        if (!comesFromAhead && schedDwell >= 4 && posB < tripB.s.length - 1) {
          const bAfter = tripB.s.slice(posB + 1, Math.min(tripB.s.length, posB + 16));
          const sameDirection = bAfter.some((x) => aheadPosByStopA.has(x));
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

        // Check timed junction feeder connection from a DISTINCT rail branch merging into this station
        // (e.g. 2350 Koprivnica->Kloštar merging with 985 Zagreb/Bjelovar->Osijek, Perković, Zabok, Lupoglav, Strizivojna-Vrpolje)
        if (!comesFromAhead && !isMajorHub && schedDwell >= 4 && posB > 0) {
          const schedArrB = tripB.a[posB];
          if (schedArrB >= schedArrA - 5 && schedArrB <= schedDepA - 1) {
            const bBefore = tripB.s.slice(Math.max(0, posB - 16), posB);
            const sharesUpstreamOrDownstream = bBefore.some(
              (x) => behindSetA.has(x) || aheadPosByStopA.has(x),
            );
            if (!sharesUpstreamOrDownstream) {
              const feeder = resolveOpposingLiveState(
                bundle,
                tripB,
                posB,
                isToday ? liveByTrain[tripB.n] : null,
                nowMin,
                isToday,
                estDepA,
              );
              const score =
                (feeder.delayMin > 0 ? 50 + feeder.delayMin : 20) -
                Math.abs(schedDepA - schedArrB);
              if (!bestJunctionFeeder || score > bestJunctionFeeder.score) {
                bestJunctionFeeder = { info: feeder, score };
              }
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
    } else if (bestJunctionFeeder) {
      byPos.set(i, {
        stopIdx: sIdx,
        tripPos: i,
        stopId: entry.stopId,
        stopName: entry.stopName,
        reason: 'junction_connection',
        scheduledDwellMin: schedDwell,
        effectiveDwellMin: effDwell,
        scheduledArrMin: schedArrA,
        scheduledDepMin: schedDepA,
        estimatedArrMin: estArrA,
        estimatedDepMin: estDepA,
        opposingTrain: bestJunctionFeeder.info,
      });
    } else if (!isOrigin && entry.delayMin <= -2 && effDwell >= 2) {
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
    } else if (!isOrigin && effDwell >= 3) {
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

  const confirmedNorm =
    isToday && snapshot.runState === 'running' && snapshot.confirmedLastStopName
      ? normStopName(snapshot.confirmedLastStopName)
      : null;

  // If fresh passenger GPS proves our train is already moving or > 350 m away from a station,
  // never keep showing an active "waiting at station" hold banner there!
  const pGps = snapshot.passengerGps;
  const hasFreshPassengerGps = Boolean(
    isToday &&
      pGps &&
      !Number.isNaN(Date.parse(pGps.updatedAt)) &&
      Date.now() - Date.parse(pGps.updatedAt) <= 180_000,
  );
  const gpsProvesMoving = Boolean(
    hasFreshPassengerGps && pGps && pGps.speedKmh !== null && pGps.speedKmh >= 10,
  );

  for (let i = 0; i < timeline.length - 1; i++) {
    const entry = timeline[i];
    const hold = byPos.get(i);
    if (!hold) continue;
    const gpsLeftThisStation =
      gpsProvesMoving ||
      (hasFreshPassengerGps && haversineKm(snapshot.lat, snapshot.lon, entry.lat, entry.lon) > 0.35);
    const holdingAtOrigin =
      i === 0 &&
      !confirmedPastOrigin &&
      hold.reason === 'live_crossing' &&
      Boolean(hold.opposingTrain && hold.opposingTrain.status !== 'cleared' && !hold.opposingTrain.confirmedCleared) &&
      nowMin >= entry.estimatedDepMin - 2 &&
      nowMin <= entry.estimatedDepMin + 40;
    const confirmedHoldingForOpposing =
      !gpsLeftThisStation &&
      (holdingAtOrigin ||
        (confirmedNorm !== null &&
          confirmedNorm === normStopName(entry.stopName) &&
          (hold.reason === 'crossing' || hold.reason === 'live_crossing') &&
          Boolean(hold.opposingTrain && hold.opposingTrain.status !== 'cleared' && !hold.opposingTrain.confirmedCleared) &&
          nowMin >= entry.estimatedArrMin - 2 &&
          nowMin <= entry.estimatedDepMin + 35));
    if (!gpsLeftThisStation && (entry.status === 'current' || confirmedHoldingForOpposing) && !currentStopHold) {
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

function areCompatibleTurnaroundCategories(a: TrainCategory, b: TrainCategory): boolean {
  if (a === b) return true;
  const regional = new Set<TrainCategory>(['P', 'U', 'B', 'IR']);
  if (regional.has(a) && regional.has(b)) return true;
  const express = new Set<TrainCategory>(['IC', 'ICN']);
  if (express.has(a) && express.has(b)) return true;
  return false;
}

const KOPRIVNICA_DIESEL_BRANCH_HINTS = [
  'varazdin',
  'ludbreg',
  'klostar',
  'virovitica',
  'slatina',
  'osijek',
  'cakovec',
  'pitomaca',
  'bjelovar',
];
const KOPRIVNICA_ELECTRIC_TRUNK_HINTS = [
  'zagreb',
  'krizevci',
  'dugo selo',
  'vrbovec',
  'botovo',
  'gyekenyes',
  'budapest',
];

function isEmuFamily(family: string | undefined | null): boolean {
  return family === 'koncar_emu' || family === 'hungarian_emu';
}

function isDmuFamily(family: string | undefined | null): boolean {
  return family === 'koncar_dmu' || family === 'macosa_dmu' || family === 'blue_dmu';
}

function hasIncompatibleTraction(
  bundle: ScheduleBundle,
  tripA: CompactTrip,
  tripB: CompactTrip,
  liveA: LiveTrainTelemetry | null | undefined,
  liveB: LiveTrainTelemetry | null | undefined,
  originStopName: string,
): boolean {
  const famA = liveA?.composition?.family;
  const famB = liveB?.composition?.family;
  if ((isEmuFamily(famA) && isDmuFamily(famB)) || (isDmuFamily(famA) && isEmuFamily(famB))) {
    return true;
  }

  // At Koprivnica, trains arriving on the 25 kV electric trunk (Zagreb/Križevci/Botovo)
  // cannot physically turn around onto the non-electrified diesel branches (Varaždin / Osijek)
  // — they are timed passenger feeder connections (veza), not the same physical trainset.
  const stripDiacritics = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .trim();
  if (stripDiacritics(originStopName) === 'koprivnica') {
    const destA = stripDiacritics(bundle.stops[tripA.s[tripA.s.length - 1]]?.name ?? '');
    const origB = stripDiacritics(bundle.stops[tripB.s[0]]?.name ?? '');
    const aIsDiesel = KOPRIVNICA_DIESEL_BRANCH_HINTS.some((h) => destA.includes(h));
    const bIsElectric = KOPRIVNICA_ELECTRIC_TRUNK_HINTS.some((h) => origB.includes(h));
    const bIsDiesel = KOPRIVNICA_DIESEL_BRANCH_HINTS.some((h) => origB.includes(h));
    const aIsElectric = KOPRIVNICA_ELECTRIC_TRUNK_HINTS.some((h) => destA.includes(h));
    if ((aIsDiesel && bIsElectric) || (aIsElectric && bIsDiesel)) {
      return true;
    }
  }
  return false;
}

/**
 * Detects the incoming terminating train that forms a train originating at a station
 * (physical rolling-stock turnaround OR timed hub feeder connection, e.g. `U 973 -> P 3620` at Koprivnica).
 *
 * Returns `null` immediately once our train is confirmed departed past its origin stop
 * (or finished), so finished/unneeded incoming cards automatically disappear from the UI/map.
 */
export function detectIncomingTurnaround(
  bundle: ScheduleBundle,
  tripIndex: number,
  dateStr: string,
  nowMin: number,
  isToday: boolean,
  snapshot: TrainSnapshot,
  liveByTrain: Record<string, LiveTrainTelemetry> = {},
): IncomingTurnaroundInfo | null {
  if (snapshot.runState === 'finished') return null;
  const tripA = bundle.trips[tripIndex];
  if (!tripA || tripA.s.length < 2 || snapshot.timeline.length < 2) return null;

  const liveA = isToday ? liveByTrain[tripA.n] : null;
  const originDepNotConfirmed = liveA?.liveStatus === 'DEPARTURE_NOT_CONFIRMED';
  const originDepEst = snapshot.timeline[0].estimatedDepMin;

  const confirmedDepartedOrigin = Boolean(
    isToday &&
      snapshot.runState === 'running' &&
      !originDepNotConfirmed &&
      snapshot.timeline[0].confirmed &&
      nowMin >= originDepEst,
  );
  const confirmedPastOrigin =
    isToday &&
    (snapshot.timeline.slice(1).some((st) => Boolean(st.confirmed)) ||
      Boolean(snapshot.confirmedLastStopIsPassing));
  if (confirmedPastOrigin) return null;

  // If fresh passenger GPS proves our train already left the origin station, hide incoming card immediately
  const pGpsA = snapshot.passengerGps;
  if (
    isToday &&
    pGpsA &&
    !Number.isNaN(Date.parse(pGpsA.updatedAt)) &&
    Date.now() - Date.parse(pGpsA.updatedAt) <= 180_000 &&
    ((pGpsA.speedKmh !== null && pGpsA.speedKmh >= 10) ||
      haversineKm(snapshot.lat, snapshot.lon, snapshot.timeline[0].lat, snapshot.timeline[0].lon) > 0.35)
  ) {
    return null;
  }

  const originStopIdx = tripA.s[0];
  const originStop = bundle.stops[originStopIdx];
  if (!originStop) return null;

  const isMajorHub = MAJOR_HUB_EXCLUDE_JUNCTION.has(normStopName(originStop.name));
  const schedDepA = tripA.d[0];
  const catA = classifyTrainCategory(tripA.n);
  const unitCodeA = liveA?.composition?.unitCode?.trim() || null;

  // Coarse early cutoff (+120m allows long waits for 60-90m delayed feeder/turnaround trains like U 973 -> P 3620)
  if (!unitCodeA && !originDepNotConfirmed && isToday && nowMin > originDepEst + 120) {
    return null;
  }

  const { visitsByStop } = getActiveStopIndex(bundle, dateStr);
  const visits = visitsByStop.get(originStopIdx) ?? [];
  if (visits.length <= 1) return null;

  const aheadSetA = new Set<number>(tripA.s.slice(1, Math.min(tripA.s.length, 16)));

  let best: { info: IncomingTurnaroundInfo; score: number } | null = null;

  for (const { trip: tripB, tripIndex: tripIndexB, pos: posB } of visits) {
    if (tripB.n === tripA.n || posB < 1) continue;
    const isTerminatingHere = posB === tripB.s.length - 1;
    const schedArrB = tripB.a[posB];
    const gapMin = schedDepA - schedArrB;
    if (gapMin < 3 || gapMin > 65) continue;

    // Also detect distinct-branch through-train feeders arriving at this hub shortly before
    // our departure (e.g. B 780 Osijek -> Koprivnica -> Zagreb feeding into P 3620 Koprivnica -> Varaždin),
    // surfaced ONLY when live-confirmed late & still approaching so normal departures stay clean.
    const isDistinctBranchThroughFeeder =
      !isTerminatingHere &&
      !isMajorHub &&
      gapMin >= 4 &&
      gapMin <= 35 &&
      !tripB.s.slice(0, posB).some((x) => aheadSetA.has(x)) &&
      !tripB.s.slice(posB + 1).some((x) => aheadSetA.has(x));
    if (!isTerminatingHere && !isDistinctBranchThroughFeeder) continue;

    const liveB = isToday ? liveByTrain[tripB.n] : null;
    const unitCodeB = liveB?.composition?.unitCode?.trim() || null;
    const exactUnitMatch = Boolean(
      isTerminatingHere && unitCodeA && unitCodeB && unitCodeA === unitCodeB,
    );

    if (!exactUnitMatch) {
      // Without an exact rolling-stock match, stay conservative: skip mega-hubs and require 5-40m gap
      if (isMajorHub) continue;
      if (isTerminatingHere && (gapMin < 5 || gapMin > 40)) continue;
      const catB = classifyTrainCategory(tripB.n);
      if (isTerminatingHere && !areCompatibleTurnaroundCategories(catA, catB)) continue;
    }

    const incompatibleTraction =
      isDistinctBranchThroughFeeder ||
      (!exactUnitMatch &&
        hasIncompatibleTraction(bundle, tripA, tripB, liveA, liveB, originStop.name));
    const relation: 'turnaround' | 'feeder' = incompatibleTraction ? 'feeder' : 'turnaround';

    const resolved = resolveOpposingLiveState(
      bundle,
      tripB,
      posB,
      liveB,
      nowMin,
      isToday,
      originDepEst,
    );

    const arrivalConfirmed = Boolean(
      isToday && (resolved.confirmedAtThisStation || resolved.confirmedCleared),
    );
    // CRITICAL: NEVER fabricate "arrived" when official live telemetry still places the train at an
    // earlier station (e.g. U 973 stuck after Sesvete/Vrbovec/Križevci without reaching Koprivnica)!
    const liveStillEarlier = Boolean(
      isToday && resolved.isLiveConfirmed && !arrivalConfirmed,
    );
    const isOverdueUnconfirmed = Boolean(
      liveStillEarlier && nowMin >= resolved.liveArrMin,
    );
    const effectiveLiveArrMin = isOverdueUnconfirmed
      ? Math.max(resolved.liveArrMin, Math.round(nowMin + Math.max(2, resolved.minRemainingRunMin)))
      : resolved.liveArrMin;
    const effectiveDelayMin = isOverdueUnconfirmed
      ? Math.max(resolved.delayMin, Math.round(effectiveLiveArrMin - schedArrB))
      : resolved.delayMin;

    const hasArrived = Boolean(
      isToday &&
        (arrivalConfirmed ||
          (!resolved.isLiveConfirmed &&
            (resolved.status === 'at_station' ||
              resolved.status === 'cleared' ||
              nowMin >= resolved.liveArrMin))),
    );
    const isApproaching = Boolean(
      isToday &&
        !hasArrived &&
        (isOverdueUnconfirmed ||
          (nowMin >= tripB.d[0] - 2 && nowMin < effectiveLiveArrMin)),
    );

    // Through-train feeders are only relevant when live-confirmed late & still approaching past our dep window
    if (
      isDistinctBranchThroughFeeder &&
      !(resolved.isLiveConfirmed && isApproaching && effectiveLiveArrMin > originDepEst - 2)
    ) {
      continue;
    }

    const bBefore = tripB.s.slice(Math.max(0, posB - 12), posB);
    const reversesSameCorridor = bBefore.some((x) => aheadSetA.has(x));
    const idealGapPenalty = Math.abs(gapMin - 15);
    const activelyBlockingDep =
      resolved.isLiveConfirmed && isApproaching && effectiveLiveArrMin > originDepEst - 2;
    const score =
      (exactUnitMatch ? 1000 : relation === 'turnaround' ? 120 : 95) +
      (activelyBlockingDep ? 220 : 0) +
      (reversesSameCorridor ? 25 : 10) +
      (isApproaching ? 20 : 0) +
      (effectiveDelayMin >= 10 ? 15 : 0) -
      idealGapPenalty;

    const info: IncomingTurnaroundInfo = {
      tripIndex: tripIndexB,
      trainNumber: tripB.n,
      category: classifyTrainCategory(tripB.n),
      originName: bundle.stops[tripB.s[0]]?.name ?? '',
      stationId: originStop.id,
      stationName: originStop.name,
      scheduledArrMin: schedArrB,
      liveArrMin: effectiveLiveArrMin,
      delayMin: effectiveDelayMin,
      turnaroundGapMin: gapMin,
      confidence: exactUnitMatch ? 'confirmed' : 'probable',
      relation,
      unitCode: exactUnitMatch ? unitCodeB : null,
      confirmedStopName: resolved.confirmedStopName,
      isLiveConfirmed: resolved.isLiveConfirmed,
      arrivalConfirmed,
      isOverdueUnconfirmed,
      isApproaching,
      hasArrived,
    };

    if (!best || score > best.score) {
      best = { info, score };
    }
  }

  if (!best) return null;

  // Apply post-selection cutoffs:
  // - If the incoming train is LIVE-CONFIRMED late and STILL approaching (e.g. U 973 +79m into Koprivnica)
  //   while our train has NOT been confirmed past origin, keep showing up to +120m!
  // - Otherwise hide after +25m past departure (or once confirmed departed origin without DEPARTURE_NOT_CONFIRMED).
  const liveLateApproaching = Boolean(
    isToday &&
      best.info.isLiveConfirmed &&
      best.info.isApproaching &&
      best.info.liveArrMin > originDepEst - 2,
  );
  if (best.info.confidence !== 'confirmed') {
    if (liveLateApproaching) {
      if (nowMin > Math.max(originDepEst + 120, best.info.liveArrMin + 10)) return null;
    } else if (confirmedDepartedOrigin || (isToday && nowMin > originDepEst + 25)) {
      return null;
    }
  } else if (isToday && nowMin > Math.max(originDepEst + 120, best.info.liveArrMin + 10)) {
    return null;
  }

  // If the incoming consist/feeder already arrived and our train should have departed,
  // don't keep showing a stale "arrived HH:MM" card once en route (even if HŽPP forgot to clear DEPARTURE_NOT_CONFIRMED).
  if (
    isToday &&
    snapshot.runState === 'running' &&
    best.info.hasArrived &&
    !best.info.isApproaching &&
    (confirmedDepartedOrigin || nowMin >= originDepEst + (originDepNotConfirmed ? 5 : 3))
  ) {
    return null;
  }

  return best.info;
}

/**
 * Prevents a train's estimated map marker from falsely gliding away from a station while
 * it is waiting on an unarrived feeder/crossing train (or late incoming turnaround consist)
 * and has NOT yet received any downstream HŽPP confirmation.
 */
export function resolveActiveHoldPin(
  snapshot: TrainSnapshot,
  holdsResult: TrainStationHoldsResult,
  nowMin: number,
  isToday: boolean,
  incomingTurnaround?: IncomingTurnaroundInfo | null,
): ActiveHoldPin | null {
  if (!isToday || snapshot.runState === 'finished') return null;

  // Fresh passenger GPS takes precedence over speculative timetable/HŽPP station holds:
  // if a rider aboard this train is actively moving (>= 10 km/h) or already > 350 m past
  // the held station, never freeze the train marker back at the station!
  const pGps = snapshot.passengerGps;
  const hasFreshPassengerGps = Boolean(
    pGps &&
      !Number.isNaN(Date.parse(pGps.updatedAt)) &&
      Date.now() - Date.parse(pGps.updatedAt) <= 180_000,
  );
  if (hasFreshPassengerGps && pGps && pGps.speedKmh !== null && pGps.speedKmh >= 10) {
    return null;
  }
  const gpsClearedStation = (stationLat: number, stationLon: number): boolean =>
    hasFreshPassengerGps &&
    haversineKm(snapshot.lat, snapshot.lon, stationLat, stationLon) > 0.35;

  // Determine whether an express train's passing-through HŽPP confirmation already sits past `pos`
  const passingStopPastPos = (pos: number): boolean => {
    if (
      !snapshot.confirmedLastStopIsPassing ||
      snapshot.confirmedLastStopLat === null ||
      snapshot.confirmedLastStopLon === null
    ) {
      return false;
    }
    let bestIdx = 0;
    let bestDistSq = Infinity;
    for (let k = 0; k < snapshot.timeline.length; k++) {
      const st = snapshot.timeline[k];
      const dSq =
        (st.lat - snapshot.confirmedLastStopLat) ** 2 +
        (st.lon - snapshot.confirmedLastStopLon) ** 2;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = k;
      }
    }
    return bestIdx > pos;
  };

  // 1. Origin turnaround / unarrived feeder hold:
  //    NEVER pin a normal departing train at its origin station when no connecting/turnaround train
  //    is late; ONLY hold at origin while:
  //    (a) a confirmed physical trainset (`confidence === 'confirmed'`) is still approaching, OR
  //    (b) a live-confirmed late feeder train (e.g. U 973 +79m or late B 780 into Koprivnica)
  //        has NOT arrived yet and our train has zero downstream HŽPP confirmation!
  const feederStillHoldingOrigin = Boolean(
    incomingTurnaround &&
      incomingTurnaround.relation === 'feeder' &&
      incomingTurnaround.isLiveConfirmed &&
      incomingTurnaround.isApproaching &&
      incomingTurnaround.liveArrMin > (snapshot.timeline[0]?.estimatedDepMin ?? 0) - 1,
  );
  if (
    incomingTurnaround &&
    incomingTurnaround.isApproaching &&
    (incomingTurnaround.confidence === 'confirmed' || feederStillHoldingOrigin) &&
    snapshot.timeline.length > 1 &&
    !snapshot.timeline.slice(1).some((st) => Boolean(st.confirmed)) &&
    !passingStopPastPos(0) &&
    !gpsClearedStation(snapshot.timeline[0].lat, snapshot.timeline[0].lon)
  ) {
    const originEntry = snapshot.timeline[0];
    const originMaxHold = Math.max(originEntry.scheduledDepMin, originEntry.estimatedDepMin) + 120;
    if (
      nowMin >= originEntry.estimatedDepMin - 1 &&
      nowMin <= Math.min(originMaxHold, incomingTurnaround.liveArrMin + 5)
    ) {
      return {
        tripPos: 0,
        stopId: originEntry.stopId,
        stopName: originEntry.stopName,
        lat: originEntry.lat,
        lon: originEntry.lon,
        reason: incomingTurnaround.relation === 'feeder' ? 'junction_connection' : 'turnaround',
        waitingForTrainNumber: incomingTurnaround.trainNumber,
        waitingForCategory: incomingTurnaround.category,
        waitingForEtaMin: incomingTurnaround.liveArrMin,
        waitingForDelayMin: incomingTurnaround.delayMin,
      };
    }
  }

  // 2. Origin or intermediate crossing / junction feeder hold: if the waited-for train has not arrived
  //    yet and our train has zero downstream confirmation past station `pos`, pin our dot at `pos`.
  for (const [pos, hold] of holdsResult.byPos.entries()) {
    if (
      hold.reason !== 'junction_connection' &&
      hold.reason !== 'crossing' &&
      hold.reason !== 'live_crossing'
    ) {
      continue;
    }
    const opp = hold.opposingTrain;
    if (!opp || opp.confirmedCleared || opp.status === 'cleared') continue;

    const confirmedPastHere =
      snapshot.timeline.slice(pos + 1).some((st) => Boolean(st.confirmed)) ||
      passingStopPastPos(pos);
    if (confirmedPastHere) continue;

    const entry = snapshot.timeline[pos];
    if (!entry) continue;
    if (gpsClearedStation(entry.lat, entry.lon)) continue;

    const oppStillApproaching = opp.liveArrMin > nowMin - 1 || opp.status === 'approaching';
    const pushesPastDep = opp.liveArrMin > entry.estimatedDepMin - 1 || opp.status === 'approaching';
    const maxHoldHere =
      Math.max(entry.scheduledDepMin, entry.estimatedDepMin) + (pos === 0 ? 40 : 30);
    const withinHoldWindow =
      nowMin >= entry.estimatedArrMin - 0.5 &&
      nowMin <= Math.min(maxHoldHere, opp.liveArrMin + 4);

    if (oppStillApproaching && pushesPastDep && withinHoldWindow) {
      return {
        tripPos: pos,
        stopId: entry.stopId,
        stopName: entry.stopName,
        lat: entry.lat,
        lon: entry.lon,
        reason: hold.reason,
        waitingForTrainNumber: opp.trainNumber,
        waitingForCategory: opp.category,
        waitingForEtaMin: opp.liveArrMin,
        waitingForDelayMin: opp.delayMin,
      };
    }
  }

  return null;
}

/**
 * Computes active crossing/turnaround hold pins across all currently active map trains
 * (memoize by integer minute + liveByTrain so 1 Hz map ticks apply them in O(N) / ~0.01 ms!).
 * Prevents head-on single-track phantom departures (e.g. 3617 leaving Varaždin into late 3620)
 * on HomePage and MapPage, matching TrainPage's hold logic.
 */
export function computeActiveHoldPinsByTrain(
  bundle: ScheduleBundle,
  activeTrains: ActiveMapTrain[],
  dateStr: string,
  nowMin: number,
  liveByTrain: Record<string, LiveTrainTelemetry>,
  alerts: ServiceAlert[] = [],
  railSegments?: RailSegmentsMap | null,
  learned?: LearnedProfilesBundle | null,
): Map<string, ActiveHoldPin> {
  const pins = new Map<string, ActiveHoldPin>();
  for (const tr of activeTrains) {
    if (tr.isCurrentlyBus) continue;
    // Fresh moving passenger GPS always wins over speculative crossing holds
    if (
      tr.passengerGps &&
      !Number.isNaN(Date.parse(tr.passengerGps.updatedAt)) &&
      Date.now() - Date.parse(tr.passengerGps.updatedAt) <= 180_000 &&
      tr.passengerGps.speedKmh !== null &&
      tr.passengerGps.speedKmh >= 10
    ) {
      continue;
    }
    const snap = computeTrainSnapshot(
      bundle,
      tr.tripIndex,
      dateStr,
      nowMin,
      true,
      alerts,
      liveByTrain[tr.trainNumber] ?? null,
      railSegments,
      { includeTrackCoords: false, learned },
    );
    const holds = detectTrainStationHolds(
      bundle,
      tr.tripIndex,
      dateStr,
      nowMin,
      true,
      snap,
      liveByTrain,
    );
    const incoming = detectIncomingTurnaround(
      bundle,
      tr.tripIndex,
      dateStr,
      nowMin,
      true,
      snap,
      liveByTrain,
    );
    const pin = resolveActiveHoldPin(snap, holds, nowMin, true, incoming);
    if (pin) {
      pins.set(tr.trainNumber, pin);
    }
  }
  return pins;
}

export function applyHoldPinsToActiveTrains(
  trains: ActiveMapTrain[],
  pins: Map<string, ActiveHoldPin>,
  lang: 'hr' | 'en' = 'hr',
): ActiveMapTrain[] {
  if (pins.size === 0) return trains;
  return trains.map((tr) => {
    const pin = pins.get(tr.trainNumber);
    if (!pin) return tr;
    // Never pin a train whose own live passenger GPS is moving or has already left the held station
    if (
      tr.passengerGps &&
      !Number.isNaN(Date.parse(tr.passengerGps.updatedAt)) &&
      Date.now() - Date.parse(tr.passengerGps.updatedAt) <= 180_000 &&
      ((tr.passengerGps.speedKmh !== null && tr.passengerGps.speedKmh >= 10) ||
        haversineKm(tr.lat, tr.lon, pin.lat, pin.lon) > 0.35)
    ) {
      return tr;
    }
    return {
      ...tr,
      lat: pin.lat,
      lon: pin.lon,
      bearingDeg: null,
      lastStopName: pin.stopName,
      lastStopLat: pin.lat,
      lastStopLon: pin.lon,
      isCurrentlyBus: false,
      currentPositionLabel:
        lang === 'hr'
          ? `Čeka ${pin.waitingForCategory} ${pin.waitingForTrainNumber} u ${pin.stopName}`
          : `Holding for ${pin.waitingForCategory} ${pin.waitingForTrainNumber} at ${pin.stopName}`,
    };
  });
}
