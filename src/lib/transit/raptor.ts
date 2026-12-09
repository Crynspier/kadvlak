import {
  classifyTrainCategory,
  isTripActiveOnDate,
  parseDateStr,
} from './calendar';
import { matchAlertsForTripOnDate } from '../alerts/alertMatcher';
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
): TransferRiskLevel {
  const effectiveWait = scheduledWaitMin - incomingDelayMin;
  if (effectiveWait < 2) return 'missed';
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
    maxResults = 40,
    alerts = [],
    simulatedFirstLegDelayMin = 0,
  } = options;

  if (fromStopIdx === toStopIdx) return [];
  if (fromStopIdx < 0 || toStopIdx < 0) return [];
  if (fromStopIdx >= bundle.stops.length || toStopIdx >= bundle.stops.length) return [];

  const { dateNum, weekdayBit } = parseDateStr(dateStr);
  const stopCount = bundle.stops.length;

  // 1. Filter active trips on this date and index stop -> active trips
  const activeTrips: ActiveTripRef[] = [];
  const tripsAtStop: Array<Array<{ activeIdx: number; pos: number }>> = Array.from(
    { length: stopCount },
    () => [],
  );

  for (let i = 0; i < bundle.trips.length; i++) {
    const trip = bundle.trips[i];
    if (!isTripActiveOnDate(trip, dateNum, weekdayBit)) continue;
    const activeIdx = activeTrips.length;
    activeTrips.push({ tripIdx: i, trip });
    for (let pos = 0; pos < trip.s.length; pos++) {
      tripsAtStop[trip.s[pos]].push({ activeIdx, pos });
    }
  }

  if (activeTrips.length === 0) return [];

  // 2. Gather distinct departure times from origin >= departureMin
  const originDepartures = new Set<number>();
  for (const { activeIdx, pos } of tripsAtStop[fromStopIdx]) {
    const trip = activeTrips[activeIdx].trip;
    if (pos < trip.s.length - 1 && trip.d[pos] >= departureMin) {
      originDepartures.add(trip.d[pos]);
    }
  }
  const sortedWaveDeps = Array.from(originDepartures).sort((a, b) => a - b);
  if (sortedWaveDeps.length === 0) return [];

  // Helper: run one RAPTOR pass starting at a specific wave departure time
  function runSingleWave(waveDepMin: number): Backpointer[][] {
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
      const transferSlack = k === 1 ? 0 : minTransferMin;

      for (const [activeIdx, startPos] of earliestBoardPos.entries()) {
        const { tripIdx, trip } = activeTrips[activeIdx];
        let boardedPos = -1;
        let boardedStop = -1;

        for (let pos = startPos; pos < trip.s.length; pos++) {
          const stopIdx = trip.s[pos];

          // Alight if already onboard
          if (boardedPos !== -1) {
            const arrMin = trip.a[pos];
            // Cap unreasonable layovers (> 5h total wait) implicitly by preferring earliest arrival
            if (arrMin < bestArr[k][stopIdx] && arrMin < bestOverall[stopIdx]) {
              bestArr[k][stopIdx] = arrMin;
              bestOverall[stopIdx] = arrMin;
              parent[k][stopIdx] = {
                prevStop: boardedStop,
                tripIdx,
                boardPos: boardedPos,
                alightPos: pos,
                depMin: trip.d[boardedPos],
                arrMin,
              };
              nextMarked.add(stopIdx);
            }
          }

          // Check if we can board (or re-board earlier) at this stop from round k-1
          const prevRoundArr = bestArr[k - 1][stopIdx];
          if (prevRoundArr < 1e9 && pos < trip.s.length - 1) {
            const dep = trip.d[pos];
            const minBoardTime = prevRoundArr + transferSlack;
            // Avoid absurd 6h+ waits at intermediate stations
            const maxBoardTime = k === 1 ? waveDepMin + 2 : prevRoundArr + 240;
            if (dep >= minBoardTime && dep <= maxBoardTime) {
              if (boardedPos === -1 || dep < trip.d[boardedPos]) {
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
  const uniqueBySig = new Map<string, Backpointer[]>();
  for (const waveDep of sortedWaveDeps) {
    const chains = runSingleWave(waveDep);
    for (const chain of chains) {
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
    let dominated = false;
    for (const other of rawChains) {
      if (other === cand) continue;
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
        dateStr,
        bp.depMin,
        bp.arrMin,
      );
      const hasReplacementBus = matchedAlerts.some((a) => a.isReplacementBus);
      const noticeDelay = matchedAlerts.reduce(
        (max, a) => Math.max(max, a.delayMinutes ?? 0),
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
      const scheduledWaitMin = nextLeg.depMin - prevLeg.arrMin;
      const incomingDelayMin = prevLeg.estimatedDelayMin;
      const effectiveWaitMin = scheduledWaitMin - incomingDelayMin;
      const affectedByBus = prevLeg.hasReplacementBus || nextLeg.hasReplacementBus;
      const risk = evaluateTransferRisk(scheduledWaitMin, incomingDelayMin, affectedByBus);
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

  return journeys;
}
