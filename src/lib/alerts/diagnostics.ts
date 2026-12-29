import { extractAlertTrainInsights, formatNoticeText } from './alertMatcher';
import type { HzppAlertParseAudit } from './hzppParser';
import type { ScheduleBundle, ServiceAlert } from '../transit/types';

export type NoticeDiagnosticKind =
  | 'fetch_error'
  | 'empty_parse'
  | 'unclassified_train'
  | 'unparsed_disruption_bullet'
  | 'unknown_gtfs_train'
  | 'missing_corridor_stops'
  | 'missing_bus_route'
  | 'residual_dot_time'
  | 'footer_leak'
  | 'dropped_content'
  | 'daily_snapshot';

export interface NoticeDiagnosticRecord {
  kind: NoticeDiagnosticKind;
  fingerprint: string;
  alertId: string | null;
  alertCategory: string | null;
  alertTitle: string | null;
  summary: string;
  payload: Record<string, unknown>;
}

export interface NoticeFetchDiagMeta {
  fetchError?: string;
  httpStatus?: number;
  htmlSnippet?: string;
}

const DISRUPTION_HINT_RE =
  /\b(?:izostaj\w*|ne\s+voz[ie]|ne[cć]e\s+voziti|otkazan\w*|zamjensk\w*|presjedaj\w*|kasni\w*|ka[sš]njenj\w*|spojen\w*|skra[cć]en\w*|autobus\w*|supstituir\w*)\b/i;
const FOOTER_LEAK_RE =
  /060\s*333\s*444|informacije@hzpp\.hr|Ovdje\s+možete\s+preuzeti|Pravila\s+privatnosti|<\/?(?:div|p|span|table|tr|td|li|ul)\b/i;
const RESIDUAL_TIME_RE = /(?<!\d\.)\b(?:[01]?\d|2[0-3])\.(?:[1-5]\d|00)\b(?!\.\d)/;

