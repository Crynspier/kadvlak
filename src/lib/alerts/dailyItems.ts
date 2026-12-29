import type { DailyNoticeItemMeta, DailyNoticeScope } from '../transit/types';
import { formatNoticeText } from './hzppParser';

const BREAKING_SCOPE_RE =
  /\b(?:izvanredn\w*\s+doga[dđ]aj\w*|prekid\w*\s+promet\w*|promet\w*[^.]{0,60}?\b(?:u\s+prekidu|obustavljen\w*)|u\s+prekidu\s+do\s+opoziva|zastoj\w*|nezgod\w*|nalet\w*|iskliznu[cć]\w*|ote[zž]an\w*\s+promet\w*|mogu[cć]a\s+su\s+ka[sš]njenj\w*|ka[sš]njenj\w*\s+vlakova\s+na\s+podru[cč]ju|kvar\w*\s+(?:infras?truktur\w*|kontaktne\s+mre[zž]e|signalno|napajanj\w*\s+mre[zž]e)|obustavljen\w*\s+promet)/i;

const STATION_INFO_RE =
  /\b(?:putni[cč]ka\s+blagajn\w*|blagajn\w*|prodaj\w*\s+(?:prijevoznih\s+)?karat\w*|ne\s+ispostavlja\s+prijevozne\s+karte|kartomat\w*|[cč]ekaonic\w*|kolodvorsk\w*\s+zgrad\w*)\b/i;

const RECURRING_SCOPE_RE =
  /\b(?:od\s+ponedjeljka\s+do\s+petka|pon\.?\s*[-–]\s*pet\.?|svakodnevno|izuzev\s+vikenda|osim\s+blagdana|osim\s+subot|u\s+dane\s+\d{1,2}\.\s*,|od\s+\d{1,2}\.?\s*(?:[a-zčćžšđ]+\s*)?do\s+\d{1,2}\.?\s*(?:sije[cč]|velja|o[zž]uj|trav|svib|lipn|srpn|kolov|rujn|listop|studen|prosin|\d{1,2}\.))/i;

