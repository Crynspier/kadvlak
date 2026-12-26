import { addDaysToDateStr, normalizeCroatianText, parseDateStr } from '../transit/calendar';
import type { CompactTrip, ScheduleBundle, ServiceAlert } from '../transit/types';
import { extractDelayMinutes } from './hzppParser';

const HR_MONTH_STEMS = [
  'sijec',
  'velja',
  'ozuj',
  'trav',
  'svib',
  'lipn',
  'srpn',
  'kolov',
  'rujn',
  'listop',
  'studen',
  'prosin',
];

function parseDateToken(
  raw: string,
  fallbackMonth?: number,
): { day: number; month: number; year?: number; prefix?: 'do' | 'od' } | null {
  const lower = raw.trim().toLowerCase();
  let prefix: 'do' | 'od' | undefined;
  if (lower.startsWith('do ')) prefix = 'do';
  else if (lower.startsWith('od ')) prefix = 'od';

  const clean = lower.replace(/^(do|od)\s+/, '').replace(/\s+/g, '').replace(/\.$/, '');
  const parts = clean.split('.').filter(Boolean);
  if (parts.length >= 3) {
    const day = Number.parseInt(parts[0], 10);
    const month = Number.parseInt(parts[1], 10);
    const year = Number.parseInt(parts[2], 10);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12 && year >= 2020 && year <= 2099) {
      return { day, month, year, prefix };
    }
  } else if (parts.length === 2) {
    const day = Number.parseInt(parts[0], 10);
    const month = Number.parseInt(parts[1], 10);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) return { day, month, prefix };
  } else if (parts.length === 1 && fallbackMonth) {
    const day = Number.parseInt(parts[0], 10);
    if (day >= 1 && day <= 31) return { day, month: fallbackMonth, prefix };
  }
  return null;
}

function toMonthDayNum(month: number, day: number): number {
  return month * 100 + day;
}

function toYmdNum(year: number, month: number, day: number): number {
  return year * 10000 + month * 100 + day;
}

/**
 * Infers the calendar year for a yearless date token (e.g. "29.1." seen on "2026-12-24" -> 2027)
 * by selecting the year in [refYear - 1, refYear, refYear + 1] nearest in days to the reference date.
 */
function inferYearNearRef(
  month: number,
  day: number,
  refYear: number,
  refMonth: number,
  refDay: number,
): number {
  const refUtc = Date.UTC(refYear, refMonth - 1, refDay);
  let bestYear = refYear;
  let bestDiff = Infinity;
  for (const candYear of [refYear - 1, refYear, refYear + 1]) {
    const candUtc = Date.UTC(candYear, month - 1, day);
    const diff = Math.abs(candUtc - refUtc);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestYear = candYear;
    }
  }
  return bestYear;
}

function getAlertAnchorRefDate(
  alert: ServiceAlert,
  fallbackY: number,
  fallbackM: number,
  fallbackD: number,
): { year: number; month: number; day: number } {
  if (alert.lastSeenAt) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(alert.lastSeenAt);
    if (m) {
      const y = Number.parseInt(m[1], 10);
      const mo = Number.parseInt(m[2], 10);
      const d = Number.parseInt(m[3], 10);
      if (y >= 2020 && y <= 2099 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        return { year: y, month: mo, day: d };
      }
    }
  }
  return { year: fallbackY, month: fallbackM, day: fallbackD };
}

/**
 * Resolves `validFrom` / `validTo` into concrete `YYYYMMDD` bounds using explicit years when
 * present and circular proximity to `alert.lastSeenAt` (or query date) when omitted.
 */
