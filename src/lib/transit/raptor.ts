import {
  addDaysToDateStr,
  classifyTrainCategory,
  isTripActiveOnDate,
  parseDateStr,
} from './calendar';
import {
  getAlertDelayMinutesForTrain,
  isAlertReplacementBusForTrain,
  matchAlertsForTripOnDate,
} from '../alerts/alertMatcher';
import type {
  CompactTrip,
  JourneyLeg,
  JourneyOption,
  ScheduleBundle,
  ServiceAlert,
  TransferInfo,
  TransferRiskLevel,
} from './types';

export interface RouteSearchOptions {
  fromStopIdx: number;
  toStopIdx: number;
  dateStr: string;
  departureMin: number;
  minTransferMin?: number;
  maxTransfers?: number;
  maxResults?: number;
  alerts?: ServiceAlert[];
  /** Optional simulated extra delay (minutes) on leg 1 for risk sensitivity check */
  simulatedFirstLegDelayMin?: number;
}

/** Below this scheduled wait a connection is missed/impossible (<2 min): keep offering it, but never let it hide a genuinely non-risky one. */
export const CATCHABLE_TRANSFER_MIN = 2;
/** Minimum transfer buffer (aligned with `evaluateTransferRisk`: > 5 min is no longer `risky`) for a slower fallback option. */
const COMFORTABLE_FALLBACK_TRANSFER_MIN = 6;

const MAJOR_HUB_EXCLUDE_TIMED = new Set([
  'zagreb glavni kolodvor',
  'zagreb zapadni kolodvor',
  'sesvete',
  'maksimir',
  'zaprešić',
  'dugo selo',
  'vinkovci',
]);

const RAIL_TORTUOSITY_FACTOR = 1.18;

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function computeSliceDistanceKm(
  bundle: ScheduleBundle,
  stopIndices: number[],
): number {
  let km = 0;
  for (let i = 1; i < stopIndices.length; i++) {
    const a = bundle.stops[stopIndices[i - 1]];
    const b = bundle.stops[stopIndices[i]];
    if (a && b) {
      km += haversineKm(a.lat, a.lon, b.lat, b.lon) * RAIL_TORTUOSITY_FACTOR;
    }
  }
  return Math.round(km * 10) / 10;
}

export function matchAlertsForTrip(
  bundle: ScheduleBundle,
  trip: CompactTrip,
  stopSliceIndices: number[],
  alerts: ServiceAlert[],
  dateStr?: string,
  depMin?: number,
  arrMin?: number,
): ServiceAlert[] {
  return matchAlertsForTripOnDate(bundle, trip, stopSliceIndices, alerts, dateStr, depMin, arrMin);
}

export function evaluateTransferRisk(
  scheduledWaitMin: number,
  incomingDelayMin: number,
  affectedByBus: boolean,
  isTimedConnection = false,
): TransferRiskLevel {
  const effectiveWait = scheduledWaitMin - incomingDelayMin;
  if (effectiveWait < 2) return 'missed';
  if (isTimedConnection && !affectedByBus && incomingDelayMin <= 0 && effectiveWait <= 5) {
    return 'tight';
  }
  if (effectiveWait <= 5 || (affectedByBus && effectiveWait < 12)) return 'risky';
  if (effectiveWait <= 14 || (affectedByBus && effectiveWait < 25)) return 'tight';
  return 'safe';
}

const RISK_ORDER: Record<TransferRiskLevel, number> = {
  safe: 0,
  tight: 1,
  risky: 2,
  missed: 3,
};

interface Backpointer {
  prevStop: number;
  tripIdx: number;
  boardPos: number;
  alightPos: number;
  depMin: number;
  arrMin: number;
}

interface ActiveTripRef {
  tripIdx: number;
  trip: CompactTrip;
}

/**
 * Multi-hop RAPTOR router (0..maxTransfers) over active trips for a single service day.
 * Scans multiple departure waves from `departureMin` onward and returns a Pareto-clean,
 * chronologically ordered set of journeys (solving cases like Varaždin -> Koprivnica -> Kloštar -> Osijek).
 */
