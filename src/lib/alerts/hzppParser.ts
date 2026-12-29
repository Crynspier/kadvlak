import type { ServiceAlert } from '../transit/types';

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,:;!?])/g, '$1')
    .trim();
}

function stripTagsToParagraphs(html: string): string[] {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<footer[\s\S]*$/i, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/<[^>]*$/, ' ');

  return cleaned
    .split('\n')
    .map((line) => decodeHtmlEntities(line))
    .filter((line) => line.length >= 12)
    .filter((line) => !/^(ovdje pogledajte|više informacija|preuzmite)/i.test(line));
}

function hashId(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `hzpp-${(h >>> 0).toString(16).padStart(8, '0')}`;
}

export function extractTrainNumbers(text: string, paragraphs: string[] = []): string[] {
  const found = new Set<string>();
  const contextRegex =
    /(?:vlak(?:a|u|ovi|ova|ovima|om)?|br\.?\s*vlaka|train\s*#?)\s*((?:\d{3,5}(?:\s*[,i/]\s*)?)+)/gi;
  let m: RegExpExecArray | null;
  while ((m = contextRegex.exec(text)) !== null) {
    const nums = m[1].match(/\b\d{3,5}\b/g);
    if (nums) {
      for (const n of nums) {
        if (Number(n) >= 100 && Number(n) <= 99999) {
          found.add(n);
        }
      }
    }
  }
  // Also capture explicit HŽPP train-schedule bullet lines, e.g. "983 Zagreb GK 7.27 – Čačinci 11.22"
  const lineStartTrain =
    /^\s*(\d{3,5})\s+[A-ZČĆŽŠĐ][A-Za-zČčĆćŽžŠšĐđ.\-\s]{2,32}\s+\d{1,2}[.:]\d{2}/;
  for (const p of paragraphs) {
    const lm = p.match(lineStartTrain);
    if (lm) {
      const n = lm[1];
      if (Number(n) >= 100 && Number(n) <= 99999) {
        found.add(n);
      }
    }
  }
  return Array.from(found);
}

export function extractDelayMinutes(text: string): number | null {
  const regex =
    /(?:ka[sš]njenj\w*|kasni\w*|zaka[sš]njenj\w*)[^0-9]{0,28}(\d{1,3})\s*(?:min|minuta|minute)/gi;
  let maxDelay = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const val = Number.parseInt(m[1], 10);
    if (!Number.isNaN(val) && val > maxDelay && val <= 480) {
      maxDelay = val;
    }
  }
  return maxDelay > 0 ? maxDelay : null;
}

export function extractTimeWindow(text: string): string | null {
  const m = text.match(
    /od\s+(\d{1,2})[.:](\d{2})\s*(?:sat[ai]?\s*)?do\s+(\d{1,2})[.:](\d{2})(?:\s*sat[ai]?)?\b/i,
  );
  if (!m) return null;
  const h1 = m[1].padStart(2, '0');
  const h2 = m[3].padStart(2, '0');
  return `${h1}:${m[2]} – ${h2}:${m[4]}`;
}

export function extractCorridorAndStops(title: string): {
  corridor: string | null;
  stopNames: string[];
  validFrom: string | null;
  validTo: string | null;
} {
  const dateMatch = title.match(/\(([^)]*\d+\.[^)]*)\)\s*$/);
  let validFrom: string | null = null;
  let validTo: string | null = null;
  if (dateMatch) {
    const datePart = dateMatch[1].trim();
    const range = datePart.split(/\s*[-–]\s*/);
    if (range.length === 2) {
      validFrom = range[0].trim();
      validTo = range[1].trim();
    } else {
      validFrom = datePart;
    }
  }

  const withoutDate = title.replace(/\([^)]*\)\s*$/, '').trim();
  const segments = withoutDate
    .split(/\s+[-–]\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 42);

  if (segments.length >= 2) {
    return {
      corridor: segments.join(' - '),
      stopNames: segments,
      validFrom,
      validTo,
    };
  }
  return {
    corridor: null,
    stopNames: [],
    validFrom,
    validTo,
  };
}

