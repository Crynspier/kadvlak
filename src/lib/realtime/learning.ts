import { parseDateStr } from '../transit/calendar';
import type {
  CompactTrip,
  DayTypeBucket,
  LearnedProfilesBundle,
  LearnedSegmentProfile,
  ScheduleBundle,
  TrainCategory,
  TrainDelayDistributionStats,
} from '../transit/types';

export const MIN_LEARNED_SAMPLES = 4;
export const FULL_CONFIDENCE_SAMPLES = 10;
export const SEGMENT_EWMA_ALPHA = 0.18;
export const TRAIN_EWMA_ALPHA = 0.2;

export function getDayTypeForDateStr(dateStr: string): DayTypeBucket {
  const { weekdayBit } = parseDateStr(dateStr);
  // calendar.ts weekdayBit is 0..6 (Mon=0 .. Fri=4, Sat=5, Sun=6)
  return weekdayBit === 5 || weekdayBit === 6 ? 'weekend' : 'weekday';
}

export function buildSegmentLookupKey(
  fromStopId: string,
  toStopId: string,
  category: TrainCategory | '*',
): string {
  return `${fromStopId}|${toStopId}|${category}`;
}

export function buildSegmentDbKey(
  fromStopId: string,
  toStopId: string,
  category: TrainCategory,
  dayType: DayTypeBucket,
): string {
  return `${fromStopId}|${toStopId}|${category}|${dayType}`;
}

export function buildTrainDbKey(trainNumber: string, dayType: DayTypeBucket): string {
  return `${trainNumber}|${dayType}`;
}

/**
 * Deterministic baseline arrival delay at `posB` given a known confirmed delay `delayA` at `posA`,
 * accounting for scheduled layover dwell recovery (down to 2 min) and the railway rule that
 * early arrivals wait until scheduled departure at intermediate stops.
 *
 * Subtracting this baseline from the actually observed `delayB` isolates the true unexplained
 * segment travel drift (+ slower than timetable / lagana vožnja, - faster than timetable / slack).
 */
export function computeBaselineDelayAtTarget(
  trip: CompactTrip,
  posA: number,
  delayA: number,
  posB: number,
): number {
  if (posB <= posA) return delayA;
  let runningDelay = delayA;

  for (let i = posA; i <= posB; i++) {
    const schedArr = trip.a[i];
    const schedDep = trip.d[i];
    const schedDwell = Math.max(0, schedDep - schedArr);

    const estArr = schedArr + runningDelay;
    if (i === posB) {
      return Math.round(estArr - schedArr);
    }

    let estDep: number;
    if (i === posA) {
      // HŽPP confirms the train's delay upon departure/passage at `posA`,
      // so do NOT subtract scheduled layover dwell at `posA` itself (that would bias hub departures upward!).
      estDep = runningDelay < 0 ? Math.max(estArr, schedDep) : schedDep + runningDelay;
    } else if (runningDelay < 0) {
      estDep = Math.max(estArr, schedDep);
    } else if (runningDelay > 0 && schedDwell > 2) {
      estDep = Math.max(schedDep, estArr + 2);
    } else {
      estDep = Math.max(estArr, schedDep + runningDelay);
    }
    runningDelay = Math.round(estDep - schedDep);
  }

  return runningDelay;
}

export interface EwmaUpdateResult {
  accepted: boolean;
  nextValue: number;
  nextCount: number;
  clampedSample: number;
}

/**
 * Outlier-safe Winsorized EWMA update:
 * - Rejects corrupt/extreme spikes outside [hardMin, hardMax]
 * - Clamps accepted observations into [clampMin, clampMax]
 * - Uses exact running mean for the first 5 samples, then exponential moving average (`alpha`)
 */
export function updateWinsorizedEwma(
  prevValue: number,
  prevCount: number,
  rawSample: number,
  opts: {
    hardMin: number;
    hardMax: number;
    clampMin: number;
    clampMax: number;
    alpha: number;
  },
): EwmaUpdateResult {
  if (!Number.isFinite(rawSample) || rawSample < opts.hardMin || rawSample > opts.hardMax) {
    return {
      accepted: false,
      nextValue: prevValue,
      nextCount: prevCount,
      clampedSample: 0,
    };
  }
  const clamped = Math.max(opts.clampMin, Math.min(opts.clampMax, rawSample));
  const nextCount = prevCount + 1;
  const effAlpha = prevCount < 5 ? 1 / nextCount : opts.alpha;
  const nextValue =
    prevCount <= 0 ? clamped : prevValue * (1 - effAlpha) + clamped * effAlpha;

  return {
    accepted: true,
    nextValue: Math.round(nextValue * 100) / 100,
    nextCount,
    clampedSample: Math.round(clamped * 100) / 100,
  };
}

export function computeLearnedConfidence(
  sampleCount: number,
  minSamples = MIN_LEARNED_SAMPLES,
): number {
  if (sampleCount < minSamples) return 0;
  return Math.min(
    1,
    (sampleCount - (minSamples - 1)) / Math.max(1, FULL_CONFIDENCE_SAMPLES - (minSamples - 1)),
  );
}

export interface LearnedEdgePlan {
  /** Extra learned minutes per arrival edge i (for edge i-1 -> i), length = trip.s.length */
  edgeDeltaMin: number[];
  /** Number of matched learned spans contributing to this trip */
  matchedSpans: number;
  /** Minimum sample count among matched spans (0 if none) */
  minSpanSamples: number;
  /** Sum of applied learned deltas across downstream edges (rounded to 0.1m) */
  totalAppliedDeltaMin: number;
}

