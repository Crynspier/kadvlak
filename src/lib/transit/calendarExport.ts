import { formatMinutesHHMM } from './calendar';

export interface IcsJourneyLeg {
  trainNumber: string;
  category?: string;
  fromStopName: string;
  toStopName: string;
  depMin: number;
  arrMin: number;
  hasReplacementBus?: boolean;
}

export interface IcsJourneyInput {
  /** Service date in YYYY-MM-DD (Europe/Zagreb) */
  dateStr: string;
  fromName: string;
  toName: string;
  legs: IcsJourneyLeg[];
  /** Optional full URL back to Kadvlak live journey view */
  url?: string;
  /** Optional unique ID seed */
  uidSeed?: string;
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats a YYYY-MM-DD date + minutes-from-midnight (supporting >= 1440 post-midnight rollover)
 * into RFC 5545 local timestamp YYYYMMDDTHHMMSS.
 */
export function formatIcsLocalDateTime(dateStr: string, totalMinutes: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const baseYear = match ? Number(match[1]) : 2026;
  const baseMonth = match ? Number(match[2]) - 1 : 0;
  const baseDay = match ? Number(match[3]) : 1;

  const safeMin = Math.max(0, Math.round(totalMinutes));
  const dayOffset = Math.floor(safeMin / 1440);
  const minuteOfDay = safeMin % 1440;
  const hh = Math.floor(minuteOfDay / 60);
  const mm = minuteOfDay % 60;

  const dt = new Date(Date.UTC(baseYear, baseMonth, baseDay + dayOffset));
  const y = dt.getUTCFullYear();
  const m = pad2(dt.getUTCMonth() + 1);
  const d = pad2(dt.getUTCDate());
  return `${y}${m}${d}T${pad2(hh)}${pad2(mm)}00`;
}

function formatUtcStamp(date: Date): string {
  return (
    `${date.getUTCFullYear()}` +
    `${pad2(date.getUTCMonth() + 1)}` +
    `${pad2(date.getUTCDate())}T` +
    `${pad2(date.getUTCHours())}` +
    `${pad2(date.getUTCMinutes())}` +
    `${pad2(date.getUTCSeconds())}Z`
  );
}

function foldIcsLine(line: string): string {
  // RFC 5545 Section 3.1: fold lines longer than 75 UTF-8 octets with CRLF + single space
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const out: string[] = [];
  let current = '';
  let currentBytes = 0;
  let maxBytes = 75;
  for (const ch of line) {
    const chBytes = encoder.encode(ch).length;
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      out.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      maxBytes = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) out.push(current);
  return out.join('\r\n');
}

/**
 * Builds an RFC 5545 .ics calendar file for a single or multi-leg rail journey
 * in Europe/Zagreb local time (including VTIMEZONE rules for CET/CEST).
 */
export function buildJourneyIcs(input: IcsJourneyInput, now = new Date()): string {
  if (input.legs.length === 0) {
    throw new Error('Cannot build .ics calendar event without at least one leg');
  }

  // Normalize multi-leg times monotonically so overnight transfers past midnight never wrap backwards
  const normalizedLegs: Array<IcsJourneyLeg & { normDepMin: number; normArrMin: number }> = [];
  let dayOffsetMin = 0;
  let prevArr = -Infinity;
  for (const leg of input.legs) {
    let normDep = leg.depMin + dayOffsetMin;
    while (normDep < prevArr) {
      dayOffsetMin += 1440;
      normDep += 1440;
    }
    let normArr = leg.arrMin + dayOffsetMin;
    while (normArr < normDep) {
      normArr += 1440;
    }
    normalizedLegs.push({ ...leg, normDepMin: normDep, normArrMin: normArr });
    prevArr = normArr;
  }

  const first = normalizedLegs[0];
  const last = normalizedLegs[normalizedLegs.length - 1];
  const trainList = normalizedLegs.map((l) => l.trainNumber).join('+');
  const summary = `Vlak ${input.fromName} → ${input.toName} (${trainList})`;
  const safeUrl = input.url ? input.url.replace(/[\r\n]/g, '').trim() : undefined;

  const descLines: string[] = [];
  for (let i = 0; i < normalizedLegs.length; i++) {
    const leg = normalizedLegs[i];
    const catPrefix = leg.category ? `${leg.category} ` : '';
    const busSuffix = leg.hasReplacementBus ? ' [Zamjenski autobus]' : '';
    descLines.push(
      `${i + 1}. ${catPrefix}vlak ${leg.trainNumber}: ${leg.fromStopName} (${formatMinutesHHMM(leg.normDepMin)}) → ${leg.toStopName} (${formatMinutesHHMM(leg.normArrMin)})${busSuffix}`,
    );
    if (i < normalizedLegs.length - 1) {
      const nextLeg = normalizedLegs[i + 1];
      const waitMin = Math.max(0, nextLeg.normDepMin - leg.normArrMin);
      descLines.push(`   Presjedanje: ${leg.toStopName} (${waitMin} min)`);
    }
  }
  if (safeUrl) {
    descLines.push('');
    descLines.push(`Uživo na Kadvlaku: ${safeUrl}`);
  }

  const dtStart = formatIcsLocalDateTime(input.dateStr, first.normDepMin);
  const dtEnd = formatIcsLocalDateTime(input.dateStr, Math.max(first.normDepMin + 1, last.normArrMin));
  const rawSeed = input.uidSeed || `${input.dateStr}-${trainList}-${first.normDepMin}`;
  const safeUid = rawSeed.replace(/[^a-zA-Z0-9._-]/g, '-');

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kadvlak//HZPP Transit PWA//HR',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VTIMEZONE',
    'TZID:Europe/Zagreb',
    'X-LIC-LOCATION:Europe/Zagreb',
    'BEGIN:DAYLIGHT',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0200',
    'TZNAME:CEST',
    'DTSTART:19700329T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
    'END:DAYLIGHT',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0200',
    'TZOFFSETTO:+0100',
    'TZNAME:CET',
    'DTSTART:19701025T030000',
    'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:kadvlak-${safeUid}@kadvlak.pages.dev`,
    `DTSTAMP:${formatUtcStamp(now)}`,
    `DTSTART;TZID=Europe/Zagreb:${dtStart}`,
    `DTEND;TZID=Europe/Zagreb:${dtEnd}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `LOCATION:${escapeIcsText(input.fromName)}`,
    `DESCRIPTION:${escapeIcsText(descLines.join('\n'))}`,
    ...(safeUrl ? [`URL:${safeUrl}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ];

  return lines.map((l) => (l ? foldIcsLine(l) : l)).join('\r\n');
}
