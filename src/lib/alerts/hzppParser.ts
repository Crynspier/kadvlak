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

function stripTagsToParagraphs(html: string, preserveIntroLines = false): string[] {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  return cleaned
    .split('\n')
    .map((line) => decodeHtmlEntities(line))
    .filter((line) => line.length >= 12)
    .filter((line) => preserveIntroLines || !/:\s*$/.test(line))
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
        if (Number(n) >= 100 && Number(n) <= 99999 && !/^202\d$/.test(n)) {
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
      if (Number(n) >= 100 && Number(n) <= 99999 && !/^202\d$/.test(n)) {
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
    /od\s+(\d{1,2})[.:](\d{2})\s*(?:sati\s*)?do\s+(\d{1,2})[.:](\d{2})\s*sati/i,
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

function cleanNoticeLine(raw: string): string {
  return raw
    .replace(/Ovdje\s+možete\s+preuzeti[\s\S]*$/i, '')
    .replace(/Ovdje\s+pogledajte[\s\S]*$/i, '')
    .replace(/Više\s+informacija\s+potražite[\s\S]*$/i, '')
    .replace(/Ispričavamo\s+se[\s\S]*$/i, '')
    .replace(/Zbog\s+posebne\s+regulacije[\s\S]*$/i, '')
    .trim();
}

function buildStructuredChanges(paragraphs: string[], isDaily: boolean): string[] {
  const items: string[] = [];
  const maxItems = isDaily ? 24 : 8;

  if (!isDaily) {
    for (const p of paragraphs) {
      const cleaned = cleanNoticeLine(p);
      if (cleaned.length < 15) continue;
      items.push(cleaned.length > 420 ? `${cleaned.slice(0, 417).trimEnd()}…` : cleaned);
      if (items.length >= maxItems) break;
    }
    return items;
  }

  let activeColonIntro: string | null = null;
  let groupedTrainLines: string[] = [];
  let activeSectionPrefix: string | null = null;

  const flushGrouped = () => {
    if (activeColonIntro && groupedTrainLines.length > 0) {
      const merged = `${activeColonIntro} ${groupedTrainLines.join('; ')}`;
      items.push(merged.length > 460 ? `${merged.slice(0, 457).trimEnd()}…` : merged);
    }
    activeColonIntro = null;
    groupedTrainLines = [];
  };

  for (const p of paragraphs) {
    // Stop before HŽPP contact/international boilerplate footer inside daily notice
    if (
      /^međunarodni\s+promet$/i.test(p) ||
      /informacije\s+možete\s+dobiti|060\s*333\s*444|informacije@hzpp\.hr/i.test(p)
    ) {
      flushGrouped();
      break;
    }

    const cleaned = cleanNoticeLine(p);
    if (cleaned.length < 12) continue;

    // Sub-heading like "Obavijest o zamjenskom prijevozu autobusom"
    if (/^obavijest\s+o\s+zamjenskom\s+prijevozu\s+autobusom$/i.test(cleaned)) {
      flushGrouped();
      activeSectionPrefix = 'Zamjenski autobus:';
      continue;
    }

    // Intro sentence ending with ":" (e.g. "Zbog poteškoća... sljedeći vlakovi bit će supstituirani autobusom:")
    if (/:\s*$/.test(cleaned)) {
      flushGrouped();
      activeSectionPrefix = null;
      activeColonIntro = cleaned;
      continue;
    }

    // Train-schedule bullet directly following a ":" intro (e.g. "5826 Šibenik 14.27 - Perković 14.56")
    const isShortTrainBullet = /^\d{3,5}\s+[A-ZČĆŽŠĐ]/.test(cleaned) && cleaned.length <= 120;
    if (activeColonIntro && isShortTrainBullet) {
      groupedTrainLines.push(cleaned);
      continue;
    }

    flushGrouped();

    // Fragment bullet following "Obavijest o zamjenskom prijevozu autobusom" (starts with lowercase "između..." / "umjesto...")
    if (activeSectionPrefix && /^[a-zčćžšđ]/.test(cleaned)) {
      const prefixed = `${activeSectionPrefix} ${cleaned}`;
      items.push(prefixed.length > 380 ? `${prefixed.slice(0, 377).trimEnd()}…` : prefixed);
      if (items.length >= maxItems) break;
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
    if (items.length >= maxItems) break;
  }

  flushGrouped();
  return items.slice(0, maxItems);
}

function extractBusStopLocations(htmlBlock: string): string[] {
  const idx = htmlBlock.search(/mjesta\s+zaustavljanja\s+autobusa/i);
  if (idx < 0) return [];
  const tail = htmlBlock.slice(idx, idx + 7000);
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
      /^(ispričavamo|zbog posebne|ovdje pogledajte|ovdje možete|putnici|međunarodni promet|detaljnije|više informacija|\{\{|"stations)/i.test(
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
    } else if (stops.length > 0 && line.length <= 80 && !/[{}[\]"]/.test(line)) {
      // Join soft-wrapped continuation words (e.g. "prijelaza", "kućnog broja 46)") onto previous stop line
      stops[stops.length - 1] = `${stops[stops.length - 1]} ${line}`.trim();
    }
  }
  return stops;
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
  const alerts: ServiceAlert[] = [];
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
      i + 1 < headings.length ? headings[i + 1].start : Math.min(html.length, h.end + 6000);
    const isDailyHeading = lower.includes('dnevne obavijesti');
    const rawBody = html.slice(h.end, Math.min(nextStart, h.end + (isDailyHeading ? 12000 : 8000)));
    const paragraphs = stripTagsToParagraphs(rawBody, isDailyHeading);
    const bodyText = paragraphs.join(' ');
    const combined = `${h.title} ${bodyText}`;
    const category: ServiceAlert['category'] =
      currentSection === 'works'
        ? 'works'
        : isDailyHeading
          ? 'daily'
          : 'disruption';

    const { corridor, stopNames, validFrom, validTo } = extractCorridorAndStops(h.title);
    const trainNumbers = extractTrainNumbers(combined, paragraphs);
    const delayMinutes = extractDelayMinutes(combined);
    const timeWindow = extractTimeWindow(combined);
    const busStopLocations = isDailyHeading ? [] : extractBusStopLocations(rawBody);
    const rawPlain = decodeHtmlEntities(rawBody.replace(/<[^>]+>/g, ' '));
    const isReplacementBus =
      /autobus|zamjensk|bus\b/i.test(`${combined} ${rawPlain}`) || busStopLocations.length >= 2;
    const isSingleTrack = /jednim kolosijekom/i.test(combined);
    const isClosure = /zatvorena za promet/i.test(combined);

    const impactType: ServiceAlert['impactType'] = isReplacementBus
      ? 'bus_replacement'
      : isSingleTrack
        ? 'single_track'
        : isClosure
          ? 'closure'
          : 'schedule_change';

    const changes = buildStructuredChanges(paragraphs, isDailyHeading);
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
  }

  return alerts;
}