function fnv1aHex(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function normalizeForKey(text: string): string {
  return formatNoticeText(text)
    .toLowerCase()
    .replace(/[.,;:!?()[\]"'–—-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Stable per-bullet identifier matching the exact normalized notice text.
 * Used as the map key for `ServiceAlert.itemMeta` and D1 `notice_items`.
 */
export function computeDailyItemKey(text: string): string {
  return `di-${fnv1aHex(normalizeForKey(text))}`;
}

/**
 * Classifies a single daily-notice bullet into one of four passenger-oriented scopes:
 * - `breaking`: live emergencies, station incidents, line stoppages, area-wide delays
 * - `station_info`: ticket-office / waiting-room notices without train disruptions
 * - `recurring`: standing weekday (Mon-Fri) or multi-day date-range bus/train replacements
 * - `today`: today's single-day cancellations, replacements, or buses
 */
export function classifyDailyNoticeScope(text: string): DailyNoticeScope {
  const norm = formatNoticeText(text);
  if (BREAKING_SCOPE_RE.test(norm)) return 'breaking';
  const hasTrainNums = /(?<![\d.:])\b\d{3,5}\b(?![\d:]|\.\d)/.test(
    norm.replace(/\b20\d{2}\b/g, ''),
  );
  if (STATION_INFO_RE.test(norm) && !hasTrainNums) return 'station_info';
  if (RECURRING_SCOPE_RE.test(norm)) return 'recurring';
  if (STATION_INFO_RE.test(norm)) return 'station_info';
  return 'today';
}

/**
 * Extracts train numbers mentioned inside a single bullet (excluding calendar years 2020-2035).
 */
export function extractBulletTrainNumbers(text: string): string[] {
  const found = new Set<string>();
  const matches = formatNoticeText(text).match(/(?<![\d.:])\b\d{3,5}\b(?![\d:]|\.\d)/g) ?? [];
  for (const n of matches) {
    const val = Number.parseInt(n, 10);
    if (val >= 100 && val <= 99999 && !(val >= 2020 && val <= 2035)) {
      found.add(n);
    }
  }
  return Array.from(found).sort();
}

/**
 * Coarse subject identifier used on the backend to detect when HŽPP silently edits an
 * already-published item (e.g. fixing a typo or time) versus publishing a genuinely new item.
 */
export function computeDailyTopicKey(text: string, trainNumbers?: string[]): string {
  const scope = classifyDailyNoticeScope(text);
  const trains =
    trainNumbers && trainNumbers.length > 0
      ? [...trainNumbers].sort()
      : extractBulletTrainNumbers(text);
  if (trains.length > 0) {
    return `${scope}:t:${trains.join(',')}`;
  }
  // Fallback for non-train notices (e.g. Vrapče ticket office or station-wide incident):
  // use the first 4 meaningful words (>=4 chars) as topic anchor
  const words = normalizeForKey(text)
    .split(' ')
    .filter((w) => w.length >= 4 && !/^(zbog|radi|vlak|vlaka|putnici|prometa|podru[cč]ju)$/.test(w))
    .slice(0, 4);
  return `${scope}:w:${fnv1aHex(words.join('|') || normalizeForKey(text))}`;
}

/**
 * Computes Jaccard word similarity in [0, 1] between two notice bullets.
 * Helps the backend recognize minor HŽPP text edits without exposing them as new alerts.
 */
export function noticeWordSimilarity(a: string, b: string): number {
  const wordsA = new Set(normalizeForKey(a).split(' ').filter((w) => w.length >= 3));
  const wordsB = new Set(normalizeForKey(b).split(' ').filter((w) => w.length >= 3));
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let inter = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) inter++;
  }
  const union = wordsA.size + wordsB.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Formats HŽPP notice copy for passenger display:
 * - Normalizes dot-formatted clock times via `formatNoticeText()`
 * - Reorders interleaved `Train Place HH:MM – Place HH:MM` pairs into cleaner
 *   `Train Place → Place (HH:MM–HH:MM)` so passengers scan corridor first, then times
 * - Cleans frequent HŽPP typos ("će bit prevezeni" -> "će biti prevezeni", "Od 14 do 31." -> "Od 14. do 31.")
 */
export function formatNoticeDisplayText(raw: string): string {
  if (!raw) return raw;
  let out = formatNoticeText(raw);

  // Reorder "2313 Zagreb GK 10:58 – Gradec stj. 11:53" -> "2313 Zagreb GK → Gradec stj. (10:58–11:53)"
  // Anchored to a preceding 3-5 digit train number so prose text is never accidentally rewritten.
  const placeTimePairRe =
    /(\b\d{3,5})(\s+)([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\- ]{1,34}?)\s+(\d{2}:\d{2})\s*[–-]\s*([A-ZČĆŽŠĐ][A-Za-zČĆŽŠĐčćžšđ.\- ]{1,34}?)\s+(\d{2}:\d{2})/g;

  out = out.replace(
    placeTimePairRe,
    (_m, trainNum: string, sp: string, fromPlace: string, dep: string, toPlace: string, arr: string) => {
      const f = fromPlace.trim();
      const t = toPlace.trim();
      // Guard against capturing sentence connectors inside station names
      if (/\b(?:putnici|vlak|izostaje|autobus|zbog)\b/i.test(f) || /\b(?:putnici|vlak|izostaje|autobus|zbog)\b/i.test(t)) {
        return _m;
      }
      return `${trainNum}${sp}${f} → ${t} (${dep}–${arr})`;
    },
  );

  // Tidy minor HŽPP copy typos without changing meaning (avoid ASCII \b before non-ASCII 'ć')
  out = out
    .replace(/(^|\s)će\s+bit\s+(prevezen|otkazan|uveden|supstituir)/gi, '$1će biti $2')
    .replace(/\bOd\s+(\d{1,2})\s+do\s+(\d{1,2}\.)/g, 'Od $1. do $2')
    .replace(/\binfratruktur(a|e|i|u|om)\b/gi, 'infrastruktur$1');

  return out;
}

/**
 * Formats a UTC ISO timestamp as local Europe/Zagreb HH:MM (e.g. "13:15").
 */
export function formatZagrebTimeHHMM(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Zagreb',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(dt);
    const h = parts.find((p) => p.type === 'hour')?.value;
    const m = parts.find((p) => p.type === 'minute')?.value;
    if (h && m) return `${h}:${m}`;
  } catch {
    // Fallback below
  }
  return null;
}

/**
 * Returns true if this item appeared after the initial morning batch and within `windowMin` minutes.
 */
export function isRecentlyAddedToday(
  meta: DailyNoticeItemMeta | undefined,
  nowMs: number,
  windowMin = 90,
): boolean {
  if (!meta || !meta.isNewToday) return false;
  const ts = Date.parse(meta.firstSeenAt);
  if (Number.isNaN(ts)) return false;
  const ageMs = nowMs - ts;
  return ageMs >= -60_000 && ageMs <= windowMin * 60_000;
}
