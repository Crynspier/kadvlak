import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Bus,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  Gauge,
  Map as MapIcon,
  Search,
  Star,
  TrainFront,
  Wrench,
} from 'lucide-react';
import { formatRelativeMinutes } from '../../lib/i18n';
import {
  classifyBulletTrainRoles,
  extractAlertTrainInsights,
  isAlertExpiredOnDate,
  isAlertUpcomingOnDate,
  isDailyBulletFinished,
  resolveAlertLinkDateStr,
  resolveDailyBulletDateStr,
  type AlertTrainChip,
  type AlertTrainChipKind,
  type InlineTrainRole,
} from '../../lib/alerts/alertMatcher';
import {
  classifyDailyNoticeScope,
  computeDailyItemKey,
  formatNoticeDisplayText,
  formatZagrebTimeHHMM,
  isRecentlyAddedToday,
} from '../../lib/alerts/dailyItems';
import { normalizeCroatianText } from '../../lib/transit/calendar';
import { buildTrainTrackCoords } from '../../lib/transit/geometry';
import { getAllActiveTrains } from '../../lib/transit/position';
import { classifyPunctuality, getPunctualityHex } from '../../lib/transit/punctuality';
import { haversineKm } from '../../lib/transit/raptor';
import type {
  BusBoardingPoint,
  CorridorStat,
  ScheduleBundle,
  ServiceAlert,
} from '../../lib/transit/types';
import { RailMap, type MapRouteStop } from '../components/LazyRailMap';
import { useApp, type FavoriteItem } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';

function alertHasMapData(alert: ServiceAlert): boolean {
  return (
    (alert.stopNames?.length ?? 0) >= 2 ||
    Boolean(
      alert.dailyBusRoutes &&
        alert.dailyBusRoutes.some((r) => (r.busRouteCoords?.length ?? 0) >= 2),
    )
  );
}