function resolveAlertDateBounds(
  alert: ServiceAlert,
  fallbackY: number,
  fallbackM: number,
  fallbackD: number,
): { startYMD: number | null; endYMD: number | null } | null {
  if (!alert.validFrom) return null;
  const ref = getAlertAnchorRefDate(alert, fallbackY, fallbackM, fallbackD);
  const endParsed = alert.validTo ? parseDateToken(alert.validTo) : null;
  const startParsed = parseDateToken(alert.validFrom, endParsed?.month ?? ref.month);
  if (!startParsed) return null;

  if (!endParsed && startParsed.prefix === 'do') {
    const y = startParsed.year ?? inferYearNearRef(startParsed.month, startParsed.day, ref.year, ref.month, ref.day);
    return { startYMD: null, endYMD: toYmdNum(y, startParsed.month, startParsed.day) };
  }
  if (!endParsed && startParsed.prefix === 'od') {
    const y = startParsed.year ?? inferYearNearRef(startParsed.month, startParsed.day, ref.year, ref.month, ref.day);
    return { startYMD: toYmdNum(y, startParsed.month, startParsed.day), endYMD: null };
  }

  if (endParsed) {
    let endYear: number;
    let startYear: number;
    if (startParsed.year && endParsed.year) {
      startYear = startParsed.year;
      endYear = endParsed.year;
    } else if (endParsed.year) {
      endYear = endParsed.year;
      startYear =
        toMonthDayNum(startParsed.month, startParsed.day) >
        toMonthDayNum(endParsed.month, endParsed.day)
          ? endYear - 1
          : endYear;
    } else if (startParsed.year) {
      startYear = startParsed.year;
      endYear =
        toMonthDayNum(startParsed.month, startParsed.day) >
        toMonthDayNum(endParsed.month, endParsed.day)
          ? startYear + 1
          : startYear;
    } else {
      startYear = inferYearNearRef(startParsed.month, startParsed.day, ref.year, ref.month, ref.day);
      endYear =
        toMonthDayNum(startParsed.month, startParsed.day) >
        toMonthDayNum(endParsed.month, endParsed.day)
          ? startYear + 1
          : startYear;
    }
    return {
      startYMD: toYmdNum(startYear, startParsed.month, startParsed.day),
      endYMD: toYmdNum(endYear, endParsed.month, endParsed.day),
    };
  }

  const singleYear =
    startParsed.year ?? inferYearNearRef(startParsed.month, startParsed.day, ref.year, ref.month, ref.day);
  const singleYMD = toYmdNum(singleYear, startParsed.month, startParsed.day);
  return { startYMD: singleYMD, endYMD: singleYMD };
}

/**
 * Extracts explicit sub-ranges from HŽPP summary text:
 * - "od 2. do 4. prosinca te od 7. do 11. prosinca"
 * - "od 11. siječnja u 4.00 sata do 15. siječnja 2027. u 18.30 sati"
 */
function extractExplicitSubRanges(textNorm: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const seen = new Set<string>();
  const addRange = (m1: number, d1: number, m2: number, d2: number) => {
    if (d1 < 1 || d1 > 31 || d2 < 1 || d2 > 31) return;
    const s = toMonthDayNum(m1, d1);
    const e = toMonthDayNum(m2, d2);
    const key = `${s}-${e}`;
    if (!seen.has(key)) {
      seen.add(key);
      ranges.push([s, e]);
    }
  };

  // Form A: "od 2 do 4 prosinca"
  const shortRe = /\bod\s+(\d{1,2})\s+do\s+(\d{1,2})\s+([a-z]+)/g;
  let m: RegExpExecArray | null;
  while ((m = shortRe.exec(textNorm)) !== null) {
    const d1 = Number.parseInt(m[1], 10);
    const d2 = Number.parseInt(m[2], 10);
    const mIdx = HR_MONTH_STEMS.findIndex((stem) => m![3].startsWith(stem));
    if (mIdx >= 0 && d2 >= d1) {
      addRange(mIdx + 1, d1, mIdx + 1, d2);
    }
  }

  // Form B: "od 11 sijecnja [u 4 00 sata] do 15 sijecnja [2027]"
  const fullRe =
    /\bod\s+(\d{1,2})\s+([a-z]+)(?:\s+20\d{2})?(?:\s+u\s+\d{1,2}\s+\d{2}\s+sat[ai]?)?\s+do\s+(\d{1,2})\s+([a-z]+)/g;
  while ((m = fullRe.exec(textNorm)) !== null) {
    const d1 = Number.parseInt(m[1], 10);
    const m1Idx = HR_MONTH_STEMS.findIndex((stem) => m![2].startsWith(stem));
    const d2 = Number.parseInt(m[3], 10);
    const m2Idx = HR_MONTH_STEMS.findIndex((stem) => m![4].startsWith(stem));
    if (m1Idx >= 0 && m2Idx >= 0) {
      addRange(m1Idx + 1, d1, m2Idx + 1, d2);
    }
  }

  return ranges;
}