const DATE_PREFIX_WORDS_RE =
  /(?:^|[\s(])(?:od|do|te|i|ili|dane|dana|dan|osim|izuzev|odnosno|zaklju[cč]no\s+s)\s+$/i;
const PLACE_OR_TIME_PREFIX_RE = /(?:[A-Za-zČĆŽŠĐčćžšđ]\.?|\bu)\s+$/;
const TIME_UNIT_AFTER_RE = /^\s*(?:sat[ai]?\b|h\b)/i;
const TIME_RANGE_AFTER_RE =
  /^\s*(?:do\s+\d{1,2}[.:]\d{2}\s*(?:sat[ai]?\b|h\b)|[–—-]\s*(?:[A-ZČĆŽŠĐ]|\d{1,2}[.:]\d{2}))/;
const MEASURE_AFTER_RE = /^\s*(?:km|m\b|€|eur\b|kn\b|%|t\b)/i;

/**
 * Formats HŽPP notice prose cleanly without ever altering Croatian dates:
 * - Converts dot-formatted clock times ("8.51", "10.58", "12.02.", "u 4.00 sata") to "HH:MM" ("08:51", "10:58", "12:02.", "u 04:00 sata")
 * - Preserves Croatian dates ("31.12.2026.", "28.12.", "(2.11. - 5.12.)", "(do 12.12.)")
 * - Normalizes missing spaces after commas ("15:17,putnici" -> "15:17, putnici") and cramped time dashes ("10:58- Gradec" -> "10:58 – Gradec")
 */
export function formatNoticeText(raw: string): string {
  if (!raw) return raw;

  let out = raw.replace(/\b(\d{1,2})\.(\d{2})\b/g, (match, hStr: string, mStr: string, offset: number, full: string) => {
    const h = Number.parseInt(hStr, 10);
    const min = Number.parseInt(mStr, 10);
    if (h < 0 || h > 23 || min < 0 || min > 59) return match;

    const before = full.slice(Math.max(0, offset - 32), offset);
    const after = full.slice(offset + match.length, offset + match.length + 32);

    // Reject parts of full dates ("31.12.2026", "08.01.2027"), decimals, or measurements
    if (/\d[.:]$/.test(before)) return match;
    if (/^\.\d/.test(after)) return match;
    if (MEASURE_AFTER_RE.test(after)) return match;

    const hasTrailingDot = after.startsWith('.');
    const isPossibleMonth = min >= 1 && min <= 12;

    if (hasTrailingDot && isPossibleMonth) {
      // Ambiguous "DD.MM." vs sentence-ending "HH.MM." (e.g. "(do 12.12.)" vs "Gradec stj. 12.02.")
      const explicitTimeAfter = TIME_UNIT_AFTER_RE.test(after.slice(1)) || TIME_RANGE_AFTER_RE.test(after.slice(1));
      const explicitDateBefore = DATE_PREFIX_WORDS_RE.test(before) || /(?:[(\-–—]\s*|,\s*)$/.test(before);
      const explicitPlaceBefore = PLACE_OR_TIME_PREFIX_RE.test(before) && !DATE_PREFIX_WORDS_RE.test(before);
      if (!explicitTimeAfter && (explicitDateBefore || !explicitPlaceBefore)) {
        return match;
      }
    }

    return `${String(h).padStart(2, '0')}:${mStr}`;
  });

  // Tidy cramped HŽPP punctuation: "10:58- Gradec" -> "10:58 – Gradec", "15:17,putnici" -> "15:17, putnici"
  out = out
    .replace(/(\d{2}:\d{2})\s*[-–—]\s*(?=[A-ZČĆŽŠĐ])/g, '$1 – ')
    .replace(/,([A-Za-zČĆŽŠĐčćžšđ0-9])/g, ', $1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return out;
}

function cleanNoticeLine(raw: string): string {
  const stripped = raw
    .replace(/Ovdje\s+možete\s+preuzeti[\s\S]*$/i, '')
    .replace(/Ovdje\s+pogledajte[\s\S]*$/i, '')
    .replace(/Više\s+informacija\s+potražite[\s\S]*$/i, '')
    .replace(/Ispričavamo\s+se[\s\S]*$/i, '')
    .replace(/Zbog\s+posebne\s+regulacije[\s\S]*$/i, '')
    .trim();
  return formatNoticeText(stripped);
}

export interface HzppDroppedParagraph {
  text: string;
  reason:
    | 'footer'
    | 'boilerplate'
    | 'too_short'
    | 'truncated_limit'
    | 'section_header'
    | 'bus_stops_section';
}

export interface HzppAlertParseAudit {
  alertId: string;
  category: ServiceAlert['category'];
  title: string;
  rawParagraphs: string[];
  displayedChanges: string[];
  droppedParagraphs: HzppDroppedParagraph[];
}

function buildStructuredChangesWithAudit(
  paragraphs: string[],
  isDaily: boolean,
): { items: string[]; dropped: HzppDroppedParagraph[] } {
  const items: string[] = [];
  const dropped: HzppDroppedParagraph[] = [];
  const maxItems = isDaily ? 24 : 10;

  if (!isDaily) {
    let activeColonIntro: string | null = null;
    let groupedTrainLines: string[] = [];
    const flushWorksGroup = () => {
      if (activeColonIntro && groupedTrainLines.length > 0) {
        const merged = `${activeColonIntro} ${groupedTrainLines.join('; ')}`;
        items.push(merged.length > 900 ? `${merged.slice(0, 897).trimEnd()}…` : merged);
      } else if (activeColonIntro && activeColonIntro.length >= 25) {
        items.push(
          activeColonIntro.length > 420
            ? `${activeColonIntro.slice(0, 417).trimEnd()}…`
            : activeColonIntro,
        );
      }
      activeColonIntro = null;
      groupedTrainLines = [];
    };

    for (let pi = 0; pi < paragraphs.length; pi++) {
      const p = paragraphs[pi];
      if (/^mjesta\s+zaustavljanja\s+autobusa/i.test(p)) {
        flushWorksGroup();
        for (let k = pi; k < paragraphs.length; k++) {
          dropped.push({ text: paragraphs[k].slice(0, 260), reason: 'bus_stops_section' });
        }
        break;
      }
      if (
        /^(?:hž\s+putnički|o\s+nama|pravila\s+privatnosti|međunarodni\s+promet)/i.test(p) ||
        /060\s*333\s*444|informacije@hzpp\.hr/i.test(p)
      ) {
        flushWorksGroup();
        for (let k = pi; k < paragraphs.length; k++) {
          dropped.push({ text: paragraphs[k].slice(0, 260), reason: 'footer' });
        }
        break;
      }
      const cleaned = cleanNoticeLine(p);
      if (cleaned.length < 15) {
        dropped.push({ text: p.slice(0, 260), reason: cleaned.length === 0 ? 'boilerplate' : 'too_short' });
        continue;
      }

      if (/:\s*$/.test(cleaned)) {
        if (/^(?:kolodvor|stajalište|stajaliste)\b/i.test(cleaned)) {
          flushWorksGroup();
          items.push(cleaned);
          if (items.length >= maxItems) {
            for (let k = pi + 1; k < paragraphs.length; k++) {
              dropped.push({ text: paragraphs[k].slice(0, 260), reason: 'truncated_limit' });
            }
            break;
          }
          continue;
        }
        flushWorksGroup();
        activeColonIntro = cleaned;
        continue;
      }

      const isTrainScheduleBullet =
        /^(?:vlak\s+)?\d{3,5}\s+[A-ZČĆŽŠĐ]/i.test(cleaned) && cleaned.length <= 140;
      if (activeColonIntro && isTrainScheduleBullet) {
        groupedTrainLines.push(cleaned);
        continue;
      }

      flushWorksGroup();
      items.push(cleaned.length > 420 ? `${cleaned.slice(0, 417).trimEnd()}…` : cleaned);
      if (items.length >= maxItems) {
        for (let k = pi + 1; k < paragraphs.length; k++) {
          dropped.push({ text: paragraphs[k].slice(0, 260), reason: 'truncated_limit' });
        }
        break;
      }
    }
    flushWorksGroup();
    return { items: items.slice(0, maxItems), dropped };
  }

  let activeColonIntro: string | null = null;
  let groupedTrainLines: string[] = [];
  let activeSectionPrefix: string | null = null;

  const flushGrouped = () => {
    if (activeColonIntro && groupedTrainLines.length > 0) {
      // Split large train lists into chunks so no train number is ever truncated away
      let current = `${activeColonIntro} ${groupedTrainLines[0]}`;
      for (let idx = 1; idx < groupedTrainLines.length; idx++) {
        const nextLine = groupedTrainLines[idx];
        if (current.length + nextLine.length + 2 <= 460) {
          current = `${current}; ${nextLine}`;
        } else {
          items.push(current);
          current = `${activeColonIntro} ${nextLine}`;
        }
      }
      items.push(current);
    }
    activeColonIntro = null;
    groupedTrainLines = [];
  };

  for (let pi = 0; pi < paragraphs.length; pi++) {
    const p = paragraphs[pi];
    // Stop before HŽPP contact/international boilerplate footer inside daily notice
    if (
      /^(?:međunarodni\s+promet|hž\s+putnički|o\s+nama|pravila\s+privatnosti)$/i.test(p) ||
      /informacije\s+možete\s+dobiti|060\s*333\s*444|informacije@hzpp\.hr/i.test(p)
    ) {
      flushGrouped();
      for (let k = pi; k < paragraphs.length; k++) {
        dropped.push({ text: paragraphs[k].slice(0, 260), reason: 'footer' });
      }
      break;
    }

    const cleaned = cleanNoticeLine(p);
    if (cleaned.length < 12) {
      dropped.push({ text: p.slice(0, 260), reason: cleaned.length === 0 ? 'boilerplate' : 'too_short' });
      continue;
    }

    // Sub-heading like "Obavijest o zamjenskom prijevozu autobusom"
    if (/^obavijest\s+o\s+zamjenskom\s+prijevozu\s+autobusom$/i.test(cleaned)) {
      flushGrouped();
      activeSectionPrefix = 'Zamjenski autobus:';
      dropped.push({ text: cleaned, reason: 'section_header' });
      continue;
    }

    // Intro sentence ending with ":" (e.g. "Zbog poteškoća... sljedeći vlakovi bit će supstituirani autobusom:")
    if (/:\s*$/.test(cleaned)) {
      flushGrouped();
      activeSectionPrefix = null;
      activeColonIntro = cleaned;
      continue;
    }

    // Train-schedule bullet directly following a ":" intro (e.g. "5826 Šibenik 14.27 - Perković 14.56" or "932 Bjelovar 8.51 - Gradec... - Putnici vlaka 932 nastavljaju...")
    const isShortTrainBullet =
      /^(?:vlak\s+)?\d{3,5}\s+[A-ZČĆŽŠĐ]/i.test(cleaned) && cleaned.length <= 260;
    if (activeColonIntro && isShortTrainBullet) {
      groupedTrainLines.push(cleaned);
      continue;
    }

    flushGrouped();

    // Fragment bullet following "Obavijest o zamjenskom prijevozu autobusom" (starts with lowercase "između..." / "umjesto...")
    if (activeSectionPrefix && /^[a-zčćžšđ]/.test(cleaned)) {
      const prefixed = `${activeSectionPrefix} ${cleaned}`;
      items.push(prefixed.length > 380 ? `${prefixed.slice(0, 377).trimEnd()}…` : prefixed);
      if (items.length >= maxItems) {
        for (let k = pi + 1; k < paragraphs.length; k++) {
          dropped.push({ text: paragraphs[k].slice(0, 260), reason: 'truncated_limit' });
        }
        break;
      }
      continue;
    }

    activeSectionPrefix = null;

    // Split multi-notice daily paragraph on sentence boundaries introducing a new date/train
    const parts = cleaned
      .split(/(?<=\.)\s+(?=(?:Od\s+\d|Dana\s+\d|Vlak\s+\d|Zbog\s+|Na\s+relaciji))/i)
      .map((x) => x.trim())
      .filter((x) => x.length >= 15);
    for (const part of parts) {
      items.push(part.length > 380 ? `${part.slice(0, 377).trimEnd()}…` : part);
      if (items.length >= maxItems) break;
    }
    if (items.length >= maxItems) {
      for (let k = pi + 1; k < paragraphs.length; k++) {
        dropped.push({ text: paragraphs[k].slice(0, 260), reason: 'truncated_limit' });
      }
      break;
    }
  }

  flushGrouped();
  return { items: items.slice(0, maxItems), dropped };
}

function extractBusStopLocations(htmlBlock: string): string[] {
  const idx = htmlBlock.search(/mjesta\s+zaustavljanja\s+autobusa/i);
  if (idx < 0) return [];
  const tail = htmlBlock
    .slice(idx, idx + 7000)
    .replace(/<footer[\s\S]*$/i, '')
    .replace(/<[^>]*$/, '');
  const rawLines = tail
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|div|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .map((l) => decodeHtmlEntities(l))
    .filter((l) => l.length >= 4 && l.length <= 220);

  const stops: string[] = [];
  for (const line of rawLines.slice(1)) {
    if (
      /^(ispričavamo|zbog posebne|ovdje pogledajte|ovdje možete|putnici|međunarodni promet|detaljnije|više informacija|hž\s+putnički|o\s+nama|zapošljavanje|planovi\s+i\s+izvještaji|javna\s+nabava|pravila\s+privatnosti|©|\{\{|"stations)/i.test(
        line,
      )
    ) {
      break;
    }
    const isStopEntry =
      /^(kolodvor|stajalište|stajaliste|smjer|➢|[-–•])/i.test(line) ||
      /\s[–-]\s/.test(line) ||
      /^(?:velika\s+mučna|reka)\b/i.test(line);
    if (isStopEntry) {
      stops.push(line);
      if (stops.length >= 35) break;
    } else if (stops.length > 0 && line.length <= 80 && !/[{}[\]"<>]/.test(line)) {
      // Join soft-wrapped continuation words (e.g. "prijelaza", "kućnog broja 46)") onto previous stop line
      stops[stops.length - 1] = `${stops[stops.length - 1]} ${line}`.trim();
    }
  }
  return stops;
}

/**
 * Pure TypeScript parser for https://www.hzpp.hr/hr/informacije?type=info
 * Returns both parsed `ServiceAlert[]` and per-alert raw vs displayed audit metadata
 * for hidden backend parser diagnostics.
 */
export function parseHzppInfoHtmlWithAudit(
  html: string,
  sourceUrl = 'https://www.hzpp.hr/hr/informacije?type=info',
  nowIso = new Date().toISOString(),
): { alerts: ServiceAlert[]; audits: HzppAlertParseAudit[] } {
  const alerts: ServiceAlert[] = [];
  const audits: HzppAlertParseAudit[] = [];
  const seenIds = new Set<string>();

  const headingRegex = /<(h[2-4])[^>]*>([\s\S]*?)<\/\1>/gi;
  const headings: Array<{ level: string; title: string; start: number; end: number }> = [];

  let match: RegExpExecArray | null;
  while ((match = headingRegex.exec(html)) !== null) {
    const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ' '));
    if (!title) continue;
    headings.push({
      level: match[1].toLowerCase(),
      title,
      start: match.index,
      end: match.index + match[0].length,
    });
  }

  let currentSection: 'none' | 'daily' | 'works' = 'none';
  const ignoredTitles = new Set([
    'ponude i usluge',
    'korisnički centar',
    'izdvojeno',
    'ostalo',
    'kontakt',
  ]);

  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    const lower = h.title.toLowerCase();

    if (
      ignoredTitles.has(lower) ||
      lower.startsWith('verified') ||
      lower.startsWith('contacts')
    ) {
      continue;
    }
    if (lower.includes('stanje u prometu')) {
      currentSection = 'daily';
      continue;
    }
    if (lower.includes('radovi na pruzi')) {
      currentSection = 'works';
      continue;
    }
    if (currentSection === 'none') continue;

    if (/^(hž putnički|o nama|zapošljavanje|pravila privatnosti)/i.test(h.title)) {
      break;
    }

    const nextStart =
      i + 1 < headings.length ? headings[i + 1].start : Math.min(html.length, h.end + 8000);
    const isDailyHeading = lower.includes('dnevne obavijesti');
    let rawBody = html.slice(h.end, Math.min(nextStart, h.end + (isDailyHeading ? 12000 : 8000)));
    // Trim global website footer if this is the final alert before <footer>
    const footerCut = rawBody.search(/<footer\b|HŽ\s+Putnički\s+prijevoz\s+društvo\s+s\s+ograničenom/i);
    if (footerCut >= 0) {
      rawBody = rawBody.slice(0, footerCut);
    }
    const paragraphs = stripTagsToParagraphs(rawBody);
    const bodyText = paragraphs.join(' ');
    const category: ServiceAlert['category'] =
      currentSection === 'works'
        ? 'works'
        : isDailyHeading
          ? 'daily'
          : 'disruption';

    const { items: changes, dropped } = buildStructuredChangesWithAudit(paragraphs, isDailyHeading);
    const cleanBodyForMeta = changes.length > 0 ? changes.join(' ') : bodyText;
    const combinedClean = `${h.title} ${cleanBodyForMeta}`;
    const droppedFooterSet = new Set(
      dropped.filter((d) => d.reason === 'footer').map((d) => d.text),
    );
    const nonFooterParagraphs = paragraphs.filter((p) => !droppedFooterSet.has(p.slice(0, 260)));

    const { corridor, stopNames, validFrom, validTo } = extractCorridorAndStops(h.title);
    const trainNumbers = extractTrainNumbers(combinedClean, nonFooterParagraphs);
    const delayMinutes = extractDelayMinutes(combinedClean);
    // Daily digests contain many independent trains across the day; never attach call-center hours (05:00-23:00)
    const timeWindow = isDailyHeading ? null : extractTimeWindow(combinedClean);
    const busStopLocations = isDailyHeading ? [] : extractBusStopLocations(rawBody);
    const isReplacementBus =
      /autobus|zamjensk|bus\b/i.test(combinedClean) || busStopLocations.length >= 2;
    const isSingleTrack = /jednim kolosijekom/i.test(combinedClean);
    const isClosure = /zatvorena za promet/i.test(combinedClean);

    const impactType: ServiceAlert['impactType'] = isReplacementBus
      ? 'bus_replacement'
      : isSingleTrack
        ? 'single_track'
        : isClosure
          ? 'closure'
          : 'schedule_change';

    const cleanSummary =
      changes[0] ||
      (bodyText.length > 260 ? `${bodyText.slice(0, 257).trimEnd()}…` : bodyText || h.title);

    const id = hashId(`${category}|${h.title}`);
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    alerts.push({
      id,
      category,
      title: h.title,
      summary: cleanSummary,
      changes,
      timeWindow,
      impactType,
      corridor,
      isReplacementBus,
      trainNumbers,
      stopNames,
      busStopLocations: busStopLocations.length > 0 ? busStopLocations : undefined,
      delayMinutes,
      validFrom,
      validTo,
      sourceUrl,
      lastSeenAt: nowIso,
    });

    audits.push({
      alertId: id,
      category,
      title: h.title,
      rawParagraphs: paragraphs.slice(0, 60),
      displayedChanges: changes,
      droppedParagraphs: dropped.slice(0, 40),
    });
  }

  return { alerts, audits };
}

/**
 * Pure TypeScript parser for https://www.hzpp.hr/hr/informacije?type=info
 * Extracts structured change bullets, time windows, impact types, corridors, and replacement buses.
 */
export function parseHzppInfoHtml(
  html: string,
  sourceUrl = 'https://www.hzpp.hr/hr/informacije?type=info',
  nowIso = new Date().toISOString(),
): ServiceAlert[] {
  return parseHzppInfoHtmlWithAudit(html, sourceUrl, nowIso).alerts;
}