function hashStr(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function makeFingerprint(kind: NoticeDiagnosticKind, key: string): string {
  return `${kind}:${hashStr(key)}`;
}

/**
 * Audits freshly fetched & parsed HŽPP alerts for parser gaps, unrecognized Croatian phrasings,
 * unresolved corridor stops/bus routes, residual dot-formatted times, and footer leaks, while
 * also capturing a compact deduplicated daily-notice snapshot for offline parser review.
 */
export function inspectAlertParseDiagnostics(
  alerts: ServiceAlert[],
  bundle: ScheduleBundle | null,
  meta?: NoticeFetchDiagMeta,
  audits?: HzppAlertParseAudit[],
): NoticeDiagnosticRecord[] {
  const records: NoticeDiagnosticRecord[] = [];
  const seenFp = new Set<string>();
  const push = (rec: NoticeDiagnosticRecord) => {
    if (seenFp.has(rec.fingerprint)) return;
    seenFp.add(rec.fingerprint);
    records.push(rec);
  };

  if (meta?.fetchError || (meta?.httpStatus !== undefined && meta.httpStatus >= 400)) {
    const detail = meta.fetchError || `HTTP ${meta.httpStatus}`;
    push({
      kind: 'fetch_error',
      fingerprint: makeFingerprint('fetch_error', detail),
      alertId: null,
      alertCategory: null,
      alertTitle: null,
      summary: `HŽPP fetch error: ${detail}`,
      payload: {
        httpStatus: meta.httpStatus ?? null,
        fetchError: meta.fetchError ?? null,
        htmlSnippet: meta.htmlSnippet ? meta.htmlSnippet.slice(0, 1200) : null,
      },
    });
    return records;
  }

  if (alerts.length === 0) {
    push({
      kind: 'empty_parse',
      fingerprint: makeFingerprint('empty_parse', meta?.htmlSnippet?.slice(0, 200) ?? 'empty'),
      alertId: null,
      alertCategory: null,
      alertTitle: null,
      summary: 'HŽPP HTML returned 200 OK but parser extracted 0 alerts',
      payload: {
        httpStatus: meta?.httpStatus ?? 200,
        htmlSnippet: meta?.htmlSnippet ? meta.htmlSnippet.slice(0, 2000) : null,
      },
    });
    return records;
  }

  const validGtfsTrains = bundle ? new Set(bundle.trips.map((t) => t.n)) : null;
  const auditByAlertId = new Map<string, HzppAlertParseAudit>();
  for (const a of audits ?? []) {
    auditByAlertId.set(a.alertId, a);
  }

  for (const alert of alerts) {
    const insights = extractAlertTrainInsights(alert);
    const changes = alert.changes && alert.changes.length > 0 ? alert.changes : [alert.summary];
    const audit = auditByAlertId.get(alert.id);

    // 1. Archive one compact deduplicated snapshot per unique daily notice (including raw vs displayed diff)
    if (alert.category === 'daily') {
      const contentKey = `${alert.title}|${changes.join('\n')}`;
      push({
        kind: 'daily_snapshot',
        fingerprint: makeFingerprint('daily_snapshot', contentKey),
        alertId: alert.id,
        alertCategory: alert.category,
        alertTitle: alert.title,
        summary: `${alert.title} (${changes.length} stavki, ${alert.trainNumbers.length} vlakova)`,
        payload: {
          title: alert.title,
          timeWindow: alert.timeWindow ?? null,
          changes,
          trainNumbers: alert.trainNumbers,
          chips: insights.chips.map((c) => ({
            kind: c.kind,
            trainNumber: c.trainNumber,
            ...(c.targetTrainNumber ? { targetTrainNumber: c.targetTrainNumber } : {}),
            ...(c.thenBus ? { thenBus: true } : {}),
            ...(c.delayMinutes ? { delayMinutes: c.delayMinutes } : {}),
          })),
          busTrainNumbers: [...insights.busTrainNumbers],
          dailyBusRoutes: (alert.dailyBusRoutes ?? []).map((r) => {
            const names = r.corridorStopNames ?? [];
            return {
              trainNumbers: r.trainNumbers,
              corridor: names.length >= 2 ? `${names[0]} - ${names[names.length - 1]}` : null,
              pointsCount: r.busRouteCoords.length,
            };
          }),
          ...(audit
            ? {
                rawVsDisplayed: {
                  rawParagraphCount: audit.rawParagraphs.length,
                  displayedCount: audit.displayedChanges.length,
                  droppedCount: audit.droppedParagraphs.length,
                  rawParagraphs: audit.rawParagraphs,
                  droppedParagraphs: audit.droppedParagraphs,
                },
              }
            : {}),
        },
      });
    }

    // 1b. Flag suspicious dropped non-footer paragraphs that actually contained disruption text or train numbers
    if (audit && audit.droppedParagraphs.length > 0) {
      for (const drop of audit.droppedParagraphs) {
        if (
          drop.reason === 'footer' ||
          drop.reason === 'section_header' ||
          drop.reason === 'bus_stops_section' ||
          drop.reason === 'boilerplate'
        ) {
          continue;
        }
        const hasDisruptionWord = DISRUPTION_HINT_RE.test(drop.text);
        const hasTrainNum = /(?<![\d.:])\b\d{3,5}\b(?![\d:]|\.\d)/.test(
          drop.text.replace(/\b20\d{2}\b/g, ''),
        );
        if (hasDisruptionWord || hasTrainNum || drop.reason === 'truncated_limit') {
          push({
            kind: 'dropped_content',
            fingerprint: makeFingerprint('dropped_content', `${drop.reason}|${drop.text.slice(0, 140)}`),
            alertId: alert.id,
            alertCategory: alert.category,
            alertTitle: alert.title,
            summary: `Dropped (${drop.reason}) paragraph with potential transit info`,
            payload: {
              reason: drop.reason,
              droppedText: drop.text,
            },
          });
        }
      }
    }

    // 2. Flag generic fallback 'affected' chips (Croatian phrasing our classifier didn't specifically recognize)
    const unclassified = insights.chips.filter((c) => c.kind === 'affected');
    if (unclassified.length > 0) {
      for (const ch of unclassified) {
        push({
          kind: 'unclassified_train',
          fingerprint: makeFingerprint('unclassified_train', `${alert.category}|${ch.note}`),
          alertId: alert.id,
          alertCategory: alert.category,
          alertTitle: alert.title,
          summary: `Unclassified train ${ch.trainNumber} fell back to generic 'affected'`,
          payload: {
            trainNumbers: unclassified
              .filter((u) => u.note === ch.note)
              .map((u) => u.trainNumber),
            note: ch.note,
            alertTrainNumbers: alert.trainNumbers,
          },
        });
      }
    }

    // 3. Check individual bullets for unparsed disruption numbers, residual dot times, or footer leaks
    const chipTrains = new Set<string>();
    for (const ch of insights.chips) {
      chipTrains.add(ch.trainNumber);
      if (ch.targetTrainNumber) chipTrains.add(ch.targetTrainNumber);
    }

    for (const rawBullet of changes) {
      const formatted = formatNoticeText(rawBullet);

      if (FOOTER_LEAK_RE.test(rawBullet)) {
        push({
          kind: 'footer_leak',
          fingerprint: makeFingerprint('footer_leak', rawBullet.slice(0, 160)),
          alertId: alert.id,
          alertCategory: alert.category,
          alertTitle: alert.title,
          summary: 'Boilerplate/footer or raw HTML leaked into alert bullet',
          payload: { bullet: rawBullet },
        });
      }

      if (RESIDUAL_TIME_RE.test(formatted)) {
        const hit = formatted.match(RESIDUAL_TIME_RE)?.[0] ?? '';
        push({
          kind: 'residual_dot_time',
          fingerprint: makeFingerprint('residual_dot_time', `${hit}|${formatted.slice(0, 140)}`),
          alertId: alert.id,
          alertCategory: alert.category,
          alertTitle: alert.title,
          summary: `Dot-formatted clock time "${hit}" survived formatNoticeText()`,
          payload: { rawBullet, formatted, matchedToken: hit },
        });
      }

      if (DISRUPTION_HINT_RE.test(rawBullet)) {
        const rawNums = [...new Set(rawBullet.match(/(?<![\d.:])\b\d{3,5}\b(?![\d:]|\.\d)/g) ?? [])].filter(
          (n) => {
            const num = Number(n);
            if (num >= 2020 && num <= 2035) return false;
            if (n === '060' || n === '333' || n === '444') return false;
            return validGtfsTrains ? validGtfsTrains.has(n) : true;
          },
        );
        const missed = rawNums.filter((n) => !chipTrains.has(n));
        if (missed.length > 0) {
          push({
            kind: 'unparsed_disruption_bullet',
            fingerprint: makeFingerprint(
              'unparsed_disruption_bullet',
              `${missed.join(',')}|${rawBullet.slice(0, 140)}`,
            ),
            alertId: alert.id,
            alertCategory: alert.category,
            alertTitle: alert.title,
            summary: `Disruption bullet mentions GTFS train(s) [${missed.join(', ')}] not captured in chips`,
            payload: {
              missedTrainNumbers: missed,
              bullet: rawBullet,
              extractedAlertTrains: alert.trainNumbers,
            },
          });
        }
      }
    }

    // 4. Flag extracted train numbers that don't exist in GTFS schedule (catches bogus numbers)
    if (validGtfsTrains && alert.trainNumbers.length > 0) {
      const unknown = alert.trainNumbers.filter((tn) => !validGtfsTrains.has(tn));
      if (unknown.length > 0) {
        push({
          kind: 'unknown_gtfs_train',
          fingerprint: makeFingerprint('unknown_gtfs_train', `${alert.title}|${unknown.join(',')}`),
          alertId: alert.id,
          alertCategory: alert.category,
          alertTitle: alert.title,
          summary: `Extracted train number(s) not found in GTFS: ${unknown.join(', ')}`,
          payload: {
            unknownTrainNumbers: unknown,
            summary: alert.summary,
            changes: changes.slice(0, 6),
          },
        });
      }
    }

    // 5. Flag works corridors that failed stop-path or OSRM bus-route enrichment
    if (alert.stopNames.length >= 2) {
      if (!alert.corridorStopIds || alert.corridorStopIds.length < 2) {
        push({
          kind: 'missing_corridor_stops',
          fingerprint: makeFingerprint('missing_corridor_stops', alert.stopNames.join(' - ')),
          alertId: alert.id,
          alertCategory: alert.category,
          alertTitle: alert.title,
          summary: `Could not resolve corridor stop path for "${alert.stopNames.join(' - ')}"`,
          payload: { stopNames: alert.stopNames, corridor: alert.corridor },
        });
      } else if (
        alert.isReplacementBus &&
        (!alert.busRouteCoords || alert.busRouteCoords.length < 2)
      ) {
        push({
          kind: 'missing_bus_route',
          fingerprint: makeFingerprint('missing_bus_route', alert.corridorStopIds.join('|')),
          alertId: alert.id,
          alertCategory: alert.category,
          alertTitle: alert.title,
          summary: `Replacement-bus alert has no resolved OSRM road route (${alert.title})`,
          payload: {
            stopNames: alert.stopNames,
            corridorStopNames: alert.corridorStopNames ?? [],
            busStopLocations: alert.busStopLocations ?? [],
          },
        });
      }
    }
  }

  return records;
}
