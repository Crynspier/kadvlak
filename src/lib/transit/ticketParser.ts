import { matchHzppStationToStop } from '../realtime/hzppLive';
import { normalizeCroatianText } from './calendar';
import type { ScheduleBundle } from './types';

export interface ParsedHzppTicket {
  trainNumber: string | null;
  dateStr: string | null;
  fromStopId: string | null;
  fromStopName: string | null;
  toStopId: string | null;
  toStopName: string | null;
  sourceFormat: 'uic_aztec' | 'pdf' | 'text';
  targetUrl: string | null;
}

/**
 * Inflates a single RFC 1950 zlib stream using the built-in Web Streams `DecompressionStream('deflate')`
 * (supported in all modern browsers and Node 20+, zero npm dependencies).
 */
async function inflateZlibSlice(slice: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined' || slice.length < 6) return null;
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    // Write a clean copy backed by a standard ArrayBuffer to satisfy TS BufferSource checks
    const copy = new Uint8Array(slice.byteLength);
    copy.set(slice);
    const writePromise = writer.write(copy).then(() => writer.close()).catch(() => {});
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
        if (total > 512_000) break; // safety cap
      }
    }
    await writePromise;
    if (total === 0) return null;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

function isZlibHeader(b0: number, b1: number): boolean {
  if (b0 !== 0x78) return false;
  if (b1 !== 0x01 && b1 !== 0x5e && b1 !== 0x9c && b1 !== 0xda) return false;
  return ((b0 << 8) | b1) % 31 === 0;
}

/**
 * Extracts printable strings from PDF text operators `(...) Tj` / `[...] TJ` as well as plain UTF-8/Latin-1 text.
 */
function extractPdfOperatorsText(raw: string): string {
  const pieces: string[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '(') {
      let buf = '';
      let depth = 1;
      i++;
      while (i < raw.length && depth > 0) {
        const ch = raw[i++];
        if (ch === '\\' && i < raw.length) {
          const nxt = raw[i++];
          if (nxt === 'n') buf += '\n';
          else if (nxt === 'r') buf += ' ';
          else if (nxt === 't') buf += ' ';
          else if (nxt >= '0' && nxt <= '7') {
            let oct = nxt;
            while (oct.length < 3 && i < raw.length && raw[i] >= '0' && raw[i] <= '7') {
              oct += raw[i++];
            }
            buf += String.fromCharCode(Number.parseInt(oct, 8));
          } else {
            buf += nxt;
          }
        } else if (ch === '(') {
          depth++;
          buf += '(';
        } else if (ch === ')') {
          depth--;
          if (depth > 0) buf += ')';
        } else {
          buf += ch;
        }
      }
      if (buf.trim().length > 0) pieces.push(buf);
    } else {
      i++;
    }
  }
  return pieces.length >= 3 ? pieces.join(' ') : raw;
}

function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function decodeBestText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return decodeLatin1(bytes);
  }
}

