import React, { createContext, startTransition, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isAlertExpiredOnDate, isAlertUpcomingOnDate } from '../../lib/alerts/alertMatcher';
import { COPY, type Lang } from '../../lib/i18n';
import { mergeLiveState, type LiveState } from '../../lib/realtime/liveMerge';
import { getZagrebNow, type ZagrebClock } from '../../lib/transit/calendar';
import {
  PASSENGER_GPS_MAX_ACCURACY_M,
  type PassengerGpsRejectReason,
} from '../../lib/transit/crowdGps';
import { findNearestStops, type NearestStopResult } from '../../lib/transit/position';
import { normalizeCvdMode, type CvdMode } from '../../lib/transit/punctuality';
import { haversineKm } from '../../lib/transit/raptor';
import type { RailSegmentsMap } from '../../lib/transit/geometry';
import { useWakeLock } from '../hooks/useWakeLock';
import type {
  LearnedProfilesBundle,
  LiveTrainTelemetry,
  PassengerGpsTelemetry,
  RailNetworkGeoJSON,
  ScheduleBundle,
  ServiceAlert,
} from '../../lib/transit/types';

export type Theme = 'dark' | 'light';
export type ThemeMode = 'dark' | 'light' | 'system';
export type ThemePalette = 'default' | 'oled' | 'amber' | 'emerald';

export interface OnboardSessionState {
  trainNumber: string | null;
  shareEnabled: boolean;
  shareState: 'idle' | 'sharing' | 'rejected' | 'local_only';
  rejectReason: PassengerGpsRejectReason | null;
  contributors: number;
  coords: { lat: number; lon: number } | null;
  speedKmh: number | null;
  accuracyM: number | null;
  headingDeg: number | null;
  distanceKm: number;
  startedAt: number | null;
  error: string | null;
}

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
  themeMode: ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
  toggleTheme: () => void;
  palette: ThemePalette;
  setPalette: (palette: ThemePalette) => void;
  reducedMotion: boolean;
  setReducedMotion: (reduced: boolean) => void;
  glassEnabled: boolean;
  setGlassEnabled: (enabled: boolean) => void;
  cvdMode: CvdMode;
  setCvdMode: (mode: CvdMode) => void;
  highContrast: boolean;
  setHighContrast: (enabled: boolean) => void;
  largeText: boolean;
  setLargeText: (enabled: boolean) => void;
  schedule: ScheduleBundle | null;
  railNetwork: RailNetworkGeoJSON | null;
  railSegments: RailSegmentsMap | null;
  scheduleLoading: boolean;
  scheduleError: string | null;
  alerts: ServiceAlert[];
  /** Notices in force today (excludes works announced for a later date) */
  currentAlerts: ServiceAlert[];
  alertsLoading: boolean;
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
  removeRecentSearch: (url: string, dateStr?: string) => void;
  clearRecentSearches: () => void;
  favorites: FavoriteItem[];
  toggleFavorite: (item: Omit<FavoriteItem, 'ts'>) => void;
  removeFavorite: (id: string) => void;
  isFavorite: (id: string) => boolean;
  onboard: OnboardSessionState;
  startOnboard: (trainNumber: string) => void;
  stopOnboard: () => void;
  setOnboardShareEnabled: (enabled: boolean) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

const RECENT_KEY = 'kadvlak-recent-v1';
const FAVORITES_KEY = 'kadvlak-favorites-v1';
const THEME_KEY = 'kadvlak-theme';
const THEME_MODE_KEY = 'kadvlak-theme-mode';
const PALETTE_KEY = 'kadvlak-palette';
const GLASS_KEY = 'kadvlak-glass';
const MOTION_KEY = 'kadvlak-motion';
const CVD_KEY = 'kadvlak-cvd';
const CONTRAST_KEY = 'kadvlak-contrast';
const TEXT_SIZE_KEY = 'kadvlak-text-size';
const LANG_KEY = 'kadvlak-lang';
const REFRESH_COOLDOWN_SEC = 15;

const THEME_META_COLORS: Record<Theme, Record<ThemePalette, string>> = {
  dark: { default: '#111214', oled: '#000000', amber: '#13110e', emerald: '#0f1415' },
  light: { default: '#F6F5F0', oled: '#FFFFFF', amber: '#F8F4EC', emerald: '#F3F7F5' },
};

