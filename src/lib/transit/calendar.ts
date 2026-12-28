import type { CompactTrip, GtfsTriState, ScheduleBundle, TrainCategory } from './types';

export interface ZagrebClock {
  dateStr: string;      // YYYY-MM-DD
  dateNum: number;      // YYYYMMDD
  weekdayBit: number;   // 0=Mon .. 6=Sun
  minutesOfDay: number; // 0..1439
}

export function getZagrebNow(now: Date = new Date()): ZagrebClock {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Zagreb',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  });
  const parts = fmt.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const y = get('year');
  const m = get('month');
  const d = get('day');
  const hh = Number.parseInt(get('hour'), 10);
  const mm = Number.parseInt(get('minute'), 10);
  const wkMap: Record<string, number> = {
    Mon: 0,
    Tue: 1,
    Wed: 2,
    Thu: 3,
    Fri: 4,
    Sat: 5,
    Sun: 6,
  };
  const weekdayBit = wkMap[get('weekday')] ?? 0;
  const dateStr = `${y}-${m}-${d}`;
  const dateNum = Number.parseInt(`${y}${m}${d}`, 10);
  return {
    dateStr,
    dateNum,
    weekdayBit,
    minutesOfDay: hh * 60 + mm,
  };
}

export function getZagrebExactMinutes(now: Date = new Date()): number {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Zagreb',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(now);
  const get = (type: string) => Number.parseInt(parts.find((p) => p.type === type)?.value ?? '0', 10);
  return get('hour') * 60 + get('minute') + get('second') / 60;
}

export function parseDateStr(dateStr: string): { dateNum: number; weekdayBit: number } {
  const [yStr, mStr, dStr] = dateStr.split('-');
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10);
  const d = Number.parseInt(dStr, 10);
  const utc = new Date(Date.UTC(y, m - 1, d));
  const jsDay = utc.getUTCDay(); // 0=Sun..6=Sat
  const weekdayBit = jsDay === 0 ? 6 : jsDay - 1;
  return {
    dateNum: y * 10000 + m * 100 + d,
    weekdayBit,
  };
}

export function addDaysToDateStr(dateStr: string, deltaDays: number): string {
  const [yStr, mStr, dStr] = dateStr.split('-');
  const utc = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + deltaDays));
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isTripActiveOnDate(
  trip: CompactTrip,
  dateNum: number,
  weekdayBit: number,
): boolean {
  const bit = 1 << weekdayBit;
  for (let i = 0; i < trip.c.length; i++) {
    const [start, end, mask] = trip.c[i];
    if (dateNum >= start && dateNum <= end && (mask & bit) !== 0) {
      return true;
    }
  }
  return false;
}

export function getNextActiveDates(
  trip: CompactTrip,
  fromDateStr: string,
  maxDaysAhead = 14,
  limit = 3,
): string[] {
  const out: string[] = [];
  for (let offset = 1; offset <= maxDaysAhead && out.length < limit; offset++) {
    const candidate = addDaysToDateStr(fromDateStr, offset);
    const { dateNum, weekdayBit } = parseDateStr(candidate);
    if (isTripActiveOnDate(trip, dateNum, weekdayBit)) {
      out.push(candidate);
    }
  }
  return out;
}

