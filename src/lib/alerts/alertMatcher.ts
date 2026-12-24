import { normalizeCroatianText, parseDateStr } from '../transit/calendar';
import type { CompactTrip, ScheduleBundle, ServiceAlert } from '../transit/types';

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
 * Extracts explicit sub-ranges from HŽPP summary text like:
 * "od 2. do 4. prosinca te od 7. do 11. prosinca" -> skips non-work weekends (5.-6.12.) automatically!
 */
function extractExplicitSubRanges(textNorm: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const regex = /od\s+(\d{1,2})\.?\s*do\s+(\d{1,2})\.?\s+([a-z]+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(textNorm)) !== null) {
    const d1 = Number.parseInt(m[1], 10);
    const d2 = Number.parseInt(m[2], 10);
    const mIdx = HR_MONTH_STEMS.findIndex((stem) => m![3].startsWith(stem));
    if (mIdx >= 0 && d1 >= 1 && d1 <= 31 && d2 >= d1 && d2 <= 31) {
      ranges.push([toMonthDayNum(mIdx + 1, d1), toMonthDayNum(mIdx + 1, d2)]);
    }
  }
  return ranges;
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

  // 2. Date range check from validFrom / validTo (handles "do 12.12.", "od 13.12.", and explicit years like "13.12.2026. - 31.1.2027.")
  if (alert.validFrom) {
    const endParsed = alert.validTo ? parseDateToken(alert.validTo) : null;
    const startParsed = parseDateToken(alert.validFrom, endParsed?.month ?? queryMonth);
    if (startParsed) {
      if (!endParsed && startParsed.prefix === 'do') {
        // Open-start closure: active up to and including this end date
        if (startParsed.year) {
          if (queryYMD > toYmdNum(startParsed.year, startParsed.month, startParsed.day)) return false;
        } else if (queryMD > toMonthDayNum(startParsed.month, startParsed.day)) {
          return false;
        }
      } else if (!endParsed && startParsed.prefix === 'od') {
        // Open-end closure: active starting from this date onward
        if (startParsed.year) {
          if (queryYMD < toYmdNum(startParsed.year, startParsed.month, startParsed.day)) return false;
        } else if (queryMD < toMonthDayNum(startParsed.month, startParsed.day)) {
          return false;
        }
      } else if (startParsed.year && endParsed?.year) {
        const startYMD = toYmdNum(startParsed.year, startParsed.month, startParsed.day);
        const endYMD = toYmdNum(endParsed.year, endParsed.month, endParsed.day);
        if (queryYMD < startYMD || queryYMD > endYMD) return false;
      } else {
        const startMD = toMonthDayNum(startParsed.month, startParsed.day);
        const endMD = endParsed ? toMonthDayNum(endParsed.month, endParsed.day) : startMD;
        if (startMD <= endMD) {
          if (queryMD < startMD || queryMD > endMD) return false;
        } else {
          // Year wrap (e.g. Dec 20 -> Jan 5)
          if (queryMD < startMD && queryMD > endMD) return false;
        }
      }
    }
  }

  // 3. Explicit multi-range dates in summary (e.g. "od 2. do 4. prosinca te od 7. do 11. prosinca" excludes 5.-6.12.)
  const textNorm = normalizeCroatianText(`${alert.title} ${alert.summary}`);
  const subRanges = extractExplicitSubRanges(textNorm);
  if (subRanges.length >= 2) {
    const insideAny = subRanges.some(([s, e]) => queryMD >= s && queryMD <= e);
    if (!insideAny) return false;
  }

  // 4. Weekday exclusions stated in notice text
  if (textNorm.includes('osim subotom i nedjeljom') && (weekdayBit === 5 || weekdayBit === 6)) {
    return false;
  }
  if (textNorm.includes('osim nedjeljom') && weekdayBit === 6) {
    return false;
  }
  if (textNorm.includes('od ponedjeljka do petka') && (weekdayBit === 5 || weekdayBit === 6)) {
    return false;
  }

  // 4. Time-of-day window overlap (when both notice timeWindow and leg times exist)
  if (depMin !== undefined && arrMin !== undefined && alert.timeWindow) {
    const win = parseTimeWindowMinutes(alert.timeWindow);
    if (win) {
      const [winStart, winEnd] = win;
      // Allow 20-minute buffer around closure window
      if (arrMin < winStart - 20 || depMin > winEnd + 20) {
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

  const queryMD = toMonthDayNum(queryMonth, queryDay);
  const queryYMD = toYmdNum(queryYear, queryMonth, queryDay);

  // 1. Past daily notices ("Dnevne obavijesti za 8. prosinca 2026.")
  if (alert.category === 'daily') {
    const normTitle = normalizeCroatianText(alert.title);
    const dm = normTitle.match(/za\s+(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?/);
    if (dm) {
      const day = Number.parseInt(dm[1], 10);
      const mIdx = HR_MONTH_STEMS.findIndex((stem) => dm[2].startsWith(stem));
      if (mIdx >= 0) {
        const year = dm[3] ? Number.parseInt(dm[3], 10) : queryYear;
        return queryYMD > toYmdNum(year, mIdx + 1, day);
      }
    }
    return false;
  }

  // 2. Date-ranged works / replacement bus notices
  if (!alert.validFrom) return false;
  const endParsed = alert.validTo ? parseDateToken(alert.validTo) : null;
  const startParsed = parseDateToken(alert.validFrom, endParsed?.month ?? queryMonth);
  if (!startParsed) return false;

  // Open-end ("od 13.12.") never expires automatically
  if (!endParsed && startParsed.prefix === 'od') return false;

  // Determine effective end date
  const effEnd = endParsed ?? startParsed;
  if (effEnd.year) {
    return queryYMD > toYmdNum(effEnd.year, effEnd.month, effEnd.day);
  }

  const startMD = toMonthDayNum(startParsed.month, startParsed.day);
  const endMD = toMonthDayNum(effEnd.month, effEnd.day);

  // Year-wrap range (e.g. 20.12. - 5.1.): only expired after Jan 5 and before Dec 20
  if (endParsed && startMD > endMD) {
    return queryMD > endMD && queryMD < startMD;
  }

  // Standard range within same year (avoid false expiry on Dec -> Jan rollover)
  if (queryMonth === 1 && effEnd.month === 12) return true;
  if (queryMonth === 12 && effEnd.month === 1) return false;

  return queryMD > endMD;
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

    // Count key corridor endpoint hits (from notice title, e.g. ["Varaždin", "Koprivnica"])
    let keyHits = 0;
    if (alert.stopNames.length >= 2) {
      for (const sn of alert.stopNames) {
        const norm = normalizeCroatianText(sn);
        if (!norm) continue;
        for (const sName of sliceNames) {
          if (sName === norm || sName.includes(norm) || norm.includes(sName)) {
            keyHits++;
            break;
          }
        }
      }
    }

    // Corridor stop-ID match: prevents branch-line junction false positives (e.g. Banova Jaruga - Daruvar - Virovitica
    // sharing only Virovitica + Suhopolje with Koprivnica - Osijek, or Bubnjarci - Karlovac - Duga Resa sharing Karlovac..Duga Resa with Zagreb - Rijeka!)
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

      const alertIdSet = new Set(alert.corridorStopIds);
      let idHits = 0;
      let segDepMin = Infinity;
      let segArrMin = -Infinity;
      for (let pos = 0; pos < trip.s.length; pos++) {
        const stopIdx = trip.s[pos];
        const sid = bundle.stops[stopIdx]?.id ?? '';
        if (sliceStopIds.has(sid) && alertIdSet.has(sid)) {
          idHits++;
          if (trip.d[pos] < segDepMin) segDepMin = trip.d[pos];
          if (trip.a[pos] > segArrMin) segArrMin = trip.a[pos];
        }
      }
      const coverage = idHits / alert.corridorStopIds.length;
      const strongKeyMatch =
        alert.stopNames.length <= 2 ? keyHits >= 2 : keyHits >= 2 && coverage >= 0.45;
      const corridorMatched =
        strongKeyMatch ||
        (idHits >= 3 && coverage >= 0.4) ||
        (alert.corridorStopIds.length <= 2 && idHits === 2);
      if (corridorMatched) {
        // Verify timeWindow against the EXACT time the train traverses the closed corridor stops!
        if (
          dateStr &&
          alert.timeWindow &&
          segDepMin < Infinity &&
          segArrMin > -Infinity &&
          !isAlertActiveOnDateAndTime(alert, dateStr, segDepMin, segArrMin)
        ) {
          continue;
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
