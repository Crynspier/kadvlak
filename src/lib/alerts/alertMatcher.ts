import {
  addDaysToDateStr,
  isTripActiveOnDate,
  normalizeCroatianText,
  parseDateStr,
} from '../transit/calendar';
import type { CompactTrip, ScheduleBundle, ServiceAlert } from '../transit/types';
import { extractDelayMinutes, formatNoticeText } from './hzppParser';
export { formatNoticeText };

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
 * Returns true if `(year, month, day)` is an official Croatian public holiday (neradni dan / blagdan),
 * including Easter Sunday, Easter Monday, and Corpus Christi (Tijelovo).
 */
export function isCroatianPublicHoliday(year: number, month: number, day: number): boolean {
  const md = toMonthDayNum(month, day);
  if (
    md === 101 || // Nova godina
    md === 106 || // Sveta tri kralja
    md === 501 || // Praznik rada
    md === 530 || // Dan državnosti
    md === 622 || // Dan antifašističke borbe
    md === 805 || // Dan pobjede i domovinske zahvalnosti
    md === 815 || // Velika Gospa
    md === 1101 || // Dan svih svetih
    md === 1118 || // Dan sjećanja na žrtve Domovinskog rata
    md === 1225 || // Božić
    md === 1226 // Sveti Stjepan
  ) {
    return true;
  }
  // Anonymous Gregorian algorithm for Easter Sunday
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easterMonth = Math.floor((h + l - 7 * m + 114) / 31);
  const easterDay = ((h + l - 7 * m + 114) % 31) + 1;

  const targetUtc = Date.UTC(year, month - 1, day);
  const easterUtc = Date.UTC(year, easterMonth - 1, easterDay);
  const diffDays = Math.round((targetUtc - easterUtc) / 86_400_000);
  // Uskrs (0), Uskrsni ponedjeljak (+1), Tijelovo (+60)
  return diffDays === 0 || diffDays === 1 || diffDays === 60;
}

const EXCLUDES_HOLIDAY_RE = /\b(?:osim|izuzev)[^.;\n]*\bblagdan\w*\b/;
const EXCLUDES_WEEKEND_RE =
  /\b(?:od\s+ponedjeljka\s+do\s+petka|(?:osim|izuzev)[^.;\n]*\b(?:subot\w*|vikend\w*))\b/;

function findNextApplicableDateStr(
  startDateStr: string,
  excludesWeekend: boolean,
  excludesHoliday: boolean,
): string {
  if (!excludesWeekend && !excludesHoliday) return startDateStr;
  for (let offset = 0; offset <= 10; offset++) {
    const cand = offset === 0 ? startDateStr : addDaysToDateStr(startDateStr, offset);
    const [yStr, mStr, dStr] = cand.split('-');
    const y = Number.parseInt(yStr, 10);
    const m = Number.parseInt(mStr, 10);
    const d = Number.parseInt(dStr, 10);
    if (Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d)) return startDateStr;
    const { weekdayBit } = parseDateStr(cand);
    if (excludesWeekend && (weekdayBit === 5 || weekdayBit === 6)) continue;
    if (excludesHoliday && isCroatianPublicHoliday(y, m, d)) continue;
    return cand;
  }
  return startDateStr;
}

/**
 * Extracts an explicit single calendar date from bullets prefixed with "Dana 31. prosinca..."
 * (e.g. when HŽPP announces Dec 31 buses two days early inside Dec 29's daily digest).
 */
export function extractExplicitBulletStartDateMD(raw: string): number | null {
  const norm = normalizeCroatianText(raw);
  const m = norm.match(/^dana\s+(\d{1,2})\s+([a-z]+)/);
  if (!m) return null;
  const day = Number.parseInt(m[1], 10);
  const mIdx = HR_MONTH_STEMS.findIndex((stem) => m[2].startsWith(stem));
  if (mIdx < 0 || day < 1 || day > 31) return null;
  return toMonthDayNum(mIdx + 1, day);
}

/**
 * Extracts explicit calendar dates from Croatian "U dane ..." enumerations:
 * e.g. "U dane 24., 28., 29., 30. i 31.12.2026. te 04., 05., 07., i 08.01.2027. putnici..."
 * or "U dane 24., 28. i 29. prosinca..."
 */
function extractListedDatesMD(raw: string): number[] {
  const m = raw.match(
    /\bu\s+dane\s+([\s\S]+?)(?=\b(?:putnici|vlak\w*|autobus\w*|izostaj\w*|ne\s+prometuj\w*|zbog|od\s+ponedjeljka)\b|$)/i,
  );
  if (!m) return [];
  const clause = m[1];
  const out = new Set<number>();

  // Form A: numeric day lists ending with DD.MM.[YYYY.] (e.g. "24., 28., 29., 30. i 31.12.2026.")
  const numGroupRe =
    /((?:\d{1,2}\s*\.\s*(?:,\s*|\s+i\s+|\s*,\s*i\s+|\s+)+)*)(\d{1,2})\s*\.\s*(\d{1,2})\s*\.(?:\s*20\d{2}\.?)?/g;
  let nm: RegExpExecArray | null;
  while ((nm = numGroupRe.exec(clause)) !== null) {
    const month = Number.parseInt(nm[3], 10);
    const lastDay = Number.parseInt(nm[2], 10);
    if (month < 1 || month > 12) continue;
    if (lastDay >= 1 && lastDay <= 31) out.add(toMonthDayNum(month, lastDay));
    const priorDays = nm[1].match(/\d{1,2}/g) ?? [];
    for (const ds of priorDays) {
      const d = Number.parseInt(ds, 10);
      if (d >= 1 && d <= 31) out.add(toMonthDayNum(month, d));
    }
  }

  // Form B: named-month lists (e.g. "24., 28. i 29. prosinca")
  const normClause = normalizeCroatianText(clause);
  const namedGroupRe = /(\d{1,2}(?:\s*(?:i\s+)?\d{1,2})*)\s+([a-z]+)/g;
  let lm: RegExpExecArray | null;
  while ((lm = namedGroupRe.exec(normClause)) !== null) {
    const mIdx = HR_MONTH_STEMS.findIndex((stem) => lm![2].startsWith(stem));
    if (mIdx < 0) continue;
    const days = lm[1].match(/\d{1,2}/g) ?? [];
    for (const ds of days) {
      const d = Number.parseInt(ds, 10);
      if (d >= 1 && d <= 31) out.add(toMonthDayNum(mIdx + 1, d));
    }
  }

  return Array.from(out);
}

/**
 * Parses the date in a daily-notice heading ("Dnevne obavijesti za 29. prosinca 2026.")
 * into a canonical `YYYY-MM-DD` string relative to `refDateStr`.
 */
