import {
  classifyTrainCategory,
  normalizeCroatianText,
} from '../transit/calendar';
import type { ResolvedJourneyLeg } from '../transit/journeyTracking';
import { resolveJourneyLegSpec } from '../transit/journeyTracking';
import { findTripForTrainOnDate } from '../transit/position';
import { computeSliceDistanceKm, evaluateTransferRisk } from '../transit/raptor';
import type {
  JourneyLeg,
  JourneyOption,
  ScheduleBundle,
  ServiceAlert,
  TransferInfo,
} from '../transit/types';
import {
  extractAlertTrainInsights,
  formatNoticeText,
  isAlertActiveOnDateAndTime,
  isAlertExpiredOnDate,
  isAlertReplacementBusForTrain,
  matchAlertsForTripOnDate,
} from './alertMatcher';
import {
  classifyDailyNoticeScope,
  computeDailyItemKey,
  formatNoticeDisplayText,
} from './dailyItems';

export type LiveRouteMutationKind =
  | 'replaced_whole_leg'
  | 'split_train_then_bus'
  | 'split_bus_then_train'
  | 'split_midroute_pickup'
  | 'split_replacement_then_original'
  | 'cancelled_no_replacement';

export interface AppliedRouteMutation {
  kind: LiveRouteMutationKind;
  originalTrainNumber: string;
  replacementTrainNumber?: string;
  /** Resolution chain when chained notices occurred (e.g. ["984", "2208", "2210"]) */
  chain?: string[];
  transferStopId?: string;
  transferStopName?: string;
  thenBus?: boolean;
  /** Local Zagreb HH:MM / ISO timestamp when HŽPP notice was first seen */
  firstSeenAt?: string;
  alertId: string;
  note: string;
  summaryHr: string;
  summaryEn: string;
}

export interface CorridorIncidentWarning {
  alertId: string;
  stopName: string;
  stopId: string;
  note: string;
  firstSeenAt?: string;
}

interface RawTrainSwapDirective {
  alertId: string;
  sourceTrain: string;
  targetTrain: string;
  thenBus: boolean;
  /** True for "bus_to_train" notices: source train is a bus up to the handover stop, then passengers continue on targetTrain */
  isBusToTrain?: boolean;
  isBreaking: boolean;
  firstSeenMs: number;
  firstSeenAt?: string;
  origOrder: number;
  note: string;
  /** Raw station names parsed from the directive text (origin/dest of affected segment) */
  rawFromName: string | null;
  rawToName: string | null;
}

interface ResolvedSwapDirective extends RawTrainSwapDirective {
  /** Resolved GTFS stop indices on the source train's trip (when explicitly stated in notice) */
  fromStopIdx: number | null;
  toStopIdx: number | null;
}