export function findJourneys(
  bundle: ScheduleBundle,
  options: RouteSearchOptions,
): JourneyOption[] {
  const {
    fromStopIdx,
    toStopIdx,
    dateStr,
    departureMin,
    minTransferMin = 0,
    maxTransfers = 3,
    maxResults = Number.POSITIVE_INFINITY,
    alerts = [],
    simulatedFirstLegDelayMin = 0,
  } = options;

  if (fromStopIdx === toStopIdx) return [];
  if (fromStopIdx < 0 || toStopIdx < 0) return [];
  if (fromStopIdx >= bundle.stops.length || toStopIdx >= bundle.stops.length) return [];

  const stopCount = bundle.stops.length;

  // 1. Filter active trips on this date (deduplicating overlapping GTFS variants per train+dep,
  // plus next-day morning trips for overnight connections and prev-day overnight legs when searching early morning)
  interface ShiftedTripRef extends ActiveTripRef {
    shiftMin: number;
    serviceDate: string;
  }
  const activeTrips: ShiftedTripRef[] = [];
  const tripsAtStop: Array<Array<{ activeIdx: number; pos: number }>> = Array.from(
    { length: stopCount },
    () => [],
  );

  let hasOvernightTrip = false;
  const addTripsForDate = (
    svcDate: string,
    shiftMin: number,
    filterFn?: (trip: CompactTrip) => boolean,
  ) => {
    const { dateNum: dn, weekdayBit: wb } = parseDateStr(svcDate);
    const bestByKey = new Map<string, { scoreStops: number; scoreKm: number; tripIdx: number; trip: CompactTrip }>();
    for (let i = 0; i < bundle.trips.length; i++) {
      const trip = bundle.trips[i];
      if (!isTripActiveOnDate(trip, dn, wb)) continue;
      if (filterFn && !filterFn(trip)) continue;
      const key = `${trip.n}|${trip.d[0]}`;
      const prev = bestByKey.get(key);
      if (
        prev &&
        (prev.scoreStops > trip.s.length ||
          (prev.scoreStops === trip.s.length && prev.scoreKm >= trip.km))
      ) {
        continue;
      }
      bestByKey.set(key, { scoreStops: trip.s.length, scoreKm: trip.km, tripIdx: i, trip });
    }
    for (const { tripIdx, trip } of bestByKey.values()) {
      if (shiftMin === 0 && trip.a[trip.a.length - 1] >= 1440) {
        hasOvernightTrip = true;
      }
      const activeIdx = activeTrips.length;
      activeTrips.push({ tripIdx, trip, shiftMin, serviceDate: svcDate });
      for (let pos = 0; pos < trip.s.length; pos++) {
        tripsAtStop[trip.s[pos]].push({ activeIdx, pos });
      }
    }
  };

  if (departureMin < 720) {
    addTripsForDate(addDaysToDateStr(dateStr, -1), -1440, (t) => t.a[t.a.length - 1] >= 1440);
  }
  addTripsForDate(dateStr, 0);
  if (hasOvernightTrip) {
    addTripsForDate(addDaysToDateStr(dateStr, 1), 1440, (t) => t.d[0] < 720);
  }

  if (activeTrips.length === 0) return [];

  // 2. Gather distinct departure times from origin >= departureMin
  const originDepartures = new Set<number>();
  for (const { activeIdx, pos } of tripsAtStop[fromStopIdx]) {
    const { trip, shiftMin } = activeTrips[activeIdx];
    const dep = trip.d[pos] + shiftMin;
    if (pos < trip.s.length - 1 && dep >= departureMin && dep < 1440) {
      originDepartures.add(dep);
    }
  }
  const sortedWaveDeps = Array.from(originDepartures).sort((a, b) => a - b);
  if (sortedWaveDeps.length === 0) return [];

  // Helper: run one RAPTOR pass starting at a specific wave departure time
  function runSingleWave(waveDepMin: number, slackMin: number): Backpointer[][] {
    const rounds = maxTransfers + 1;
    const bestArr: Int32Array[] = Array.from({ length: rounds + 1 }, () =>
      new Int32Array(stopCount).fill(1e9),
    );
    const bestOverall = new Int32Array(stopCount).fill(1e9);
    const parent: Array<Array<Backpointer | null>> = Array.from({ length: rounds + 1 }, () =>
      new Array<Backpointer | null>(stopCount).fill(null),
    );

    bestArr[0][fromStopIdx] = waveDepMin;
    bestOverall[fromStopIdx] = waveDepMin;
    let marked = new Set<number>([fromStopIdx]);

    for (let k = 1; k <= rounds; k++) {
      // Carry forward previous round values
      bestArr[k].set(bestArr[k - 1]);

      // Collect candidate active trips serving any marked stop
      const earliestBoardPos = new Map<number, number>();
      for (const stopIdx of marked) {
        const list = tripsAtStop[stopIdx];
        for (let j = 0; j < list.length; j++) {
          const { activeIdx, pos } = list[j];
          const prevPos = earliestBoardPos.get(activeIdx);
          if (prevPos === undefined || pos < prevPos) {
            earliestBoardPos.set(activeIdx, pos);
          }
        }
      }

      const nextMarked = new Set<number>();
      const transferSlack = k === 1 ? 0 : slackMin;

      for (const [activeIdx, startPos] of earliestBoardPos.entries()) {
        const { tripIdx, trip, shiftMin } = activeTrips[activeIdx];
        let boardedPos = -1;
        let boardedStop = -1;

        for (let pos = startPos; pos < trip.s.length; pos++) {
          const stopIdx = trip.s[pos];

          // Never ride a transfer leg back through a scheduled stop at the origin station
          // (e.g. riding backwards to Osijek at 21:53 only to pass back through Našice at 02:36).
          if (k >= 2 && boardedPos !== -1 && stopIdx === fromStopIdx) {
            break;
          }

          // Alight if already onboard
          if (boardedPos !== -1) {
            const arrMin = trip.a[pos] + shiftMin;
            // Cap unreasonable layovers (> 5h total wait) implicitly by preferring earliest arrival
            if (arrMin < bestArr[k][stopIdx] && arrMin < bestOverall[stopIdx]) {
              bestArr[k][stopIdx] = arrMin;
              bestOverall[stopIdx] = arrMin;
              parent[k][stopIdx] = {
                prevStop: boardedStop,
                tripIdx,
                boardPos: boardedPos,
                alightPos: pos,
                depMin: trip.d[boardedPos] + shiftMin,
                arrMin,
              };
              nextMarked.add(stopIdx);
            }
          }

          // Check if we can board (or re-board at a better transfer stop) from round k-1
          const prevRoundArr = bestArr[k - 1][stopIdx];
          if (prevRoundArr < 1e9 && pos < trip.s.length - 1) {
            const dep = trip.d[pos] + shiftMin;
            const minBoardTime = prevRoundArr + transferSlack;
            // Avoid absurd 6h+ waits at intermediate stations
            const maxBoardTime = k === 1 ? waveDepMin + 2 : prevRoundArr + 240;
            if (dep >= minBoardTime && dep <= maxBoardTime) {
              // Prefer a later boarding stop along this trip when the incoming leg arrived there
              // EARLIER than at the previous candidate stop (eliminates transfer overshoot/backtrack
              // such as riding past Gradec to Vrbovec for a 4m sprint instead of 19m at Gradec).
              const eliminatesOvershoot =
                boardedStop !== -1 && prevRoundArr < bestArr[k - 1][boardedStop];
              if (boardedPos === -1 || dep < trip.d[boardedPos] + shiftMin || eliminatesOvershoot) {
                boardedPos = pos;
                boardedStop = stopIdx;
              }
            }
          }
        }
      }

      if (nextMarked.size === 0) break;
      marked = nextMarked;
    }

    // Reconstruct every distinct valid round solution reaching toStopIdx
    const chains: Backpointer[][] = [];
    for (let k = 1; k <= rounds; k++) {
      if (!parent[k][toStopIdx]) continue;
      const chain: Backpointer[] = [];
      let curStop = toStopIdx;
      let curRound = k;
      let valid = true;
      while (curRound > 0) {
        const bp = parent[curRound][curStop];
        if (!bp) {
          valid = false;
          break;
        }
        chain.push(bp);
        curStop = bp.prevStop;
        curRound--;
      }
      if (valid && curStop === fromStopIdx) {
        chain.reverse();
        chains.push(chain);
      }
    }
    return chains;
  }

  // 3. Collect candidates across all origin departure waves
  const isGamble = (chain: Backpointer[]): boolean =>
    chain.some((bp, i) => i > 0 && bp.depMin - chain[i - 1].arrMin < CATCHABLE_TRANSFER_MIN);
  const isRiskyChain = (chain: Backpointer[]): boolean =>
    chain.some(
      (bp, i) => i > 0 && bp.depMin - chain[i - 1].arrMin < COMFORTABLE_FALLBACK_TRANSFER_MIN,
    );

  const hasBacktrackLoop = (chain: Backpointer[]): boolean => {
    if (chain.length <= 1) return false;
    const earlierBoardStops = new Set<number>([fromStopIdx]);
    for (let i = 1; i < chain.length; i++) {
      earlierBoardStops.add(chain[i - 1].prevStop);
      const bp = chain[i];
      const tripStops = bundle.trips[bp.tripIdx]?.s;
      if (!tripStops) continue;
      for (let p = bp.boardPos + 1; p <= bp.alightPos; p++) {
        if (earlierBoardStops.has(tripStops[p])) {
          return true;
        }
      }
    }
    return false;
  };

  const uniqueBySig = new Map<string, Backpointer[]>();
  for (const waveDep of sortedWaveDeps) {
    const chains = runSingleWave(waveDep, minTransferMin);
    // Earliest-arrival search keeps one label per stop, so a 0-2 min gamble transfer can erase a
    // genuinely comfortable (>5 min) alternative. Re-run with a non-risky buffer only when that happens.
    if (minTransferMin < COMFORTABLE_FALLBACK_TRANSFER_MIN && chains.some(isGamble)) {
      chains.push(...runSingleWave(waveDep, COMFORTABLE_FALLBACK_TRANSFER_MIN));
    }
    for (const chain of chains) {
      if (hasBacktrackLoop(chain)) continue;
      const sig = chain
        .map((bp) => `${bp.tripIdx}:${bp.boardPos}-${bp.alightPos}`)
        .join('|');
      if (!uniqueBySig.has(sig)) {
        uniqueBySig.set(sig, chain);
      }
    }
  }

  // 4. Prune strictly dominated itineraries (same or later departure, same or later arrival, and >= legs)
  const rawChains = Array.from(uniqueBySig.values()).sort(
    (a, b) =>
      a[0].depMin - b[0].depMin ||
      a[a.length - 1].arrMin - b[b.length - 1].arrMin ||
      a.length - b.length,
  );

  const nonDominated: Backpointer[][] = [];
  for (const cand of rawChains) {
    const cDep = cand[0].depMin;
    const cArr = cand[cand.length - 1].arrMin;
    const cRisky = isRiskyChain(cand);
    let dominated = false;
    for (const other of rawChains) {
      if (other === cand) continue;
      // Only allow a slower fallback to survive a gamble connection when the fallback itself is NOT risky
      if (!cRisky && isGamble(other)) continue;
      const oDep = other[0].depMin;
      const oArr = other[other.length - 1].arrMin;
      // Another itinerary departs at or after us, arrives at or before us, and doesn't require more transfers
      const strictlyBetterTime =
        (oDep >= cDep && oArr < cArr) || (oDep > cDep && oArr <= cArr);
      if (strictlyBetterTime && other.length <= cand.length) {
        dominated = true;
        break;
      }
      // Same departure & arrival but fewer transfers
      if (oDep === cDep && oArr === cArr && other.length < cand.length) {
        dominated = true;
        break;
      }
    }
    if (!dominated) {
      nonDominated.push(cand);
    }
  }

  // 5. Hydrate rich JourneyOption records
  const journeys: JourneyOption[] = nonDominated.slice(0, maxResults).map((chain) => {
    const legs: JourneyLeg[] = chain.map((bp, legIndex) => {
      const trip = bundle.trips[bp.tripIdx];
      const stopSliceIndices = trip.s.slice(bp.boardPos, bp.alightPos + 1);
      const distanceKm = computeSliceDistanceKm(bundle, stopSliceIndices);
      const durationMin = Math.max(1, bp.arrMin - bp.depMin);
      const avgSpeedKmh = Math.round((distanceKm / (durationMin / 60)) * 10) / 10;
      const matchedAlerts = matchAlertsForTrip(
        bundle,
        trip,
        stopSliceIndices,
        alerts,
        bp.depMin >= 1440 ? addDaysToDateStr(dateStr, 1) : dateStr,
        bp.depMin >= 1440 ? bp.depMin - 1440 : bp.depMin,
        bp.depMin >= 1440 ? bp.arrMin - 1440 : bp.arrMin,
      );
      const hasReplacementBus = matchedAlerts.some((a) =>
        isAlertReplacementBusForTrain(a, trip.n),
      );
      const noticeDelay = matchedAlerts.reduce(
        (max, a) => Math.max(max, getAlertDelayMinutesForTrain(a, trip.n) ?? 0),
        0,
      );
      const estimatedDelayMin =
        noticeDelay + (legIndex === 0 ? Math.max(0, simulatedFirstLegDelayMin) : 0);

      return {
        tripIndex: bp.tripIdx,
        trainNumber: trip.n,
        category: classifyTrainCategory(trip.n),
        routeName: bundle.routes[trip.r]?.name ?? '',
        fromStopIdx: trip.s[bp.boardPos],
        toStopIdx: trip.s[bp.alightPos],
        fromStopName: bundle.stops[trip.s[bp.boardPos]]?.name ?? '',
        toStopName: bundle.stops[trip.s[bp.alightPos]]?.name ?? '',
        depMin: bp.depMin,
        arrMin: bp.arrMin,
        durationMin,
        stopCount: stopSliceIndices.length,
        distanceKm,
        avgSpeedKmh,
        bikesAllowed: trip.b === 1,
        lowFloor: trip.w === 1,
        bikesStatus: trip.b,
        lowFloorStatus: trip.w,
        stopSliceIndices,
        matchedAlerts,
        hasReplacementBus,
        estimatedDelayMin,
      };
    });

    const transfers: TransferInfo[] = [];
    let worstRisk: TransferRiskLevel | null = null;
    for (let i = 0; i < legs.length - 1; i++) {
      const prevLeg = legs[i];
      const nextLeg = legs[i + 1];
      const prevBp = chain[i];
      const nextBp = chain[i + 1];
      const prevTrip = bundle.trips[prevBp.tripIdx];
      const nextTrip = bundle.trips[nextBp.tripIdx];
      const scheduledWaitMin = nextLeg.depMin - prevLeg.arrMin;
      const incomingDelayMin = prevLeg.estimatedDelayMin;
      const effectiveWaitMin = scheduledWaitMin - incomingDelayMin;
      const affectedByBus = prevLeg.hasReplacementBus || nextLeg.hasReplacementBus;

      // Detect scheduled timed junction connections (e.g. Kloštar, Perković, Zabok):
      // outgoing train dwells >=3 min at a non-urban junction across incoming train's arrival
      // while coming from a distinct upstream branch.
      const nextShiftMin = nextBp.depMin - nextTrip.d[nextBp.boardPos];
      const outArrAtStation = nextTrip.a[nextBp.boardPos] + nextShiftMin;
      const outDwellMin = nextBp.depMin - outArrAtStation;
      const inPrevStop = prevBp.alightPos > 0 ? prevTrip.s[prevBp.alightPos - 1] : -1;
      const outPrevStop = nextBp.boardPos > 0 ? nextTrip.s[nextBp.boardPos - 1] : -1;
      const isMajorHub = MAJOR_HUB_EXCLUDE_TIMED.has(
        prevLeg.toStopName.trim().toLowerCase().replace(/\s+/g, ' '),
      );
      const isTimedConnection =
        !isMajorHub &&
        outDwellMin >= 3 &&
        prevBp.arrMin >= outArrAtStation - 1 &&
        prevBp.arrMin <= nextBp.depMin - 1 &&
        inPrevStop >= 0 &&
        outPrevStop >= 0 &&
        inPrevStop !== outPrevStop;

      const risk = evaluateTransferRisk(
        scheduledWaitMin,
        incomingDelayMin,
        affectedByBus,
        isTimedConnection,
      );
      if (worstRisk === null || RISK_ORDER[risk] > RISK_ORDER[worstRisk]) {
        worstRisk = risk;
      }
      transfers.push({
        stationIdx: prevLeg.toStopIdx,
        stationName: prevLeg.toStopName,
        scheduledWaitMin,
        effectiveWaitMin,
        risk,
        incomingDelayMin,
        affectedByBus,
        ...(isTimedConnection ? { isTimedConnection: true } : {}),
      });
    }

    const depMin = legs[0].depMin;
    const arrMin = legs[legs.length - 1].arrMin;
    const totalDurationMin = Math.max(1, arrMin - depMin);
    const totalDistanceKm =
      Math.round(legs.reduce((sum, l) => sum + l.distanceKm, 0) * 10) / 10;
    const avgSpeedKmh = Math.round((totalDistanceKm / (totalDurationMin / 60)) * 10) / 10;

    return {
      id: legs.map((l) => `${l.trainNumber}@${l.depMin}`).join('_'),
      legs,
      transfers,
      depMin,
      arrMin,
      totalDurationMin,
      totalDistanceKm,
      avgSpeedKmh,
      worstTransferRisk: worstRisk,
      hasReplacementBus: legs.some((l) => l.hasReplacementBus),
      hasDisruption: legs.some((l) => l.matchedAlerts.length > 0),
    };
  });

  // Deduplicate any equal-time/equal-ID chains cleanly so React keys and displayed options stay unique
  const seenIds = new Set<string>();
  return journeys.filter((j) => {
    if (seenIds.has(j.id)) return false;
    seenIds.add(j.id);
    return true;
  });
}