export function extractDailyAlertHeadingDateStr(
  alertTitle: string,
  refDateStr: string,
): string | null {
  const [ryStr, rmStr, rdStr] = refDateStr.split('-');
  const refY = Number.parseInt(ryStr, 10);
  const refM = Number.parseInt(rmStr, 10);
  const refD = Number.parseInt(rdStr, 10);
  if (Number.isNaN(refY) || Number.isNaN(refM) || Number.isNaN(refD)) return null;

  const normTitle = normalizeCroatianText(alertTitle);
  const dm = normTitle.match(/za\s+(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?/);
  if (!dm) return null;
  const day = Number.parseInt(dm[1], 10);
  const mIdx = HR_MONTH_STEMS.findIndex((stem) => dm[2].startsWith(stem));
  if (mIdx < 0 || day < 1 || day > 31) return null;
  const month = mIdx + 1;
  const year = dm[3]
    ? Number.parseInt(dm[3], 10)
    : inferYearNearRef(month, day, refY, refM, refD);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Resolves the exact `YYYY-MM-DD` service date a daily-notice bullet refers to so clicking any
 * train link ("Dana 31. prosinca ... 4802", "Dana 30. prosinca ... 795", or yesterday's
 * overnight "2107") opens `/vlak/:id?date=YYYY-MM-DD` on the day the replacement actually runs.
 */
export function resolveDailyBulletDateStr(
  bulletRaw: string,
  alertTitle: string,
  todayDateStr: string,
): string {
  const [tyStr, tmStr, tdStr] = todayDateStr.split('-');
  const refY = Number.parseInt(tyStr, 10);
  const refM = Number.parseInt(tmStr, 10);
  const refD = Number.parseInt(tdStr, 10);
  if (Number.isNaN(refY) || Number.isNaN(refM) || Number.isNaN(refD)) return todayDateStr;

  // 1. Explicit single-day prefix ("Dana 31. prosinca...") -> always link to that exact date
  const explicitMD = extractExplicitBulletStartDateMD(bulletRaw);
  if (explicitMD !== null) {
    const month = Math.floor(explicitMD / 100);
    const day = explicitMD % 100;
    const year = inferYearNearRef(month, day, refY, refM, refD);
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // 2. Explicit date lists ("U dane 04., 05., 07., i 08.01.2027.") -> today if included, else next upcoming date
  const listedMDs = extractListedDatesMD(bulletRaw);
  if (listedMDs.length > 0) {
    const todayMD = toMonthDayNum(refM, refD);
    if (listedMDs.includes(todayMD)) return todayDateStr;
    const todayYMD = toYmdNum(refY, refM, refD);
    const resolved = listedMDs
      .map((md) => {
        const m = Math.floor(md / 100);
        const d = md % 100;
        const y = inferYearNearRef(m, d, refY, refM, refD);
        return {
          ymd: toYmdNum(y, m, d),
          str: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        };
      })
      .sort((a, b) => a.ymd - b.ymd);
    const nextUpcoming = resolved.find((r) => r.ymd >= todayYMD);
    return (nextUpcoming ?? resolved[0]).str;
  }

  // 3. Recurring / multi-day bullets ("od ponedjeljka do petka, osim blagdana") -> today if active,
  //    else next active working day (e.g. Saturday 2027-01-02 -> Monday 2027-01-04) so clicking an
  //    orange bus chip on a weekend/holiday opens a day where the replacement bus actually runs!
  if (RECURRING_BULLET_RE.test(bulletRaw)) {
    const normB = normalizeCroatianText(bulletRaw);
    return findNextApplicableDateStr(
      todayDateStr,
      EXCLUDES_WEEKEND_RE.test(normB),
      EXCLUDES_HOLIDAY_RE.test(normB),
    );
  }

  // 4. Undated single-day bullet inside "Dnevne obavijesti za 29. prosinca 2026." -> heading date
  const headingDate = extractDailyAlertHeadingDateStr(alertTitle, todayDateStr);
  return headingDate ?? todayDateStr;
}

export interface ResolveAlertLinkDateOptions {
  /** Specific train number being clicked; verifies the target date against TrainPage's exact matcher */
  trainNumber?: string;
  /** When true (orange bus chip / inline bus token), requires the bus replacement to actually be active on the target date */
  expectBus?: boolean;
  /** Optional schedule bundle; ensures the clicked train actually operates in GTFS on the resolved date */
  schedule?: ScheduleBundle | null;
}

function findActiveTripInSchedule(
  schedule: ScheduleBundle,
  trainNumber: string,
  dateStr: string,
): CompactTrip | null {
  const clean = trainNumber.trim();
  const { dateNum, weekdayBit } = parseDateStr(dateStr);
  let best: CompactTrip | null = null;
  for (let i = 0; i < schedule.trips.length; i++) {
    const tr = schedule.trips[i];
    if (tr.n !== clean) continue;
    if (!isTripActiveOnDate(tr, dateNum, weekdayBit)) continue;
    if (
      !best ||
      tr.s.length > best.s.length ||
      (tr.s.length === best.s.length && tr.km > best.km)
    ) {
      best = tr;
    }
  }
  return best;
}

/**
 * Resolves the target `YYYY-MM-DD` service date when clicking a train link inside any alert card
 * (daily or works).
 *
 * Permanent single-source-of-truth guarantee:
 * When `options.trainNumber` is provided, candidate dates are verified directly against the exact
 * same matcher `TrainPage` runs (`matchAlertsForTripOnDate` / `isAlertActiveOnDateAndTime` +
 * `scopeDailyAlertToDate` + `isAlertReplacementBusForTrain` + GTFS `isTripActiveOnDate`).
 * This guarantees clicking an orange bus chip NEVER opens a day where the bus isn't active or
 * falls back to a blue rail route — regardless of weekends, public holidays, explicit exclusions
 * ("osim 6. siječnja"), multi-range closures, or future HŽPP notice phrasings.
 */
export function resolveAlertLinkDateStr(
  alert: ServiceAlert,
  bulletRaw: string,
  todayDateStr: string,
  options?: ResolveAlertLinkDateOptions,
): string {
  let hintDateStr = todayDateStr;
  if (alert.category === 'daily') {
    hintDateStr = resolveDailyBulletDateStr(bulletRaw, alert.title, todayDateStr);
  } else {
    const [tyStr, tmStr, tdStr] = todayDateStr.split('-');
    const refY = Number.parseInt(tyStr, 10);
    const refM = Number.parseInt(tmStr, 10);
    const refD = Number.parseInt(tdStr, 10);
    if (!Number.isNaN(refY) && !Number.isNaN(refM) && !Number.isNaN(refD)) {
      const bounds = resolveAlertDateBounds(alert, refY, refM, refD);
      const todayYMD = toYmdNum(refY, refM, refD);
      let baseDateStr = todayDateStr;
      if (bounds?.startYMD && bounds.startYMD > todayYMD) {
        const sy = Math.floor(bounds.startYMD / 10000);
        const sm = Math.floor((bounds.startYMD % 10000) / 100);
        const sd = bounds.startYMD % 100;
        baseDateStr = `${String(sy).padStart(4, '0')}-${String(sm).padStart(2, '0')}-${String(sd).padStart(2, '0')}`;
      }
      const normWorks = normalizeCroatianText(`${alert.title} ${alert.summary} ${bulletRaw}`);
      hintDateStr = findNextApplicableDateStr(
        baseDateStr,
        EXCLUDES_WEEKEND_RE.test(normWorks),
        EXCLUDES_HOLIDAY_RE.test(normWorks),
      );
    }
  }

  const tn = options?.trainNumber?.trim();
  if (!tn) return hintDateStr;

  const schedule = options?.schedule ?? null;
  const expectBus = Boolean(options?.expectBus);
  const tnRe = new RegExp(`(?<!\\d)${tn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`);

  const matchesOnDate = (candDate: string, requireBus: boolean): boolean => {
    if (schedule) {
      const trip = findActiveTripInSchedule(schedule, tn, candDate);
      if (!trip) return false;
      const matched = matchAlertsForTripOnDate(
        schedule,
        trip,
        trip.s,
        [alert],
        candDate,
        trip.d[0],
        trip.a[trip.a.length - 1],
      );
      if (matched.length === 0) return false;
      if (requireBus && !matched.some((m) => isAlertReplacementBusForTrain(m, tn))) return false;
      return true;
    }

    if (!isAlertActiveOnDateAndTime(alert, candDate)) return false;
    const scoped = scopeDailyAlertToDate(alert, candDate);
    if (!scoped) return false;
    if (scoped.category === 'daily') {
      const scopedText = (scoped.changes && scoped.changes.length > 0 ? scoped.changes : [scoped.summary]).join(' ');
      if (!tnRe.test(scopedText)) return false;
    }
    if (requireBus && !isAlertReplacementBusForTrain(scoped, tn)) return false;
    return true;
  };

  // Build ordered unique candidate dates: hint -> today -> forward horizon -> yesterday (overnight)
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCand = (d: string) => {
    if (!seen.has(d)) {
      seen.add(d);
      candidates.push(d);
    }
  };
  addCand(hintDateStr);
  addCand(todayDateStr);
  const scanOrigin = hintDateStr > todayDateStr ? hintDateStr : todayDateStr;
  const maxForwardDays = alert.category === 'daily' ? 14 : 45;
  for (let offset = 1; offset <= maxForwardDays; offset++) {
    addCand(addDaysToDateStr(scanOrigin, offset));
  }
  addCand(addDaysToDateStr(todayDateStr, -1));

  // First pass: strict match (including bus replacement + active GTFS trip if schedule available)
  for (const cand of candidates) {
    if (matchesOnDate(cand, expectBus)) return cand;
  }
  // Second pass (if expectBus was set): accept any date where the alert matches the train
  if (expectBus) {
    for (const cand of candidates) {
      if (matchesOnDate(cand, false)) return cand;
    }
  }
  return hintDateStr;
}

function dailyBulletAppliesToDate(
  raw: string,
  queryYear: number,
  queryMonth: number,
  queryDay: number,
  weekdayBit: number,
): boolean {
  const norm = normalizeCroatianText(raw);
  if (!norm) return false;
  const queryMD = toMonthDayNum(queryMonth, queryDay);
  const monthStem = HR_MONTH_STEMS[queryMonth - 1];
  const isHoliday = isCroatianPublicHoliday(queryYear, queryMonth, queryDay);

  if (isHoliday && EXCLUDES_HOLIDAY_RE.test(norm)) {
    return false;
  }

  // 0. If bullet starts with an explicit single date ("Dana 31. prosinca..."), it applies ONLY to that date!
  const explicitStartMD = extractExplicitBulletStartDateMD(raw);
  if (explicitStartMD !== null) {
    return explicitStartMD === queryMD;
  }

  // 1. Explicit date list: "U dane 24., 28., 29., 30. i 31.12.2026. te 04., 05., 07., i 08.01.2027."
  const listedDates = extractListedDatesMD(raw);
  if (listedDates.length > 0) {
    return listedDates.includes(queryMD);
  }

  // 2. Explicit single date mention: "29. prosinca" or "29.12."
  if (monthStem) {
    const explicitNamedRe = new RegExp(`\\b${queryDay}\\s+${monthStem}[a-z]*\\b`);
    if (explicitNamedRe.test(norm)) return true;
  }
  const explicitNumRe = new RegExp(`(?<!\\d)0?${queryDay}\\s*\\.\\s*0?${queryMonth}\\b`);
  if (explicitNumRe.test(raw)) return true;

  // 3. Multi-day range inside bullet (e.g. "Od 14 do 31. prosinca, izuzev vikenda i blagdana")
  const subRanges = extractExplicitSubRanges(norm);
  if (subRanges.length > 0) {
    const excludedWeekend =
      /\b(?:izuzev\s+vikenda|osim\s+subot|od\s+ponedjeljka\s+do\s+petka)\b/.test(norm) &&
      (weekdayBit === 5 || weekdayBit === 6);
    if (
      !excludedWeekend &&
      subRanges.some(([s, e]) =>
        s <= e ? queryMD >= s && queryMD <= e : queryMD >= s || queryMD <= e,
      )
    ) {
      return true;
    }
  }

  // 4. Standing weekday replacement bus ("od ponedjeljka do petka") on Mon-Fri
  if (/\bod\s+ponedjeljka\s+do\s+petka\b/.test(norm) && weekdayBit < 5) {
    return true;
  }

  return false;
}

/**
 * Checks whether any bullet inside a HŽPP daily digest explicitly covers `queryDate`
 * (e.g. HŽPP adds "Dana 29. prosinca..." at 16:45 on Dec 28 and keeps the heading as
 * "Dnevne obavijesti za 28. prosinca 2026." until ~06:00 AM on Dec 29, OR announces
 * "Dana 31. prosinca..." two days in advance inside Dec 29's daily digest).
 */
function dailyBulletsCoverDate(
  alert: ServiceAlert,
  queryYear: number,
  queryMonth: number,
  queryDay: number,
  weekdayBit: number,
): boolean {
  const bullets =
    alert.changes && alert.changes.length > 0
      ? alert.changes
      : alert.summary
        ? [alert.summary]
        : [];
  return bullets.some((raw) =>
    dailyBulletAppliesToDate(raw, queryYear, queryMonth, queryDay, weekdayBit),
  );
}

/**
 * Scopes a daily notice's bullets strictly to `dateStr`:
 * - When `dateStr` matches the heading date, excludes any bullet explicitly dated for a DIFFERENT
 *   day ("Dana 31. prosinca...", "U dane 04., 05., 07., i 08.01.2027.") or excluded on weekends/holidays
 *   ("od ponedjeljka do petka, osim blagdana" on Nova godina!).
 * - When `dateStr` differs from the heading date (overnight carry-over or advance "Dana 31." lookup),
 *   keeps ONLY bullets that explicitly cover `dateStr`.
 */
function scopeDailyAlertToDate(alert: ServiceAlert, dateStr: string): ServiceAlert | null {
  if (alert.category !== 'daily') return alert;
  const [yStr, mStr, dStr] = dateStr.split('-');
  const queryYear = Number.parseInt(yStr, 10);
  const queryMonth = Number.parseInt(mStr, 10);
  const queryDay = Number.parseInt(dStr, 10);
  if (Number.isNaN(queryYear) || Number.isNaN(queryMonth) || Number.isNaN(queryDay)) {
    return alert;
  }
  const queryMD = toMonthDayNum(queryMonth, queryDay);
  const { weekdayBit } = parseDateStr(dateStr);
  const isHoliday = isCroatianPublicHoliday(queryYear, queryMonth, queryDay);
  const bullets =
    alert.changes && alert.changes.length > 0
      ? alert.changes
      : alert.summary
        ? [alert.summary]
        : [];

  const normTitle = normalizeCroatianText(alert.title);
  const dm = normTitle.match(/za\s+(\d{1,2})\s+([a-z]+)/);
  let headingMatchesDate = true;
  if (dm) {
    const day = Number.parseInt(dm[1], 10);
    const mIdx = HR_MONTH_STEMS.findIndex((stem) => dm[2].startsWith(stem));
    if (mIdx >= 0) {
      headingMatchesDate = mIdx + 1 === queryMonth && day === queryDay;
    }
  }

  if (headingMatchesDate) {
    const filtered = bullets.filter((b) => {
      const explicitMD = extractExplicitBulletStartDateMD(b);
      if (explicitMD !== null && explicitMD !== queryMD) return false;
      const listedMDs = extractListedDatesMD(b);
      if (listedMDs.length > 0 && !listedMDs.includes(queryMD)) return false;
      const normB = normalizeCroatianText(b);
      if (isHoliday && EXCLUDES_HOLIDAY_RE.test(normB)) return false;
      if (
        /\bod\s+ponedjeljka\s+do\s+petka\b/.test(normB) &&
        (weekdayBit === 5 || weekdayBit === 6)
      ) {
        return false;
      }
      return true;
    });
    if (filtered.length === bullets.length) return alert;
    if (filtered.length === 0) return null;
    return {
      ...alert,
      changes: filtered,
      summary: filtered[0],
    };
  }

  const validBullets = bullets.filter((b) =>
    dailyBulletAppliesToDate(b, queryYear, queryMonth, queryDay, weekdayBit),
  );
  if (validBullets.length === 0) return null;
  return {
    ...alert,
    changes: validBullets,
    summary: validBullets[0],
  };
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

  // 1. Daily notices ("Dnevne obavijesti za 4. prosinca 2026.") apply to their date,
  // PLUS +/- 1 day overnight carryover when HŽPP already added tomorrow's bullets ("Dana 29. prosinca...")
  // or standing Mon-Fri buses and hasn't renamed the heading yet between 00:00 and ~06:00.
  if (alert.category === 'daily') {
    const normTitle = normalizeCroatianText(alert.title);
    const dm = normTitle.match(/za\s+(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?/);
    if (dm) {
      const day = Number.parseInt(dm[1], 10);
      const mIdx = HR_MONTH_STEMS.findIndex((stem) => dm[2].startsWith(stem));
      if (mIdx >= 0 && (mIdx + 1 !== queryMonth || day !== queryDay)) {
        const year = dm[3]
          ? Number.parseInt(dm[3], 10)
          : inferYearNearRef(mIdx + 1, day, queryYear, queryMonth, queryDay);
        const diffDays = Math.round(
          (Date.UTC(queryYear, queryMonth - 1, queryDay) - Date.UTC(year, mIdx, day)) / 86_400_000,
        );
        if (
          diffDays >= -1 &&
          diffDays <= 14 &&
          dailyBulletsCoverDate(alert, queryYear, queryMonth, queryDay, weekdayBit)
        ) {
          // Valid overnight carry-over (00:00-06:00), advance "Dana 31."/"U dane ..." announcement,
          // or weekend/holiday click-through onto the next weekday Mon-Fri standing bus
        } else {
          return false;
        }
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
  if (
    alert.category !== 'daily' &&
    isCroatianPublicHoliday(queryYear, queryMonth, queryDay) &&
    EXCLUDES_HOLIDAY_RE.test(textNorm)
  ) {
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
  // Keep yesterday's daily notice alive overnight (00:00-06:00) if its bullets already cover today
  // (e.g. "Dana 29. prosinca..." or standing Mon-Fri buses) while HŽPP hasn't renamed the heading yet.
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
        const titleYMD = toYmdNum(year, mIdx + 1, day);
        if (queryYMD <= titleYMD) return false;
        const diffDays = Math.round(
          (Date.UTC(queryYear, queryMonth - 1, queryDay) - Date.UTC(year, mIdx, day)) / 86_400_000,
        );
        if (diffDays === 1) {
          const { weekdayBit } = parseDateStr(todayDateStr);
          if (dailyBulletsCoverDate(alert, queryYear, queryMonth, queryDay, weekdayBit)) {
            return false;
          }
        }
        return true;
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

  for (const rawAlert of alerts) {
    if (dateStr && !isAlertActiveOnDateAndTime(rawAlert, dateStr, depMin, arrMin)) {
      continue;
    }
    const alert = dateStr ? scopeDailyAlertToDate(rawAlert, dateStr) : rawAlert;
    if (!alert) continue;

    // Explicit train number match (for overnight-scoped daily alerts, ensure train is in the scoped bullets)
    if (alert.trainNumbers.includes(trip.n)) {
      if (alert !== rawAlert && alert.changes) {
        const esc = trip.n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const tnRe = new RegExp(`(?<!\\d)${esc}(?!\\d)`);
        if (!alert.changes.some((b) => tnRe.test(b))) {
          continue;
        }
      }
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
    return formatNoticeText(alert.summary);
  }
  const escaped = cleanNum.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numRe = new RegExp(`(?<!\\d)${escaped}(?!\\d)`);
  const hits = alert.changes.filter((item) => numRe.test(item));
  if (hits.length > 0) {
    return formatNoticeText(hits.join(' · '));
  }
  return formatNoticeText(alert.summary);
}

export type AlertTrainChipKind =
  | 'replaced_by_train'
  | 'bus_to_train'
  | 'coupled_with'
  | 'cancelled'
  | 'bus'
  | 'delayed'
  | 'modified'
  | 'affected';

export interface AlertTrainChip {
  kind: AlertTrainChipKind;
  trainNumber: string;
  targetTrainNumber?: string;
  thenBus?: boolean;
  delayMinutes?: number;
  note: string;
}

export type InlineTrainRole =
  | 'cancelled'
  | 'replacement'
  | 'bus'
  | 'connecting'
  | 'delayed'
  | 'affected';

export interface AlertTrainInsights {
  chips: AlertTrainChip[];
  busTrainNumbers: Set<string>;
  cancelledTrainNumbers: Set<string>;
  replacementTrainNumbers: Set<string>;
  connectingTrainNumbers: Set<string>;
  roleByTrain: Map<string, InlineTrainRole>;
}

export interface DailyBusSubEntry {
  text: string;
  trainNumbers: string[];
}

const BUS_KEYWORD_RE = /\b(?:autobus\w*|zamjensk\w*|supstituir\w*|bus(?:om|eva|evi)?)\b/i;
const CANCEL_CLAUSE_RE =
  /\b(?:izostaj[eu]|ne\s+voz[ie]|ne[cć]e\s+voziti|ne\s+prometuj[eu]|otkazan\w*|otkazuj[eu](?:\s+se)?|ukida(?:ju)?\s+se|ne\s+saobra[cć]a\w*|nije\s+mogu[cć]e\s+daljnje\s+prometovanje|prekinut\w*\s+(?:je\s+)?prometovanje|ne\s+mo[zž]e\s+nastaviti\s+(?:vo[zž]nju|prometovanje))\b/i;
const REPLACEMENT_TRAIN_RE =
  /(?:(?:bit[i]?\s+)?prevezen[ia]?\s+vlakom|(?:mogu\s+)?korist(?:it[i]?|[ie])\s+vlak(?:om|a|ovi)?|putuj[eu]\s+vlakom|(?:mogli\s+)?nastavit(?:i|\s+[cć]e)?\s+(?:putovanje\s+)?vlakom|nastavljaj[eu]\s+(?:putovanje\s+)?vlakom|preusmjeren\w*\s+(?:su\s+)?na\s+vlak(?:ove)?|umjesto\s+njega\s+(?:vozi|prometuje)\s+vlak|vozi\s+vlak)\s+((?:\d{3,5}(?:\s*(?:,|i|\/)\s*)?)+)/i;
const PASSENGER_HANDOVER_RE =
  /\bputnici\s+vlak(?:a|ova)\s+((?:\d{3,5}(?:\s*(?:,|i|\/)\s*)?)+)[^.;]{0,70}?\b(?:nastavit\s+[cć]e|nastavljaj[eu]|nastav[ie]|prelaz[ei]|presjedaj[eu]|korist[ei]|bit\s+[cć]e\s+prevezen[ia]?)\s+(?:putovanje\s+)?(?:na\s+|u\s+)?vlak(?:om|a|u|ove)?\s+((?:\d{3,5}(?:\s*(?:,|i|\/)\s*)?)+)/i;
const DIRECT_TRAIN_SWAP_RE =
  /\bumjesto\s+vlak(?:a|ova)\s+((?:\d{3,5}(?:\s*(?:,|i|\/)\s*)?)+)[^.;]{0,100}?\b(?:vozi|prometuje)\s+vlak(?:ovi)?\s+((?:\d{3,5}(?:\s*(?:,|i|\/)\s*)?)+)/i;
const COUPLED_TRAIN_RE =
  /\b(?:spojen\w*\s+(?:s|sa)\s+vlakom|u\s+sastavu\s+vlaka|priklju[cč]en\w*\s+vlaku)\s+((?:\d{3,5}(?:\s*(?:,|i|\/)\s*)?)+)/i;
const CONNECTING_TRAIN_RE =
  /(?:presjedaj\w*\s+(?:na|u)|prelaz\w*\s+(?:na|u)|nastavljaj\w*\s+(?:putovanje\s+)?(?:[^.;]{0,60}?\s+)?|nastavit\s+[cć]e\s+(?:putovanje\s+)?(?:[^.;]{0,60}?\s+)?|dalje\s+(?:putuju\s+)?)\s*vlak(?:om|a|u|ove)?\s+((?:\d{3,5}(?:\s*(?:,|i|\/)\s*)?)+)/i;
const THEN_BUS_RE =
  /(?:presjedaj\w*[^.;]{0,45}\b(?:autobus\w*|\bbus\b)|zamjensk\w*\s+autobus)/i;
const DELAY_KEYWORD_RE = /\b(?:kasni\w*|ka[sš]njenj\w*|zaka[sš]njenj\w*)\b/i;
const MODIFIED_KEYWORD_RE =
  /\b(?:skra[cć]en\w*|ne\s+zaustavlja\w*|izmijenjen\w*|preusmjeren\w*|posebn\w*\s+vozn\w*|presjedaj\w*\s+u\s+(?:kolodvoru|stajali[sš]tu))\b/i;

function extractCandidateTrainNums(text: string, allowed: Set<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /(?<![\d.:])\b(\d{3,5})\b(?![\d:]|\.\d)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = m[1];
    if (allowed.size > 0 && !allowed.has(n)) continue;
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

const SENTENCE_CONTINUATION_RE =
  /^(?:Putnici\b[^.]*(?:presjedaj|prelaz|nastavljaj|korist|prevezen)|Umjesto\s+njega\b|Isti\s+vlak\b|U\s+(?:kolodvoru|stajali[sš]tu)\b[^.]*presjedaj)/i;

function splitIndependentSentences(entry: string, allowed: Set<string>): string[] {
  const parts: string[] = [];
  const splitRe = /(?<!\b(?:stj|kol|br|sv|dr|prof))\.\s+(?=[A-ZČĆŽŠĐ])/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = splitRe.exec(entry)) !== null) {
    const splitPos = m.index + 1;
    const left = entry.slice(lastIdx, splitPos).trim();
    const right = entry.slice(m.index + m[0].length).trim();
    if (
      right &&
      !SENTENCE_CONTINUATION_RE.test(right) &&
      extractCandidateTrainNums(left, allowed).length > 0 &&
      extractCandidateTrainNums(right, allowed).length > 0
    ) {
      parts.push(left);
      lastIdx = m.index + m[0].length;
    }
  }
  const tail = entry.slice(lastIdx).trim();
  if (tail) parts.push(tail);
  return parts.length > 0 ? parts : [entry];
}

function splitBulletIntroAndEntries(
  bullet: string,
  allowed: Set<string>,
): { intro: string; entries: string[] } {
  const colonIdx = bullet.search(/(?<!\d):\s+/);
  if (colonIdx > 3 && colonIdx <= 460) {
    const intro = bullet.slice(0, colonIdx).trim();
    const rest = bullet.slice(colonIdx + 1).trim();
    const entries = rest
      .split(/\s*;\s*/)
      .map((s) => s.trim())
      .filter(Boolean)
      .flatMap((s) => splitIndependentSentences(s, allowed));
    if (entries.length > 0 && extractCandidateTrainNums(rest, allowed).length > 0) {
      return { intro, entries };
    }
  }
  const entries = bullet
    .split(/\s*;\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap((s) => splitIndependentSentences(s, allowed));
  return { intro: '', entries: entries.length > 0 ? entries : [bullet] };
}

interface ParsedSubEntry {
  chips: AlertTrainChip[];
  busTrains: string[];
  cancelledTrains: string[];
  replacementTrains: string[];
  connectingTrains: string[];
  roles: Map<string, InlineTrainRole>;
  busText: string;
}

function parseBulletSubEntry(
  intro: string,
  entry: string,
  allowed: Set<string>,
): ParsedSubEntry {
  const fullText = formatNoticeText(intro ? `${intro}: ${entry}` : entry);
  const introIsBus = BUS_KEYWORD_RE.test(intro);
  const introIsCancel = CANCEL_CLAUSE_RE.test(intro);

  const chips: AlertTrainChip[] = [];
  const busTrains: string[] = [];
  const cancelledTrains: string[] = [];
  const replacementTrains: string[] = [];
  const connectingTrains: string[] = [];
  const roles = new Map<string, InlineTrainRole>();

  // 1. Cancelled train -> Replacement train ("izostaje vlak 984 ... prevezeni vlakom 2208")
  const repMatch = entry.match(REPLACEMENT_TRAIN_RE);
  if ((introIsCancel || CANCEL_CLAUSE_RE.test(entry)) && repMatch && repMatch.index !== undefined) {
    const targets = extractCandidateTrainNums(repMatch[1], allowed);
    const sources = extractCandidateTrainNums(entry.slice(0, repMatch.index), allowed).filter(
      (n) => !targets.includes(n),
    );
    const tail = entry.slice(repMatch.index + repMatch[0].length);
    const thenBus = THEN_BUS_RE.test(tail);

    if (sources.length > 0 && targets.length > 0) {
      sources.forEach((src, i) => {
        const tgt = targets[Math.min(i, targets.length - 1)];
        chips.push({
          kind: 'replaced_by_train',
          trainNumber: src,
          targetTrainNumber: tgt,
          thenBus,
          note: fullText,
        });
        cancelledTrains.push(src);
        roles.set(src, 'cancelled');
      });
      for (const tgt of targets) {
        replacementTrains.push(tgt);
        roles.set(tgt, 'replacement');
      }
      return {
        chips,
        busTrains,
        cancelledTrains,
        replacementTrains,
        connectingTrains,
        roles,
        busText: '',
      };
    }
  }

  // 1a. Explicit passenger handover onto another train ("Putnici vlakova 984 i 2208 nastavit će putovanje vlakom 986...")
  // Skip when the bullet intro/body describes a replacement bus + onward train transfer ("bus_to_train" below!).
  const handoverMatch = entry.match(PASSENGER_HANDOVER_RE);
  if (!introIsBus && handoverMatch && !BUS_KEYWORD_RE.test(entry)) {
    const sources = extractCandidateTrainNums(handoverMatch[1], allowed);
    const targets = extractCandidateTrainNums(handoverMatch[2], allowed).filter(
      (n) => !sources.includes(n),
    );
    const tail =
      handoverMatch.index !== undefined
        ? entry.slice(handoverMatch.index + handoverMatch[0].length)
        : '';
    const thenBus = THEN_BUS_RE.test(tail);
    if (sources.length > 0 && targets.length > 0) {
      sources.forEach((src, i) => {
        const tgt = targets[Math.min(i, targets.length - 1)];
        chips.push({
          kind: 'replaced_by_train',
          trainNumber: src,
          targetTrainNumber: tgt,
          thenBus,
          note: fullText,
        });
        cancelledTrains.push(src);
        roles.set(src, 'cancelled');
      });
      for (const tgt of targets) {
        replacementTrains.push(tgt);
        roles.set(tgt, 'replacement');
      }
      return {
        chips,
        busTrains,
        cancelledTrains,
        replacementTrains,
        connectingTrains,
        roles,
        busText: '',
      };
    }
  }

  // 1b. Direct train-for-train swap ("umjesto vlaka 5820 vozi vlak 5822", with no bus mentioned)
  const swapMatch = entry.match(DIRECT_TRAIN_SWAP_RE);
  if (swapMatch && !BUS_KEYWORD_RE.test(swapMatch[0])) {
    const sources = extractCandidateTrainNums(swapMatch[1], allowed);
    const targets = extractCandidateTrainNums(swapMatch[2], allowed).filter(
      (n) => !sources.includes(n),
    );
    if (sources.length > 0 && targets.length > 0) {
      sources.forEach((src, i) => {
        const tgt = targets[Math.min(i, targets.length - 1)];
        chips.push({
          kind: 'replaced_by_train',
          trainNumber: src,
          targetTrainNumber: tgt,
          note: fullText,
        });
        cancelledTrains.push(src);
        roles.set(src, 'cancelled');
      });
      for (const tgt of targets) {
        replacementTrains.push(tgt);
        roles.set(tgt, 'replacement');
      }
      return {
        chips,
        busTrains,
        cancelledTrains,
        replacementTrains,
        connectingTrains,
        roles,
        busText: '',
      };
    }
  }

  // 2. Coupled / merged train ("vlak X vozi spojen s vlakom Y" / "u sastavu vlaka Y")
  const coupledMatch = entry.match(COUPLED_TRAIN_RE);
  if (coupledMatch && coupledMatch.index !== undefined) {
    const targets = extractCandidateTrainNums(coupledMatch[1], allowed);
    const sources = extractCandidateTrainNums(entry.slice(0, coupledMatch.index), allowed).filter(
      (n) => !targets.includes(n),
    );
    if (sources.length > 0 && targets.length > 0) {
      sources.forEach((src, i) => {
        const tgt = targets[Math.min(i, targets.length - 1)];
        chips.push({
          kind: 'coupled_with',
          trainNumber: src,
          targetTrainNumber: tgt,
          note: fullText,
        });
        roles.set(src, 'affected');
      });
      for (const tgt of targets) {
        roles.set(tgt, 'replacement');
      }
      return {
        chips,
        busTrains,
        cancelledTrains,
        replacementTrains,
        connectingTrains,
        roles,
        busText: '',
      };
    }
  }

  // 3. Replacement bus (optionally with transfer onto a normal connecting train: "932 ... presjedaju na vlak 580")
  if (introIsBus || BUS_KEYWORD_RE.test(entry)) {
    const connMatch = entry.match(CONNECTING_TRAIN_RE);
    if (connMatch && connMatch.index !== undefined) {
      const connNums = extractCandidateTrainNums(connMatch[1], allowed);
      const beforeConn = entry.slice(0, connMatch.index);
      const busNums = extractCandidateTrainNums(beforeConn, allowed).filter(
        (n) => !connNums.includes(n),
      );
      if (busNums.length > 0 && connNums.length > 0) {
        busNums.forEach((bn, i) => {
          const cn = connNums[Math.min(i, connNums.length - 1)];
          chips.push({
            kind: 'bus_to_train',
            trainNumber: bn,
            targetTrainNumber: cn,
            note: fullText,
          });
          busTrains.push(bn);
          roles.set(bn, 'bus');
        });
        for (const cn of connNums) {
          connectingTrains.push(cn);
          roles.set(cn, 'connecting');
        }
        return {
          chips,
          busTrains,
          cancelledTrains,
          replacementTrains,
          connectingTrains,
          roles,
          busText: beforeConn.trim() || entry,
        };
      }
    }

    const busNums = extractCandidateTrainNums(entry, allowed);
    for (const bn of busNums) {
      chips.push({ kind: 'bus', trainNumber: bn, note: fullText });
      busTrains.push(bn);
      roles.set(bn, 'bus');
    }
    return {
      chips,
      busTrains,
      cancelledTrains,
      replacementTrains,
      connectingTrains,
      roles,
      busText: entry,
    };
  }

  // 4. Standalone cancelled train ("izostaje vlak 971" / "neće voziti vlakovi 3004 i 3006")
  if (introIsCancel || CANCEL_CLAUSE_RE.test(entry)) {
    const nums = extractCandidateTrainNums(entry, allowed);
    for (const n of nums) {
      chips.push({ kind: 'cancelled', trainNumber: n, note: fullText });
      cancelledTrains.push(n);
      roles.set(n, 'cancelled');
    }
    return {
      chips,
      busTrains,
      cancelledTrains,
      replacementTrains,
      connectingTrains,
      roles,
      busText: '',
    };
  }

  // 5. Explicit delay ("vlak 4061 kasni oko 18 minuta")
  const delayMin = extractDelayMinutes(fullText);
  if ((delayMin !== null && delayMin > 0) || DELAY_KEYWORD_RE.test(fullText)) {
    const nums = extractCandidateTrainNums(entry, allowed);
    for (const n of nums) {
      chips.push({
        kind: 'delayed',
        trainNumber: n,
        delayMinutes: delayMin ?? undefined,
        note: fullText,
      });
      roles.set(n, 'delayed');
    }
    return {
      chips,
      busTrains,
      cancelledTrains,
      replacementTrains,
      connectingTrains,
      roles,
      busText: '',
    };
  }

  // 6. Shortened / diverted / modified service ("vozi skraćeno", "ne zaustavlja se")
  if (MODIFIED_KEYWORD_RE.test(fullText)) {
    const nums = extractCandidateTrainNums(entry, allowed);
    for (const n of nums) {
      chips.push({ kind: 'modified', trainNumber: n, note: fullText });
      roles.set(n, 'affected');
    }
    return {
      chips,
      busTrains,
      cancelledTrains,
      replacementTrains,
      connectingTrains,
      roles,
      busText: '',
    };
  }

  return {
    chips,
    busTrains,
    cancelledTrains,
    replacementTrains,
    connectingTrains,
    roles,
    busText: '',
  };
}

/**
 * Classifies train roles inside a single notice bullet so inline clickable train numbers
 * match the exact semantic role of that bullet (e.g. cancelled in red strikethrough,
 * replacement/connecting train in blue, replacement bus in amber).
 */
export function classifyBulletTrainRoles(
  bullet: string,
  allowedTrains: string[],
): Map<string, InlineTrainRole> {
  const allowed = new Set(allowedTrains);
  const roles = new Map<string, InlineTrainRole>();
  const { intro, entries } = splitBulletIntroAndEntries(bullet, allowed);
  for (const entry of entries) {
    const parsed = parseBulletSubEntry(intro, entry, allowed);
    for (const [tn, role] of parsed.roles) {
      if (!roles.has(tn)) {
        roles.set(tn, role);
      }
    }
  }
  return roles;
}

/**
 * Extracts genuine replacement-bus sub-entries (and their actual bus-replaced train numbers,
 * excluding replacement/connecting trains like "vlakom 2207" or "presjedaju na vlak 580")
 * from a single HŽPP daily-notice bullet for OSRM road enrichment.
 */
export function extractDailyBusSubEntries(
  bullet: string,
  allowedTrains: Set<string>,
): DailyBusSubEntry[] {
  const { intro, entries } = splitBulletIntroAndEntries(bullet, allowedTrains);
  const out: DailyBusSubEntry[] = [];
  for (const entry of entries) {
    const parsed = parseBulletSubEntry(intro, entry, allowedTrains);
    if (parsed.busTrains.length > 0) {
      out.push({
        text: parsed.busText || entry,
        trainNumbers: [...new Set(parsed.busTrains)],
      });
    }
  }
  return out;
}

/**
 * Parses an HŽPP alert into structured, semantically meaningful train chips
 * (cancelled -> replacement train, bus -> connecting train, standalone cancelled,
 * coupled, delayed, modified, replacement bus, and fallback affected trains).
 */
export function extractAlertTrainInsights(alert: ServiceAlert): AlertTrainInsights {
  const allowed = new Set(alert.trainNumbers);
  const items = alert.changes && alert.changes.length > 0 ? alert.changes : [alert.summary];

  const rawChips: AlertTrainChip[] = [];
  const busTrainNumbers = new Set<string>();
  const cancelledTrainNumbers = new Set<string>();
  const replacementTrainNumbers = new Set<string>();
  const connectingTrainNumbers = new Set<string>();
  const roleByTrain = new Map<string, InlineTrainRole>();

  for (const bullet of items) {
    const { intro, entries } = splitBulletIntroAndEntries(bullet, allowed);
    for (const entry of entries) {
      const parsed = parseBulletSubEntry(intro, entry, allowed);
      rawChips.push(...parsed.chips);
      for (const n of parsed.busTrains) busTrainNumbers.add(n);
      for (const n of parsed.cancelledTrains) cancelledTrainNumbers.add(n);
      for (const n of parsed.replacementTrains) replacementTrainNumbers.add(n);
      for (const n of parsed.connectingTrains) connectingTrainNumbers.add(n);
      for (const [tn, role] of parsed.roles) {
        if (!roleByTrain.has(tn)) roleByTrain.set(tn, role);
      }
    }
  }

  // Unify trains that are both cancelled -> replacement train on one leg AND bus on another leg
  // (e.g. 931: Zagreb-Gradec replaced by 2207 -> bus, Gradec-Bjelovar bus) into one clear chip
  const replacedChipBySource = new Map<string, AlertTrainChip>();
  for (const ch of rawChips) {
    if (ch.kind === 'replaced_by_train' && !replacedChipBySource.has(ch.trainNumber)) {
      replacedChipBySource.set(ch.trainNumber, ch);
    }
  }

  const chips: AlertTrainChip[] = [];
  const seenKeys = new Set<string>();
  const representedTrains = new Set<string>();

  for (const ch of rawChips) {
    if (ch.kind === 'bus' && replacedChipBySource.has(ch.trainNumber)) {
      const repChip = replacedChipBySource.get(ch.trainNumber)!;
      repChip.thenBus = true;
      if (!repChip.note.includes(ch.note)) {
        repChip.note = `${repChip.note} · ${ch.note}`;
      }
      continue;
    }

    const key = `${ch.kind}|${ch.trainNumber}|${ch.targetTrainNumber ?? ''}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    chips.push(ch);
    representedTrains.add(ch.trainNumber);
    if (ch.targetTrainNumber) representedTrains.add(ch.targetTrainNumber);
  }

  // Ensure every train in alert.trainNumbers is still clickable even if phrased unusually
  for (const tn of alert.trainNumbers) {
    if (representedTrains.has(tn)) continue;
    const defaultBus = alert.category !== 'daily' && alert.isReplacementBus;
    const kind: AlertTrainChipKind = defaultBus ? 'bus' : 'affected';
    if (defaultBus) {
      busTrainNumbers.add(tn);
      roleByTrain.set(tn, 'bus');
    } else if (!roleByTrain.has(tn)) {
      roleByTrain.set(tn, 'affected');
    }
    chips.push({
      kind,
      trainNumber: tn,
      note: getAlertSummaryForTrain(alert, tn),
    });
    representedTrains.add(tn);
  }

  return {
    chips,
    busTrainNumbers,
    cancelledTrainNumbers,
    replacementTrainNumbers,
    connectingTrainNumbers,
    roleByTrain,
  };
}

/**
 * Determines whether an alert actually indicates a replacement bus for `trainNumber`.
 * Uses semantic Croatian clause parsing so replacement trains (e.g. "prevezeni vlakom 2207
 * gdje presjedaju na zamjenski autobus") and connecting onward trains (e.g. "presjedaju na
 * vlak 580") are NEVER falsely flagged as replacement buses.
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
    return BUS_KEYWORD_RE.test(alert.summary);
  }
  const insights = extractAlertTrainInsights(alert);
  return insights.busTrainNumbers.has(cleanNum);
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

const RECURRING_BULLET_RE =
  /\b(?:od\s+ponedjeljka\s+do\s+petka|svakodnevno|do\s+daljnjega|izuzev\s+vikenda|u\s+dane\s+\d)/i;

/**
 * Returns true when a single bullet inside today's daily notice lists explicit clock times
 * (e.g. "08:51 – 09:27") and ALL of those times finished more than `graceMin` minutes ago.
 * Recurring / open-ended notices ("od ponedjeljka do petka", "do daljnjega") always return false.
 */
export function isDailyBulletFinished(
  bullet: string,
  nowMinutesOfDay: number,
  graceMin = 30,
  todayDateStr?: string,
  alertTitle?: string,
): boolean {
  if (!bullet || RECURRING_BULLET_RE.test(bullet)) return false;

  const bulletDateStr = todayDateStr
    ? resolveDailyBulletDateStr(bullet, alertTitle ?? '', todayDateStr)
    : null;

  // Never mark an advance future-dated bullet (e.g. "Dana 31. prosinca..." viewed on Dec 29/30) as finished!
  if (bulletDateStr && todayDateStr && bulletDateStr > todayDateStr) {
    return false;
  }

  const formatted = formatNoticeText(bullet);
  // First detect explicit dep–arr pairs (both "20:40–10:30" and "Zurich 20:40 – Zagreb 10:30")
  // so overnight international runs use today's morning arrival (10:30) rather than
  // yesterday's evening departure (20:40)!
  const pairRe =
    /\b([01]?\d|2[0-3]):([0-5]\d)\s*[–-]\s*(?:[^\d;.,()\n]{1,40}\s+)?([01]?\d|2[0-3]):([0-5]\d)\b/g;
  const pairEndMins: number[] = [];
  let hasOvernightPair = false;
  let pm: RegExpExecArray | null;
  while ((pm = pairRe.exec(formatted)) !== null) {
    const depM = Number.parseInt(pm[1], 10) * 60 + Number.parseInt(pm[2], 10);
    const arrM = Number.parseInt(pm[3], 10) * 60 + Number.parseInt(pm[4], 10);
    if (depM >= 18 * 60 && arrM <= 14 * 60) {
      hasOvernightPair = true;
      pairEndMins.push(arrM);
    } else {
      pairEndMins.push(Math.max(depM, arrM));
    }
  }

  let latestMin = -1;
  if (pairEndMins.length > 0) {
    latestMin = Math.max(...pairEndMins);
  } else {
    const re = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(formatted)) !== null) {
      const mins = Number.parseInt(m[1], 10) * 60 + Number.parseInt(m[2], 10);
      if (mins > latestMin) latestMin = mins;
    }
  }
  if (latestMin < 0) return false;

  // If this timed bullet belonged to yesterday's digest (e.g. Dec 29 22:11 viewed at 00:08 on Dec 30),
  // it is already finished unless it's a post-midnight arrival (00:00–03:30) still within grace window.
  if (bulletDateStr && todayDateStr && bulletDateStr < todayDateStr) {
    if (latestMin < 210 && nowMinutesOfDay - latestMin <= graceMin) return false;
    return true;
  }

  // Don't mark early-morning (00:00–03:30) overnight arrivals as finished if it's still late evening
  if (!hasOvernightPair && latestMin < 210 && nowMinutesOfDay >= 1080) return false;
  return nowMinutesOfDay - latestMin > graceMin;
}

export interface TrainCancellationInfo {
  cancelled: boolean;
  replacementTrain?: string;
  thenBus?: boolean;
  note: string;
}

/**
 * Checks whether `trainNumber` is explicitly cancelled (or cancelled with a named replacement
 * train) in any service/daily alert active on `dateStr`.
 */
export function getTrainCancellationInfo(
  alerts: ServiceAlert[],
  trainNumber: string,
  dateStr: string,
): TrainCancellationInfo | null {
  const tn = trainNumber.trim();
  if (!tn || alerts.length === 0) return null;
  for (const rawAlert of alerts) {
    if (!rawAlert.trainNumbers.includes(tn)) continue;
    if (isAlertExpiredOnDate(rawAlert, dateStr)) continue;
    if (!isAlertActiveOnDateAndTime(rawAlert, dateStr)) continue;
    const alert = scopeDailyAlertToDate(rawAlert, dateStr);
    if (!alert) continue;
    const insights = extractAlertTrainInsights(alert);
    const chip = insights.chips.find(
      (c) =>
        c.trainNumber === tn && (c.kind === 'replaced_by_train' || c.kind === 'cancelled'),
    );
    if (chip) {
      return {
        cancelled: true,
        ...(chip.targetTrainNumber ? { replacementTrain: chip.targetTrainNumber } : {}),
        ...(chip.thenBus ? { thenBus: true } : {}),
        note: chip.note,
      };
    }
  }
  return null;
}