function parseDateCandidates(text: string): string | null {
  const candidates: Array<{ dateStr: string; score: number }> = [];
  const push = (y: number, m: number, d: number, score: number) => {
    if (y < 2024 || y > 2035 || m < 1 || m > 12 || d < 1 || d > 31) return;
    const mm = String(m).padStart(2, '0');
    const dd = String(d).padStart(2, '0');
    candidates.push({ dateStr: `${y}-${mm}-${dd}`, score });
  };

  // DD.MM.YYYY or DD/MM/YYYY
  for (const m of text.matchAll(/\b(\d{1,2})[./](\d{1,2})[./](20\d{2})\b/g)) {
    const idx = m.index ?? 0;
    const ctx = text.slice(Math.max(0, idx - 28), idx).toLowerCase();
    const boost = /(polazak|datum|vrijedi|valid|putovanj|travel|date|od)/.test(ctx) ? 3 : 1;
    push(Number(m[3]), Number(m[2]), Number(m[1]), boost);
  }

  // ISO YYYY-MM-DD
  for (const m of text.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) {
    push(Number(m[1]), Number(m[2]), Number(m[3]), 2);
  }

  // UIC compact DDMMYYYY (e.g. 07122026)
  for (const m of text.matchAll(/\b([0-3]\d)([01]\d)(20\d{2})\b/g)) {
    push(Number(m[3]), Number(m[2]), Number(m[1]), 1);
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.dateStr ?? null;
}

/**
 * Pure parser for decoded HŽPP ticket text (from UIC `#UT` Aztec barcode, PDF text streams, or pasted ticket text).
 */
export function parseHzppTicketText(
  rawText: string,
  bundle: ScheduleBundle,
  sourceFormat: ParsedHzppTicket['sourceFormat'] = 'text',
): ParsedHzppTicket {
  const cleaned = rawText.replace(/\0/g, ' ').replace(/\s+/g, ' ').trim();
  const validTrainNums = new Set(bundle.trips.map((t) => t.n));

  // 1. Extract travel date
  const dateStr = parseDateCandidates(cleaned);

  // 2. Extract train number (prefer explicitly labeled train numbers verified against active HŽPP GTFS!)
  let trainNumber: string | null = null;
  const labeledPatterns = [
    /(?:broj\s+vlaka|br\.?\s*vlaka|vlak|train)\s*[:#-]?\s*(?:ICN|IC|IR|B|UB|P|MV|EC|EN|RG)?\s*(\d{2,5})\b/gi,
    /\b(?:ICN|IC|IR|UB|MV|EC|EN|RG)\s+(\d{2,5})\b/g,
    /\b[BP]\s+(\d{3,5})\b/g,
  ];
  for (const pat of labeledPatterns) {
    for (const m of cleaned.matchAll(pat)) {
      const cand = m[1];
      if (validTrainNums.has(cand)) {
        trainNumber = cand;
        break;
      }
    }
    if (trainNumber) break;
  }

  // 3. Extract origin & destination stations
  let fromStopId: string | null = null;
  let fromStopName: string | null = null;
  let toStopId: string | null = null;
  let toStopName: string | null = null;

  // 3a. Try explicit "Polazak ... Odredište ..." or "Station A -> Station B" patterns first (scan ALL matches so PDF headers with " - " don't block real pairs)
  const pairPatterns = [
    /(?:polazak|od|from)\s*[:\-]?\s*([A-Za-zČĆŽŠĐčćžšđ.\-\s]{3,36}?)\s+(?:odredište|odrediste|do|to|->|→)\s*[:\-]?\s*([A-Za-zČĆŽŠĐčćžšđ.\-\s]{3,36}?)(?:\s+\d|\s*[,;|]|$)/gi,
    /([A-Za-zČĆŽŠĐčćžšđ.\-\s]{3,34}?)\s*(?:->|→|—|–|\s-\s)\s*([A-Za-zČĆŽŠĐčćžšđ.\-\s]{3,34}?)(?:\s+\d|\s*[,;|]|$)/g,
  ];
  for (const pat of pairPatterns) {
    for (const m of cleaned.matchAll(pat)) {
      const hitA = matchHzppStationToStop(m[1].trim(), bundle, []);
      const hitB = matchHzppStationToStop(m[2].trim(), bundle, []);
      if (hitA && hitB && hitA.stopId !== hitB.stopId) {
        fromStopId = hitA.stopId;
        fromStopName = hitA.stopName;
        toStopId = hitB.stopId;
        toStopName = hitB.stopName;
        break;
      }
    }
    if (fromStopId && toStopId) break;
  }

  // 3b. Scan normalized text against all GTFS stops (longest names first to avoid partial hits)
  if (!fromStopId || !toStopId) {
    const normText = ` ${normalizeCroatianText(cleaned)} `;
    const indexedStops = bundle.stops
      .map((s) => ({ stop: s, norm: normalizeCroatianText(s.name) }))
      .filter((x) => x.norm.length >= 4)
      .sort((a, b) => b.norm.length - a.norm.length);

    const found: Array<{ pos: number; end: number; id: string; name: string }> = [];
    const seenIds = new Set<string>();
    for (const item of indexedStops) {
      if (seenIds.has(item.stop.id)) continue;
      const needle = ` ${item.norm} `;
      const pos = normText.indexOf(needle);
      if (pos >= 0) {
        const end = pos + needle.length;
        // Avoid matching any shorter substring already covered anywhere inside a longer matched stop (e.g. "Brod Moravice" vs "Moravice")
        const overlapsExisting = found.some((f) => pos < f.end && end > f.pos);
        if (!overlapsExisting) {
          seenIds.add(item.stop.id);
          found.push({ pos, end, id: item.stop.id, name: item.stop.name });
        }
      }
    }

    // Also detect Zagreb GK / Zagreb Glavni kol. aliases
    if (!seenIds.has('i-o72480')) {
      const gkMatch = normText.match(/\bzagreb\s+(?:gk|glavni\s+kol)\b/);
      if (gkMatch && gkMatch.index !== undefined) {
        const gk = matchHzppStationToStop('Zagreb GK', bundle, []);
        if (gk && !seenIds.has(gk.stopId)) {
          seenIds.add(gk.stopId);
          found.push({
            pos: gkMatch.index,
            end: gkMatch.index + gkMatch[0].length,
            id: gk.stopId,
            name: gk.stopName,
          });
        }
      }
    }

    found.sort((a, b) => a.pos - b.pos);
    if (found.length >= 2) {
      fromStopId = found[0].id;
      fromStopName = found[0].name;
      toStopId = found[1].id;
      toStopName = found[1].name;
    } else if (found.length === 1 && !fromStopId) {
      fromStopId = found[0].id;
      fromStopName = found[0].name;
    }
  }

  // Build canonical Kadvlak destination URL
  let targetUrl: string | null = null;
  if (trainNumber) {
    const params = new URLSearchParams();
    if (dateStr) params.set('date', dateStr);
    if (fromStopId && toStopId) {
      params.set('from', fromStopId);
      params.set('to', toStopId);
    }
    const qs = params.toString();
    targetUrl = `/vlak/${encodeURIComponent(trainNumber)}${qs ? `?${qs}` : ''}`;
  } else if (fromStopId && toStopId) {
    const params = new URLSearchParams({ from: fromStopId, to: toStopId });
    if (dateStr) params.set('date', dateStr);
    targetUrl = `/relacija?${params.toString()}`;
  } else if (fromStopId) {
    targetUrl = `/kolodvor/${encodeURIComponent(fromStopId)}`;
  }

  return {
    trainNumber,
    dateStr,
    fromStopId,
    fromStopName,
    toStopId,
    toStopName,
    sourceFormat,
    targetUrl,
  };
}

/**
 * Parses a raw HŽPP ticket payload locally in the browser (never uploaded):
 * - UIC 918.3 `#UT` Aztec barcode bytes/string (inflates embedded zlib U_TLAY/U_FLEX stream)
 * - HŽPP PDF ticket file bytes (inflates FlateDecode streams & extracts Croatian ticket text)
 * - Plain text / QR content
 */
export async function parseHzppTicketPayload(
  input: string | Uint8Array,
  bundle: ScheduleBundle,
): Promise<ParsedHzppTicket> {
  const bytes =
    typeof input === 'string'
      ? Uint8Array.from(input, (c) => c.charCodeAt(0) & 0xff)
      : input;

  const head = decodeLatin1(bytes.subarray(0, Math.min(16, bytes.length)));
  const isUicAztec = head.startsWith('#UT');
  const isPdf = head.startsWith('%PDF-');

  if (isUicAztec) {
    const extractedParts: string[] = [];
    for (let i = 3; i < Math.min(bytes.length - 6, 400); i++) {
      if (isZlibHeader(bytes[i], bytes[i + 1])) {
        const inflated = await inflateZlibSlice(bytes.subarray(i));
        if (inflated && inflated.length > 8) {
          extractedParts.push(decodeBestText(inflated));
          break;
        }
      }
    }
    const combined = extractedParts.length > 0 ? extractedParts.join(' ') : decodeBestText(bytes);
    return parseHzppTicketText(combined, bundle, 'uic_aztec');
  }

  if (isPdf) {
    const latin = decodeLatin1(bytes);
    const extractedParts: string[] = [];
    const streamRegex = /stream\r?\n/g;
    let match: RegExpExecArray | null;
    let streamsChecked = 0;
    while ((match = streamRegex.exec(latin)) !== null && streamsChecked < 24) {
      streamsChecked++;
      const startIdx = match.index + match[0].length;
      const endIdx = latin.indexOf('endstream', startIdx);
      if (endIdx <= startIdx || endIdx - startIdx > 300_000) continue;
      const slice = bytes.subarray(startIdx, endIdx);
      if (slice.length >= 6 && isZlibHeader(slice[0], slice[1])) {
        const inflated = await inflateZlibSlice(slice);
        if (inflated) {
          const rawStream = decodeBestText(inflated);
          const text = extractPdfOperatorsText(rawStream);
          if (text.trim().length > 4) extractedParts.push(text);
        }
      } else {
        const text = extractPdfOperatorsText(decodeBestText(slice));
        if (text.trim().length > 4) extractedParts.push(text);
      }
    }
    const combined = extractedParts.join('\n') || extractPdfOperatorsText(latin);
    return parseHzppTicketText(combined, bundle, 'pdf');
  }

  const text = typeof input === 'string' ? input : decodeBestText(bytes);
  return parseHzppTicketText(text, bundle, 'text');
}