function getSystemTheme(): Theme {
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark';
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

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

  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => {
    try {
      const savedMode = localStorage.getItem(THEME_MODE_KEY);
      if (savedMode === 'light' || savedMode === 'dark' || savedMode === 'system') return savedMode;
      const legacy = localStorage.getItem(THEME_KEY);
      if (legacy === 'light' || legacy === 'dark') return legacy;
    } catch {
      // ignore
    }
    return 'dark';
  });

  const [systemTheme, setSystemTheme] = useState<Theme>(() => getSystemTheme());
  const theme: Theme = themeMode === 'system' ? systemTheme : themeMode;

  const [palette, setPaletteState] = useState<ThemePalette>(() => {
    try {
      const saved = localStorage.getItem(PALETTE_KEY);
      if (saved === 'default' || saved === 'oled' || saved === 'amber' || saved === 'emerald') {
        return saved;
      }
    } catch {
      // ignore
    }
    return 'default';
  });

  const [reducedMotion, setReducedMotionState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(MOTION_KEY) === 'reduced';
    } catch {
      return false;
    }
  });
  const [glassEnabled, setGlassEnabledState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(GLASS_KEY) !== 'off';
    } catch {
      return true;
    }
  });
  const [cvdMode, setCvdModeState] = useState<CvdMode>(() => {
    try {
      return normalizeCvdMode(localStorage.getItem(CVD_KEY));
    } catch {
      return 'off';
    }
  });
  const [highContrast, setHighContrastState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(CONTRAST_KEY) === 'high';
    } catch {
      return false;
    }
  });
  const [largeText, setLargeTextState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(TEXT_SIZE_KEY) === 'large';
    } catch {
      return false;
    }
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
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [alertsUpdatedAt, setAlertsUpdatedAt] = useState<string | null>(null);
  const [liveState, setLiveState] = useState<LiveState>({ live: {}, updatedAt: null });
  const liveByTrain = liveState.live;
  const liveUpdatedAt = liveState.updatedAt;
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

  // Persistent cross-page & reload-safe onboard GPS session (stored in sessionStorage for this tab only)
  const restoredOnboard = useMemo(() => {
    try {
      const raw = sessionStorage.getItem('kadvlak-onboard-v1');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as {
        trainNumber?: string;
        shareEnabled?: boolean;
        sessionId?: string;
        startedAt?: number;
        distanceKm?: number;
      };
      if (parsed && typeof parsed.trainNumber === 'string' && parsed.trainNumber.trim()) {
        return {
          trainNumber: parsed.trainNumber.trim(),
          shareEnabled: parsed.shareEnabled !== false,
          sessionId: typeof parsed.sessionId === 'string' && parsed.sessionId ? parsed.sessionId : null,
          startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : Date.now(),
          distanceKm: typeof parsed.distanceKm === 'number' ? parsed.distanceKm : 0,
        };
      }
    } catch {
      // ignore
    }
    return null;
  }, []);

  const [onboardTrainNumber, setOnboardTrainNumber] = useState<string | null>(
    () => restoredOnboard?.trainNumber ?? null,
  );
  const [onboardShareEnabled, setOnboardShareEnabledState] = useState<boolean>(
    () => restoredOnboard?.shareEnabled ?? true,
  );
  const [onboardShareState, setOnboardShareState] = useState<
    'idle' | 'sharing' | 'rejected' | 'local_only'
  >('idle');
  const [onboardRejectReason, setOnboardRejectReason] = useState<PassengerGpsRejectReason | null>(
    null,
  );
  const [onboardContributors, setOnboardContributors] = useState<number>(1);
  const [onboardCoords, setOnboardCoords] = useState<{ lat: number; lon: number } | null>(null);
  const [onboardSpeedKmh, setOnboardSpeedKmh] = useState<number | null>(null);
  const [onboardAccuracyM, setOnboardAccuracyM] = useState<number | null>(null);
  const [onboardHeadingDeg, setOnboardHeadingDeg] = useState<number | null>(null);
  const [onboardDistanceKm, setOnboardDistanceKm] = useState<number>(
    () => restoredOnboard?.distanceKm ?? 0,
  );
  const [onboardStartedAt, setOnboardStartedAt] = useState<number | null>(
    () => restoredOnboard?.startedAt ?? null,
  );
  const [onboardWatchEpoch, setOnboardWatchEpoch] = useState(0);
  const [onboardError, setOnboardError] = useState<string | null>(null);

  const onboardSessionIdRef = useRef<string>(
    restoredOnboard?.sessionId ??
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`),
  );

  // Keep active onboard session persisted in tab sessionStorage so F5 / pull-to-refresh never drops GPS sharing
  useEffect(() => {
    try {
      if (onboardTrainNumber) {
        sessionStorage.setItem(
          'kadvlak-onboard-v1',
          JSON.stringify({
            trainNumber: onboardTrainNumber,
            shareEnabled: onboardShareEnabled,
            sessionId: onboardSessionIdRef.current,
            startedAt: onboardStartedAt,
            distanceKm: onboardDistanceKm,
          }),
        );
      } else {
        sessionStorage.removeItem('kadvlak-onboard-v1');
      }
    } catch {
      // ignore
    }
  }, [onboardTrainNumber, onboardShareEnabled, onboardStartedAt, onboardDistanceKm]);
  const onboardLastFixRef = useRef<{ lat: number; lon: number; ts: number } | null>(null);
  const onboardLastPostMsRef = useRef<number>(0);
  const onboardLastPostedSpeedRef = useRef<number | null>(null);
  const onboardShareEnabledRef = useRef<boolean>(onboardShareEnabled);
  onboardShareEnabledRef.current = onboardShareEnabled;
  const onboardTrainRef = useRef<string | null>(onboardTrainNumber);
  onboardTrainRef.current = onboardTrainNumber;

  useWakeLock(onboardTrainNumber !== null);

  const sendDeleteOnboardPing = useCallback((trainNum: string | null) => {
    if (!trainNum) return;
    fetch('/api/passenger-gps', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        trainNumber: trainNum,
        sessionId: onboardSessionIdRef.current,
      }),
    }).catch(() => {});
  }, []);

  const clearLocalSoloPassengerGps = useCallback((trainNum: string | null) => {
    if (!trainNum) return;
    setLiveState((prev) => {
      const cur = prev.live[trainNum];
      if (!cur?.passengerGps || cur.passengerGps.contributorCount > 1) return prev;
      const nextEntry: LiveTrainTelemetry = {
        ...cur,
        lat: null,
        lon: null,
        isGpsLive: false,
        passengerGps: null,
        provenance: cur.confirmedStopName || cur.delayMinutes !== null ? 'live_hzpp' : 'live_npt',
      };
      return {
        ...prev,
        live: {
          ...prev.live,
          [trainNum]: nextEntry,
        },
      };
    });
  }, []);

  const startOnboard = useCallback(
    (rawTrainNum: string) => {
      const tn = rawTrainNum.trim();
      if (!tn) return;
      if (onboardTrainRef.current === tn) return;
      if (onboardTrainRef.current) {
        sendDeleteOnboardPing(onboardTrainRef.current);
        clearLocalSoloPassengerGps(onboardTrainRef.current);
      }
      onboardLastFixRef.current = null;
      onboardLastPostMsRef.current = 0;
      onboardLastPostedSpeedRef.current = null;
      setOnboardTrainNumber(tn);
      setOnboardShareState('idle');
      setOnboardRejectReason(null);
      setOnboardContributors(1);
      setOnboardError(null);
      setOnboardSpeedKmh(null);
      setOnboardDistanceKm(0);
      setOnboardStartedAt(Date.now());
    },
    [sendDeleteOnboardPing, clearLocalSoloPassengerGps],
  );

  const stopOnboard = useCallback(() => {
    const prevTrain = onboardTrainRef.current;
    if (prevTrain) {
      sendDeleteOnboardPing(prevTrain);
      clearLocalSoloPassengerGps(prevTrain);
    }
    onboardLastFixRef.current = null;
    onboardLastPostMsRef.current = 0;
    onboardLastPostedSpeedRef.current = null;
    setOnboardTrainNumber(null);
    setOnboardShareState('idle');
    setOnboardRejectReason(null);
    setOnboardError(null);
    setOnboardSpeedKmh(null);
    setOnboardAccuracyM(null);
    setOnboardHeadingDeg(null);
    setOnboardCoords(null);
    setOnboardDistanceKm(0);
    setOnboardStartedAt(null);
  }, [sendDeleteOnboardPing, clearLocalSoloPassengerGps]);

  const setOnboardShareEnabled = useCallback(
    (enabled: boolean) => {
      setOnboardShareEnabledState(enabled);
      onboardShareEnabledRef.current = enabled;
      if (!enabled) {
        setOnboardShareState('local_only');
        setOnboardRejectReason(null);
        sendDeleteOnboardPing(onboardTrainRef.current);
        clearLocalSoloPassengerGps(onboardTrainRef.current);
      } else {
        onboardLastPostMsRef.current = 0;
        onboardLastPostedSpeedRef.current = null;
      }
    },
    [sendDeleteOnboardPing, clearLocalSoloPassengerGps],
  );

  // Active geolocation watch for the persistent onboard session (survives route navigation inside Kadvlak)
  useEffect(() => {
    if (!onboardTrainNumber) return;
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setOnboardError(
        lang === 'hr'
          ? 'Preglednik ne podržava GPS lokaciju.'
          : 'This browser does not support GPS geolocation.',
      );
      setOnboardTrainNumber(null);
      return;
    }

    const activeTrain = onboardTrainNumber;
    const handlePosition = (pos: GeolocationPosition, forcePost = false) => {
      const lat = pos.coords.latitude;
      const lon = pos.coords.longitude;
      const accuracyM =
        typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
          ? Math.round(pos.coords.accuracy)
          : null;
      const headingDeg =
        typeof pos.coords.heading === 'number' &&
        Number.isFinite(pos.coords.heading) &&
        pos.coords.heading >= 0
          ? pos.coords.heading
          : null;
      const now = pos.timestamp || Date.now();
      setOnboardCoords({ lat, lon });
      setUserLocation({ lat, lon });
      setOnboardAccuracyM(accuracyM);
      if (headingDeg !== null) setOnboardHeadingDeg(headingDeg);

      let speedKmh: number | null = null;
      if (
        typeof pos.coords.speed === 'number' &&
        Number.isFinite(pos.coords.speed) &&
        pos.coords.speed >= 0
      ) {
        speedKmh = Math.round(pos.coords.speed * 3.6);
      }

      const isPreciseFix = accuracyM === null || accuracyM <= 250;
      if (isPreciseFix) {
        const prev = onboardLastFixRef.current;
        if (prev) {
          const dtHours = (now - prev.ts) / 3600000;
          const stepKm = haversineKm(prev.lat, prev.lon, lat, lon);
          if (stepKm >= 0.025 && dtHours > 0 && stepKm / dtHours <= 240) {
            setOnboardDistanceKm((d) => Number((d + stepKm).toFixed(2)));
            if (speedKmh === null) {
              speedKmh = Math.round(stepKm / dtHours);
            }
            onboardLastFixRef.current = { lat, lon, ts: now };
          }
        } else {
          onboardLastFixRef.current = { lat, lon, ts: now };
        }
      }

      if (speedKmh !== null && speedKmh <= 220) {
        setOnboardSpeedKmh(speedKmh);
      }

      if (!onboardShareEnabledRef.current) {
        setOnboardShareState('local_only');
        setOnboardRejectReason(null);
        return;
      }
      if (accuracyM !== null && accuracyM > PASSENGER_GPS_MAX_ACCURACY_M) {
        setOnboardShareState('rejected');
        setOnboardRejectReason('coarse_accuracy');
        return;
      }

      const nowWall = Date.now();
      const prevPostedSpeed = onboardLastPostedSpeedRef.current;
      // Fast-track departure from a station (0 -> moving), stopping at a station (moving -> 0),
      // or sharp mid-track deceleration/acceleration (>= 25 km/h delta) so the extrapolated pin
      // never overshoots far ahead of the real GPS position!
      const departedStation =
        prevPostedSpeed !== null && prevPostedSpeed <= 3 && speedKmh !== null && speedKmh >= 10;
      const stoppedAtStation =
        prevPostedSpeed !== null && prevPostedSpeed >= 10 && speedKmh !== null && speedKmh <= 2;
      const sharpSpeedChange =
        prevPostedSpeed !== null &&
        speedKmh !== null &&
        Math.abs(speedKmh - prevPostedSpeed) >= 25;
      const minGapMs =
        departedStation || stoppedAtStation ? 4_000 : sharpSpeedChange ? 8_000 : 28_000;
      if (!forcePost && nowWall - onboardLastPostMsRef.current < minGapMs) return;
      onboardLastPostMsRef.current = nowWall;
      onboardLastPostedSpeedRef.current = speedKmh;

      fetch('/api/passenger-gps', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trainNumber: activeTrain,
          sessionId: onboardSessionIdRef.current,
          lat,
          lon,
          accuracyM,
          speedKmh,
          headingDeg,
        }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (
            data: {
              accepted?: boolean;
              reason?: PassengerGpsRejectReason;
              contributorCount?: number;
              passengerGps?: PassengerGpsTelemetry | null;
            } | null,
          ) => {
            if (!data || onboardTrainRef.current !== activeTrain) return;
            if (data.accepted) {
              setOnboardShareState('sharing');
              setOnboardRejectReason(null);
              setOnboardContributors(Math.max(1, Number(data.contributorCount ?? 1)));
              if (data.passengerGps) {
                const freshGps = data.passengerGps;
                setLiveState((prev) => {
                  const cur = prev.live[activeTrain];
                  const nextEntry: LiveTrainTelemetry = cur
                    ? {
                        ...cur,
                        lat: freshGps.lat,
                        lon: freshGps.lon,
                        provenance: 'live_gps',
                        isGpsLive: true,
                        passengerGps: freshGps,
                      }
                    : {
                        trainNumber: activeTrain,
                        delayMinutes: null,
                        lat: freshGps.lat,
                        lon: freshGps.lon,
                        provenance: 'live_gps',
                        updatedAt: freshGps.updatedAt,
                        isGpsLive: true,
                        passengerGps: freshGps,
                      };
                  return {
                    ...prev,
                    live: {
                      ...prev.live,
                      [activeTrain]: nextEntry,
                    },
                  };
                });
              }
            } else {
              setOnboardShareState('rejected');
              setOnboardRejectReason(data.reason ?? 'off_track');
              clearLocalSoloPassengerGps(activeTrain);
            }
          },
        )
        .catch(() => {});
    };

    const watchId = navigator.geolocation.watchPosition(
      (pos) => handlePosition(pos, false),
      () => {
        setOnboardError(
          lang === 'hr'
            ? 'Nije moguće očitati GPS lokaciju (provjeri dopuštenje).'
            : 'Unable to read GPS location (check browser permission).',
        );
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    );

    let hiddenAtMs: number | null = document.hidden ? Date.now() : null;

    // When returning to the browser tab after locking screen / switching apps, immediately grab a fresh GPS ping
    // AND restart watchPosition if hidden >= 10s (mobile browsers frequently suspend/kill backgrounded watchPosition!).
    // Do NOT delete on pagehide so browser refresh (F5 / pull-to-refresh / PWA update) keeps sharing seamlessly!
    // Explicit Stop ("Završi"), walking >250 m off-track, or the 3-minute TTL clean up the ping cleanly.
    const onVis = () => {
      if (document.hidden) {
        hiddenAtMs = Date.now();
        return;
      }
      const wasHiddenMs = hiddenAtMs !== null ? Date.now() - hiddenAtMs : 0;
      hiddenAtMs = null;
      onboardLastPostMsRef.current = 0;
      navigator.geolocation.getCurrentPosition(
        (pos) => handlePosition(pos, true),
        () => {},
        { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 },
      );
      if (wasHiddenMs >= 10_000) {
        setOnboardWatchEpoch((n) => n + 1);
      }
    };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      navigator.geolocation.clearWatch(watchId);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [onboardTrainNumber, onboardWatchEpoch, lang]);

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

  const setThemeMode = useCallback((next: ThemeMode) => {
    const resolved: Theme = next === 'system' ? getSystemTheme() : next;
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', resolved);
    }
    setThemeModeState(next);
    try {
      localStorage.setItem(THEME_MODE_KEY, next);
      if (next === 'light' || next === 'dark') {
        localStorage.setItem(THEME_KEY, next);
      } else {
        localStorage.removeItem(THEME_KEY);
      }
    } catch {
      // ignore
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeMode(theme === 'dark' ? 'light' : 'dark');
  }, [theme, setThemeMode]);

  const setPalette = useCallback((next: ThemePalette) => {
    if (typeof document !== 'undefined') {
      if (next === 'default') document.documentElement.removeAttribute('data-palette');
      else document.documentElement.setAttribute('data-palette', next);
    }
    setPaletteState(next);
    try {
      localStorage.setItem(PALETTE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  const setReducedMotion = useCallback((reduced: boolean) => {
    if (typeof document !== 'undefined') {
      if (reduced) document.documentElement.setAttribute('data-motion', 'reduced');
      else document.documentElement.removeAttribute('data-motion');
    }
    setReducedMotionState(reduced);
    try {
      localStorage.setItem(MOTION_KEY, reduced ? 'reduced' : 'auto');
    } catch {
      // ignore
    }
  }, []);

  const setGlassEnabled = useCallback((enabled: boolean) => {
    if (typeof document !== 'undefined') {
      if (enabled) document.documentElement.removeAttribute('data-glass');
      else document.documentElement.setAttribute('data-glass', 'off');
    }
    setGlassEnabledState(enabled);
    try {
      localStorage.setItem(GLASS_KEY, enabled ? 'on' : 'off');
    } catch {
      // ignore
    }
  }, []);

  const setCvdMode = useCallback((mode: CvdMode) => {
    if (typeof document !== 'undefined') {
      if (mode !== 'off') document.documentElement.setAttribute('data-cvd', mode);
      else document.documentElement.removeAttribute('data-cvd');
    }
    setCvdModeState(mode);
    try {
      localStorage.setItem(CVD_KEY, mode);
    } catch {
      // ignore
    }
  }, []);

  const setHighContrast = useCallback((enabled: boolean) => {
    if (typeof document !== 'undefined') {
      if (enabled) document.documentElement.setAttribute('data-contrast', 'high');
      else document.documentElement.removeAttribute('data-contrast');
    }
    setHighContrastState(enabled);
    try {
      localStorage.setItem(CONTRAST_KEY, enabled ? 'high' : 'normal');
    } catch {
      // ignore
    }
  }, []);

  const setLargeText = useCallback((enabled: boolean) => {
    if (typeof document !== 'undefined') {
      if (enabled) document.documentElement.setAttribute('data-text-size', 'large');
      else document.documentElement.removeAttribute('data-text-size');
    }
    setLargeTextState(enabled);
    try {
      localStorage.setItem(TEXT_SIZE_KEY, enabled ? 'large' : 'normal');
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (e: MediaQueryListEvent) => setSystemTheme(e.matches ? 'light' : 'dark');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', theme);
    if (palette === 'default') root.removeAttribute('data-palette');
    else root.setAttribute('data-palette', palette);
    if (glassEnabled) root.removeAttribute('data-glass');
    else root.setAttribute('data-glass', 'off');
    if (reducedMotion) root.setAttribute('data-motion', 'reduced');
    else root.removeAttribute('data-motion');
    if (cvdMode !== 'off') root.setAttribute('data-cvd', cvdMode);
    else root.removeAttribute('data-cvd');
    if (highContrast) root.setAttribute('data-contrast', 'high');
    else root.removeAttribute('data-contrast');
    if (largeText) root.setAttribute('data-text-size', 'large');
    else root.removeAttribute('data-text-size');
    root.lang = lang;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute(
        'content',
        highContrast
          ? theme === 'light'
            ? '#FFFFFF'
            : '#000000'
          : THEME_META_COLORS[theme][palette],
      );
    }
  }, [theme, palette, glassEnabled, reducedMotion, cvdMode, highContrast, largeText, lang]);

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

  // Refresh cooldown ticker (auto-clear rate-limit error once cooldown finishes)
  useEffect(() => {
    if (refreshCooldownSec <= 0) {
      setRefreshError(null);
      return;
    }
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

  // The service worker answers from cache first; when it then finds a newer timetable, swap it in
  // immediately instead of leaving the visitor on the old one until their next visit.
  // Schedule and geometry share stop indices, so they are always replaced together in a single
  // debounced reload even when both files emit CACHE_UPDATED back-to-back.
  useEffect(() => {
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    if (!sw) return;
    let active = true;
    let debounceTimer: number | null = null;
    let reloadSeq = 0;

    const reloadPair = async (seq: number) => {
      try {
        const [a, b] = await Promise.all([fetch('/data/schedule.json'), fetch('/data/rail-segments.json')]);
        if (!active || seq !== reloadSeq || !a.ok || !b.ok) return;
        const [nextSchedule, nextSegments] = (await Promise.all([a.json(), b.json()])) as [
          ScheduleBundle,
          RailSegmentsMap,
        ];
        if (!active || seq !== reloadSeq) return;
        startTransition(() => {
          setSchedule(nextSchedule);
          setRailSegments(nextSegments);
        });
      } catch {
        // Offline again: keep what is on screen
      }
    };

    const onMessage = (event: MessageEvent) => {
      const url: unknown = event.data?.payload?.updatedURL;
      if (event.data?.type !== 'CACHE_UPDATED' || typeof url !== 'string') return;
      if (!/\/data\/(schedule|rail-segments)\.json/.test(url)) return;
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      const seq = ++reloadSeq;
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        void reloadPair(seq);
      }, 250);
    };

    sw.addEventListener('message', onMessage);
    return () => {
      active = false;
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      sw.removeEventListener('message', onMessage);
    };
  }, []);

  // Initial load: schedule + rail network + alerts + status (no background polling!)
  useEffect(() => {
    let active = true;
    async function boot() {
      setScheduleLoading(true);
      // Kick off static schedule AND live API endpoints simultaneously (zero 2-stage waterfall!).
      // Rail track geometry (`rail-segments.json`) loads immediately on map-heavy routes,
      // or yields to idle time on search-first routes so typing in station inputs stays instant.
      const schedPromise = fetch('/data/schedule.json');
      const apiPromise = fetch('/api/alerts').catch(() => null);
      const statusPromise = fetch('/api/status').catch(() => null);
      const livePromise = fetch('/api/live').catch(() => null);
      const learnedPromise = fetch('/api/learned').catch(() => null);

      const pathNow = typeof window !== 'undefined' ? window.location.pathname : '/';
      const needsMapSoon =
        pathNow.startsWith('/karta') ||
        pathNow.startsWith('/vlak') ||
        pathNow.startsWith('/planer') ||
        pathNow.startsWith('/putovanje') ||
        pathNow.startsWith('/stanje');

      const loadRailSegments = () => {
        void fetch('/data/rail-segments.json')
          .then(async (res) => {
            if (!active || !res.ok) return;
            const segJson = (await res.json()) as RailSegmentsMap;
            if (active && segJson) {
              startTransition(() => setRailSegments(segJson));
            }
          })
          .catch(() => {});
      };

      if (needsMapSoon) {
        loadRailSegments();
      } else if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(loadRailSegments, { timeout: 650 });
      } else {
        globalThis.setTimeout(loadRailSegments, 250);
      }

      // Delays are the most time-critical data: show them the moment they arrive,
      // never behind the slowest of the other requests.
      void livePromise
        .then(async (res) => {
          if (!res?.ok || !(res.headers.get('content-type') || '').includes('json')) return;
          const ld = (await res.json()) as Partial<LiveState> & { realtimeEnabled?: boolean };
          if (!active) return;
          startTransition(() => {
            setLiveState((prev) => mergeLiveState(prev, ld));
            if (ld.realtimeEnabled) setRealtimeEnabled(true);
          });
        })
        .catch(() => {});
      void learnedPromise
        .then(async (res) => {
          if (!res?.ok || !(res.headers.get('content-type') || '').includes('json')) return;
          const lp = (await res.json()) as LearnedProfilesBundle;
          if (active && lp?.segments && lp.trains) startTransition(() => setLearnedProfiles(lp));
        })
        .catch(() => {});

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

      // Resolve already-in-flight API calls in parallel (never waiting behind rail geometry)
      try {
        const [apiRes, statusRes] = await Promise.all([apiPromise, statusPromise]);

        let apiAlertsAuthoritative = false;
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
            if (Array.isArray(apiData.alerts)) {
              liveAlerts = apiData.alerts;
              liveUpdatedAt = apiData.updatedAt ?? null;
              alertsRevalidating = Boolean(apiData.revalidating);
              if (liveUpdatedAt !== null || liveAlerts.length > 0) {
                apiAlertsAuthoritative = true;
              }
            }
          }
        }

        let snapAlerts: ServiceAlert[] = [];
        let snapUpdatedAt: string | null = null;
        if (!apiAlertsAuthoritative) {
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

        const todayStr = getZagrebNow().dateStr;
        const filterActiveAlerts = (list: ServiceAlert[]) =>
          list.filter((a) => !isAlertExpiredOnDate(a, todayStr));

        let nextAlerts: ServiceAlert[] | null = null;
        let nextAlertsUpdatedAt: string | null = null;
        if (apiAlertsAuthoritative) {
          nextAlerts = filterActiveAlerts(liveAlerts);
          nextAlertsUpdatedAt = liveUpdatedAt ?? new Date().toISOString();
        } else if (snapAlerts.length > 0) {
          nextAlerts = filterActiveAlerts(snapAlerts);
          nextAlertsUpdatedAt = snapUpdatedAt;
        } else {
          // Nothing could be loaded: leave the timestamp empty rather than claiming a fresh check
          nextAlerts = [];
        }

        let nextRealtimeEnabled: boolean | null = null;
        if (active && statusRes && statusRes.ok) {
          const ct = statusRes.headers.get('content-type') || '';
          if (ct.includes('json')) {
            const st = (await statusRes.json()) as { realtimeEnabled?: boolean };
            nextRealtimeEnabled = Boolean(st.realtimeEnabled);
          }
        }

        // Batch all secondary telemetry & geometry hydration into a single interruptible transition
        // so React runs one merged pass instead of cascading synchronous re-renders during boot!
        if (active) {
          startTransition(() => {
            if (nextAlerts) {
              setAlerts(nextAlerts);
              setAlertsUpdatedAt(nextAlertsUpdatedAt);
            }
            if (nextRealtimeEnabled !== null) {
              setRealtimeEnabled((prev) => prev || nextRealtimeEnabled);
            }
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
                if (active && Array.isArray(freshData.alerts)) {
                  const curDateStr = getZagrebNow().dateStr;
                  startTransition(() => {
                    setAlerts(freshData.alerts!.filter((a) => !isAlertExpiredOnDate(a, curDateStr)));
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
      } finally {
        if (active) setAlertsLoading(false);
      }
    }
    boot();
    return () => {
      active = false;
    };
  }, []);

  // Poll edge-cached /api/live every 60s ONLY while tab is visible and online
  // (passenger GPS trains extrapolate smoothly client-side every 1s between 60s refreshes!)
  useEffect(() => {
    let active = true;
    let lastLiveFetchMs = Date.now();
    let lastAlertsFetchMs = Date.now();
    let revalidateTimerId: number | null = null;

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
        setLiveState((prev) => mergeLiveState(prev, ld));
        if (ld.realtimeEnabled) setRealtimeEnabled(true);
      } catch {
        // Keep previous telemetry cleanly on transient network error
      }
    };

    const fetchAlertsFresh = async (allowRevalidateRetry = true) => {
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
        if (Array.isArray(ad.alerts) && (ad.updatedAt !== null || ad.alerts.length > 0)) {
          const curDateStr = getZagrebNow().dateStr;
          setAlerts(ad.alerts.filter((a) => !isAlertExpiredOnDate(a, curDateStr)));
        }
        if (ad.updatedAt) setAlertsUpdatedAt(ad.updatedAt);
        if (ad.revalidating && allowRevalidateRetry) {
          if (revalidateTimerId !== null) window.clearTimeout(revalidateTimerId);
          revalidateTimerId = window.setTimeout(() => {
            revalidateTimerId = null;
            if (active) void fetchAlertsFresh(false);
          }, 4500);
        }
      } catch {
        // Keep previous alerts cleanly
      }
    };

    const id = window.setInterval(() => {
      void fetchLive();
      if (Date.now() - lastAlertsFetchMs > 3 * 60_000) {
        void fetchAlertsFresh(true);
      }
    }, 60_000);

    const onVis = () => {
      if (document.hidden) return;
      setClock(getZagrebNow());
      if (Date.now() - lastLiveFetchMs > 45_000) {
        void fetchLive();
      }
      if (Date.now() - lastAlertsFetchMs > 3 * 60_000) {
        void fetchAlertsFresh(true);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      window.clearInterval(id);
      if (revalidateTimerId !== null) window.clearTimeout(revalidateTimerId);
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
          setLiveState((prev) => mergeLiveState(prev, ld));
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
        if (data.alerts) {
          const curDateStr = getZagrebNow().dateStr;
          setAlerts(data.alerts.filter((a) => !isAlertExpiredOnDate(a, curDateStr)));
        }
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
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 },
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

  const removeRecentSearch = useCallback((url: string, dateStr?: string) => {
    setRecentSearches((prev) => {
      const next = prev.filter(
        (x) => !(x.url === url && (x.dateStr ?? '') === (dateStr ?? '')),
      );
      try {
        if (next.length === 0) localStorage.removeItem(RECENT_KEY);
        else localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const clearRecentSearches = useCallback(() => {
    setRecentSearches([]);
    try {
      localStorage.removeItem(RECENT_KEY);
    } catch {
      // ignore
    }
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

  const currentAlerts = useMemo(
    () => alerts.filter((a) => !isAlertUpcomingOnDate(a, clock.dateStr)),
    [alerts, clock.dateStr],
  );

  const value: AppContextValue = {
    lang,
    setLang,
    t: COPY[lang],
    theme,
    themeMode,
    setThemeMode,
    toggleTheme,
    palette,
    setPalette,
    reducedMotion,
    setReducedMotion,
    glassEnabled,
    setGlassEnabled,
    cvdMode,
    setCvdMode,
    highContrast,
    setHighContrast,
    largeText,
    setLargeText,
    schedule,
    railNetwork,
    railSegments,
    scheduleLoading,
    scheduleError,
    alerts,
    currentAlerts,
    alertsLoading,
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
    removeRecentSearch,
    clearRecentSearches,
    favorites,
    toggleFavorite,
    removeFavorite,
    isFavorite,
    onboard: {
      trainNumber: onboardTrainNumber,
      shareEnabled: onboardShareEnabled,
      shareState: onboardShareState,
      rejectReason: onboardRejectReason,
      contributors: onboardContributors,
      coords: onboardCoords,
      speedKmh: onboardSpeedKmh,
      accuracyM: onboardAccuracyM,
      headingDeg: onboardHeadingDeg,
      distanceKm: onboardDistanceKm,
      startedAt: onboardStartedAt,
      error: onboardError,
    },
    startOnboard,
    stopOnboard,
    setOnboardShareEnabled,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
