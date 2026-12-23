import React, { createContext, startTransition, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { COPY, type Lang } from '../../lib/i18n';
import { getZagrebNow, type ZagrebClock } from '../../lib/transit/calendar';
import { findNearestStops, type NearestStopResult } from '../../lib/transit/position';
import type { RailSegmentsMap } from '../../lib/transit/geometry';
import type {
  LearnedProfilesBundle,
  LiveTrainTelemetry,
  RailNetworkGeoJSON,
  ScheduleBundle,
  ServiceAlert,
} from '../../lib/transit/types';

export type Theme = 'dark' | 'light';

export interface RecentSearch {
  type: 'train' | 'route';
  label: string;
  url: string;
  dateStr?: string;
  ts: number;
}

export interface FavoriteItem {
  id: string;
  type: 'route' | 'train' | 'station';
  label: string;
  url: string;
  ts: number;
}

function normalizeRecentItem(item: RecentSearch): RecentSearch & { dedupeKey: string } {
  let dateStr = item.dateStr;
  let cleanUrl = item.url;
  let dedupeKey = `${item.type}:${item.label.trim().toLowerCase()}`;
  try {
    const parsed = new URL(item.url, 'https://kadvlak.local');
    const qDate = parsed.searchParams.get('date') || undefined;
    dateStr = dateStr || qDate;
    if (item.type === 'route') {
      const from = parsed.searchParams.get('from') || '';
      const to = parsed.searchParams.get('to') || '';
      if (from && to) {
        const cleanParams = new URLSearchParams({ from, to });
        if (dateStr) cleanParams.set('date', dateStr);
        cleanUrl = `/relacija?${cleanParams.toString()}`;
        dedupeKey = `route:${from}->${to}|${dateStr ?? ''}`;
      } else {
        dedupeKey = `route:${item.label.trim().toLowerCase()}|${dateStr ?? ''}`;
      }
    } else {
      const cleanPath = parsed.pathname;
      cleanUrl = dateStr ? `${cleanPath}?date=${encodeURIComponent(dateStr)}` : cleanPath;
      dedupeKey = `train:${cleanPath.toLowerCase()}|${dateStr ?? ''}`;
    }
  } catch {
    dedupeKey = `${item.type}:${item.label.trim().toLowerCase()}|${dateStr ?? ''}`;
  }
  return {
    type: item.type,
    label: item.label,
    url: cleanUrl,
    ...(dateStr ? { dateStr } : {}),
    ts: item.ts,
    dedupeKey,
  };
}

function dedupeRecentSearches(items: RecentSearch[]): RecentSearch[] {
  const seen = new Set<string>();
  const out: RecentSearch[] = [];
  for (const raw of items) {
    if (!raw || typeof raw.label !== 'string' || typeof raw.url !== 'string') continue;
    const norm = normalizeRecentItem(raw);
    if (seen.has(norm.dedupeKey)) continue;
    seen.add(norm.dedupeKey);
    const { dedupeKey: _ignored, ...clean } = norm;
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out;
}

interface AppContextValue {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: (typeof COPY)[Lang];
  theme: Theme;
  toggleTheme: () => void;
  schedule: ScheduleBundle | null;
  railNetwork: RailNetworkGeoJSON | null;
  railSegments: RailSegmentsMap | null;
  scheduleLoading: boolean;
  scheduleError: string | null;
  alerts: ServiceAlert[];
  alertsUpdatedAt: string | null;
  liveByTrain: Record<string, LiveTrainTelemetry>;
  liveUpdatedAt: string | null;
  learnedProfiles: LearnedProfilesBundle | null;
  realtimeEnabled: boolean;
  isOffline: boolean;
  clock: ZagrebClock;
  refreshing: boolean;
  refreshCooldownSec: number;
  refreshError: string | null;
  manualRefresh: () => Promise<void>;
  userLocation: { lat: number; lon: number } | null;
  nearestStops: NearestStopResult[];
  locating: boolean;
  locationError: string | null;
  requestLocation: () => void;
  recentSearches: RecentSearch[];
  addRecentSearch: (item: Omit<RecentSearch, 'ts'>) => void;
  favorites: FavoriteItem[];
  toggleFavorite: (item: Omit<FavoriteItem, 'ts'>) => void;
  removeFavorite: (id: string) => void;
  isFavorite: (id: string) => boolean;
}

const AppContext = createContext<AppContextValue | null>(null);

const RECENT_KEY = 'kadvlak-recent-v1';
const FAVORITES_KEY = 'kadvlak-favorites-v1';
const THEME_KEY = 'kadvlak-theme';
const LANG_KEY = 'kadvlak-lang';
const REFRESH_COOLDOWN_SEC = 15;

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => {
    try {
      const saved = localStorage.getItem(LANG_KEY);
      if (saved === 'hr' || saved === 'en') return saved;
    } catch {
      // ignore
    }
    return 'hr';
  });

  const [theme, setThemeState] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // ignore
    }
    return 'dark';
  });

  const [schedule, setSchedule] = useState<ScheduleBundle | null>(null);
  const [railSegments, setRailSegments] = useState<RailSegmentsMap | null>(null);
  const [scheduleLoading, setScheduleLoading] = useState(true);
  const [scheduleError, setScheduleError] = useState<string | null>(null);

  // Derive the background RailNetworkGeoJSON directly from rail-segments.json (~0.5ms)
  // instead of downloading and parsing a duplicate 493 KB rail-network.json file on boot!
  const railNetwork = useMemo<RailNetworkGeoJSON | null>(() => {
    if (!railSegments) return null;
    return {
      type: 'FeatureCollection',
      generatedAt: schedule?.generatedAt ?? '',
      source: 'osm',
      features: Object.entries(railSegments).map(([ref, coordinates]) => ({
        type: 'Feature',
        properties: { ref, usage: 'main' },
        geometry: { type: 'LineString', coordinates },
      })),
    };
  }, [railSegments, schedule?.generatedAt]);

  const [alerts, setAlerts] = useState<ServiceAlert[]>([]);
  const [alertsUpdatedAt, setAlertsUpdatedAt] = useState<string | null>(null);
  const [liveByTrain, setLiveByTrain] = useState<Record<string, LiveTrainTelemetry>>({});
  const [liveUpdatedAt, setLiveUpdatedAt] = useState<string | null>(null);
  const [learnedProfiles, setLearnedProfiles] = useState<LearnedProfilesBundle | null>(null);
  const [realtimeEnabled, setRealtimeEnabled] = useState(false);

  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );
  const [clock, setClock] = useState<ZagrebClock>(() => getZagrebNow());

  const [refreshing, setRefreshing] = useState(false);
  const [refreshCooldownSec, setRefreshCooldownSec] = useState(0);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const [userLocation, setUserLocation] = useState<{ lat: number; lon: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);

  const [recentSearches, setRecentSearches] = useState<RecentSearch[]>(() => {
    try {
      const raw = localStorage.getItem(RECENT_KEY);
      if (raw) {
        const cleaned = dedupeRecentSearches(JSON.parse(raw) as RecentSearch[]);
        localStorage.setItem(RECENT_KEY, JSON.stringify(cleaned));
        return cleaned;
      }
    } catch {
      // ignore
    }
    return [];
  });

  const [favorites, setFavorites] = useState<FavoriteItem[]>(() => {
    try {
      const raw = localStorage.getItem(FAVORITES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as FavoriteItem[];
        if (Array.isArray(parsed)) {
          return parsed
            .filter(
              (x) =>
                x &&
                typeof x.id === 'string' &&
                typeof x.label === 'string' &&
                typeof x.url === 'string',
            )
            .slice(0, 12);
        }
      }
    } catch {
      // ignore
    }
    return [];
  });

  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    document.documentElement.lang = next;
    try {
      localStorage.setItem(LANG_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => {
      const next: Theme = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', next === 'light' ? '#F6F5F0' : '#111214');
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.lang = lang;
  }, [theme, lang]);

  // Online/offline listeners
  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Refresh cooldown ticker
  useEffect(() => {
    if (refreshCooldownSec <= 0) return;
    const id = window.setInterval(() => {
      setRefreshCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [refreshCooldownSec]);

  // Keep local Zagreb clock fresh every 60s (zero network calls)
  useEffect(() => {
    const id = window.setInterval(() => {
      setClock(getZagrebNow());
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Initial load: schedule + rail network + alerts + status (no background polling!)
  useEffect(() => {
    let active = true;
    async function boot() {
      setScheduleLoading(true);
      // Kick off static schedule + geometry AND live API endpoints simultaneously (zero 2-stage waterfall!)
      const schedPromise = fetch('/data/schedule.json');
      const segPromise = fetch('/data/rail-segments.json').catch(() => null);
      const apiPromise = fetch('/api/alerts').catch(() => null);
      const statusPromise = fetch('/api/status').catch(() => null);
      const livePromise = fetch('/api/live').catch(() => null);
      const learnedPromise = fetch('/api/learned').catch(() => null);

      try {
        const schedRes = await schedPromise;
        if (!schedRes.ok) throw new Error(`HTTP ${schedRes.status}`);
        const schedJson = (await schedRes.json()) as ScheduleBundle;
        if (!active) return;
        setSchedule(schedJson);
        setScheduleError(null);
      } catch (err) {
        if (active) {
          setScheduleError(err instanceof Error ? err.message : 'Failed to load timetable');
        }
      } finally {
        if (active) setScheduleLoading(false);
      }

      // Resolve rail geometry + already-in-flight API calls in parallel
      try {
        const [segRes, apiRes, statusRes, liveRes, learnedRes] = await Promise.all([
          segPromise,
          apiPromise,
          statusPromise,
          livePromise,
          learnedPromise,
        ]);

        let segJson: RailSegmentsMap | null = null;
        if (active && segRes && segRes.ok) {
          segJson = (await segRes.json()) as RailSegmentsMap;
        }

        let liveAlerts: ServiceAlert[] = [];
        let liveUpdatedAt: string | null = null;
        let alertsRevalidating = false;
        if (apiRes && apiRes.ok) {
          const ct = apiRes.headers.get('content-type') || '';
          if (ct.includes('json')) {
            const apiData = (await apiRes.json()) as {
              alerts?: ServiceAlert[];
              updatedAt?: string | null;
              revalidating?: boolean;
            };
            liveAlerts = apiData.alerts ?? [];
            liveUpdatedAt = apiData.updatedAt ?? null;
            alertsRevalidating = Boolean(apiData.revalidating);
          }
        }

        let snapAlerts: ServiceAlert[] = [];
        let snapUpdatedAt: string | null = null;
        if (liveAlerts.length === 0) {
          const snapRes = await fetch('/data/alerts-snapshot.json').catch(() => null);
          if (snapRes && snapRes.ok) {
            const ct = snapRes.headers.get('content-type') || '';
            if (ct.includes('json')) {
              const snapData = (await snapRes.json()) as {
                alerts?: ServiceAlert[];
                updatedAt?: string | null;
              };
              snapAlerts = snapData.alerts ?? [];
              snapUpdatedAt = snapData.updatedAt ?? null;
            }
          }
        }

        const mergeWithSnap = (incoming: ServiceAlert[]): ServiceAlert[] => {
          if (snapAlerts.length === 0) return incoming;
          const snapByCorridor = new Map<string, ServiceAlert>();
          for (const sa of snapAlerts) {
            if (sa.corridor) snapByCorridor.set(sa.corridor, sa);
          }
          return incoming.map((a) => {
            const match = a.corridor ? snapByCorridor.get(a.corridor) : undefined;
            if (!match) return a;
            const liveHasV2Bus = Boolean(a.busStopPoints && a.busStopPoints.length > 0);
            const snapHasV2Bus = Boolean(match.busStopPoints && match.busStopPoints.length > 0);
            const snapIsTighterCorridor = Boolean(
              match.corridorStopIds &&
                a.corridorStopIds &&
                match.corridorStopIds.length >= 2 &&
                match.corridorStopIds.length < a.corridorStopIds.length,
            );
            const useSnapBus = (!liveHasV2Bus && snapHasV2Bus) || snapIsTighterCorridor;
            return {
              ...a,
              corridorStopIds: useSnapBus
                ? match.corridorStopIds ?? a.corridorStopIds
                : a.corridorStopIds ?? match.corridorStopIds,
              corridorStopNames: useSnapBus
                ? match.corridorStopNames ?? a.corridorStopNames
                : a.corridorStopNames ?? match.corridorStopNames,
              busStopLocations:
                match.busStopLocations &&
                match.busStopLocations.length > (a.busStopLocations?.length ?? 0)
                  ? match.busStopLocations
                  : a.busStopLocations && a.busStopLocations.length > 0
                    ? a.busStopLocations
                    : match.busStopLocations,
              busRouteCoords: useSnapBus
                ? match.busRouteCoords
                : a.busRouteCoords ?? match.busRouteCoords,
              busStopPoints: useSnapBus
                ? match.busStopPoints
                : a.busStopPoints ?? match.busStopPoints,
              busDistanceKm: useSnapBus
                ? match.busDistanceKm ?? a.busDistanceKm
                : a.busDistanceKm ?? match.busDistanceKm,
              busDurationMin: useSnapBus
                ? match.busDurationMin ?? a.busDurationMin
                : a.busDurationMin ?? match.busDurationMin,
            };
          });
        };

        let nextAlerts: ServiceAlert[] | null = null;
        let nextAlertsUpdatedAt: string | null = null;
        if (liveAlerts.length > 0) {
          nextAlerts = mergeWithSnap(liveAlerts);
          nextAlertsUpdatedAt = liveUpdatedAt ?? new Date().toISOString();
        } else if (snapAlerts.length > 0) {
          nextAlerts = snapAlerts;
          nextAlertsUpdatedAt = snapUpdatedAt;
        }

        let nextRealtimeEnabled: boolean | null = null;
        if (active && statusRes && statusRes.ok) {
          const ct = statusRes.headers.get('content-type') || '';
          if (ct.includes('json')) {
            const st = (await statusRes.json()) as { realtimeEnabled?: boolean };
            nextRealtimeEnabled = Boolean(st.realtimeEnabled);
          }
        }

        let nextLiveByTrain: Record<string, LiveTrainTelemetry> | null = null;
        let nextLiveUpdatedAt: string | null = null;
        if (active && liveRes && liveRes.ok) {
          const ct = liveRes.headers.get('content-type') || '';
          if (ct.includes('json')) {
            const ld = (await liveRes.json()) as {
              live?: Record<string, LiveTrainTelemetry>;
              updatedAt?: string | null;
              realtimeEnabled?: boolean;
            };
            if (ld.live) nextLiveByTrain = ld.live;
            if (ld.updatedAt) nextLiveUpdatedAt = ld.updatedAt;
            if (ld.realtimeEnabled) nextRealtimeEnabled = true;
          }
        }

        let nextLearned: LearnedProfilesBundle | null = null;
        if (active && learnedRes && learnedRes.ok) {
          const ct = learnedRes.headers.get('content-type') || '';
          if (ct.includes('json')) {
            const lp = (await learnedRes.json()) as LearnedProfilesBundle;
            if (lp && lp.segments && lp.trains) {
              nextLearned = lp;
            }
          }
        }

        // Batch all secondary telemetry & geometry hydration into a single interruptible transition
        // so React runs one merged pass instead of 5 cascading synchronous re-renders during boot!
        if (active) {
          startTransition(() => {
            if (segJson) setRailSegments(segJson);
            if (nextAlerts) {
              setAlerts(nextAlerts);
              setAlertsUpdatedAt(nextAlertsUpdatedAt);
            }
            if (nextRealtimeEnabled !== null) setRealtimeEnabled(nextRealtimeEnabled);
            if (nextLiveByTrain) setLiveByTrain(nextLiveByTrain);
            if (nextLiveUpdatedAt) setLiveUpdatedAt(nextLiveUpdatedAt);
            if (nextLearned) setLearnedProfiles(nextLearned);
          });

          if (liveAlerts.length > 0 && alertsRevalidating) {
            window.setTimeout(async () => {
              if (!active) return;
              try {
                const freshRes = await fetch('/api/alerts', { cache: 'no-store' });
                if (!active || !freshRes.ok) return;
                const ct = freshRes.headers.get('content-type') || '';
                if (!ct.includes('json')) return;
                const freshData = (await freshRes.json()) as {
                  alerts?: ServiceAlert[];
                  updatedAt?: string | null;
                };
                if (active && freshData.alerts && freshData.alerts.length > 0) {
                  startTransition(() => {
                    setAlerts(mergeWithSnap(freshData.alerts!));
                    if (freshData.updatedAt) setAlertsUpdatedAt(freshData.updatedAt);
                  });
                }
              } catch {
                // Keep existing alerts cleanly
              }
            }, 4500);
          }
        }
      } catch {
        // Offline or network error
      }
    }
    boot();
    return () => {
      active = false;
    };
  }, []);

  // Poll edge-cached /api/live every 60s ONLY while tab is visible and online,
  // and refresh /api/alerts when returning to a tab after >10 min in background.
  useEffect(() => {
    let active = true;
    let lastLiveFetchMs = Date.now();
    let lastAlertsFetchMs = Date.now();

    const fetchLive = async () => {
      if (document.hidden || (typeof navigator !== 'undefined' && !navigator.onLine)) return;
      try {
        const res = await fetch('/api/live');
        if (!active || !res.ok) return;
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('json')) return;
        const ld = (await res.json()) as {
          live?: Record<string, LiveTrainTelemetry>;
          updatedAt?: string | null;
          realtimeEnabled?: boolean;
        };
        if (!active) return;
        lastLiveFetchMs = Date.now();
        if (ld.live) setLiveByTrain(ld.live);
        if (ld.updatedAt) setLiveUpdatedAt(ld.updatedAt);
        if (ld.realtimeEnabled) setRealtimeEnabled(true);
      } catch {
        // Keep previous telemetry cleanly on transient network error
      }
    };

    const fetchAlertsFresh = async () => {
      if (document.hidden || (typeof navigator !== 'undefined' && !navigator.onLine)) return;
      try {
        const res = await fetch('/api/alerts', { cache: 'no-store' });
        if (!active || !res.ok) return;
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('json')) return;
        const ad = (await res.json()) as {
          alerts?: ServiceAlert[];
          updatedAt?: string | null;
          revalidating?: boolean;
        };
        if (!active) return;
        lastAlertsFetchMs = Date.now();
        if (ad.alerts && ad.alerts.length > 0) setAlerts(ad.alerts);
        if (ad.updatedAt) setAlertsUpdatedAt(ad.updatedAt);
        if (ad.revalidating) {
          window.setTimeout(() => {
            if (active) fetchAlertsFresh();
          }, 4500);
        }
      } catch {
        // Keep previous alerts cleanly
      }
    };

    const id = window.setInterval(() => {
      fetchLive();
      if (Date.now() - lastAlertsFetchMs > 15 * 60_000) {
        fetchAlertsFresh();
      }
    }, 60_000);

    const onVis = () => {
      if (document.hidden) return;
      setClock(getZagrebNow());
      if (Date.now() - lastLiveFetchMs > 45_000) {
        fetchLive();
      }
      if (Date.now() - lastAlertsFetchMs > 10 * 60_000) {
        fetchAlertsFresh();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  const manualRefresh = useCallback(async () => {
    if (refreshing || refreshCooldownSec > 0) return;
    setRefreshing(true);
    setRefreshError(null);
    setClock(getZagrebNow());
    try {
      const [res, liveRes] = await Promise.all([
        fetch('/api/refresh', { method: 'POST' }),
        fetch('/api/live?force=1').catch(() => null),
      ]);
      if (liveRes && liveRes.ok) {
        const ct = liveRes.headers.get('content-type') || '';
        if (ct.includes('json')) {
          const ld = (await liveRes.json()) as {
            live?: Record<string, LiveTrainTelemetry>;
            updatedAt?: string | null;
          };
          if (ld.live) setLiveByTrain(ld.live);
          if (ld.updatedAt) setLiveUpdatedAt(ld.updatedAt);
        }
      }
      if (res.status === 429) {
        const body = (await res.json().catch(() => ({}))) as { retryAfterSec?: number };
        setRefreshCooldownSec(body.retryAfterSec ?? REFRESH_COOLDOWN_SEC);
        setRefreshError(COPY[lang].rateLimited);
        return;
      }
      if (res.ok) {
        const data = (await res.json()) as {
          alerts?: ServiceAlert[];
          updatedAt?: string;
        };
        if (data.alerts) setAlerts(data.alerts);
        setAlertsUpdatedAt(data.updatedAt ?? new Date().toISOString());
      }
      setRefreshCooldownSec(REFRESH_COOLDOWN_SEC);
    } catch {
      // Offline or Vite-only dev: still updated local Zagreb clock
      setRefreshCooldownSec(REFRESH_COOLDOWN_SEC);
    } finally {
      setRefreshing(false);
    }
  }, [lang, refreshCooldownSec, refreshing]);

  const requestLocation = useCallback(() => {
    if (!navigator.geolocation) {
      setLocationError(COPY[lang].locationDenied);
      return;
    }
    setLocating(true);
    setLocationError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setUserLocation({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
        });
        setLocating(false);
      },
      () => {
        setLocationError(COPY[lang].locationDenied);
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
    );
  }, [lang]);

  const nearestStops = useMemo(() => {
    if (!schedule || !userLocation) return [];
    return findNearestStops(schedule.stops, userLocation.lat, userLocation.lon, 5);
  }, [schedule, userLocation]);

  const addRecentSearch = useCallback((item: Omit<RecentSearch, 'ts'>) => {
    setRecentSearches((prev) => {
      const next = dedupeRecentSearches([{ ...item, ts: Date.now() }, ...prev]);
      try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const toggleFavorite = useCallback((item: Omit<FavoriteItem, 'ts'>) => {
    setFavorites((prev) => {
      const exists = prev.some((x) => x.id === item.id);
      const next = exists
        ? prev.filter((x) => x.id !== item.id)
        : [{ ...item, ts: Date.now() }, ...prev].slice(0, 12);
      try {
        localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const removeFavorite = useCallback((id: string) => {
    setFavorites((prev) => {
      const next = prev.filter((x) => x.id !== id);
      try {
        localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const isFavorite = useCallback(
    (id: string) => favorites.some((x) => x.id === id),
    [favorites],
  );

  const value: AppContextValue = {
    lang,
    setLang,
    t: COPY[lang],
    theme,
    toggleTheme,
    schedule,
    railNetwork,
    railSegments,
    scheduleLoading,
    scheduleError,
    alerts,
    alertsUpdatedAt,
    liveByTrain,
    liveUpdatedAt,
    learnedProfiles,
    realtimeEnabled,
    isOffline,
    clock,
    refreshing,
    refreshCooldownSec,
    refreshError,
    manualRefresh,
    userLocation,
    nearestStops,
    locating,
    locationError,
    requestLocation,
    recentSearches,
    addRecentSearch,
    favorites,
    toggleFavorite,
    removeFavorite,
    isFavorite,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