function alertMatchesFavorites(alert: ServiceAlert, favorites: FavoriteItem[]): boolean {
  if (!favorites || favorites.length === 0) return false;
  const alertTrains = new Set(alert.trainNumbers ?? []);
  const alertStopIds = new Set<string>(alert.corridorStopIds ?? []);
  const alertStopNames = new Set<string>(
    [...(alert.stopNames ?? []), ...(alert.corridorStopNames ?? [])].map((n) =>
      normalizeCroatianText(n),
    ),
  );
  for (const sub of alert.dailyBusRoutes ?? []) {
    for (const sid of sub.corridorStopIds ?? []) alertStopIds.add(sid);
    for (const sname of sub.corridorStopNames ?? []) alertStopNames.add(normalizeCroatianText(sname));
  }

  for (const fav of favorites) {
    if (fav.type === 'train') {
      const m = fav.url.match(/\/vlak\/([^/?#]+)/);
      const tn = m ? decodeURIComponent(m[1]) : fav.id.replace(/^train:/, '');
      if (tn && alertTrains.has(tn)) return true;
    } else if (fav.type === 'station') {
      const m = fav.url.match(/\/kolodvor\/([^/?#]+)/);
      const sid = m ? decodeURIComponent(m[1]) : '';
      if (sid && alertStopIds.has(sid)) return true;
      const normLabel = normalizeCroatianText(fav.label);
      if (normLabel && alertStopNames.has(normLabel)) return true;
    } else if (fav.type === 'route') {
      try {
        const parsed = new URL(fav.url, 'https://kadvlak.local');
        const fromId = parsed.searchParams.get('from');
        const toId = parsed.searchParams.get('to');
        if ((fromId && alertStopIds.has(fromId)) || (toId && alertStopIds.has(toId))) return true;
      } catch {
        // Fallback to label segments
      }
      const segs = fav.label
        .split(/\s*[→-]\s*/)
        .map((s) => normalizeCroatianText(s))
        .filter(Boolean);
      if (segs.some((s) => alertStopNames.has(s))) return true;
    }
  }
  return false;
}

function resolveCorridorRailAndStops(
  bundle: ScheduleBundle | null,
  railSegments: Record<string, [number, number][]> | null,
  alert: ServiceAlert | null,
  selectedDailySubIdx: number | null = null,
): {
  railLines: [number, number][][];
  busLines: [number, number][][];
  busBoardingPoints: BusBoardingPoint[];
  stops: MapRouteStop[];
} {
  if (!bundle || !alert) {
    return { railLines: [], busLines: [], busBoardingPoints: [], stops: [] };
  }

  // Daily digest with precomputed OSRM daily bus sub-routes
  if (
    alert.stopNames.length < 2 &&
    alert.dailyBusRoutes &&
    alert.dailyBusRoutes.length > 0
  ) {
    const subs =
      selectedDailySubIdx !== null && alert.dailyBusRoutes[selectedDailySubIdx]
        ? [alert.dailyBusRoutes[selectedDailySubIdx]]
        : alert.dailyBusRoutes;
    const idToIdx = new Map<string, number>();
    bundle.stops.forEach((s, i) => idToIdx.set(s.id, i));

    const railLines: [number, number][][] = [];
    const busLines: [number, number][][] = [];
    const busBoardingPoints: BusBoardingPoint[] = [];
    const stops: MapRouteStop[] = [];
    const seenStopIds = new Set<string>();

    for (const sub of subs) {
      if ((sub.busRouteCoords?.length ?? 0) >= 2) {
        busLines.push(sub.busRouteCoords);
      }
      if (sub.busStopPoints && sub.busStopPoints.length > 0) {
        busBoardingPoints.push(...sub.busStopPoints);
      }
      const idxs = (sub.corridorStopIds ?? [])
        .map((id) => idToIdx.get(id))
        .filter((i): i is number => i !== undefined);
      if (idxs.length >= 2) {
        const rc = buildTrainTrackCoords(bundle, railSegments, idxs);
        if (rc.length >= 2) railLines.push(rc);
        idxs.forEach((sIdx, pos) => {
          const st = bundle.stops[sIdx];
          const isEp = pos === 0 || pos === idxs.length - 1;
          // Show all stops when focused on one corridor, or endpoints when viewing all daily corridors
          if ((subs.length === 1 || isEp) && !seenStopIds.has(st.id)) {
            seenStopIds.add(st.id);
            stops.push({
              id: st.id,
              name: st.name,
              lat: st.lat,
              lon: st.lon,
              status: 'upcoming',
              isEndpoint: isEp,
            });
          }
        });
      }
    }
    return { railLines, busLines, busBoardingPoints, stops };
  }

  // Prefer precomputed shortest local stopping path from alerts-snapshot
  let fullStopPath: number[] = [];
  if (alert.corridorStopIds && alert.corridorStopIds.length >= 2) {
    const idToIdx = new Map<string, number>();
    bundle.stops.forEach((s, i) => idToIdx.set(s.id, i));
    fullStopPath = alert.corridorStopIds
      .map((id) => idToIdx.get(id))
      .filter((i): i is number => i !== undefined);
  }

  if (fullStopPath.length < 2 && alert.stopNames.length >= 2) {
    for (const rawName of alert.stopNames) {
      const norm = normalizeCroatianText(rawName);
      if (!norm) continue;
      let idx = bundle.stops.findIndex((s) => normalizeCroatianText(s.name) === norm);
      if (idx < 0) {
        idx = bundle.stops.findIndex((s) => {
          const sn = normalizeCroatianText(s.name);
          return sn.startsWith(norm) || norm.startsWith(sn);
        });
      }
      if (idx >= 0 && !fullStopPath.includes(idx)) {
        fullStopPath.push(idx);
      }
    }
  }

  if (fullStopPath.length < 2) {
    return { railLines: [], busLines: [], busBoardingPoints: [], stops: [] };
  }

  const railCoords = buildTrainTrackCoords(bundle, railSegments, fullStopPath);
  const stops: MapRouteStop[] = fullStopPath.map((sIdx, i) => {
    const s = bundle.stops[sIdx];
    return {
      id: s.id,
      name: s.name,
      lat: s.lat,
      lon: s.lon,
      status: 'upcoming',
      isEndpoint: i === 0 || i === fullStopPath.length - 1,
    };
  });

  return {
    railLines: railCoords.length >= 2 ? [railCoords] : [],
    busLines:
      alert.busRouteCoords && alert.busRouteCoords.length >= 2 ? [alert.busRouteCoords] : [],
    busBoardingPoints: alert.busStopPoints ?? [],
    stops,
  };
}

export function StatusPage() {
  const {
    lang,
    t,
    theme,
    cvdMode,
    schedule,
    railNetwork,
    railSegments,
    alerts,
    alertsUpdatedAt,
    liveByTrain,
    learnedProfiles,
    clock,
    favorites,
  } = useApp();

  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const focusAlertParam = searchParams.get('alert');

  const [filter, setFilter] = useState<'all' | 'works' | 'daily' | 'mine'>('all');
  const [onlyToday, setOnlyToday] = useState(false);
  const [hidePastDaily, setHidePastDaily] = useState(false);
  const [selectedDailySubIdx, setSelectedDailySubIdx] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [expandedAlertIds, setExpandedAlertIds] = useState<Set<string>>(() => new Set());
  const [recurringOpenByAlert, setRecurringOpenByAlert] = useState<Record<string, boolean>>({});

  const toggleAlertExpanded = (id: string) => {
    setExpandedAlertIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  useDocumentTitle(lang === 'hr' ? 'Stanje u prometu' : 'Service status');
  const [selectedAlertId, setSelectedAlertId] = useState<string | null>(() => focusAlertParam);
  const [mobileMapAlertId, setMobileMapAlertId] = useState<string | null>(null);
  const handledFocusRef = useRef<string | null>(null);

  useEffect(() => {
    if (!focusAlertParam || alerts.length === 0) return;
    if (handledFocusRef.current === focusAlertParam) return;
    const focused = alerts.find((a) => a.id === focusAlertParam);
    if (!focused) return;
    handledFocusRef.current = focusAlertParam;
    setFilter('all');
    setQuery('');
    setSelectedAlertId(focusAlertParam);
    // Only open inline mobile map if this alert actually has a corridor map (>= 2 stops)
    setMobileMapAlertId(alertHasMapData(focused) ? focusAlertParam : null);
    const timer = window.setTimeout(() => {
      const el = document.getElementById(`status-alert-${focusAlertParam}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [focusAlertParam, alerts]);
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true,
  );
  const [corridors, setCorridors] = useState<CorridorStat[]>([]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/stats/corridors')
      .then((r) => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null))
      .then((data: { corridors?: CorridorStat[] } | null) => {
        if (active && data?.corridors) setCorridors(data.corridors);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [alertsUpdatedAt]);

  const activeAlerts = useMemo(
    () => alerts.filter((a) => !isAlertExpiredOnDate(a, clock.dateStr)),
    [alerts, clock.dateStr],
  );

  const upcomingCount = useMemo(
    () => activeAlerts.filter((a) => isAlertUpcomingOnDate(a, clock.dateStr)).length,
    [activeAlerts, clock.dateStr],
  );
  const inForceCount = activeAlerts.length - upcomingCount;

  const favoriteAlertIds = useMemo(() => {
    const ids = new Set<string>();
    if (favorites.length === 0) return ids;
    for (const a of activeAlerts) {
      if (alertMatchesFavorites(a, favorites)) ids.add(a.id);
    }
    return ids;
  }, [activeAlerts, favorites]);

  const tabCounts = useMemo(() => {
    let works = 0;
    let daily = 0;
    for (const a of activeAlerts) {
      if (onlyToday && isAlertUpcomingOnDate(a, clock.dateStr)) continue;
      if (a.category === 'works' || a.isReplacementBus) works++;
      if (a.category !== 'works') daily++;
    }
    const all = onlyToday ? inForceCount : activeAlerts.length;
    const mine = activeAlerts.filter(
      (a) => favoriteAlertIds.has(a.id) && (!onlyToday || !isAlertUpcomingOnDate(a, clock.dateStr)),
    ).length;
    return { all, works, daily, mine };
  }, [activeAlerts, onlyToday, clock.dateStr, inForceCount, favoriteAlertIds]);

  const filteredAlerts = useMemo(() => {
    const q = normalizeCroatianText(query);
    const list = activeAlerts.filter((a) => {
      if (onlyToday && isAlertUpcomingOnDate(a, clock.dateStr)) return false;
      if (filter === 'mine' && !favoriteAlertIds.has(a.id)) return false;
      if (filter === 'works' && a.category !== 'works' && !a.isReplacementBus) return false;
      if (filter === 'daily' && a.category === 'works') return false;
      if (!q) return true;
      const hay = normalizeCroatianText(
        `${a.title} ${a.summary} ${(a.changes ?? []).join(' ')} ${a.corridor ?? ''} ${a.trainNumbers.join(' ')}`,
      );
      return hay.includes(q);
    });
    if (favoriteAlertIds.size === 0) return list;
    return [...list].sort((a, b) => {
      const af = favoriteAlertIds.has(a.id) ? 0 : 1;
      const bf = favoriteAlertIds.has(b.id) ? 0 : 1;
      return af - bf;
    });
  }, [activeAlerts, filter, onlyToday, clock.dateStr, query, favoriteAlertIds]);

  // Default map selection to the first corridor alert with a replacement bus (or any corridor/daily-bus alert)
  const selectedAlert = useMemo(() => {
    if (selectedAlertId) {
      const hit = filteredAlerts.find((a) => a.id === selectedAlertId);
      if (hit) return hit;
    }
    return (
      filteredAlerts.find((a) => a.isReplacementBus && alertHasMapData(a)) ??
      filteredAlerts.find((a) => alertHasMapData(a)) ??
      null
    );
  }, [filteredAlerts, selectedAlertId]);

  // Reset daily sub-route focus when switching map alerts
  useEffect(() => {
    setSelectedDailySubIdx(null);
  }, [selectedAlert?.id, mobileMapAlertId]);

  // Active map alert: on desktop default to first corridor alert; on mobile strictly user-toggled inline
  const activeMapAlert = useMemo(() => {
    if (!isDesktop) {
      return mobileMapAlertId ? filteredAlerts.find((a) => a.id === mobileMapAlertId) ?? null : null;
    }
    return selectedAlert;
  }, [isDesktop, mobileMapAlertId, filteredAlerts, selectedAlert]);

  const mapOverlay = useMemo(
    () => resolveCorridorRailAndStops(schedule, railSegments, activeMapAlert, selectedDailySubIdx),
    [schedule, railSegments, activeMapAlert, selectedDailySubIdx],
  );

  // Detect chronically slow / delayed rail segments from real D1 observations (minimum 4 confirmed passes, >= +2 min drift)
  const slowObservedSegments = useMemo(() => {
    if (!schedule || !learnedProfiles?.segments) return [];
    const stopById = new Map<string, (typeof schedule.stops)[number]>();
    for (const s of schedule.stops) stopById.set(s.id, s);

    // Build quick lookup of median scheduled runtime between adjacent stop pairs
    const pairKeyToBest = new Map<
      string,
      { fromName: string; toName: string; deltaMin: number; samples: number; distKm: number; estActualSpeedKmh: number | null }
    >();

    for (const [key, prof] of Object.entries(learnedProfiles.segments)) {
      if (prof.samples < 4 || prof.deltaMin < 2.0) continue;
      const parts = key.split('|');
      if (parts.length < 2) continue;
      const [fromId, toId] = parts;
      const sFrom = stopById.get(fromId);
      const sTo = stopById.get(toId);
      if (!sFrom || !sTo) continue;
      const pairKey = `${fromId}|${toId}`;
      const existing = pairKeyToBest.get(pairKey);
      if (existing && existing.samples >= prof.samples) continue;

      const distKm = Number((haversineKm(sFrom.lat, sFrom.lon, sTo.lat, sTo.lon) * 1.15).toFixed(1));
      // Find a matching scheduled segment runtime in timetable for honest speed estimate
      let schedMin: number | null = null;
      for (const tr of schedule.trips) {
        for (let i = 0; i < tr.s.length - 1; i++) {
          if (schedule.stops[tr.s[i]]?.id === fromId && schedule.stops[tr.s[i + 1]]?.id === toId) {
            const dur = tr.a[i + 1] - tr.d[i];
            if (dur > 0 && dur < 180) {
              schedMin = dur;
              break;
            }
          }
        }
        if (schedMin !== null) break;
      }

      const actualMin = schedMin !== null ? schedMin + prof.deltaMin : null;
      const estActualSpeedKmh =
        actualMin !== null && actualMin > 0 && distKm >= 1.5
          ? Math.round((distKm / actualMin) * 60)
          : null;

      pairKeyToBest.set(pairKey, {
        fromName: sFrom.name,
        toName: sTo.name,
        deltaMin: Number(prof.deltaMin.toFixed(1)),
        samples: prof.samples,
        distKm,
        estActualSpeedKmh,
      });
    }

    return [...pairKeyToBest.values()]
      .sort((a, b) => b.deltaMin - a.deltaMin)
      .slice(0, 6);
  }, [schedule, learnedProfiles]);

  const busLines = mapOverlay.busLines;

  const renderCorridorMapPanel = (alert: ServiceAlert, inlineMobile: boolean) => {
    const dailySubs =
      alert.stopNames.length < 2 && alert.dailyBusRoutes && alert.dailyBusRoutes.length > 0
        ? alert.dailyBusRoutes
        : null;
    const focusedDailySub =
      dailySubs && selectedDailySubIdx !== null ? dailySubs[selectedDailySubIdx] ?? null : null;

    return (
      <div className={inlineMobile ? 'mt-2 flex flex-col gap-2.5' : 'flex flex-col gap-3'}>
        {!inlineMobile && (
          <div className="p-3.5 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-[var(--fg)]">{alert.title}</span>
              {alert.isReplacementBus && (
                <span className="mono text-xs font-semibold px-1.5 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)] shrink-0">
                  BUS
                </span>
              )}
            </div>
            <p className="text-xs text-[var(--fg-muted)]">
              {dailySubs ? (
                focusedDailySub ? (
                  lang === 'hr' ? (
                    `Dnevni zamjenski bus (${focusedDailySub.busDistanceKm} km, ~${focusedDailySub.busDurationMin} min cestom) za vlakove ${focusedDailySub.trainNumbers.join(', ')}.`
                  ) : (
                    `Daily replacement bus (${focusedDailySub.busDistanceKm} km, ~${focusedDailySub.busDurationMin} min by road) for trains ${focusedDailySub.trainNumbers.join(', ')}.`
                  )
                ) : lang === 'hr' ? (
                  `Prikaz svih ${dailySubs.length} dnevnih dionica zamjenskih autobusa. Odaberi dionicu ispod za fokus.`
                ) : (
                  `Showing all ${dailySubs.length} daily replacement bus corridors. Pick a corridor below to zoom in.`
                )
              ) : busLines.length > 0 ? (
                lang === 'hr' ? (
                  `Usporedba: žuta privremena autobusna ruta (${alert.busDistanceKm ?? '—'} km, ~${alert.busDurationMin ?? '—'} min cestom) uz utišanu uobičajenu prugu.`
                ) : (
                  `Comparison: amber temporary bus route (${alert.busDistanceKm ?? '—'} km, ~${alert.busDurationMin ?? '—'} min by road) alongside the muted normal rail line.`
                )
              ) : lang === 'hr' ? (
                'Prikaz zahvaćene dionice pruge i kolodvora pod posebnom regulacijom.'
              ) : (
                'Affected railway corridor and stations under special regulation.'
              )}
            </p>
          </div>
        )}

        {dailySubs && dailySubs.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSelectedDailySubIdx(null)}
              className={`px-2 py-1 rounded text-[11px] font-semibold border cursor-pointer ${
                selectedDailySubIdx === null
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              {lang === 'hr' ? `Sve dionice (${dailySubs.length})` : `All corridors (${dailySubs.length})`}
            </button>
            {dailySubs.map((sub, idx) => {
              const subNames = sub.corridorStopNames ?? [];
              const label =
                subNames.length >= 2
                  ? `${subNames[0]} – ${subNames[subNames.length - 1]}`
                  : sub.trainNumbers.join(', ');
              const active = selectedDailySubIdx === idx;
              return (
                <button
                  key={`${label}-${idx}`}
                  type="button"
                  onClick={() => setSelectedDailySubIdx(active ? null : idx)}
                  className={`px-2 py-1 rounded text-[11px] font-medium border cursor-pointer ${
                    active
                      ? 'border-[var(--status-warn)] bg-[var(--status-warn-soft)] text-[var(--status-warn)]'
                      : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                  }`}
                >
                  {label}{' '}
                  <span className="mono opacity-80">
                    ({sub.trainNumbers.slice(0, 2).join(', ')}
                    {sub.trainNumbers.length > 2 ? '…' : ''})
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <RailMap
          theme={theme}
          railNetwork={railNetwork}
          trains={[]}
          stops={mapOverlay.stops}
          contextLines={busLines.length > 0 ? mapOverlay.railLines : []}
          busLines={busLines}
          busBoardingPoints={mapOverlay.busBoardingPoints}
          highlightLines={busLines.length === 0 ? mapOverlay.railLines : []}
          hasContextLegend={busLines.length > 0 && mapOverlay.railLines.length > 0}
          hasBusRouteLegend={busLines.length > 0}
          onOpenStation={(sid) => navigate(`/kolodvor/${encodeURIComponent(sid)}`)}
          fitKey={`alert-${alert.id}-${selectedDailySubIdx ?? 'all'}-${inlineMobile ? 'mob' : 'desk'}-${mapOverlay.railLines.length}-${busLines.length}`}
          heightClass={inlineMobile ? 'h-[260px]' : 'h-[340px] sm:h-[380px]'}
          lang={lang}
        />

      {/* Ordered stops served on the extraordinary / bus corridor */}
      {(mapOverlay.stops.length > 0 ||
        (alert.busStopLocations && alert.busStopLocations.length > 0)) && (
        <div className="p-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--bg)] flex flex-col gap-2.5">
          {mapOverlay.stops.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <span className="text-xs font-semibold text-[var(--fg)]">
                  {lang === 'hr'
                    ? 'Kolodvori i stajališta na dionici'
                    : 'Stations & halts on affected corridor'}
                </span>
                <span className="mono text-[11px] text-[var(--fg-subtle)]">
                  {mapOverlay.stops.length} {lang === 'hr' ? 'stanica' : 'stops'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-[var(--fg-muted)]">
                {mapOverlay.stops.map((st, idx) => (
                  <span key={st.id} className="inline-flex items-center gap-1.5">
                    <Link
                      to={`/kolodvor/${encodeURIComponent(st.id)}`}
                      className={`hover:underline ${
                        st.isEndpoint
                          ? 'font-semibold text-[var(--fg)]'
                          : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                      }`}
                    >
                      {st.name}
                    </Link>
                    {idx < mapOverlay.stops.length - 1 && (
                      <span className="text-[var(--fg-subtle)]" aria-hidden="true">
                        →
                      </span>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}

          {alert.busStopLocations && alert.busStopLocations.length > 0 && (
            <div className="pt-2 border-t border-[var(--border)]">
              <div className="text-xs font-semibold text-[var(--fg)] mb-1.5">
                {lang === 'hr'
                  ? 'Mjesta zaustavljanja zamjenskog autobusa (HŽPP)'
                  : 'Replacement bus boarding locations (HŽPP)'}
              </div>
              <ul className="m-0 pl-4 flex flex-col gap-1 text-[11px] text-[var(--fg-muted)] leading-relaxed max-h-[180px] overflow-y-auto">
                {alert.busStopLocations.map((loc, idx) => (
                  <li key={idx}>{loc}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
    );
  };

  const networkPulse = useMemo(() => {
    if (!schedule) return null;
    const active = getAllActiveTrains(
      schedule,
      clock.dateStr,
      clock.minutesOfDay,
      alerts,
      liveByTrain,
      null,
      learnedProfiles,
    );
    if (active.length === 0) return null;
    const confirmed = active.filter((tr) => tr.isLiveConfirmed);
    const delayed = confirmed.filter((tr) => (tr.delayMinutes ?? 0) > 0);
    const onTime = confirmed.filter((tr) => (tr.delayMinutes ?? 0) <= 0);
    const avgDelay =
      delayed.length > 0
        ? Math.round(
            (delayed.reduce((s, tr) => s + (tr.delayMinutes ?? 0), 0) / delayed.length) * 10,
          ) / 10
        : 0;
    const worst = delayed.reduce<(typeof delayed)[0] | null>(
      (best, cur) =>
        !best || (cur.delayMinutes ?? 0) > (best.delayMinutes ?? 0) ? cur : best,
      null,
    );
    const onTimePct =
      confirmed.length > 0 ? Math.round((onTime.length / confirmed.length) * 100) : null;
    return {
      activeCount: active.length,
      confirmedCount: confirmed.length,
      onTimeCount: onTime.length,
      onTimePct,
      delayedCount: delayed.length,
      avgDelay,
      worst,
    };
  }, [schedule, clock.dateStr, clock.minutesOfDay, alerts, liveByTrain, learnedProfiles]);

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3 pb-4 border-b border-[var(--border)]">
        <div>
          <h1 className="text-2xl font-bold text-[var(--fg)]">
            {lang === 'hr'
              ? 'Stanje u prometu i zamjenski autobusi'
              : 'Service status & replacement buses'}
          </h1>
          <p className="text-xs text-[var(--fg-muted)] mt-0.5">
            {lang === 'hr' ? 'Izvor: službene HŽPP obavijesti' : 'Source: official HŽPP traffic notices'} ·{' '}
            {upcomingCount > 0 ? (
              <>
                <span className="mono">{inForceCount}</span>{' '}
                {lang === 'hr' ? 'na snazi danas' : 'in force today'},{' '}
                <span className="mono">{upcomingCount}</span>{' '}
                {lang === 'hr' ? 'najavljeno' : 'upcoming'}
              </>
            ) : (
              <>
                <span className="mono">{activeAlerts.length}</span>{' '}
                {lang === 'hr' ? 'obavijesti' : 'notices'}
              </>
            )}{' '}
            · <span className="mono">{formatRelativeMinutes(alertsUpdatedAt, lang)}</span>
          </p>
        </div>

        <a
          href="https://www.hzpp.hr/hr/informacije?type=info"
          target="_blank"
          rel="noreferrer"
          className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
        >
          <span>{t.officialLink}</span>
          <ExternalLink size={13} strokeWidth={1.75} aria-hidden="true" />
        </a>
      </div>

      {/* Compact Live Network Pulse (zero extra requests, derived from /api/live) */}
      {networkPulse && (
        <section
          aria-label={lang === 'hr' ? 'Trenutni pregled mreže' : 'Live network pulse'}
          className="grid grid-cols-2 lg:grid-cols-4 gap-4 pb-4 border-b border-[var(--border)]"
        >
          <div>
            <div className="text-xs text-[var(--fg-subtle)] mb-0.5">
              {lang === 'hr' ? 'Aktivnih vlakova sada' : 'Active trains now'}
            </div>
            <div className="mono text-lg font-bold text-[var(--fg)]">
              {networkPulse.activeCount}
            </div>
            <div className="text-xs text-[var(--fg-muted)]">
              <span className="mono">{networkPulse.confirmedCount}</span>{' '}
              {lang === 'hr' ? 'potvrđeno uživo' : 'confirmed live'}
            </div>
          </div>

          <div>
            <div className="text-xs text-[var(--fg-subtle)] mb-0.5">
              {lang === 'hr' ? 'Na vrijeme / ranije' : 'On time / early'}
            </div>
            <div
              className="mono text-lg font-bold"
              style={{ color: getPunctualityHex('on_time', theme === 'dark', cvdMode) }}
            >
              {networkPulse.onTimePct !== null ? `${networkPulse.onTimePct}%` : '—'}
            </div>
            <div className="text-xs text-[var(--fg-muted)]">
              <span className="mono">{networkPulse.onTimeCount}</span>{' '}
              {lang === 'hr' ? 'od potvrđenih' : 'of confirmed'}
            </div>
          </div>

          <div>
            <div className="text-xs text-[var(--fg-subtle)] mb-0.5">
              {lang === 'hr' ? 'Kasni sada' : 'Delayed now'}
            </div>
            <div
              className="mono text-lg font-bold"
              style={{
                color:
                  networkPulse.delayedCount > 0
                    ? getPunctualityHex(
                        classifyPunctuality(networkPulse.avgDelay, true, false),
                        theme === 'dark',
                        cvdMode,
                      )
                    : 'var(--fg)',
              }}
            >
              {networkPulse.confirmedCount > 0 ? networkPulse.delayedCount : '—'}
            </div>
            <div className="text-xs text-[var(--fg-muted)]">
              {networkPulse.confirmedCount === 0
                ? lang === 'hr'
                  ? 'čeka podatke uživo'
                  : 'awaiting live reports'
                : networkPulse.avgDelay > 0
                  ? `${lang === 'hr' ? 'prosj.' : 'avg'} +${networkPulse.avgDelay} min`
                  : lang === 'hr'
                    ? 'bez zabilježenih kašnjenja'
                    : 'no recorded delays'}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-xs text-[var(--fg-subtle)] mb-0.5">
              {lang === 'hr' ? 'Najveće kašnjenje' : 'Largest delay'}
            </div>
            {networkPulse.worst ? (
              <>
                <Link
                  to={`/vlak/${encodeURIComponent(networkPulse.worst.trainNumber)}`}
                  className="mono text-base sm:text-lg font-bold hover:underline inline-flex flex-wrap items-baseline gap-x-1.5"
                  style={{
                    color: getPunctualityHex(
                      classifyPunctuality(networkPulse.worst.delayMinutes, true, false),
                      theme === 'dark',
                      cvdMode,
                    ),
                  }}
                >
                  <span className="whitespace-nowrap">
                    {networkPulse.worst.category} {networkPulse.worst.trainNumber}
                  </span>
                  <span className="whitespace-nowrap">
                    · +{networkPulse.worst.delayMinutes} min
                  </span>
                </Link>
                <div className="text-xs text-[var(--fg-muted)] truncate">
                  {networkPulse.worst.originName} → {networkPulse.worst.destinationName}
                </div>
              </>
            ) : networkPulse.confirmedCount > 0 ? (
              <>
                <div
                  className="text-sm font-semibold pt-1"
                  style={{ color: getPunctualityHex('on_time', theme === 'dark', cvdMode) }}
                >
                  {lang === 'hr' ? 'Sve na vrijeme' : 'All on time'}
                </div>
                <div className="text-xs text-[var(--fg-muted)]">
                  {lang === 'hr' ? 'među potvrđenim vlakovima' : 'among confirmed trains'}
                </div>
              </>
            ) : (
              <>
                <div className="text-sm font-medium text-[var(--fg-muted)] pt-1">
                  {lang === 'hr' ? 'Nema potvrda' : 'No confirmations'}
                </div>
                <div className="text-xs text-[var(--fg-subtle)]">
                  {lang === 'hr' ? 'prikaz prema voznom redu' : 'timetable estimate only'}
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {/* Filter & Search Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ['all', t.filterAll, tabCounts.all],
              ['works', t.filterWorks, tabCounts.works],
              ['daily', t.filterDaily, tabCounts.daily],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`min-h-[36px] px-3 rounded-[var(--radius-sm)] text-xs font-semibold border cursor-pointer ${
                filter === key
                  ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                  : 'border-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              {label} <span className="mono opacity-80">({count})</span>
            </button>
          ))}
          {tabCounts.mine > 0 && (
            <button
              type="button"
              onClick={() => setFilter((cur) => (cur === 'mine' ? 'all' : 'mine'))}
              className={`min-h-[36px] px-3 rounded-[var(--radius-sm)] text-xs font-semibold border inline-flex items-center gap-1 cursor-pointer ${
                filter === 'mine'
                  ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                  : 'border-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              <Star size={12} strokeWidth={2} aria-hidden="true" />
              <span>{lang === 'hr' ? 'Moji' : 'Mine'}</span>{' '}
              <span className="mono opacity-80">({tabCounts.mine})</span>
            </button>
          )}
          {upcomingCount > 0 && (
            <button
              type="button"
              aria-pressed={onlyToday}
              onClick={() => setOnlyToday((v) => !v)}
              className={`min-h-[36px] px-2.5 rounded-[var(--radius-sm)] text-xs font-semibold border cursor-pointer ${
                onlyToday
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              {lang === 'hr' ? 'Samo danas' : 'Today only'}
            </button>
          )}
        </div>

        <div className="relative flex-1 min-w-[200px] max-w-sm ml-auto">
          <Search
            size={14}
            strokeWidth={1.75}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--fg-subtle)] pointer-events-none"
            aria-hidden="true"
          />
          <input
            id="status-filter-query"
            name="query"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={lang === 'hr' ? 'Filtriraj dionicu ili broj vlaka' : 'Filter corridor or train'}
            placeholder={lang === 'hr' ? 'Filtriraj dionicu ili broj vlaka…' : 'Filter corridor or train…'}
            className="field-input !min-h-[36px] !pl-8 text-xs"
          />
        </div>
      </div>

      {/* Side-by-Side Split: Structured Alerts List + Interactive Rail vs. Bus Map */}
      <div className="grid grid-cols-1 lg:grid-cols-[1.1fr_1fr] gap-6 items-start">
        <section className="flex flex-col">
          {filteredAlerts.length === 0 ? (
            <div className="py-8 border-t border-b border-[var(--border)] text-sm text-[var(--fg-muted)]">
              {lang === 'hr'
                ? 'Trenutno nema obavijesti koje odgovaraju filtru.'
                : 'No notices match the current filter.'}
            </div>
          ) : (
            filteredAlerts.map((alert) => {
              const isSelected = isDesktop
                ? selectedAlert?.id === alert.id
                : mobileMapAlertId === alert.id;
              const hasMap = alertHasMapData(alert);
              const isFavAlert = favoriteAlertIds.has(alert.id);
              const changes = alert.changes && alert.changes.length > 0 ? alert.changes : [alert.summary];

              return (
                <article
                  key={alert.id}
                  id={`status-alert-${alert.id}`}
                  className={`hairline-row py-3.5 px-2 flex flex-col gap-2 transition-colors ${
                    isSelected ? 'bg-[var(--surface)]' : ''
                  } ${
                    focusAlertParam === alert.id
                      ? 'ring-1 ring-[var(--status-warn)] rounded-[var(--radius-sm)]'
                      : ''
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex items-start gap-2 min-w-0">
                      {alert.isReplacementBus ? (
                        <Bus
                          size={16}
                          strokeWidth={2}
                          className="text-[var(--status-warn)] shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                      ) : alert.impactType === 'single_track' ? (
                        <Wrench
                          size={16}
                          strokeWidth={2}
                          className="text-[var(--status-warn)] shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                      ) : (
                        <AlertTriangle
                          size={16}
                          strokeWidth={2}
                          className="text-[var(--accent-text)] shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                      )}
                      <h2 className="text-sm sm:text-base font-bold text-[var(--fg)] leading-snug">
                        {alert.title}
                      </h2>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-xs shrink-0">
                      {isFavAlert && (
                        <span className="inline-flex items-center gap-1 font-semibold px-1.5 py-0.5 rounded bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
                          <Star size={11} strokeWidth={2} aria-hidden="true" />
                          <span>{lang === 'hr' ? 'Tvoj favorit' : 'Your favorite'}</span>
                        </span>
                      )}
                      {isAlertUpcomingOnDate(alert, clock.dateStr) && (
                        <span className="font-semibold px-1.5 py-0.5 rounded border border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--fg-muted)]">
                          {lang === 'hr' ? 'Najavljeno' : 'Upcoming'}
                        </span>
                      )}
                      {alert.isReplacementBus && (
                        <span className="mono font-semibold px-1.5 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
                          {lang === 'hr' ? 'Zamjenski bus' : 'Bus replacement'}
                        </span>
                      )}
                      {alert.impactType === 'single_track' && (
                        <span className="font-semibold px-1.5 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
                          {lang === 'hr' ? 'Jedan kolosijek' : 'Single track'}
                        </span>
                      )}
                      {alert.delayMinutes && alert.delayMinutes > 0 ? (
                        <span className="mono font-semibold px-1.5 py-0.5 rounded bg-[var(--status-danger-soft)] text-[var(--status-danger)]">
                          +{alert.delayMinutes} min
                        </span>
                      ) : null}
                      {alert.category !== 'daily' && alert.timeWindow && (
                        <span className="mono inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--bg)] border border-[var(--border)] text-[var(--fg-muted)]">
                          <Clock size={11} strokeWidth={1.75} aria-hidden="true" />
                          {alert.timeWindow}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Structured change items (clean Place → Place (HH:MM–HH:MM) + daily scope separation) */}
                  {(() => {
                    const isExpanded = expandedAlertIds.has(alert.id);
                    const allowedTrainSet = new Set(alert.trainNumbers);
                    const nowMs = Date.now();
                    const buildTrainHref = (trainNum: string, targetDateStr?: string): string =>
                      targetDateStr && targetDateStr !== clock.dateStr
                        ? `/vlak/${encodeURIComponent(trainNum)}?date=${encodeURIComponent(targetDateStr)}`
                        : `/vlak/${encodeURIComponent(trainNum)}`;

                    const renderInlineTokens = (
                      text: string,
                      roles: Map<string, InlineTrainRole>,
                      rawBulletText: string,
                    ) => {
                      const tokenRe =
                        /\(\d{2}:\d{2}[–-]\d{2}:\d{2}\)|\b([01]?\d|2[0-3]):([0-5]\d)\b|(?<![\d.:])\b(\d{3,5})\b(?![\d:]|\.\d)/g;
                      const parts: Array<
                        | string
                        | { kind: 'train'; value: string; key: number }
                        | { kind: 'time'; value: string; key: number }
                      > = [];
                      let lastIdx = 0;
                      let m: RegExpExecArray | null;
                      while ((m = tokenRe.exec(text)) !== null) {
                        if (m[0].startsWith('(') || (m[1] !== undefined && m[2] !== undefined)) {
                          if (m.index > lastIdx) parts.push(text.slice(lastIdx, m.index));
                          parts.push({ kind: 'time', value: m[0], key: m.index });
                          lastIdx = m.index + m[0].length;
                          continue;
                        }
                        const tn = m[3];
                        if (!tn || !allowedTrainSet.has(tn)) continue;
                        if (m.index > lastIdx) parts.push(text.slice(lastIdx, m.index));
                        parts.push({ kind: 'train', value: tn, key: m.index });
                        lastIdx = m.index + tn.length;
                      }
                      if (parts.length === 0) return text;
                      if (lastIdx < text.length) parts.push(text.slice(lastIdx));

                      const roleClass = (role: InlineTrainRole | undefined): string => {
                        switch (role) {
                          case 'cancelled':
                            return 'line-through text-[var(--status-danger)] decoration-[var(--status-danger)]';
                          case 'bus':
                            return 'text-[var(--status-warn)]';
                          case 'delayed':
                            return 'text-[var(--status-danger)]';
                          default:
                            return 'text-[var(--accent-text)]';
                        }
                      };

                      return parts.map((p, i) => {
                        if (typeof p === 'string') return <span key={i}>{p}</span>;
                        if (p.kind === 'time') {
                          return (
                            <span
                              key={`t-${p.key}`}
                              className="mono font-medium text-[var(--fg)] whitespace-nowrap"
                            >
                              {p.value}
                            </span>
                          );
                        }
                        const role = roles.get(p.value);
                        const verifiedDate = resolveAlertLinkDateStr(
                          alert,
                          rawBulletText,
                          clock.dateStr,
                          {
                            trainNumber: p.value,
                            expectBus: role === 'bus',
                            schedule,
                          },
                        );
                        return (
                          <Link
                            key={`${p.value}-${p.key}`}
                            to={buildTrainHref(p.value, verifiedDate)}
                            className={`mono font-semibold hover:underline ${roleClass(role)}`}
                          >
                            {p.value}
                          </Link>
                        );
                      });
                    };

                    const renderLinkedBullet = (rawText: string) => {
                      const text = formatNoticeDisplayText(rawText);
                      const roles =
                        allowedTrainSet.size > 0
                          ? classifyBulletTrainRoles(text, alert.trainNumbers)
                          : new Map<string, InlineTrainRole>();

                      // Split "Intro ending with ':' + train schedule entries" so each train sits cleanly on its own line
                      const colonListMatch = text.match(
                        /^([^:]{16,220}:)\s+((?:vlak\s+)?\d{3,5}\s+[A-ZČĆŽŠĐ].*)$/,
                      );
                      if (colonListMatch) {
                        const introPart = colonListMatch[1];
                        const entries = colonListMatch[2]
                          .split(/\s*;\s*/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        if (entries.length > 0) {
                          return (
                            <>
                              <span>{renderInlineTokens(introPart, roles, rawText)}</span>
                              <div className="mt-1 pl-2.5 border-l-2 border-[var(--border)] flex flex-col gap-0.5">
                                {entries.map((entry, idx) => (
                                  <div key={idx}>
                                    {renderInlineTokens(entry, roles, rawText)}
                                  </div>
                                ))}
                              </div>
                            </>
                          );
                        }
                      }

                      return renderInlineTokens(text, roles, rawText);
                    };

                    if (alert.category === 'daily') {
                      const enriched = changes.map((raw, origIdx) => {
                        const key = computeDailyItemKey(raw);
                        const meta = alert.itemMeta?.[key];
                        const scope = meta?.scope ?? classifyDailyNoticeScope(raw);
                        const bulletDateStr = resolveDailyBulletDateStr(
                          raw,
                          alert.title,
                          clock.dateStr,
                        );
                        const isFutureBullet = bulletDateStr > clock.dateStr;
                        const isPast =
                          scope !== 'recurring' &&
                          scope !== 'station_info' &&
                          isDailyBulletFinished(
                            raw,
                            clock.minutesOfDay,
                            30,
                            clock.dateStr,
                            alert.title,
                          );
                        const isFresh = isRecentlyAddedToday(meta, nowMs, 90);
                        const addedHHMM = meta?.isNewToday
                          ? formatZagrebTimeHHMM(meta.firstSeenAt)
                          : null;
                        const firstSeenMs = meta?.firstSeenAt ? Date.parse(meta.firstSeenAt) : 0;
                        return {
                          raw,
                          origIdx,
                          scope,
                          isFutureBullet,
                          isPast,
                          isFresh,
                          addedHHMM,
                          firstSeenMs: Number.isNaN(firstSeenMs) ? 0 : firstSeenMs,
                        };
                      });

                      // Sort active breaking incidents newest-first; always place finished ("Prošlo") items below active ones
                      const breakingActive = enriched
                        .filter((c) => c.scope === 'breaking' && !c.isPast)
                        .sort((a, b) => b.firstSeenMs - a.firstSeenMs || a.origIdx - b.origIdx);
                      const breakingPast = enriched
                        .filter((c) => c.scope === 'breaking' && c.isPast)
                        .sort((a, b) => b.firstSeenMs - a.firstSeenMs || a.origIdx - b.origIdx);
                      const todayActive = enriched.filter(
                        (c) => c.scope === 'today' && !c.isPast && !c.isFutureBullet,
                      );
                      const upcomingItems = enriched.filter(
                        (c) => c.scope === 'today' && c.isFutureBullet,
                      );
                      const todayPast = enriched.filter(
                        (c) => c.scope === 'today' && c.isPast && !c.isFutureBullet,
                      );
                      const allPast = [...breakingPast, ...todayPast];
                      const recurringItems = enriched.filter((c) => c.scope === 'recurring');
                      const stationInfoItems = enriched.filter((c) => c.scope === 'station_info');

                      const primaryOrdered = [
                        ...breakingActive,
                        ...todayActive,
                        ...(hidePastDaily ? [] : allPast),
                      ];
                      const pastCount = allPast.length;
                      const primaryLimit = 6;
                      const visiblePrimary = isExpanded
                        ? primaryOrdered
                        : primaryOrdered.slice(0, primaryLimit);
                      const hiddenPrimaryCount = Math.max(
                        0,
                        primaryOrdered.length - visiblePrimary.length,
                      );
                      const autoOpenRecurring =
                        (primaryOrdered.length === 0 && upcomingItems.length === 0) ||
                        query.trim().length > 0 ||
                        filter === 'mine';

                      const renderItemBadges = (item: (typeof enriched)[number]) => (
                        <>
                          {item.scope === 'breaking' && (
                            <span className="mr-1.5 inline-block align-baseline text-[10px] font-bold uppercase tracking-wide px-1.5 py-0 rounded bg-[var(--status-danger-soft)] text-[var(--status-danger)]">
                              {lang === 'hr' ? 'Izvanredno' : 'Breaking'}
                            </span>
                          )}
                          {item.isFresh && item.addedHHMM && !item.isFutureBullet && (
                            <span className="mr-1.5 inline-block align-baseline mono text-[10px] font-semibold px-1.5 py-0 rounded bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
                              {lang === 'hr' ? `Novo · ${item.addedHHMM}` : `New · ${item.addedHHMM}`}
                            </span>
                          )}
                          {!item.isFresh && item.addedHHMM && item.scope === 'breaking' && (
                            <span className="mr-1.5 inline-block align-baseline mono text-[10px] font-medium px-1 py-0 rounded border border-[var(--border)] text-[var(--fg-subtle)]">
                              {item.addedHHMM}
                            </span>
                          )}
                          {item.isFutureBullet && (
                            <span className="mr-1.5 inline-block align-baseline text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0 rounded border border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--fg-muted)]">
                              {lang === 'hr' ? 'Najavljeno' : 'Upcoming'}
                            </span>
                          )}
                          {item.isPast && (
                            <span className="mr-1.5 inline-block align-baseline text-[10px] font-semibold uppercase tracking-wide px-1 py-0 rounded border border-[var(--border)] text-[var(--fg-subtle)]">
                              {lang === 'hr' ? 'Prošlo' : 'Past'}
                            </span>
                          )}
                        </>
                      );

                      return (
                        <div className="flex flex-col gap-2.5">
                          {visiblePrimary.length > 0 && (
                            <div className="flex flex-col gap-1.5">
                              {recurringItems.length > 0 && (
                                <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-subtle)]">
                                  {breakingActive.length > 0 || breakingPast.length > 0
                                    ? lang === 'hr'
                                      ? 'Izvanredno i danas'
                                      : 'Breaking & today'
                                    : lang === 'hr'
                                      ? 'Današnje izmjene'
                                      : "Today's changes"}
                                </div>
                              )}
                              <ul className="m-0 pl-5 flex flex-col gap-1.5 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
                                {visiblePrimary.map((item) => (
                                  <li
                                    key={item.origIdx}
                                    className={item.isPast ? 'opacity-55' : undefined}
                                  >
                                    {renderItemBadges(item)}
                                    {renderLinkedBullet(item.raw)}
                                  </li>
                                ))}
                              </ul>
                              {(hiddenPrimaryCount > 0 ||
                                (isExpanded && primaryOrdered.length > primaryLimit) ||
                                pastCount > 0) && (
                                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-5">
                                  {(hiddenPrimaryCount > 0 ||
                                    (isExpanded && primaryOrdered.length > primaryLimit)) && (
                                    <button
                                      type="button"
                                      onClick={() => toggleAlertExpanded(alert.id)}
                                      className="text-xs font-semibold text-[var(--accent-text)] hover:underline cursor-pointer"
                                    >
                                      {isExpanded
                                        ? lang === 'hr'
                                          ? 'Prikaži manje'
                                          : 'Show less'
                                        : lang === 'hr'
                                          ? `Prikaži sve današnje (+${hiddenPrimaryCount})`
                                          : `Show all today (+${hiddenPrimaryCount})`}
                                    </button>
                                  )}
                                  {pastCount > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setHidePastDaily((v) => !v)}
                                      className="text-xs font-medium text-[var(--fg-subtle)] hover:text-[var(--fg)] cursor-pointer"
                                    >
                                      {hidePastDaily
                                        ? lang === 'hr'
                                          ? `Prikaži prošle (${pastCount})`
                                          : `Show past (${pastCount})`
                                        : lang === 'hr'
                                          ? `Sakrij prošle (${pastCount})`
                                          : `Hide past (${pastCount})`}
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          )}

                          {upcomingItems.length > 0 && (
                            <div className="flex flex-col gap-1.5">
                              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-subtle)]">
                                {lang === 'hr' ? 'Najavljeno (idući dani)' : 'Upcoming (next days)'}
                              </div>
                              <ul className="m-0 pl-5 flex flex-col gap-1.5 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
                                {upcomingItems.map((item) => (
                                  <li key={item.origIdx}>{renderLinkedBullet(item.raw)}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {recurringItems.length > 0 && (() => {
                            const isRecurringOpen =
                              recurringOpenByAlert[alert.id] ?? autoOpenRecurring;
                            return (
                              <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-subtle)]/60 px-2.5 py-2">
                                <button
                                  type="button"
                                  aria-expanded={isRecurringOpen}
                                  onClick={() =>
                                    setRecurringOpenByAlert((prev) => ({
                                      ...prev,
                                      [alert.id]: !(prev[alert.id] ?? autoOpenRecurring),
                                    }))
                                  }
                                  className="w-full flex items-center justify-between gap-2 cursor-pointer select-none text-xs font-semibold text-[var(--fg)] text-left"
                                >
                                  <span className="inline-flex items-center gap-1.5">
                                    <Bus
                                      size={13}
                                      strokeWidth={2}
                                      className="text-[var(--status-warn)] shrink-0"
                                      aria-hidden="true"
                                    />
                                    <span>
                                      {lang === 'hr'
                                        ? `Stalni / višednevni zamjenski busevi (${recurringItems.length})`
                                        : `Standing / multi-day replacement buses (${recurringItems.length})`}
                                    </span>
                                  </span>
                                  <ChevronDown
                                    size={14}
                                    strokeWidth={2}
                                    className="chevron-rotate text-[var(--fg-subtle)] shrink-0"
                                    data-open={isRecurringOpen}
                                    aria-hidden="true"
                                  />
                                </button>
                                <div className="collapsible-grid" data-open={isRecurringOpen}>
                                  <div className="collapsible-inner">
                                    <ul className="mt-2 mb-0 pl-4 flex flex-col gap-1.5 text-xs text-[var(--fg-muted)] leading-relaxed">
                                      {recurringItems.map((item) => (
                                        <li key={item.origIdx}>{renderLinkedBullet(item.raw)}</li>
                                      ))}
                                    </ul>
                                  </div>
                                </div>
                              </div>
                            );
                          })()}

                          {stationInfoItems.length > 0 && (
                            <div className="rounded-[var(--radius-sm)] border border-[var(--border)] px-2.5 py-1.5 flex flex-col gap-1">
                              <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-subtle)]">
                                {lang === 'hr' ? 'Kolodvori i blagajne' : 'Stations & ticket offices'}
                              </div>
                              <ul className="m-0 pl-4 flex flex-col gap-1 text-xs text-[var(--fg-muted)] leading-relaxed">
                                {stationInfoItems.map((item) => (
                                  <li key={item.origIdx}>{renderLinkedBullet(item.raw)}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      );
                    }

                    const defaultChangesLimit = 2;
                    const visibleChanges = isExpanded
                      ? changes
                      : changes.slice(0, defaultChangesLimit);
                    const hiddenChangesCount = Math.max(0, changes.length - visibleChanges.length);

                    return (
                      <div className="flex flex-col gap-1.5">
                        <ul className="m-0 pl-5 flex flex-col gap-1 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
                          {visibleChanges.map((raw, idx) => {
                            const meta = alert.itemMeta?.[computeDailyItemKey(raw)];
                            const isFresh =
                              alert.category === 'disruption' &&
                              isRecentlyAddedToday(meta, nowMs, 90);
                            const addedHHMM = isFresh
                              ? formatZagrebTimeHHMM(meta?.firstSeenAt)
                              : null;
                            return (
                              <li key={idx}>
                                {addedHHMM && (
                                  <span className="mr-1.5 inline-block align-baseline mono text-[10px] font-semibold px-1.5 py-0 rounded bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
                                    {lang === 'hr' ? `Novo · ${addedHHMM}` : `New · ${addedHHMM}`}
                                  </span>
                                )}
                                {renderLinkedBullet(raw)}
                              </li>
                            );
                          })}
                        </ul>
                        {(hiddenChangesCount > 0 ||
                          (isExpanded && changes.length > defaultChangesLimit)) && (
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-5">
                            <button
                              type="button"
                              onClick={() => toggleAlertExpanded(alert.id)}
                              className="text-xs font-semibold text-[var(--accent-text)] hover:underline cursor-pointer"
                            >
                              {isExpanded
                                ? lang === 'hr'
                                  ? 'Prikaži manje'
                                  : 'Show less'
                                : lang === 'hr'
                                  ? `Prikaži sve stavke (+${hiddenChangesCount})`
                                  : `Show all items (+${hiddenChangesCount})`}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  <div className="flex flex-wrap items-end justify-between gap-2 pt-1">
                    {alert.trainNumbers.length > 0 ? (
                      (() => {
                        const insights = extractAlertTrainInsights(alert);
                        const isExpanded = expandedAlertIds.has(alert.id);
                        const groupOrder: AlertTrainChipKind[] = [
                          'replaced_by_train',
                          'cancelled',
                          'bus_to_train',
                          'coupled_with',
                          'delayed',
                          'modified',
                          'bus',
                          'affected',
                        ];
                        const groupLabel = (kind: AlertTrainChipKind): string => {
                          if (lang === 'hr') {
                            switch (kind) {
                              case 'replaced_by_train':
                                return 'Izostaje → zamjena:';
                              case 'cancelled':
                                return 'Izostaje:';
                              case 'bus_to_train':
                                return 'Bus → vlak:';
                              case 'coupled_with':
                                return 'Spojeno:';
                              case 'delayed':
                                return 'Kašnjenje:';
                              case 'modified':
                                return 'Izmjena:';
                              case 'bus':
                                return 'Zamjenski bus:';
                              default:
                                return 'Vlakovi:';
                            }
                          }
                          switch (kind) {
                            case 'replaced_by_train':
                              return 'Cancelled → replacement:';
                            case 'cancelled':
                              return 'Cancelled:';
                            case 'bus_to_train':
                              return 'Bus → train:';
                            case 'coupled_with':
                              return 'Coupled:';
                            case 'delayed':
                              return 'Delayed:';
                            case 'modified':
                              return 'Modified:';
                            case 'bus':
                              return 'Bus replacement:';
                            default:
                              return 'Trains:';
                          }
                        };

                        const orderedChips = [...insights.chips].sort(
                          (a, b) => groupOrder.indexOf(a.kind) - groupOrder.indexOf(b.kind),
                        );
                        const chipLimit = 10;
                        const visibleChips = isExpanded
                          ? orderedChips
                          : orderedChips.slice(0, chipLimit);
                        const hiddenChipsCount = Math.max(0, orderedChips.length - visibleChips.length);

                        const grouped: Array<{ kind: AlertTrainChipKind; items: AlertTrainChip[] }> = [];
                        for (const kind of groupOrder) {
                          const items = visibleChips.filter((c) => c.kind === kind);
                          if (items.length > 0) grouped.push({ kind, items });
                        }

                        const renderLiveTag = (tn: string) => {
                          const live = liveByTrain[tn];
                          if (!live || live.delayMinutes === null) return null;
                          if (live.delayMinutes > 0) {
                            return (
                              <span
                                title={
                                  lang === 'hr'
                                    ? `Uživo: vlak ${tn} kasni +${live.delayMinutes} min`
                                    : `Live: train ${tn} delayed +${live.delayMinutes} min`
                                }
                                className="mono text-[10px] font-bold"
                                style={{
                                  color: getPunctualityHex(
                                    classifyPunctuality(live.delayMinutes, true, false),
                                    theme === 'dark',
                                    cvdMode,
                                  ),
                                }}
                              >
                                +{live.delayMinutes}m
                              </span>
                            );
                          }
                          return (
                            <span
                              title={
                                lang === 'hr'
                                  ? `Uživo: vlak ${tn} je na vrijeme`
                                  : `Live: train ${tn} is on time`
                              }
                              className="inline-block w-1.5 h-1.5 rounded-full bg-[var(--status-ok)] shrink-0"
                              aria-hidden="true"
                            />
                          );
                        };

                        const renderChip = (chip: AlertTrainChip, idx: number) => {
                          const key = `${chip.kind}-${chip.trainNumber}-${chip.targetTrainNumber ?? ''}-${idx}`;
                          const chipDateStr = resolveAlertLinkDateStr(
                            alert,
                            chip.note,
                            clock.dateStr,
                            {
                              trainNumber: chip.trainNumber,
                              expectBus: chip.kind === 'bus' || chip.kind === 'bus_to_train',
                              schedule,
                            },
                          );
                          const chipHref = (tn: string) =>
                            chipDateStr !== clock.dateStr
                              ? `/vlak/${encodeURIComponent(tn)}?date=${encodeURIComponent(chipDateStr)}`
                              : `/vlak/${encodeURIComponent(tn)}`;
                          if (chip.kind === 'replaced_by_train' && chip.targetTrainNumber) {
                            return (
                              <span
                                key={key}
                                title={chip.note}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]"
                              >
                                <Link
                                  to={chipHref(chip.trainNumber)}
                                  title={
                                    lang === 'hr'
                                      ? `Vlak ${chip.trainNumber} izostaje (klikni za detalje)`
                                      : `Train ${chip.trainNumber} cancelled (click for details)`
                                  }
                                  className="mono text-xs font-semibold line-through text-[var(--status-danger)] hover:underline"
                                >
                                  {chip.trainNumber}
                                </Link>
                                <span className="text-[11px] text-[var(--fg-subtle)]" aria-hidden="true">
                                  →
                                </span>
                                <Link
                                  to={chipHref(chip.targetTrainNumber)}
                                  title={
                                    lang === 'hr'
                                      ? `Zamjenski vlak ${chip.targetTrainNumber} umjesto ${chip.trainNumber}`
                                      : `Replacement train ${chip.targetTrainNumber} for ${chip.trainNumber}`
                                  }
                                  className="mono text-xs font-semibold inline-flex items-center gap-1 text-[var(--accent-text)] hover:underline"
                                >
                                  <span>{chip.targetTrainNumber}</span>
                                  {renderLiveTag(chip.targetTrainNumber)}
                                </Link>
                                {chip.thenBus && (
                                  <>
                                    <span className="text-[11px] text-[var(--fg-subtle)]" aria-hidden="true">
                                      →
                                    </span>
                                    <span
                                      title={
                                        lang === 'hr'
                                          ? 'Nastavak zamjenskim autobusom'
                                          : 'Onward transfer to replacement bus'
                                      }
                                      className="inline-flex items-center text-[var(--status-warn)]"
                                    >
                                      <Bus size={11} strokeWidth={2} aria-hidden="true" />
                                    </span>
                                  </>
                                )}
                              </span>
                            );
                          }

                          if (chip.kind === 'bus_to_train' && chip.targetTrainNumber) {
                            return (
                              <span
                                key={key}
                                title={chip.note}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--status-warn)]/40 bg-[var(--bg)]"
                              >
                                <Link
                                  to={chipHref(chip.trainNumber)}
                                  title={
                                    lang === 'hr'
                                      ? `Zamjenski autobus umjesto vlaka ${chip.trainNumber}`
                                      : `Replacement bus for train ${chip.trainNumber}`
                                  }
                                  className="mono text-xs font-semibold inline-flex items-center gap-1 text-[var(--status-warn)] hover:underline"
                                >
                                  <Bus size={11} strokeWidth={2} className="shrink-0" aria-hidden="true" />
                                  <span>{chip.trainNumber}</span>
                                </Link>
                                <span className="text-[11px] text-[var(--fg-subtle)]" aria-hidden="true">
                                  →
                                </span>
                                <Link
                                  to={chipHref(chip.targetTrainNumber)}
                                  title={
                                    lang === 'hr'
                                      ? `Presjedanje na vlak ${chip.targetTrainNumber}`
                                      : `Transfer onto train ${chip.targetTrainNumber}`
                                  }
                                  className="mono text-xs font-semibold inline-flex items-center gap-1 text-[var(--accent-text)] hover:underline"
                                >
                                  <TrainFront size={11} strokeWidth={2} className="shrink-0" aria-hidden="true" />
                                  <span>{chip.targetTrainNumber}</span>
                                  {renderLiveTag(chip.targetTrainNumber)}
                                </Link>
                              </span>
                            );
                          }

                          if (chip.kind === 'coupled_with' && chip.targetTrainNumber) {
                            return (
                              <span
                                key={key}
                                title={chip.note}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]"
                              >
                                <Link
                                  to={chipHref(chip.trainNumber)}
                                  className="mono text-xs font-semibold text-[var(--accent-text)] hover:underline"
                                >
                                  {chip.trainNumber}
                                </Link>
                                <span className="text-[11px] text-[var(--fg-subtle)]" aria-hidden="true">
                                  +
                                </span>
                                <Link
                                  to={chipHref(chip.targetTrainNumber)}
                                  className="mono text-xs font-semibold text-[var(--accent-text)] hover:underline"
                                >
                                  {chip.targetTrainNumber}
                                </Link>
                              </span>
                            );
                          }

                          if (chip.kind === 'cancelled') {
                            return (
                              <Link
                                key={key}
                                to={chipHref(chip.trainNumber)}
                                title={chip.note}
                                className="mono text-xs font-semibold px-2 py-0.5 rounded border bg-[var(--status-danger-soft)] border-[var(--status-danger)]/40 text-[var(--status-danger)] line-through hover:border-[var(--status-danger)] transition-colors"
                              >
                                {chip.trainNumber}
                              </Link>
                            );
                          }

                          if (chip.kind === 'delayed') {
                            return (
                              <Link
                                key={key}
                                to={chipHref(chip.trainNumber)}
                                title={chip.note}
                                className="mono text-xs font-semibold px-2 py-0.5 rounded border inline-flex items-center gap-1 bg-[var(--status-danger-soft)] border-[var(--status-danger)]/40 text-[var(--status-danger)] hover:border-[var(--status-danger)] transition-colors"
                              >
                                <span>{chip.trainNumber}</span>
                                {chip.delayMinutes ? (
                                  <span className="opacity-90">+{chip.delayMinutes}m</span>
                                ) : null}
                              </Link>
                            );
                          }

                          if (chip.kind === 'bus') {
                            return (
                              <Link
                                key={key}
                                to={chipHref(chip.trainNumber)}
                                title={chip.note}
                                className="mono text-xs font-semibold px-2 py-0.5 rounded border inline-flex items-center gap-1 bg-[var(--status-warn-soft)] border-[var(--status-warn)]/40 text-[var(--status-warn)] hover:border-[var(--status-warn)] transition-colors"
                              >
                                <Bus size={11} strokeWidth={2} className="shrink-0" aria-hidden="true" />
                                <span>{chip.trainNumber}</span>
                              </Link>
                            );
                          }

                          return (
                            <Link
                              key={key}
                              to={chipHref(chip.trainNumber)}
                              title={chip.note}
                              className="mono text-xs font-semibold px-2 py-0.5 rounded border inline-flex items-center gap-1 bg-[var(--bg)] border-[var(--border)] text-[var(--accent-text)] hover:border-[var(--border-strong)] transition-colors"
                            >
                              <span>{chip.trainNumber}</span>
                            </Link>
                          );
                        };

                        return (
                          <div className="flex flex-col gap-1.5 min-w-0">
                            {grouped.map((group, gIdx) => (
                              <div key={group.kind} className="flex flex-wrap items-center gap-1.5">
                                <span className="text-xs text-[var(--fg-subtle)]">
                                  {groupLabel(group.kind)}
                                </span>
                                {group.items.map((chip, cIdx) => renderChip(chip, cIdx))}
                                {gIdx === grouped.length - 1 && hiddenChipsCount > 0 && !isExpanded && (
                                  <button
                                    type="button"
                                    onClick={() => toggleAlertExpanded(alert.id)}
                                    className="mono text-xs font-semibold px-2 py-0.5 rounded border border-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
                                  >
                                    +{hiddenChipsCount}
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        );
                      })()
                    ) : (
                      <span className="text-xs text-[var(--fg-subtle)]">
                        {alert.validFrom
                          ? `${alert.validFrom}${alert.validTo ? ` – ${alert.validTo}` : ''}`
                          : ''}
                      </span>
                    )}

                    {hasMap && (
                      <button
                        type="button"
                        onClick={() => {
                          if (isDesktop) {
                            setSelectedAlertId(alert.id);
                          } else {
                            setMobileMapAlertId((cur) => (cur === alert.id ? null : alert.id));
                          }
                        }}
                        aria-expanded={!isDesktop ? isSelected : undefined}
                        className={`btn-ghost !min-h-[32px] !px-2.5 text-xs whitespace-nowrap shrink-0 ${
                          isSelected
                            ? '!border-[var(--accent)] !text-[var(--accent-text)] !bg-[var(--accent-soft)]'
                            : ''
                        }`}
                      >
                        {!isDesktop && isSelected ? (
                          <>
                            <ChevronUp size={13} strokeWidth={2} aria-hidden="true" />
                            <span>{lang === 'hr' ? 'Sakrij kartu' : 'Hide map'}</span>
                          </>
                        ) : (
                          <>
                            <MapIcon size={13} strokeWidth={1.75} aria-hidden="true" />
                            <span>
                              {isSelected
                                ? lang === 'hr'
                                  ? 'Prikazano na karti'
                                  : 'Shown on map'
                                : lang === 'hr'
                                  ? 'Karta izmjene'
                                  : 'Map view'}
                            </span>
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  {/* Mobile-only inline map immediately underneath the selected alert */}
                  {!isDesktop && hasMap && isSelected && activeMapAlert?.id === alert.id && (
                    renderCorridorMapPanel(alert, true)
                  )}
                </article>
              );
            })
          )}
        </section>

        {/* Desktop-only Sticky Interactive Side-by-Side Rail vs. Temporary Bus Route Map */}
        {isDesktop && (
          <aside className="lg:sticky lg:top-20 flex flex-col gap-3">
            {selectedAlert ? (
              renderCorridorMapPanel(selectedAlert, false)
            ) : (
              <div className="p-4 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-subtle)] text-xs text-[var(--fg-muted)]">
                {lang === 'hr'
                  ? 'Odaberi obavijest s relacijom za usporedni prikaz uobičajene pruge i privremene rute zamjenskog autobusa.'
                  : 'Select a corridor notice to compare the normal rail track and temporary replacement bus route.'}
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Observed Slow Segments ("Lagane vožnje") derived automatically from D1 learned passes */}
      {slowObservedSegments.length > 0 && (
        <section className="pt-2 flex flex-col gap-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-lg font-bold text-[var(--fg)] inline-flex items-center gap-2">
                <Gauge size={17} strokeWidth={1.75} className="text-[var(--status-warn)]" aria-hidden="true" />
                <span>
                  {lang === 'hr'
                    ? 'Sporije dionice iz stvarnih prolazaka'
                    : 'Slower segments from observed passes'}
                </span>
              </h2>
              <p className="text-xs text-[var(--fg-subtle)] mt-0.5">
                {lang === 'hr'
                  ? 'Dionice na kojima vlakovi sustavno gube ≥ 2 min u odnosu na vozni red (npr. lagane vožnje ili radovi; min. 4 potvrđena prolaska).'
                  : 'Segments where trains consistently lose ≥ 2 min vs timetable (e.g. speed restrictions or works; min. 4 confirmed passes).'}
              </p>
            </div>
          </div>

          <div className="flex flex-col">
            <div className="hidden sm:grid sm:grid-cols-[1fr_88px_104px_72px] gap-3 pb-2 text-xs text-[var(--fg-subtle)]">
              <span>{lang === 'hr' ? 'Dionica' : 'Segment'}</span>
              <span className="text-right">{lang === 'hr' ? 'Gubitak' : 'Drift'}</span>
              <span className="text-right">{lang === 'hr' ? 'Stvarna brzina' : 'Actual speed'}</span>
              <span className="text-right">{lang === 'hr' ? 'Uzoraka' : 'Passes'}</span>
            </div>
            {slowObservedSegments.map((seg) => (
              <div
                key={`${seg.fromName}-${seg.toName}`}
                className="hairline-row py-2.5 flex flex-col gap-1 sm:grid sm:grid-cols-[1fr_88px_104px_72px] sm:gap-3 sm:items-center text-sm"
              >
                <div className="flex items-baseline justify-between gap-2 sm:contents">
                  <span className="font-medium text-[var(--fg)] leading-snug">
                    {seg.fromName} → {seg.toName}
                  </span>
                  <span className="mono text-right font-semibold text-[var(--status-warn)] shrink-0">
                    +{seg.deltaMin} min
                  </span>
                </div>
                <div className="flex items-center gap-2 text-xs text-[var(--fg-subtle)] sm:hidden">
                  {seg.estActualSpeedKmh !== null && (
                    <>
                      <span className="mono text-[var(--fg-muted)]">~{seg.estActualSpeedKmh} km/h</span>
                      <span>·</span>
                    </>
                  )}
                  <span className="mono">
                    {seg.samples} {lang === 'hr' ? 'uzoraka' : 'passes'}
                  </span>
                </div>
                <span className="hidden sm:inline mono text-right text-[var(--fg-muted)]">
                  {seg.estActualSpeedKmh !== null ? `~${seg.estActualSpeedKmh} km/h` : '—'}
                </span>
                <span className="hidden sm:inline mono text-right text-[var(--fg-subtle)]">
                  {seg.samples}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 30-Day Corridor Disruption Statistics (from Cloudflare D1) */}
      <section className="pt-2 flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-bold text-[var(--fg)]">{t.historyCorridorsTitle}</h2>
          <p className="text-xs text-[var(--fg-subtle)] mt-0.5">{t.historyNoticeOnlyNote}</p>
        </div>

        {corridors.length === 0 ? (
          <div className="py-6 border-t border-b border-[var(--border)] text-xs text-[var(--fg-muted)]">
            {lang === 'hr'
              ? 'D1 arhiva se automatski osvježava u pozadini pri posjetima i periodičnom sinkronizacijom. Trenutne aktivne obavijesti iznad već su učitane iz službenog HŽPP izvora.'
              : 'The D1 archive refreshes automatically in the background during visits and periodic syncs. Current active notices above are already loaded from official HŽPP data.'}
          </div>
        ) : (
          <div className="flex flex-col">
            <div className="hidden sm:grid sm:grid-cols-[1fr_80px_80px_96px] gap-3 pb-2 text-xs text-[var(--fg-subtle)]">
              <span>{lang === 'hr' ? 'Dionica' : 'Corridor'}</span>
              <span className="text-right">{lang === 'hr' ? 'Dana' : 'Days'}</span>
              <span className="text-right">BUS</span>
              <span className="text-right">{lang === 'hr' ? 'Max kašnjenje' : 'Max delay'}</span>
            </div>
            {corridors.map((c) => (
              <div
                key={c.corridor}
                className="hairline-row py-2.5 flex flex-col gap-1 sm:grid sm:grid-cols-[1fr_80px_80px_96px] sm:gap-3 sm:items-center text-sm"
              >
                <div className="flex items-baseline justify-between gap-2 sm:contents">
                  <span className="font-medium text-[var(--fg)] leading-snug">{c.corridor}</span>
                  <span className="sm:hidden mono text-xs font-semibold text-[var(--status-danger)] shrink-0">
                    {c.maxDelayMinutes > 0 ? `+${c.maxDelayMinutes} min` : ''}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-xs text-[var(--fg-subtle)] sm:hidden">
                  <span className="mono text-[var(--fg-muted)]">
                    {c.alertDays} {lang === 'hr' ? 'dana' : 'days'}
                  </span>
                  <span>·</span>
                  <span className="mono text-[var(--status-warn)] font-medium">
                    {c.busReplacementCount} BUS
                  </span>
                </div>
                <span className="hidden sm:inline mono text-right text-[var(--fg)]">{c.alertDays}</span>
                <span className="hidden sm:inline mono text-right text-[var(--status-warn)]">
                  {c.busReplacementCount}
                </span>
                <span className="hidden sm:inline mono text-right text-[var(--status-danger)]">
                  {c.maxDelayMinutes > 0 ? `+${c.maxDelayMinutes} min` : '—'}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