/**
 * Computes non-overlapping, confidence-weighted per-edge learned travel-time adjustments
 * for edges strictly AFTER `startAnchorPos` (so confirmed upstream stations are never altered).
 *
 * Supports both adjacent edges (e.g. Vrbovec -> Križevci) AND multi-stop kolodvor-to-kolodvor
 * spans (e.g. Okučani -> Dragalić -> Nova Gradiška), distributing span drift proportionally
 * across intermediate edges by scheduled running time.
 */
export function computeLearnedEdgeAdjustments(
  bundle: ScheduleBundle,
  trip: CompactTrip,
  category: TrainCategory,
  startAnchorPos: number,
  learned?: LearnedProfilesBundle | null,
): LearnedEdgePlan {
  const n = trip.s.length;
  const edgeDeltaMin = new Array<number>(n).fill(0);
  if (!learned || !learned.segments || Object.keys(learned.segments).length === 0) {
    return { edgeDeltaMin, matchedSpans: 0, minSpanSamples: 0, totalAppliedDeltaMin: 0 };
  }

  const lookupSpan = (fromId: string, toId: string): LearnedSegmentProfile | null => {
    const exact = learned.segments[buildSegmentLookupKey(fromId, toId, category)];
    if (exact && exact.samples >= MIN_LEARNED_SAMPLES) return exact;
    const wildcard = learned.segments[buildSegmentLookupKey(fromId, toId, '*')];
    if (wildcard && wildcard.samples >= MIN_LEARNED_SAMPLES) return wildcard;
    return null;
  };

  let matchedSpans = 0;
  let minSpanSamples = Infinity;
  let totalAppliedDeltaMin = 0;

  let u = Math.max(0, startAnchorPos);
  while (u < n - 1) {
    const fromStop = bundle.stops[trip.s[u]];
    let bestV = -1;
    let bestProfile: LearnedSegmentProfile | null = null;

    // Prefer the shortest confident span starting at u (closest granularity), up to 8 stops ahead
    const maxV = Math.min(n - 1, u + 8);
    for (let v = u + 1; v <= maxV; v++) {
      const toStop = bundle.stops[trip.s[v]];
      const prof = lookupSpan(fromStop.id, toStop.id);
      if (prof) {
        bestV = v;
        bestProfile = prof;
        break;
      }
    }

    if (bestV > u && bestProfile) {
      const conf = computeLearnedConfidence(bestProfile.samples);
      const weighted = Math.max(-5, Math.min(15, bestProfile.deltaMin * conf));
      if (Math.abs(weighted) >= 0.4) {
        let totalSchedRun = 0;
        const runs: number[] = [];
        for (let k = u + 1; k <= bestV; k++) {
          const r = Math.max(1, trip.a[k] - trip.d[k - 1]);
          runs.push(r);
          totalSchedRun += r;
        }
        for (let idx = 0; idx < runs.length; idx++) {
          const k = u + 1 + idx;
          edgeDeltaMin[k] = (weighted * runs[idx]) / Math.max(1, totalSchedRun);
        }
        matchedSpans++;
        minSpanSamples = Math.min(minSpanSamples, bestProfile.samples);
        totalAppliedDeltaMin += weighted;
      }
      u = bestV;
    } else {
      u++;
    }
  }

  return {
    edgeDeltaMin,
    matchedSpans,
    minSpanSamples: matchedSpans > 0 ? minSpanSamples : 0,
    totalAppliedDeltaMin: Math.round(totalAppliedDeltaMin * 10) / 10,
  };
}

/**
 * Computes P50 median, P90 percentile, average delay, late share, and 5-bucket
 * punctuality distribution from a list of per-run delay observations (minutes).
 */
export function computeDelayDistributionStats(
  delays: number[],
): TrainDelayDistributionStats | null {
  const valid = delays
    .filter((d) => Number.isFinite(d))
    .map((d) => Math.max(0, Math.round(d)));
  const n = valid.length;
  if (n === 0) return null;

  valid.sort((a, b) => a - b);
  const sum = valid.reduce((acc, v) => acc + v, 0);
  const avgDelayMin = Math.round((sum / n) * 10) / 10;

  const mid = Math.floor(n / 2);
  const medianDelayMin =
    n % 2 === 1 ? valid[mid] : Math.round((valid[mid - 1] + valid[mid]) / 2);

  const p90Idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.9) - 1));
  const p90DelayMin = valid[p90Idx];

  let onTime = 0;
  let d1_5 = 0;
  let d6_15 = 0;
  let d16_30 = 0;
  let d30Plus = 0;
  let lateCount = 0;

  for (const d of valid) {
    if (d <= 0) {
      onTime++;
    } else {
      lateCount++;
      if (d <= 5) d1_5++;
      else if (d <= 15) d6_15++;
      else if (d <= 30) d16_30++;
      else d30Plus++;
    }
  }

  return {
    sampleCount: n,
    avgDelayMin,
    medianDelayMin,
    p90DelayMin,
    latePercent: Math.round((lateCount / n) * 100),
    buckets: {
      onTime: Math.round((onTime / n) * 100),
      d1_5: Math.round((d1_5 / n) * 100),
      d6_15: Math.round((d6_15 / n) * 100),
      d16_30: Math.round((d16_30 / n) * 100),
      d30Plus: Math.round((d30Plus / n) * 100),
    },
  };
}