/**
 * Extracts explicitly excluded calendar dates from Croatian "osim ..." clauses:
 * e.g. "osim 6. siječnja", "osim 16. i 17. siječnja", "osim 1., 6. i 25. siječnja".
 */
function extractExcludedDatesMD(textNorm: string): number[] {
  const out: number[] = [];
  const clauseRe = /\bosim\s+([^.;]+)/g;
  let cm: RegExpExecArray | null;
  while ((cm = clauseRe.exec(textNorm)) !== null) {
    const clause = cm[1];
    const dateGroupRe = /(\d{1,2}(?:\s*(?:i\s+)?\d{1,2})*)\s+([a-z]+)/g;
    let dm: RegExpExecArray | null;
    while ((dm = dateGroupRe.exec(clause)) !== null) {
      const mIdx = HR_MONTH_STEMS.findIndex((stem) => dm![2].startsWith(stem));
      if (mIdx < 0) continue;
      const days = dm[1].match(/\d{1,2}/g) ?? [];
      for (const ds of days) {
        const day = Number.parseInt(ds, 10);
        if (day >= 1 && day <= 31) {
          out.push(toMonthDayNum(mIdx + 1, day));
        }
      }
    }
  }
  return out;
}

function parseTimeWindowMinutes(timeWindow: string | null | undefined): [number, number] | null {
  if (!timeWindow) return null;
  const m = timeWindow.match(/(\d{1,2}):(\d{2})\s*[–-]\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  return [start, end];
}

/**
 * Checks whether an HŽPP alert applies on a specific date (`YYYY-MM-DD`) and optional time interval.
 */
export function isAlertActiveOnDateAndTime(
  alert: ServiceAlert,
  dateStr: string,
  depMin?: number,
  arrMin?: number,
): boolean {
  const [yStr, mStr, dStr] = dateStr.split('-');
  const queryYear = Number.parseInt(yStr, 10);
  const queryMonth = Number.parseInt(mStr, 10);
  const queryDay = Number.parseInt(dStr, 10);
  if (Number.isNaN(queryYear) || Number.isNaN(queryMonth) || Number.isNaN(queryDay)) return true;

  const { weekdayBit } = parseDateStr(dateStr); // 0=Mon .. 5=Sat, 6=Sun
  const queryMD = toMonthDayNum(queryMonth, queryDay);
  const queryYMD = toYmdNum(queryYear, queryMonth, queryDay);

  // 1. Daily notices ("Dnevne obavijesti za 4. prosinca 2026.") apply to their date
  if (alert.category === 'daily') {
    const normTitle = normalizeCroatianText(alert.title);
    const dm = normTitle.match(/za\s+(\d{1,2})\s+([a-z]+)/);
    if (dm) {
      const day = Number.parseInt(dm[1], 10);
      const mIdx = HR_MONTH_STEMS.findIndex((stem) => dm[2].startsWith(stem));
      if (mIdx >= 0 && (mIdx + 1 !== queryMonth || day !== queryDay)) {
        return false;
      }
    }
  }

  // 2. Date range check from validFrom / validTo (handles "do 12.12.", "od 13.12.", one-sided/omitted years, and year wraps)
  const bounds = resolveAlertDateBounds(alert, queryYear, queryMonth, queryDay);
  if (bounds) {
    if (bounds.startYMD !== null && queryYMD < bounds.startYMD) return false;
    if (bounds.endYMD !== null && queryYMD > bounds.endYMD) return false;
  }

  // 3. Explicit multi-range dates in summary (e.g. "od 2. do 4. prosinca te od 7. do 11. prosinca" or "od 11. siječnja u 4.00 sata do 15. siječnja")
  const textNorm = normalizeCroatianText(`${alert.title} ${alert.summary}`);
  const subRanges = extractExplicitSubRanges(textNorm);
  if (subRanges.length >= 2) {
    const insideAny = subRanges.some(([s, e]) =>
      s <= e ? queryMD >= s && queryMD <= e : queryMD >= s || queryMD <= e,
    );
    if (!insideAny) return false;
  }

  // 4. Weekday & explicit holiday/date exclusions stated in notice text
  const excludedDates = extractExcludedDatesMD(textNorm);
  if (excludedDates.includes(queryMD)) {
    return false;
  }
  if (/\bosim\b[^.;]*\bsubotom\s+i\s+nedjeljom\b/.test(textNorm) && (weekdayBit === 5 || weekdayBit === 6)) {
    return false;
  }
  if (/\bosim\b[^.;]*\bnedjeljom\b/.test(textNorm) && weekdayBit === 6) {
    return false;
  }
  if (/\bod\s+ponedjeljka\s+do\s+petka\b/.test(textNorm) && (weekdayBit === 5 || weekdayBit === 6)) {
    return false;
  }

  // 5. Time-of-day window overlap (supports both overnight trains arrMin >= 1440 and overnight closures winEnd < winStart)
  if (depMin !== undefined && arrMin !== undefined && alert.timeWindow) {
    const win = parseTimeWindowMinutes(alert.timeWindow);
    if (win) {
      const [winStart, winEnd] = win;
      const windows: Array<[number, number]> =
        winEnd < winStart
          ? [
              [winStart - 1440, winEnd],
              [winStart, winEnd + 1440],
              [winStart + 1440, winEnd + 2880],
            ]
          : [
              [winStart, winEnd],
              [winStart + 1440, winEnd + 1440],
            ];
      const overlapsAny = windows.some(([ws, we]) => arrMin >= ws - 20 && depMin <= we + 20);
      if (!overlapsAny) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Returns true ONLY when an alert's parsed end date is strictly earlier than `todayDateStr`
 * (guards against stale notices lingering if HŽPP forgets to remove an expired notice,
 * while preserving upcoming scheduled works announced in advance).
 */
export function isAlertExpiredOnDate(alert: ServiceAlert, todayDateStr: string): boolean {
  const [yStr, mStr, dStr] = todayDateStr.split('-');
  const queryYear = Number.parseInt(yStr, 10);
  const queryMonth = Number.parseInt(mStr, 10);
  const queryDay = Number.parseInt(dStr, 10);
  if (Number.isNaN(queryYear) || Number.isNaN(queryMonth) || Number.isNaN(queryDay)) return false;

  const queryYMD = toYmdNum(queryYear, queryMonth, queryDay);

  // 1. Past daily notices ("Dnevne obavijesti za 8. prosinca 2026.")
  if (alert.category === 'daily') {
    const normTitle = normalizeCroatianText(alert.title);
    const dm = normTitle.match(/za\s+(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?/);
    if (dm) {
      const day = Number.parseInt(dm[1], 10);
      const mIdx = HR_MONTH_STEMS.findIndex((stem) => dm[2].startsWith(stem));
      if (mIdx >= 0) {
        const year = dm[3]
          ? Number.parseInt(dm[3], 10)
          : inferYearNearRef(mIdx + 1, day, queryYear, queryMonth, queryDay);
        return queryYMD > toYmdNum(year, mIdx + 1, day);
      }
    }
    return false;
  }

  // 2. Date-ranged works / replacement bus notices
  const bounds = resolveAlertDateBounds(alert, queryYear, queryMonth, queryDay);
  if (!bounds || bounds.endYMD === null) return false;
  return queryYMD > bounds.endYMD;
}

/**
 * If an HŽPP notice explicitly names the closed railway section in its summary
 * ("između kolodvora <A> i <B>"), narrow the required stop set to that closed slice
 * inside `corridorStopIds`. This prevents branch-line closures like
 * "Bubnjarci - Karlovac - Duga Resa" ("između kolodvora Karlovac i Kamanje") from
 * falsely tagging Zagreb–Karlovac–Duga Resa–Ogulin mainline trains (e.g. 4058).
 */
function resolveClosedSectionIds(alert: ServiceAlert): string[] | null {
  if (!alert.corridorStopIds || !alert.corridorStopNames || alert.corridorStopIds.length < 3) {
    return null;
  }
  const m = alert.summary.match(
    /između\s+kolodvora\s+([^.,]+?)\s+i\s+([^.,]+?)(?:\s+od\b|\s+do\b|\.|,|$)/i,
  );
  if (!m) return null;
  const normA = normalizeCroatianText(m[1]);
  const normB = normalizeCroatianText(m[2]);
  if (!normA || !normB) return null;

  const findInCorridor = (target: string): number =>
    alert.corridorStopNames!.findIndex((name) => {
      const n = normalizeCroatianText(name);
      return n === target || n.startsWith(target) || target.startsWith(n);
    });

  const idxA = findInCorridor(normA);
  const idxB = findInCorridor(normB);
  if (idxA < 0 || idxB < 0 || idxA === idxB) return null;
  const lo = Math.min(idxA, idxB);
  const hi = Math.max(idxA, idxB);
  return alert.corridorStopIds.slice(lo, hi + 1);
}

/**
 * Matches alerts that genuinely apply to a specific train slice on a specific date & time window.
 */
export function matchAlertsForTripOnDate(
  bundle: ScheduleBundle,
  trip: CompactTrip,
  stopSliceIndices: number[],
  alerts: ServiceAlert[],
  dateStr?: string,
  depMin?: number,
  arrMin?: number,
): ServiceAlert[] {
  if (!alerts.length) return [];

  const sliceStopIds = new Set(stopSliceIndices.map((idx) => bundle.stops[idx]?.id ?? ''));
  const sliceNames = new Set(
    stopSliceIndices.map((idx) => normalizeCroatianText(bundle.stops[idx]?.name ?? '')),
  );
  const matched: ServiceAlert[] = [];

  for (const alert of alerts) {
    if (dateStr && !isAlertActiveOnDateAndTime(alert, dateStr, depMin, arrMin)) {
      continue;
    }

    // Explicit train number match
    if (alert.trainNumbers.includes(trip.n)) {
      matched.push(alert);
      continue;
    }

    // If a works/daily notice explicitly enumerates which trains are affected (e.g. 983, 781, 6012),
    // do NOT match unrelated trains on the same corridor!
    if (alert.trainNumbers.length > 0) {
      continue;
    }

    // Count key corridor endpoint hits (exact normalized match to prevent "Vojakovački Kloštar" matching "Kloštar")
    let keyHits = 0;
    if (alert.stopNames.length >= 2) {
      for (const sn of alert.stopNames) {
        const norm = normalizeCroatianText(sn);
        if (!norm) continue;
        const expanded =
          norm === 'zagreb gk' || norm === 'zagreb glavni kol'
            ? 'zagreb glavni kolodvor'
            : norm;
        for (const sName of sliceNames) {
          if (sName === expanded || sName === norm) {
            keyHits++;
            break;
          }
        }
      }
    }

    // Corridor stop-ID match: prevents branch-line junction false positives (e.g. Banova Jaruga - Daruvar - Virovitica
    // sharing only Virovitica + Suhopolje with Koprivnica - Osijek, or Bubnjarci - Karlovac - Duga Resa sharing Karlovac..Duga Resa with Zagreb - Rijeka!)
    // while still matching express/fast trains (IC 580, B 780) that span the corridor and short intra-corridor passenger slices (Karlovac -> Ozalj).
    if (alert.corridorStopIds && alert.corridorStopIds.length >= 2) {
      const closedIds = resolveClosedSectionIds(alert);
      if (closedIds && closedIds.length >= 2) {
        let closedHits = 0;
        for (const sid of closedIds) {
          if (sliceStopIds.has(sid)) closedHits++;
        }
        // Train must actually enter the closed section (>= 2 stops inside the closed track, not just the junction!)
        if (closedHits < 2) {
          continue;
        }
      }

      const alertIdxById = new Map<string, number>();
      for (let ci = 0; ci < alert.corridorStopIds.length; ci++) {
        alertIdxById.set(alert.corridorStopIds[ci], ci);
      }

      let idHits = 0;
      let minCorridorIdx = Infinity;
      let maxCorridorIdx = -Infinity;
      let segDepMin = Infinity;
      let segArrMin = -Infinity;
      for (let pos = 0; pos < trip.s.length; pos++) {
        const stopIdx = trip.s[pos];
        const sid = bundle.stops[stopIdx]?.id ?? '';
        const cIdx = alertIdxById.get(sid);
        if (sliceStopIds.has(sid) && cIdx !== undefined) {
          idHits++;
          if (cIdx < minCorridorIdx) minCorridorIdx = cIdx;
          if (cIdx > maxCorridorIdx) maxCorridorIdx = cIdx;
          if (trip.d[pos] < segDepMin) segDepMin = trip.d[pos];
          if (trip.a[pos] > segArrMin) segArrMin = trip.a[pos];
        }
      }

      if (idHits < 2) {
        continue;
      }

      const coverage = idHits / alert.corridorStopIds.length;
      const spanRatio =
        maxCorridorIdx >= minCorridorIdx
          ? (maxCorridorIdx - minCorridorIdx + 1) / alert.corridorStopIds.length
          : 0;
      const sliceCoverage = idHits / Math.max(1, sliceStopIds.size);
      const strongKeyMatch =
        alert.stopNames.length <= 2 ? keyHits >= 2 : keyHits >= 2 && (coverage >= 0.45 || spanRatio >= 0.4);
      const corridorMatched =
        strongKeyMatch ||
        spanRatio >= 0.4 ||
        sliceCoverage >= 0.6 ||
        (idHits >= 3 && coverage >= 0.4) ||
        (alert.corridorStopIds.length <= 2 && idHits === 2);
      if (corridorMatched) {
        // Verify date & timeWindow against the EXACT time the train traverses the closed corridor stops!
        if (dateStr && segDepMin < Infinity && segArrMin > -Infinity) {
          const checkDate = segDepMin >= 1440 ? addDaysToDateStr(dateStr, 1) : dateStr;
          const checkDep = segDepMin >= 1440 ? segDepMin - 1440 : segDepMin;
          const checkArr = segDepMin >= 1440 ? segArrMin - 1440 : segArrMin;
          if (!isAlertActiveOnDateAndTime(alert, checkDate, checkDep, checkArr)) {
            continue;
          }
        }
        matched.push(alert);
        continue;
      }
      continue;
    }

    // Fallback when corridorStopIds isn't present: require >= 2 key corridor endpoints
    if (keyHits >= 2) {
      matched.push(alert);
    }
  }

  // Prefer more specific (shorter corridor) bus alerts first so Koprivnica-Kloštar beats Križevci-Koprivnica-Kloštar
  matched.sort((a, b) => {
    const aBus = a.isReplacementBus ? 0 : 1;
    const bBus = b.isReplacementBus ? 0 : 1;
    if (aBus !== bBus) return aBus - bBus;
    const aLen = a.corridorStopIds?.length ?? 999;
    const bLen = b.corridorStopIds?.length ?? 999;
    return aLen - bLen;
  });

  // Deduplicate by corridor and skip wider bus alerts whose overlap on this slice is already covered
  const seen = new Set<string>();
  const coveredBusStops = new Set<string>();
  const deduped: ServiceAlert[] = [];
  for (const a of matched) {
    const key = a.corridor ? `${a.corridor}|${a.isReplacementBus}` : a.id;
    if (seen.has(key)) continue;

    if (a.isReplacementBus && a.corridorStopIds && a.corridorStopIds.length >= 2) {
      const overlap = a.corridorStopIds.filter((sid) => sliceStopIds.has(sid));
      if (overlap.length > 0 && overlap.every((sid) => coveredBusStops.has(sid))) {
        continue;
      }
      for (const sid of overlap) coveredBusStops.add(sid);
    }

    seen.add(key);
    deduped.push(a);
  }
  return deduped;
}

/**
 * Extracts the specific bullet/sentence from a multi-train notice (especially HŽPP's
 * aggregated daily notice) that actually applies to `trainNumber`, so opening train 3604
 * never displays an unrelated Šibenik bullet from the top of the daily digest.
 */
export function getAlertSummaryForTrain(alert: ServiceAlert, trainNumber: string): string {
  const cleanNum = trainNumber.trim();
  if (!cleanNum || !alert.changes || alert.changes.length === 0) {
    return alert.summary;
  }
  const escaped = cleanNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numRe = new RegExp(`(?<!\\d)${escaped}(?!\\d)`);
  const hits = alert.changes.filter((item) => numRe.test(item));
  if (hits.length > 0) {
    return hits.join(' · ');
  }
  return alert.summary;
}

/**
 * Determines whether an alert actually indicates a replacement bus for `trainNumber`.
 * Prevents an aggregated HŽPP daily digest (`category === 'daily'`) that mentions a bus for
 * one train (e.g. 5826 Šibenik) from falsely marking unrelated normal/cancelled trains (e.g. 3609, 971)
 * as replacement buses.
 */
export function isAlertReplacementBusForTrain(
  alert: ServiceAlert,
  trainNumber?: string | null,
): boolean {
  if (!alert.isReplacementBus) return false;
  if (alert.category !== 'daily' || !trainNumber || !trainNumber.trim()) {
    return alert.isReplacementBus;
  }
  const cleanNum = trainNumber.trim();
  if (!alert.changes || alert.changes.length === 0) {
    return /autobus|zamjensk|supstituir|\bbus\b/i.test(alert.summary);
  }
  const escaped = cleanNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numRe = new RegExp(`(?<!\\d)${escaped}(?!\\d)`);
  const hits = alert.changes.filter((item) => numRe.test(item));
  if (hits.length === 0) {
    return false;
  }
  return hits.some((item) => /autobus|zamjensk|supstituir|\bbus\b/i.test(item));
}

/**
 * Extracts a train-scoped notice delay for aggregated daily digests so one delayed train
 * does not leak its notice delay onto unrelated trains in the same daily notice.
 */
export function getAlertDelayMinutesForTrain(
  alert: ServiceAlert,
  trainNumber?: string | null,
): number | null {
  if (alert.category !== 'daily' || !trainNumber || !trainNumber.trim()) {
    return alert.delayMinutes;
  }
  const cleanNum = trainNumber.trim();
  if (!alert.changes || alert.changes.length === 0) {
    return alert.delayMinutes;
  }
  const escaped = cleanNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numRe = new RegExp(`(?<!\\d)${escaped}(?!\\d)`);
  const hits = alert.changes.filter((item) => numRe.test(item));
  if (hits.length === 0) return null;
  return extractDelayMinutes(hits.join(' '));
}

/** True when a dated notice is announced but its first day is still ahead of `todayDateStr`. */
export function isAlertUpcomingOnDate(alert: ServiceAlert, todayDateStr: string): boolean {
  if (alert.category === 'daily') return false;
  const [y, m, d] = todayDateStr.split('-').map(Number);
  if (!y || !m || !d) return false;
  const bounds = resolveAlertDateBounds(alert, y, m, d);
  return Boolean(bounds && bounds.startYMD !== null && toYmdNum(y, m, d) < bounds.startYMD);
}