function cleanStationToken(raw: string): string {
  return normalizeCroatianText(
    raw
      .replace(/\b(?:stajali[sš]te|staj\.?|stj\.?)\b/gi, ' stajalište ')
      .replace(/\b(?:glavni\s+kolodvor|gl\.?\s*kol\.?|gk)\b/gi, ' glavni kolodvor ')
      .replace(/\b(?:zapadni\s+kol\.?|zap\.?\s*kol\.?)\b/gi, ' zapadni kolodvor ')
      .replace(/\b(?:kolodvor|kol\.?)\b/gi, ' kolodvor ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

/**
 * Matches a free-text Croatian station token from an HŽPP notice strictly against
 * a candidate list of GTFS stop indices (e.g. stops actually visited by the affected train).
 * Restricting to the train's own stop list avoids cross-country false matches.
 */
function matchNoticeStationOnStopList(
  rawName: string | null,
  bundle: ScheduleBundle,
  candidateStopIndices: number[],
): number | null {
  if (!rawName || candidateStopIndices.length === 0) return null;
  const cleaned = cleanStationToken(rawName);
  if (cleaned.length < 3) return null;
  const baseCleaned = cleaned
    .replace(/\b(?:stajaliste|kolodvor|glavni)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let bestIdx: number | null = null;
  let bestScore = 0;

  for (const sIdx of candidateStopIndices) {
    const stop = bundle.stops[sIdx];
    if (!stop) continue;
    const stopNorm = normalizeCroatianText(stop.name);
    const stopBase = stopNorm
      .replace(/\b(?:stajaliste|kolodvor|glavni)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (stopNorm === cleaned) return sIdx;
    if (baseCleaned && stopBase === baseCleaned && stopBase.length >= 3) {
      // Prefer exact "stajalište" match if raw mentioned stajalište/stj.
      const wantsHalt = /\bstajaliste\b/.test(cleaned);
      const isHalt = /\bstajaliste\b/.test(stopNorm);
      const score = wantsHalt === isHalt ? 95 : 85;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = sIdx;
      }
      continue;
    }
    if (
      baseCleaned.length >= 4 &&
      (stopNorm.startsWith(baseCleaned) ||
        baseCleaned.startsWith(stopBase) ||
        stopNorm.includes(` ${baseCleaned}`))
    ) {
      const score = 70;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = sIdx;
      }
    }
  }
  return bestIdx;
}

/**
 * Extracts explicit origin/destination place names for `trainNumber` from a notice bullet, e.g.:
 * - "2313 Zagreb GK 10:58 – Gradec stj. 11:53"
 * - "vlaku 2208 Gradec stajalište 12:01 – Zagreb GK 12:56"
 * - "na relaciji Gradec – Zagreb GK"
 */
function extractSegmentNamesFromBullet(
  bullet: string,
  trainNumber: string,
): { rawFromName: string | null; rawToName: string | null } {
  const formatted = formatNoticeText(bullet);
  const esc = trainNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // Form 1: "<train> PlaceA HH:MM – PlaceB HH:MM"
  const trainTimedRe = new RegExp(
    `(?<!\\d)${esc}(?!\\d)\\s+([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\\- ]{1,34}?)\\s+\\d{2}:\\d{2}\\s*[–-]\\s*([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\\- ]{1,34}?)\\s+\\d{2}:\\d{2}`,
  );
  const m1 = formatted.match(trainTimedRe);
  if (m1) {
    return { rawFromName: m1[1].trim(), rawToName: m1[2].trim() };
  }

  // Form 2: "na relaciji PlaceA – PlaceB"
  const relRe =
    /\bna\s+relaciji\s+([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\- ]{1,34}?)\s*[–-]\s*([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\- ]{1,34}?)(?=[.,;]|$|\s+(?:putnici|vlak|gdje|u\s+))/i;
  const m2 = formatted.match(relRe);
  if (m2) {
    return { rawFromName: m2[1].trim(), rawToName: m2[2].trim() };
  }

  return { rawFromName: null, rawToName: null };
}

/**
 * Collects all train-replacement / mid-route handover directives active on `dateStr`,
 * ordered so the newest / highest-priority instruction wins when HŽPP posts cascading updates.
 */
function collectActiveSwapDirectives(
  bundle: ScheduleBundle,
  alerts: ServiceAlert[],
  dateStr: string,
): ResolvedSwapDirective[] {
  const rawList: RawTrainSwapDirective[] = [];
  let orderCounter = 0;

  for (const alert of alerts) {
    if (isAlertExpiredOnDate(alert, dateStr)) continue;
    if (!isAlertActiveOnDateAndTime(alert, dateStr)) continue;
    const changes = alert.changes && alert.changes.length > 0 ? alert.changes : [alert.summary];

    for (const bullet of changes) {
      const key = computeDailyItemKey(bullet);
      const meta = alert.itemMeta?.[key];
      const scope = meta?.scope ?? classifyDailyNoticeScope(bullet);
      const isBreaking = alert.category === 'disruption' || scope === 'breaking';
      const firstSeenMs = meta?.firstSeenAt ? Date.parse(meta.firstSeenAt) : 0;

      // Extract train-level chips from this single bullet
      const singleAlert: ServiceAlert = {
        ...alert,
        changes: [bullet],
        summary: bullet,
      };
      const insights = extractAlertTrainInsights(singleAlert);
      for (const chip of insights.chips) {
        if (
          (chip.kind !== 'replaced_by_train' && chip.kind !== 'bus_to_train') ||
          !chip.targetTrainNumber
        ) {
          continue;
        }
        const isBusToTrain = chip.kind === 'bus_to_train';
        // For bus_to_train ("932 Bjelovar 08:51 - Gradec stj. 09:27 ... vlakom 2232 Gradec stj. 10:42 - Zagreb GK 11:37"),
        // the ONWARD TRAIN replacement segment is the target train's segment (Gradec -> Zagreb GK), or if omitted,
        // starts at the end of the bus segment (rawToName of sourceTrain)!
        let { rawFromName, rawToName } = isBusToTrain
          ? extractSegmentNamesFromBullet(bullet, chip.targetTrainNumber)
          : extractSegmentNamesFromBullet(bullet, chip.trainNumber);
        if (isBusToTrain && !rawFromName) {
          const busSeg = extractSegmentNamesFromBullet(bullet, chip.trainNumber);
          if (busSeg.rawToName) {
            rawFromName = busSeg.rawToName;
          }
        }
        rawList.push({
          alertId: alert.id,
          sourceTrain: chip.trainNumber,
          targetTrain: chip.targetTrainNumber,
          thenBus: Boolean(chip.thenBus),
          isBusToTrain,
          isBreaking,
          firstSeenMs: Number.isNaN(firstSeenMs) ? 0 : firstSeenMs,
          firstSeenAt: meta?.firstSeenAt,
          origOrder: orderCounter++,
          note: formatNoticeDisplayText(bullet),
          rawFromName,
          rawToName,
        });
      }
    }
  }

  // Sort newest first; breaking before non-breaking when timestamps are unavailable;
  // earlier HŽPP bullet index wins ties (HŽPP prepends fresh breaking notices at top).
  rawList.sort((a, b) => {
    if (a.firstSeenMs !== b.firstSeenMs) return b.firstSeenMs - a.firstSeenMs;
    if (a.isBreaking !== b.isBreaking) return a.isBreaking ? -1 : 1;
    return a.origOrder - b.origOrder;
  });

  // Resolve GTFS stop indices against each source train's actual trip stops
  const resolved: ResolvedSwapDirective[] = [];
  for (const d of rawList) {
    const srcMatch = findTripForTrainOnDate(bundle, d.sourceTrain, dateStr);
    const tgtMatch = findTripForTrainOnDate(bundle, d.targetTrain, dateStr);
    if (!srcMatch || !tgtMatch || !tgtMatch.activeToday) continue;

    let fromStopIdx = matchNoticeStationOnStopList(d.rawFromName, bundle, srcMatch.trip.s);
    let toStopIdx = matchNoticeStationOnStopList(d.rawToName, bundle, srcMatch.trip.s);

    // Ensure resolved segment follows forward order on source train; otherwise clear
    if (fromStopIdx !== null && toStopIdx !== null) {
      const fPos = srcMatch.trip.s.indexOf(fromStopIdx);
      const tPos = srcMatch.trip.s.indexOf(toStopIdx);
      if (fPos < 0 || tPos < 0 || fPos >= tPos) {
        fromStopIdx = null;
        toStopIdx = null;
      }
    }
    resolved.push({ ...d, fromStopIdx, toStopIdx });
  }

  return resolved;
}

/**
 * Resolves cascading swap chains (e.g. 984 -> 2208, and later 2208 -> 2210)
 * on a specific stop pair `(reqFromIdx, reqToIdx)` with cycle protection.
 */
function resolveChainedTarget(
  bundle: ScheduleBundle,
  directives: ResolvedSwapDirective[],
  sourceTrain: string,
  reqFromIdx: number,
  reqToIdx: number,
  dateStr: string,
): {
  directive: ResolvedSwapDirective;
  finalTrain: string;
  chain: string[];
  targetLeg: ResolvedJourneyLeg;
} | null {
  const firstDir = directives.find((d) => {
    if (d.sourceTrain !== sourceTrain) return false;
    // If directive specifies a sub-segment, make sure it overlaps our requested slice
    if (d.fromStopIdx !== null && d.toStopIdx !== null) {
      const srcTrip = findTripForTrainOnDate(bundle, sourceTrain, dateStr)?.trip;
      if (srcTrip) {
        const reqF = srcTrip.s.indexOf(reqFromIdx);
        const reqT = srcTrip.s.indexOf(reqToIdx);
        const dirF = srcTrip.s.indexOf(d.fromStopIdx);
        const dirT = srcTrip.s.indexOf(d.toStopIdx);
        if (reqF >= 0 && reqT > reqF && dirF >= 0 && dirT > dirF) {
          if (dirT <= reqF || dirF >= reqT) return false;
        }
      }
    }
    return true;
  });
  if (!firstDir) return null;

  const fromId = bundle.stops[reqFromIdx]?.id;
  const toId = bundle.stops[reqToIdx]?.id;
  if (!fromId || !toId) return null;

  // Walk chain up to depth 3 (e.g. 984 -> 2208 -> 2210)
  const visited = new Set<string>([sourceTrain]);
  const chain = [sourceTrain];
  let currentTrain = firstDir.targetTrain;
  let activeDir = firstDir;
  let bestTargetLeg: ResolvedJourneyLeg | null = null;

  for (let depth = 0; depth < 3; depth++) {
    if (visited.has(currentTrain)) break;
    visited.add(currentTrain);
    chain.push(currentTrain);

    const candLeg = resolveJourneyLegSpec(
      bundle,
      { trainNumber: currentTrain, fromStopId: fromId, toStopId: toId },
      dateStr,
    );
    if (candLeg && candLeg.activeToday) {
      bestTargetLeg = candLeg;
    }

    // Check if `currentTrain` itself was subsequently superseded by a newer directive
    const nextDir = directives.find(
      (d) => d.sourceTrain === currentTrain && !visited.has(d.targetTrain),
    );
    if (!nextDir) break;
    currentTrain = nextDir.targetTrain;
    activeDir = nextDir;
  }

  if (!bestTargetLeg) return null;
  return {
    directive: activeDir,
    finalTrain: bestTargetLeg.spec.trainNumber,
    chain,
    targetLeg: bestTargetLeg,
  };
}

/**
 * Finds the best shared transfer stop between `sourceTrip` and `targetTrain` when a swap
 * affects only part of the passenger's requested journey slice (e.g. 931 Zagreb->Bjelovar
 * replaced by 2207 on Zagreb->Gradec stj. + bus 931 on Gradec stj.->Bjelovar, OR 2208
 * Koprivnica->Zagreb terminated at Gradec stj. and picked up by 2210 Gradec stj.->Zagreb).
 */
function trySplitLegByDirective(
  bundle: ScheduleBundle,
  leg: ResolvedJourneyLeg,
  directive: ResolvedSwapDirective,
  directives: ResolvedSwapDirective[],
  alerts: ServiceAlert[],
  dateStr: string,
): { legs: ResolvedJourneyLeg[]; mutation: AppliedRouteMutation } | null {
  const srcSlice = leg.stopSliceIndices;
  const srcFromIdx = leg.fromStopIdx;
  const srcToIdx = leg.toStopIdx;
  const srcFromId = bundle.stops[srcFromIdx]?.id;
  const srcToId = bundle.stops[srcToIdx]?.id;
  if (!srcFromId || !srcToId) return null;

  // Case 0: bus_to_train (e.g. 932 is BUS Bjelovar -> Gradec, then onward TRAIN 2232 Gradec -> Zagreb GK)
  if (directive.isBusToTrain && directive.fromStopIdx !== null) {
    const handoverIdx = directive.fromStopIdx;
    const handoverStop = bundle.stops[handoverIdx];
    const srcHandoverPos = srcSlice.indexOf(handoverIdx);

    // If passenger's entire requested slice finishes AT or BEFORE handoverIdx (e.g. Bjelovar -> Gradec),
    // it stays purely on Bus 932 (no onward train leg needed).
    if (srcHandoverPos === srcSlice.length - 1) {
      return null;
    }

    // If passenger starts BEFORE handoverIdx and continues AFTER handoverIdx (e.g. Bjelovar -> Zagreb GK),
    // split automatically into Leg 1 = Bus 932 (from -> Gradec) + Leg 2 = Train 2232 (Gradec -> to)!
    if (handoverStop && srcHandoverPos > 0 && srcHandoverPos < srcSlice.length - 1) {
      const part1BusLeg = resolveJourneyLegSpec(
        bundle,
        {
          trainNumber: leg.spec.trainNumber,
          fromStopId: srcFromId,
          toStopId: handoverStop.id,
        },
        dateStr,
      );
      const part2TrainChain = resolveChainedTarget(
        bundle,
        directives,
        leg.spec.trainNumber,
        handoverIdx,
        srcToIdx,
        dateStr,
      );
      if (part1BusLeg && part2TrainChain) {
        return {
          legs: [part1BusLeg, part2TrainChain.targetLeg],
          mutation: {
            kind: 'split_bus_then_train',
            originalTrainNumber: leg.spec.trainNumber,
            replacementTrainNumber: part2TrainChain.finalTrain,
            chain: part2TrainChain.chain,
            transferStopId: handoverStop.id,
            transferStopName: handoverStop.name,
            firstSeenAt: part2TrainChain.directive.firstSeenAt,
            alertId: part2TrainChain.directive.alertId,
            note: part2TrainChain.directive.note,
            summaryHr: `Vlak ${leg.spec.trainNumber} do ${handoverStop.name} vozi kao zamjenski autobus, a od ${handoverStop.name} ruta je automatski nastavljena vlakom ${part2TrainChain.finalTrain}.`,
            summaryEn: `Train ${leg.spec.trainNumber} runs as a replacement bus to ${handoverStop.name}, and from ${handoverStop.name} the route automatically continues on train ${part2TrainChain.finalTrain}.`,
          },
        };
      }
    }

    // If passenger boards AT or AFTER handoverIdx (e.g. Gradec -> Zagreb GK or Vrbovec -> Zagreb GK),
    // swap directly onto the onward train 2232!
    const srcTrip = leg.trip;
    const tripHandoverPos = srcTrip.s.indexOf(handoverIdx);
    const tripBoardPos = srcTrip.s.indexOf(srcFromIdx);
    if (tripHandoverPos >= 0 && tripBoardPos >= tripHandoverPos) {
      const directOnward = resolveChainedTarget(
        bundle,
        directives,
        leg.spec.trainNumber,
        srcFromIdx,
        srcToIdx,
        dateStr,
      );
      if (directOnward) {
        return {
          legs: [directOnward.targetLeg],
          mutation: {
            kind: 'replaced_whole_leg',
            originalTrainNumber: leg.spec.trainNumber,
            replacementTrainNumber: directOnward.finalTrain,
            chain: directOnward.chain,
            firstSeenAt: directOnward.directive.firstSeenAt,
            alertId: directOnward.directive.alertId,
            note: directOnward.directive.note,
            summaryHr: `Od ${handoverStop?.name ?? ''} putnici vlaka ${leg.spec.trainNumber} nastavljaju vlakom ${directOnward.finalTrain}: ruta je automatski ažurirana.`,
            summaryEn: `From ${handoverStop?.name ?? ''} passengers of train ${leg.spec.trainNumber} continue on train ${directOnward.finalTrain}: route automatically updated.`,
          },
        };
      }
    }
    return null;
  }

  // Case 1: Full requested slice is directly covered by the replacement train (following any chain)
  const fullChain = resolveChainedTarget(
    bundle,
    directives,
    leg.spec.trainNumber,
    srcFromIdx,
    srcToIdx,
    dateStr,
  );
  if (
    fullChain &&
    // Ensure directive isn't strictly a shorter prefix ending BEFORE the user's destination
    !(
      directive.toStopIdx !== null &&
      directive.toStopIdx !== srcToIdx &&
      srcSlice.includes(directive.toStopIdx)
    ) &&
    !(
      directive.fromStopIdx !== null &&
      directive.fromStopIdx !== srcFromIdx &&
      srcSlice.includes(directive.fromStopIdx)
    )
  ) {
    const chainLabel =
      fullChain.chain.length > 2
        ? `${fullChain.chain[0]} → ${fullChain.finalTrain}`
        : `${leg.spec.trainNumber} → ${fullChain.finalTrain}`;
    return {
      legs: [fullChain.targetLeg],
      mutation: {
        kind: 'replaced_whole_leg',
        originalTrainNumber: leg.spec.trainNumber,
        replacementTrainNumber: fullChain.finalTrain,
        chain: fullChain.chain,
        firstSeenAt: fullChain.directive.firstSeenAt,
        alertId: fullChain.directive.alertId,
        note: fullChain.directive.note,
        summaryHr: `Vlak ${leg.spec.trainNumber} ne prometuje na ovoj dionici: ruta je automatski prebačena na zamjenski vlak ${fullChain.finalTrain} (${chainLabel}).`,
        summaryEn: `Train ${leg.spec.trainNumber} is not operating on this section: route automatically updated to replacement train ${fullChain.finalTrain} (${chainLabel}).`,
      },
    };
  }

  // Case 2: Directive replaces the FIRST part of the passenger's journey (srcFromIdx -> transferIdx)
  // and the passenger continues from transferIdx -> srcToIdx by bus or remaining service (e.g. 931: 2207 to Gradec + bus 931 to Bjelovar)
  if (
    directive.toStopIdx !== null &&
    directive.toStopIdx !== srcToIdx &&
    srcSlice.includes(directive.toStopIdx) &&
    directive.toStopIdx !== srcFromIdx
  ) {
    const transferIdx = directive.toStopIdx;
    const transferStop = bundle.stops[transferIdx];
    if (transferStop) {
      const part1Chain = resolveChainedTarget(
        bundle,
        directives,
        leg.spec.trainNumber,
        srcFromIdx,
        transferIdx,
        dateStr,
      );
      const part2Leg = resolveJourneyLegSpec(
        bundle,
        {
          trainNumber: leg.spec.trainNumber,
          fromStopId: transferStop.id,
          toStopId: srcToId,
        },
        dateStr,
      );
      if (part1Chain && part2Leg) {
        const part2HasBus =
          directive.thenBus ||
          alerts.some(
            (a) =>
              !isAlertExpiredOnDate(a, dateStr) &&
              isAlertReplacementBusForTrain(a, leg.spec.trainNumber),
          );
        return {
          legs: [part1Chain.targetLeg, part2Leg],
          mutation: {
            kind: part2HasBus ? 'split_train_then_bus' : 'split_replacement_then_original',
            originalTrainNumber: leg.spec.trainNumber,
            replacementTrainNumber: part1Chain.finalTrain,
            chain: part1Chain.chain,
            transferStopId: transferStop.id,
            transferStopName: transferStop.name,
            thenBus: part2HasBus,
            firstSeenAt: part1Chain.directive.firstSeenAt,
            alertId: part1Chain.directive.alertId,
            note: part1Chain.directive.note,
            summaryHr: part2HasBus
              ? `Vlak ${leg.spec.trainNumber} izostaje do ${transferStop.name}: ruta je automatski ažurirana na vlak ${part1Chain.finalTrain} do ${transferStop.name} i zamjenski autobus dalje.`
              : `Vlak ${leg.spec.trainNumber} zamijenjen je vlakom ${part1Chain.finalTrain} do ${transferStop.name}, odakle nastavlja prema odredištu.`,
            summaryEn: part2HasBus
              ? `Train ${leg.spec.trainNumber} is cancelled to ${transferStop.name}: route automatically updated to train ${part1Chain.finalTrain} to ${transferStop.name} + replacement bus onwards.`
              : `Train ${leg.spec.trainNumber} replaced by train ${part1Chain.finalTrain} to ${transferStop.name}, continuing onwards from there.`,
          },
        };
      }
    }
  }

  // Case 3: Directive takes over MID-ROUTE from transferIdx -> srcToIdx
  // (e.g. passenger on Koprivnica -> Zagreb on 2208, which stops at Gradec stj. and 2210/986 picks up passengers to Zagreb GK)
  if (
    directive.fromStopIdx !== null &&
    directive.fromStopIdx !== srcFromIdx &&
    srcSlice.includes(directive.fromStopIdx) &&
    directive.fromStopIdx !== srcToIdx
  ) {
    const transferIdx = directive.fromStopIdx;
    const transferStop = bundle.stops[transferIdx];
    if (transferStop) {
      const part1Leg = resolveJourneyLegSpec(
        bundle,
        {
          trainNumber: leg.spec.trainNumber,
          fromStopId: srcFromId,
          toStopId: transferStop.id,
        },
        dateStr,
      );
      const part2Chain = resolveChainedTarget(
        bundle,
        directives,
        leg.spec.trainNumber,
        transferIdx,
        srcToIdx,
        dateStr,
      );
      if (part1Leg && part2Chain) {
        return {
          legs: [part1Leg, part2Chain.targetLeg],
          mutation: {
            kind: 'split_midroute_pickup',
            originalTrainNumber: leg.spec.trainNumber,
            replacementTrainNumber: part2Chain.finalTrain,
            chain: part2Chain.chain,
            transferStopId: transferStop.id,
            transferStopName: transferStop.name,
            firstSeenAt: part2Chain.directive.firstSeenAt,
            alertId: part2Chain.directive.alertId,
            note: part2Chain.directive.note,
            summaryHr: `Vlak ${leg.spec.trainNumber} prekida vožnju kod ${transferStop.name}: ruta je automatski ažurirana s nastavkom vlakom ${part2Chain.finalTrain} od ${transferStop.name}.`,
            summaryEn: `Train ${leg.spec.trainNumber} terminates at ${transferStop.name}: route automatically updated to continue by train ${part2Chain.finalTrain} from ${transferStop.name}.`,
          },
        };
      }
    }
  }

  return null;
}

/**
 * Finds breaking station/corridor incidents (e.g. "Zbog izvanrednog događaja na području kolodvora Gradec...")
 * that intersect any stop along `stopIndices`.
 */
export function findCorridorIncidentsForStops(
  bundle: ScheduleBundle,
  stopIndices: number[],
  alerts: ServiceAlert[],
  dateStr: string,
): CorridorIncidentWarning[] {
  if (stopIndices.length === 0 || alerts.length === 0) return [];
  const warnings: CorridorIncidentWarning[] = [];
  const seen = new Set<string>();

  const areaRe =
    /\bna\s+podru[cč]ju\s+(?:kolodvora|stajali[sš]ta)\s+([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\- ]{2,30}?)(?=\s+(?:mogu[cć]|do[sš]lo|promet|vlak|zbog|je|su)|[.,;]|$)/i;

  for (const alert of alerts) {
    if (isAlertExpiredOnDate(alert, dateStr)) continue;
    if (!isAlertActiveOnDateAndTime(alert, dateStr)) continue;
    const changes = alert.changes && alert.changes.length > 0 ? alert.changes : [alert.summary];

    for (const bullet of changes) {
      const key = computeDailyItemKey(bullet);
      const meta = alert.itemMeta?.[key];
      const scope = meta?.scope ?? classifyDailyNoticeScope(bullet);
      if (scope !== 'breaking' && alert.category !== 'disruption') continue;

      const m = formatNoticeText(bullet).match(areaRe);
      if (!m) continue;
      const matchedIdx = matchNoticeStationOnStopList(m[1].trim(), bundle, stopIndices);
      if (matchedIdx === null) continue;
      const stop = bundle.stops[matchedIdx];
      if (!stop) continue;

      const dedupKey = `${stop.id}|${key}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      warnings.push({
        alertId: alert.id,
        stopId: stop.id,
        stopName: stop.name,
        note: formatNoticeDisplayText(bullet),
        firstSeenAt: meta?.firstSeenAt,
      });
    }
  }

  return warnings;
}

/**
 * Automatically applies active HŽPP disruption mutations to a resolved journey's legs (for JourneyPage).
 * Returns the real operating legs (replacing cancelled legs or splitting mid-route / train+bus legs),
 * plus transparent mutation summaries and any intersecting breaking corridor incidents.
 */
export function applyLiveMutationsToJourneyLegs(
  bundle: ScheduleBundle,
  baseLegs: ResolvedJourneyLeg[],
  alerts: ServiceAlert[],
  dateStr: string,
): {
  legs: ResolvedJourneyLeg[];
  mutations: AppliedRouteMutation[];
  corridorIncidents: CorridorIncidentWarning[];
} {
  if (baseLegs.length === 0 || alerts.length === 0) {
    return { legs: baseLegs, mutations: [], corridorIncidents: [] };
  }

  const directives = collectActiveSwapDirectives(bundle, alerts, dateStr);
  const nextLegs: ResolvedJourneyLeg[] = [];
  const mutations: AppliedRouteMutation[] = [];

  for (const leg of baseLegs) {
    const matchingDir = directives.find((d) => d.sourceTrain === leg.spec.trainNumber);
    if (matchingDir) {
      const applied = trySplitLegByDirective(
        bundle,
        leg,
        matchingDir,
        directives,
        alerts,
        dateStr,
      );
      if (applied) {
        nextLegs.push(...applied.legs);
        mutations.push(applied.mutation);
        continue;
      }
    }
    nextLegs.push(leg);
  }

  // Collect all stops along the resulting journey to check for breaking station/corridor incidents
  const allStopIndices = Array.from(new Set(nextLegs.flatMap((l) => l.stopSliceIndices)));
  const corridorIncidents = findCorridorIncidentsForStops(bundle, allStopIndices, alerts, dateStr);

  return { legs: nextLegs, mutations, corridorIncidents };
}

function resolvedLegToJourneyLeg(
  bundle: ScheduleBundle,
  leg: ResolvedJourneyLeg,
  alerts: ServiceAlert[],
  dateStr: string,
): JourneyLeg {
  const depMin = leg.trip.d[leg.boardPos];
  const arrMin = leg.trip.a[leg.alightPos];
  const durationMin = Math.max(0, arrMin - depMin);
  const avgSpeedKmh =
    durationMin > 0 ? Math.round((leg.distanceKm / (durationMin / 60)) * 10) / 10 : 0;
  const matchedAlerts = matchAlertsForTripOnDate(
    bundle,
    leg.trip,
    leg.stopSliceIndices,
    alerts,
    dateStr,
    depMin,
    arrMin,
  );
  const hasReplacementBus = matchedAlerts.some((a) =>
    isAlertReplacementBusForTrain(a, leg.trip.n),
  );
  return {
    tripIndex: leg.tripIndex,
    trainNumber: leg.trip.n,
    category: classifyTrainCategory(leg.trip.n),
    routeName: bundle.routes[leg.trip.r]?.name ?? '',
    fromStopIdx: leg.fromStopIdx,
    toStopIdx: leg.toStopIdx,
    fromStopName: bundle.stops[leg.fromStopIdx]?.name ?? '',
    toStopName: bundle.stops[leg.toStopIdx]?.name ?? '',
    depMin,
    arrMin,
    durationMin,
    stopCount: leg.stopSliceIndices.length,
    distanceKm: leg.distanceKm,
    avgSpeedKmh,
    bikesAllowed: leg.trip.b === 1,
    lowFloor: leg.trip.w === 1,
    bikesStatus: leg.trip.b,
    lowFloorStatus: leg.trip.w,
    stopSliceIndices: leg.stopSliceIndices,
    matchedAlerts,
    hasReplacementBus,
    estimatedDelayMin: 0,
  };
}

export interface LiveMutatedJourneyOption extends JourneyOption {
  /** Present when an active HŽPP emergency notice automatically updated this option today */
  liveMutations?: AppliedRouteMutation[];
}

/**
 * Automatically applies active HŽPP disruption mutations to RoutePage journey search results:
 * - Split journeys (e.g. 931 -> 2207 + Bus 931, or mid-route pickup 2208 -> 2208 + 2210)
 *   are morphed in-place into their actual 2-leg reality with accurate times and transfers.
 * - Whole-leg replacements are morphed in-place UNLESS the replacement train is already present
 *   as its own identical card in `journeys` (avoiding duplicate cards while keeping the cancelled
 *   original clearly crossed out with a pointer to the operating replacement!).
 */
export function applyLiveMutationsToJourneyOptions(
  bundle: ScheduleBundle,
  journeys: JourneyOption[],
  alerts: ServiceAlert[],
  dateStr: string,
): {
  journeys: LiveMutatedJourneyOption[];
  corridorIncidents: CorridorIncidentWarning[];
} {
  if (journeys.length === 0 || alerts.length === 0) {
    return { journeys, corridorIncidents: [] };
  }

  const directives = collectActiveSwapDirectives(bundle, alerts, dateStr);
  const allStopIndices = Array.from(
    new Set(journeys.flatMap((j) => j.legs.flatMap((l) => l.stopSliceIndices))),
  );
  const corridorIncidents = findCorridorIncidentsForStops(bundle, allStopIndices, alerts, dateStr);

  if (directives.length === 0) {
    return { journeys, corridorIncidents };
  }

  // Track existing direct/multi-leg train signatures so whole-leg swaps don't create duplicate cards
  const existingSignatures = new Set(
    journeys.map((j) =>
      j.legs.map((l) => `${l.trainNumber}:${l.fromStopIdx}:${l.toStopIdx}`).join('|'),
    ),
  );

  const out: LiveMutatedJourneyOption[] = [];

  for (const journey of journeys) {
    const hasAffectedLeg = journey.legs.some((l) =>
      directives.some((d) => d.sourceTrain === l.trainNumber),
    );
    if (!hasAffectedLeg) {
      out.push(journey);
      continue;
    }

    const baseResolved: ResolvedJourneyLeg[] = [];
    let allResolved = true;
    for (const l of journey.legs) {
      const fromId = bundle.stops[l.fromStopIdx]?.id;
      const toId = bundle.stops[l.toStopIdx]?.id;
      if (!fromId || !toId) {
        allResolved = false;
        break;
      }
      const r = resolveJourneyLegSpec(
        bundle,
        { trainNumber: l.trainNumber, fromStopId: fromId, toStopId: toId },
        dateStr,
      );
      if (!r) {
        allResolved = false;
        break;
      }
      baseResolved.push(r);
    }
    if (!allResolved) {
      out.push(journey);
      continue;
    }

    const applied = applyLiveMutationsToJourneyLegs(bundle, baseResolved, alerts, dateStr);
    if (applied.mutations.length === 0) {
      out.push(journey);
      continue;
    }

    // Build mutated legs
    const newLegs = applied.legs.map((rl) => resolvedLegToJourneyLeg(bundle, rl, alerts, dateStr));
    // For split_train_then_bus / split_bus_then_train, ensure bus flag is set on the bus leg only
    for (const m of applied.mutations) {
      if (m.kind === 'split_train_then_bus' && m.transferStopId) {
        for (const nl of newLegs) {
          if (
            nl.trainNumber === m.originalTrainNumber &&
            bundle.stops[nl.fromStopIdx]?.id === m.transferStopId
          ) {
            nl.hasReplacementBus = true;
          }
        }
      } else if (m.kind === 'split_bus_then_train' && m.transferStopId) {
        for (const nl of newLegs) {
          if (
            nl.trainNumber === m.originalTrainNumber &&
            bundle.stops[nl.toStopIdx]?.id === m.transferStopId
          ) {
            nl.hasReplacementBus = true;
          }
        }
      }
    }

    // Verify chronological feasibility across all resulting transfers:
    // if replacing Leg i moves its arrival PAST Leg i+1's departure (except a paired split_train_then_bus
    // where the replacement bus holds for the incoming replacement train), never emit a time-travel route!
    let chronologicallyValid = true;
    for (let i = 0; i < newLegs.length - 1; i++) {
      const inc = newLegs[i];
      const outL = newLegs[i + 1];
      const isPairedBusHold = applied.mutations.some(
        (m) =>
          m.kind === 'split_train_then_bus' &&
          m.transferStopId === bundle.stops[inc.toStopIdx]?.id &&
          outL.hasReplacementBus,
      );
      if (!isPairedBusHold && outL.depMin < inc.arrMin + 2) {
        chronologicallyValid = false;
        break;
      }
    }
    if (!chronologicallyValid) {
      out.push(journey);
      continue;
    }

    const newSig = newLegs
      .map((l) => `${l.trainNumber}:${l.fromStopIdx}:${l.toStopIdx}`)
      .join('|');
    const isPureWholeSwap = applied.mutations.every((m) => m.kind === 'replaced_whole_leg');
    // If the replacement train is already listed right below in the route results, keep the original
    // card as-is (where RoutePage already marks it crossed-out "Izostaje → 2210") instead of duplicating 2210!
    if (isPureWholeSwap && existingSignatures.has(newSig)) {
      out.push(journey);
      continue;
    }
    existingSignatures.add(newSig);

    const newTransfers: TransferInfo[] = [];
    for (let i = 0; i < newLegs.length - 1; i++) {
      const inc = newLegs[i];
      const outL = newLegs[i + 1];
      const waitMin = Math.max(0, outL.depMin - inc.arrMin);
      const busAtTransfer = inc.hasReplacementBus || outL.hasReplacementBus;
      newTransfers.push({
        stationIdx: inc.toStopIdx,
        stationName: bundle.stops[inc.toStopIdx]?.name ?? '',
        scheduledWaitMin: waitMin,
        effectiveWaitMin: waitMin,
        risk: evaluateTransferRisk(waitMin, 0, busAtTransfer),
        incomingDelayMin: 0,
        affectedByBus: busAtTransfer,
      });
    }

    const depMin = newLegs[0].depMin;
    const arrMin = newLegs[newLegs.length - 1].arrMin;
    const totalDurationMin = Math.max(0, arrMin - depMin);
    const totalDistanceKm =
      Math.round(newLegs.reduce((sum, l) => sum + l.distanceKm, 0) * 10) / 10;
    const avgSpeedKmh =
      totalDurationMin > 0
        ? Math.round((totalDistanceKm / (totalDurationMin / 60)) * 10) / 10
        : 0;
    const riskOrder = { safe: 0, tight: 1, risky: 2, missed: 3 } as const;
    const worstTransferRisk =
      newTransfers.length > 0
        ? newTransfers.reduce<NonNullable<JourneyOption['worstTransferRisk']>>(
            (acc, tr) => (riskOrder[tr.risk] > riskOrder[acc] ? tr.risk : acc),
            'safe',
          )
        : null;

    out.push({
      ...journey,
      id: `${journey.id}~mut`,
      legs: newLegs,
      transfers: newTransfers,
      depMin,
      arrMin,
      totalDurationMin,
      totalDistanceKm,
      avgSpeedKmh,
      worstTransferRisk,
      hasReplacementBus: newLegs.some((l) => l.hasReplacementBus),
      hasDisruption: true,
      liveMutations: applied.mutations,
    });
  }

  // Re-sort chronologically after live departure times changed
  out.sort((a, b) => a.depMin - b.depMin || a.arrMin - b.arrMin);
  return { journeys: out, corridorIncidents };
}

/**
 * Inspects a single train (e.g. on TrainPage) to compute its full auto-mutated journey legs
 * from origin to destination so TrainPage can show the exact break point & direct live tracking link.
 */
export function getLiveMutationForTrain(
  bundle: ScheduleBundle,
  trainNumber: string,
  tripIndex: number,
  alerts: ServiceAlert[],
  dateStr: string,
): {
  legs: ResolvedJourneyLeg[];
  mutations: AppliedRouteMutation[];
  corridorIncidents: CorridorIncidentWarning[];
} {
  const trip = bundle.trips[tripIndex];
  if (!trip || trip.s.length < 2) {
    return { legs: [], mutations: [], corridorIncidents: [] };
  }
  const fromStop = bundle.stops[trip.s[0]];
  const toStop = bundle.stops[trip.s[trip.s.length - 1]];
  if (!fromStop || !toStop) {
    return { legs: [], mutations: [], corridorIncidents: [] };
  }
  const baseLeg: ResolvedJourneyLeg = {
    spec: {
      trainNumber,
      fromStopId: fromStop.id,
      toStopId: toStop.id,
    },
    tripIndex,
    trip,
    activeToday: true,
    boardPos: 0,
    alightPos: trip.s.length - 1,
    fromStopIdx: trip.s[0],
    toStopIdx: trip.s[trip.s.length - 1],
    stopSliceIndices: trip.s,
    distanceKm: computeSliceDistanceKm(bundle, trip.s),
  };
  return applyLiveMutationsToJourneyLegs(bundle, [baseLeg], alerts, dateStr);
}