function dateNumToDateStr(n: number): string {
  const s = String(n).padStart(8, '0');
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/**
 * Computes the actual first and last active calendar dates present in the loaded GTFS bundle
 * (accounting for weekday bitmasks so e.g. end=20261213 with Mon-Sat mask resolves accurately to 2026-12-12).
 */
export function getScheduleDateBounds(
  bundle: ScheduleBundle | null,
): { minDateStr: string; maxDateStr: string } | null {
  if (!bundle || bundle.trips.length === 0) return null;
  let minNum = Infinity;
  let maxNum = 0;
  for (const trip of bundle.trips) {
    for (const [start, end] of trip.c) {
      if (start < minNum) minNum = start;
      if (end > maxNum) maxNum = end;
    }
  }
  if (!Number.isFinite(minNum) || maxNum <= 0) return null;

  let maxDateStr = dateNumToDateStr(maxNum);
  for (let back = 0; back < 7; back++) {
    const candidate = addDaysToDateStr(maxDateStr, -back);
    const { dateNum, weekdayBit } = parseDateStr(candidate);
    if (bundle.trips.some((t) => isTripActiveOnDate(t, dateNum, weekdayBit))) {
      maxDateStr = candidate;
      break;
    }
  }

  let minDateStr = dateNumToDateStr(minNum);
  for (let fwd = 0; fwd < 7; fwd++) {
    const candidate = addDaysToDateStr(minDateStr, fwd);
    const { dateNum, weekdayBit } = parseDateStr(candidate);
    if (bundle.trips.some((t) => isTripActiveOnDate(t, dateNum, weekdayBit))) {
      minDateStr = candidate;
      break;
    }
  }

  return { minDateStr, maxDateStr };
}

export function formatMinutesHHMM(totalMin: number): string {
  const normalized = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatDuration(mins: number, lang: 'hr' | 'en' = 'hr'): string {
  const safe = Math.max(0, Math.round(mins));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return lang === 'hr' ? `${h} h` : `${h}h`;
  return lang === 'hr' ? `${h} h ${m} min` : `${h}h ${m}m`;
}

export function classifyTrainCategory(trainNumber: string): TrainCategory {
  const num = Number.parseInt(trainNumber.replace(/\D/g, ''), 10);
  if (Number.isNaN(num)) return 'P';
  if (num >= 520 && num <= 559) return 'ICN';
  if (num >= 500 && num <= 599) return 'IC';
  if (num >= 150 && num <= 499) return 'IR';
  if (num >= 700 && num <= 799) return 'B';
  if (num >= 900 && num <= 999) return 'U';
  return 'P';
}

export interface TrainAmenitiesSummary {
  lowFloorConfirmed: boolean;
  bikesConfirmed: boolean;
  /** GTFS 3-state flag: 0 = unknown, 1 = accessible/low-floor, 2 = explicitly not accessible */
  lowFloorStatus: GtfsTriState;
  /** GTFS 3-state flag: 0 = unknown, 1 = bicycles allowed, 2 = explicitly no bicycles */
  bikesStatus: GtfsTriState;
  wifiStatus: 'typical_low_floor' | 'varies_fast' | 'unknown';
  outletsStatus: 'typical_low_floor' | 'select_compartments' | 'unknown';
}

export function describeTrainAmenities(
  trip: CompactTrip,
  category: TrainCategory,
): TrainAmenitiesSummary {
  const lowFloorStatus: GtfsTriState = trip.w === 1 ? 1 : trip.w === 2 ? 2 : 0;
  const bikesStatus: GtfsTriState = trip.b === 1 ? 1 : trip.b === 2 ? 2 : 0;
  const lowFloorConfirmed = lowFloorStatus === 1;
  const bikesConfirmed = bikesStatus === 1;

  if (lowFloorConfirmed) {
    return {
      lowFloorConfirmed,
      bikesConfirmed,
      lowFloorStatus,
      bikesStatus,
      wifiStatus: 'typical_low_floor',
      outletsStatus: 'typical_low_floor',
    };
  }

  if (category === 'B' || category === 'IC' || category === 'ICN' || category === 'IR') {
    return {
      lowFloorConfirmed,
      bikesConfirmed,
      lowFloorStatus,
      bikesStatus,
      wifiStatus: 'varies_fast',
      outletsStatus: 'select_compartments',
    };
  }

  return {
    lowFloorConfirmed,
    bikesConfirmed,
    lowFloorStatus,
    bikesStatus,
    wifiStatus: 'unknown',
    outletsStatus: 'unknown',
  };
}

export function normalizeCroatianText(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
