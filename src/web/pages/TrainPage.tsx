import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  AlarmClock,
  AlertTriangle,
  ArrowLeft,
  Bell,
  BellRing,
  Bike,
  Bus,
  Check,
  ChevronDown,
  Clock,
  Copy,
  ExternalLink,
  Gauge,
  Mail,
  Navigation,
  Plug,
  Save,
  Share2,
  ShieldAlert,
  Star,
  Ticket,
  TrainFront,
  Wifi,
} from 'lucide-react';
import {
  extractAlertTrainInsights,
  getAlertSummaryForTrain,
  isAlertReplacementBusForTrain,
} from '../../lib/alerts/alertMatcher';
import { formatNoticeDisplayText } from '../../lib/alerts/dailyItems';
import { getLiveMutationForTrain } from '../../lib/alerts/routeMutations';
import { buildJourneyUrl } from '../../lib/transit/journeyTracking';
import { formatHumanDate, formatShortHumanDate } from '../../lib/i18n';
import { decodeHzppComposition } from '../../lib/realtime/composition';
import {
  addDaysToDateStr,
  formatDuration,
  formatMinutesHHMM,
  getZagrebExactMinutes,
} from '../../lib/transit/calendar';
import {
  detectIncomingTurnaround,
  detectTrainStationHolds,
  resolveActiveHoldPin,
} from '../../lib/transit/crossings';
import {
  detectLikelyOnboardTrains,
  PASSENGER_GPS_MAX_ACCURACY_M,
  type PassengerGpsRejectReason,
} from '../../lib/transit/crowdGps';
import { splitRailAndBusForSlice } from '../../lib/transit/geometry';
import { buildShrinkingApproachLine } from '../../lib/transit/journeyTracking';
import {
  computeTrainSnapshot,
  findTripForTrainOnDate,
  getAllActiveTrains,
  type ActiveMapTrain,
} from '../../lib/transit/position';
import {
  classifyPunctuality,
  getPunctualityHex,
} from '../../lib/transit/punctuality';
import { haversineKm } from '../../lib/transit/raptor';
import {
  addTripLogEntry,
  buildCompensationInfo,
} from '../../lib/transit/tripLog';
import type {
  BusBoardingPoint,
  LiveTrainTelemetry,
  TrainDelayHistory,
} from '../../lib/transit/types';
import {
  AlightAlarmModal,
  type AlightAlarmConfig,
} from '../components/AlightAlarmModal';
import { RailMap, type MapRouteStop } from '../components/LazyRailMap';
import { PageSkeleton } from '../components/PageSkeleton';
import {
  ActiveStationHoldBanner,
  StationHoldBadge,
} from '../components/StationHoldBadge';
import { TrainConsistVisual } from '../components/TrainConsistVisual';
import { useApp } from '../context/AppContext';
import { notify } from '../utils/notify';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useSmartBack } from '../hooks/useSmartBack';
import { useWakeLock } from '../hooks/useWakeLock';

export function TrainPage() {
  const { trainId = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    lang,
    t,
    theme,
    cvdMode,
    schedule,
    railNetwork,
    railSegments,
    scheduleLoading,
    alerts,
    liveByTrain,
    learnedProfiles,
    clock,
    isFavorite,
    toggleFavorite,
  } = useApp();

  const explicitDateParam = searchParams.get('date');
  const scopeFromId = searchParams.get('from');
  const scopeToId = searchParams.get('to');
  const prevDateStr = addDaysToDateStr(clock.dateStr, -1);

  // Resolve whether this train is an active overnight run from yesterday still running past 00:00
  const overnightPrevMatch = useMemo(() => {
    if (!schedule || !trainId || clock.minutesOfDay >= 780) return null;
    if (explicitDateParam && explicitDateParam !== prevDateStr) return null;
    const prevM = findTripForTrainOnDate(schedule, trainId, prevDateStr);
    if (
      prevM &&
      prevM.activeToday &&
      prevM.trip.a[prevM.trip.a.length - 1] >= 1440 &&
      clock.minutesOfDay + 1440 <= prevM.trip.a[prevM.trip.a.length - 1] + 180
    ) {
      return prevM;
    }
    return null;
  }, [schedule, trainId, clock.minutesOfDay, explicitDateParam, prevDateStr]);

  const isOvernightContinuation = Boolean(overnightPrevMatch);
  const dateStr = explicitDateParam || (isOvernightContinuation ? prevDateStr : clock.dateStr);
  const isToday = dateStr === clock.dateStr || (isOvernightContinuation && dateStr === prevDateStr);

  const [tab, setTab] = useState<'stops' | 'history'>('stops');
  const [historyWindow, setHistoryWindow] = useState<'7d' | '30d'>('30d');
  const [alertsExpanded, setAlertsExpanded] = useState(false);
  const [consistExpanded, setConsistExpanded] = useState(false);
  const [trainLiveFallback, setTrainLiveFallback] = useState<LiveTrainTelemetry | null>(null);
  const [history, setHistory] = useState<TrainDelayHistory | null>(null);
  const [copied, setCopied] = useState(false);
  const [statusCopied, setStatusCopied] = useState(false);
  const [compCopied, setCompCopied] = useState(false);
  const [showBeforeStops, setShowBeforeStops] = useState(false);
  const [showAfterStops, setShowAfterStops] = useState(false);
  const [watching, setWatching] = useState(false);
  const [watchNotice, setWatchNotice] = useState<string | null>(null);
  const watchBaselineRef = useRef<{
    delayMin: number | null;
    confirmedStop: string | null;
  } | null>(null);

  // Onboard GPS tracking ("U vlaku sam"): local speedometer/log + optional anonymous rail-snapped sharing
  const onboardParam = searchParams.get('onboard') === '1';
  const [onboardActive, setOnboardActive] = useState<boolean>(() => onboardParam);
  const [shareOnboardGps, setShareOnboardGps] = useState<boolean>(true);
  const [onboardShareState, setOnboardShareState] = useState<
    'idle' | 'sharing' | 'rejected' | 'local_only'
  >('idle');
  const [onboardRejectReason, setOnboardRejectReason] = useState<PassengerGpsRejectReason | null>(
    null,
  );
  const [onboardContributors, setOnboardContributors] = useState<number>(1);
  const [onboardAccuracyM, setOnboardAccuracyM] = useState<number | null>(null);
  const [onboardHeadingDeg, setOnboardHeadingDeg] = useState<number | null>(null);
  const [onboardError, setOnboardError] = useState<string | null>(null);
  const [onboardSpeedKmh, setOnboardSpeedKmh] = useState<number | null>(null);
  const [onboardCoords, setOnboardCoords] = useState<{ lat: number; lon: number } | null>(null);
  const [onboardDistanceKm, setOnboardDistanceKm] = useState(0);
  const [onboardStartedAt, setOnboardStartedAt] = useState<number | null>(null);
  const [rideSavedToast, setRideSavedToast] = useState(false);
  const [alightAlarm, setAlightAlarm] = useState<AlightAlarmConfig | null>(null);
  const [alightAlarmOpen, setAlightAlarmOpen] = useState(false);
  const [alightAlarmTriggered, setAlightAlarmTriggered] = useState(false);
  const onboardLastFixRef = useRef<{ lat: number; lon: number; ts: number } | null>(null);
  const onboardSessionIdRef = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  );
  const lastGpsPostMsRef = useRef<number>(0);
  const shareOnboardGpsRef = useRef<boolean>(shareOnboardGps);
  shareOnboardGpsRef.current = shareOnboardGps;
  const { canGoBack, goBack } = useSmartBack('/');

  // Keep screen awake while local onboard GPS tracking or an alighting alert is active
  const wakeLockActive = useWakeLock(onboardActive || alightAlarm !== null);

  const liveTelemetry: LiveTrainTelemetry | null = isToday
    ? (trainId ? liveByTrain[trainId] : undefined) ?? trainLiveFallback
    : null;

  const match = useMemo(() => {
    if (!schedule || !trainId) return null;
    return findTripForTrainOnDate(schedule, trainId, dateStr);
  }, [schedule, trainId, dateStr]);

  const pageTitle = useMemo(() => {
    if (!schedule || !match) return trainId ? `${lang === 'hr' ? 'Vlak' : 'Train'} ${trainId}` : null;
    const tr = schedule.trips[match.tripIndex];
    if (!tr) return trainId;
    const orig = schedule.stops[tr.s[0]]?.name ?? '';
    const dest = schedule.stops[tr.s[tr.s.length - 1]]?.name ?? '';
    return `${tr.n} · ${orig} → ${dest}`;
  }, [schedule, match, trainId, lang]);
  useDocumentTitle(pageTitle);

  // Only run the 1-second kinematic motion ticker while this train is actually active today
  // (pauses automatically in background tabs and stays 0% CPU for upcoming/finished trains!)
  const nowMinutesForMatch = isOvernightContinuation ? clock.minutesOfDay + 1440 : clock.minutesOfDay;
  const needsLiveTicker = Boolean(
    isToday &&
      match?.activeToday &&
      (alightAlarm !== null ||
        (nowMinutesForMatch >= match.trip.d[0] - 2 &&
          nowMinutesForMatch <= match.trip.a[match.trip.a.length - 1] + 180)),
  );
  const [liveExactMin, setLiveExactMin] = useState<number>(() => getZagrebExactMinutes());
  useEffect(() => {
    if (!needsLiveTicker) return;
    setLiveExactMin(getZagrebExactMinutes());
    const tick = () => {
      if (!document.hidden) setLiveExactMin(getZagrebExactMinutes());
    };
    const id = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [needsLiveTicker, liveTelemetry?.updatedAt, clock.minutesOfDay]);

  useEffect(() => {
    if (!trainId) return;
    let active = true;
    // Clear previous train's fallback telemetry, 30-day history/consist, and UI tabs immediately on navigation
    setTrainLiveFallback(null);
    setHistory(null);
    setTab('stops');
    setAlertsExpanded(false);
    setConsistExpanded(false);

    // Only fetch single-train live fallback when shared /api/live cache doesn't already have it
    if (isToday && !liveByTrain[trainId]) {
      fetch(`/api/train/${encodeURIComponent(trainId)}/live`)
        .then((r) => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null))
        .then((data: { telemetry?: LiveTrainTelemetry | null } | null) => {
          if (active) setTrainLiveFallback(data?.telemetry ?? null);
        })
        .catch(() => {});
    }

    fetch(`/api/stats/train/${encodeURIComponent(trainId)}`)
      .then((r) => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null))
      .then((data: TrainDelayHistory | null) => {
        if (active && data) setHistory(data);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [trainId, isToday]);

  const effectiveNowMin = isOvernightContinuation
    ? (needsLiveTicker ? liveExactMin : clock.minutesOfDay) + 1440
    : dateStr > clock.dateStr
      ? -1
      : dateStr < clock.dateStr
        ? 9999
        : needsLiveTicker
          ? liveExactMin
          : clock.minutesOfDay;

  const snapshot = useMemo(() => {
    if (!schedule || !match) return null;
    return computeTrainSnapshot(
      schedule,
      match.tripIndex,
      dateStr,
      effectiveNowMin,
      match.activeToday,
      alerts,
      liveTelemetry,
      railSegments,
      { includeTrackCoords: false, learned: isToday ? learnedProfiles : null },
    );
  }, [
    schedule,
    match,
    dateStr,
    effectiveNowMin,
    alerts,
    liveTelemetry,
    railSegments,
    isToday,
    learnedProfiles,
  ]);

  const stationHolds = useMemo(() => {
    if (!schedule || !match || !snapshot) return null;
    return detectTrainStationHolds(
      schedule,
      match.tripIndex,
      dateStr,
      effectiveNowMin,
      isToday,
      snapshot,
      liveByTrain,
    );
  }, [schedule, match, snapshot, dateStr, effectiveNowMin, isToday, liveByTrain]);

  const incomingTurnaround = useMemo(() => {
    if (!schedule || !match || !snapshot) return null;
    return detectIncomingTurnaround(
      schedule,
      match.tripIndex,
      dateStr,
      effectiveNowMin,
      isToday,
      snapshot,
      liveByTrain,
    );
  }, [schedule, match, snapshot, dateStr, effectiveNowMin, isToday, liveByTrain]);

  const incomingTurnaroundSnap = useMemo(() => {
    if (!schedule || !isToday || !incomingTurnaround || !incomingTurnaround.isApproaching) {
      return null;
    }
    return computeTrainSnapshot(
      schedule,
      incomingTurnaround.tripIndex,
      dateStr,
      effectiveNowMin,
      true,
      alerts,
      liveByTrain[incomingTurnaround.trainNumber] ?? null,
      railSegments,
      { includeTrackCoords: false, learned: learnedProfiles },
    );
  }, [
    schedule,
    isToday,
    incomingTurnaround,
    dateStr,
    effectiveNowMin,
    alerts,
    liveByTrain,
    railSegments,
    learnedProfiles,
  ]);

  const incomingApproachLines = useMemo<[number, number][][]>(() => {
    if (!schedule || !incomingTurnaround || !incomingTurnaroundSnap) return [];
    const incTrip = schedule.trips[incomingTurnaround.tripIndex];
    if (!incTrip || incTrip.s.length < 2) return [];
    const line = buildShrinkingApproachLine(
      schedule,
      railSegments,
      incTrip.s,
      incTrip.s.length - 1,
      incomingTurnaroundSnap.lat,
      incomingTurnaroundSnap.lon,
    );
    return line.length >= 2 ? [line] : [];
  }, [schedule, railSegments, incomingTurnaround, incomingTurnaroundSnap]);

  const activeHoldPin = useMemo(() => {
    if (!snapshot || !stationHolds) return null;
    return resolveActiveHoldPin(
      snapshot,
      stationHolds,
      effectiveNowMin,
      isToday,
      incomingTurnaround,
    );
  }, [snapshot, stationHolds, effectiveNowMin, isToday, incomingTurnaround]);

  // Resolve optional scoped segment (?from=...&to=...) independently of 1-second live ticks
  const scopeRange = useMemo(() => {
    if (!schedule || !match || !scopeFromId || !scopeToId) return null;
    const tripStops = schedule.trips[match.tripIndex]?.s;
    if (!tripStops) return null;
    const startPos = tripStops.findIndex((sIdx) => schedule.stops[sIdx]?.id === scopeFromId);
    const endPos = tripStops.findIndex((sIdx) => schedule.stops[sIdx]?.id === scopeToId);
    if (startPos < 0 || endPos <= startPos) return null;
    if (startPos === 0 && endPos === tripStops.length - 1) return null;
    return {
      startPos,
      endPos,
      fromName: schedule.stops[tripStops[startPos]]?.name ?? '',
      toName: schedule.stops[tripStops[endPos]]?.name ?? '',
    };
  }, [schedule, match, scopeFromId, scopeToId]);

  const snapshotAlerts = snapshot?.alerts;

  // Reset local train watch and onboard GPS mode if user navigates to another train or date
  useEffect(() => {
    setWatching(false);
    setWatchNotice(null);
    watchBaselineRef.current = null;
    setOnboardActive(onboardParam);
    setOnboardError(null);
    setOnboardShareState('idle');
    setOnboardRejectReason(null);
    setOnboardAccuracyM(null);
    setOnboardHeadingDeg(null);
    setOnboardSpeedKmh(null);
    setOnboardCoords(null);
    setOnboardDistanceKm(0);
    setOnboardStartedAt(null);
    setRideSavedToast(false);
    setAlightAlarm(null);
    setAlightAlarmOpen(false);
    setAlightAlarmTriggered(false);
    setShowBeforeStops(false);
    setShowAfterStops(false);
    onboardLastFixRef.current = null;
    lastGpsPostMsRef.current = 0;
  }, [trainId, dateStr, onboardParam]);

  const clearSharedPassengerGps = (targetTrainId: string) => {
    if (!targetTrainId) return;
    fetch('/api/passenger-gps', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        trainNumber: targetTrainId,
        sessionId: onboardSessionIdRef.current,
      }),
    }).catch(() => {});
  };

  // Browser geolocation watch while "U vlaku sam" is enabled + optional anonymous rail-snapped sharing
  useEffect(() => {
    if (!onboardActive) return;
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setOnboardError(
        lang === 'hr'
          ? 'Preglednik ne podržava GPS lokaciju.'
          : 'This browser does not support GPS geolocation.',
      );
      setOnboardActive(false);
      return;
    }

    setOnboardError(null);
    setOnboardStartedAt((cur) => cur ?? Date.now());
    const activeTrainNumber = trainId.trim();
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        const accuracyM =
          typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
            ? Math.round(pos.coords.accuracy)
            : null;
        const headingDeg =
          typeof pos.coords.heading === 'number' && Number.isFinite(pos.coords.heading) && pos.coords.heading >= 0
            ? pos.coords.heading
            : null;
        const now = pos.timestamp || Date.now();
        setOnboardCoords({ lat, lon });
        setOnboardAccuracyM(accuracyM);
        if (headingDeg !== null) setOnboardHeadingDeg(headingDeg);

        let speedKmh: number | null = null;
        if (typeof pos.coords.speed === 'number' && Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0) {
          speedKmh = Math.round(pos.coords.speed * 3.6);
        }

        // Skip distance/derived-speed accumulation on coarse laptop Wi-Fi/IP fixes (> 250 m accuracy)
        // so cell-tower hops do not produce bogus speed spikes.
        const isPreciseFix = accuracyM === null || accuracyM <= 250;
        if (isPreciseFix) {
          const prev = onboardLastFixRef.current;
          if (prev) {
            const dtHours = (now - prev.ts) / 3600000;
            const stepKm = haversineKm(prev.lat, prev.lon, lat, lon);
            // Ignore GPS jitter (< 25 m) and implausible teleport jumps (> 240 km/h)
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

        // Optional anonymous rail-snapped sharing (only when enabled, today, and GPS accuracy <= 120 m)
        if (!shareOnboardGpsRef.current) {
          setOnboardShareState('local_only');
          setOnboardRejectReason(null);
          return;
        }
        if (!isToday || !activeTrainNumber) {
          setOnboardShareState('local_only');
          return;
        }
        if (accuracyM !== null && accuracyM > PASSENGER_GPS_MAX_ACCURACY_M) {
          setOnboardShareState('rejected');
          setOnboardRejectReason('coarse_accuracy');
          return;
        }
        const nowWall = Date.now();
        if (nowWall - lastGpsPostMsRef.current < 14_000) return;
        lastGpsPostMsRef.current = nowWall;

        fetch('/api/passenger-gps', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            trainNumber: activeTrainNumber,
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
              } | null,
            ) => {
              if (!data) return;
              if (data.accepted) {
                setOnboardShareState('sharing');
                setOnboardRejectReason(null);
                setOnboardContributors(Math.max(1, Number(data.contributorCount ?? 1)));
              } else {
                setOnboardShareState('rejected');
                setOnboardRejectReason(data.reason ?? 'off_track');
              }
            },
          )
          .catch(() => {});
      },
      () => {
        setOnboardError(
          lang === 'hr'
            ? 'Nije moguće očitati GPS lokaciju (provjeri dopuštenje).'
            : 'Unable to read GPS location (check browser permission).',
        );
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    );

    return () => {
      navigator.geolocation.clearWatch(watchId);
      clearSharedPassengerGps(activeTrainNumber);
    };
  }, [onboardActive, isToday, trainId, lang]);

  // If user is on the wrong train while onboard mode is active, detect the actual train on their track
  const suggestedOtherTrain = useMemo(() => {
    if (
      !onboardActive ||
      !onboardCoords ||
      !schedule ||
      !isToday ||
      onboardShareState !== 'rejected' ||
      (onboardRejectReason !== 'off_track' &&
        onboardRejectReason !== 'wrong_direction' &&
        onboardRejectReason !== 'out_of_corridor_window' &&
        onboardRejectReason !== 'train_not_running')
    ) {
      return null;
    }
    const activeAll = getAllActiveTrains(
      schedule,
      clock.dateStr,
      clock.minutesOfDay,
      alerts,
      liveByTrain,
      railSegments,
      learnedProfiles,
    );
    const cands = detectLikelyOnboardTrains(
      schedule,
      railSegments,
      activeAll,
      onboardCoords.lat,
      onboardCoords.lon,
      {
        accuracyM: onboardAccuracyM,
        headingDeg: onboardHeadingDeg,
        speedKmh: onboardSpeedKmh,
        maxResults: 2,
      },
    );
    return cands.find((c) => c.train.trainNumber !== trainId) ?? null;
  }, [
    onboardActive,
    onboardCoords,
    onboardShareState,
    onboardRejectReason,
    onboardAccuracyM,
    onboardHeadingDeg,
    onboardSpeedKmh,
    schedule,
    isToday,
    clock.dateStr,
    clock.minutesOfDay,
    alerts,
    liveByTrain,
    railSegments,
    learnedProfiles,
    trainId,
  ]);

  // Monitor live delay/station changes locally while watch toggle is active (0 extra network calls!)
  useEffect(() => {
    if (!watching || !snapshot) return;
    const prev = watchBaselineRef.current;
    const curDelay = snapshot.delayMinutes;
    const curStop = snapshot.confirmedLastStopName;
    if (!prev) {
      watchBaselineRef.current = { delayMin: curDelay, confirmedStop: curStop };
      return;
    }

    const delayJumped =
      curDelay !== null &&
      (prev.delayMin === null || Math.abs(curDelay - prev.delayMin) >= 3);
    const stopAdvanced = Boolean(curStop && curStop !== prev.confirmedStop);

    if (!delayJumped && !stopAdvanced) return;

    watchBaselineRef.current = { delayMin: curDelay, confirmedStop: curStop };
    const delayTxt =
      curDelay === null
        ? ''
        : curDelay === 0
          ? lang === 'hr'
            ? 'na vrijeme'
            : 'on time'
          : curDelay > 0
            ? `+${curDelay} min`
            : `${curDelay} min`;
    const msg = stopAdvanced
      ? lang === 'hr'
        ? `Potvrđen kolodvor ${curStop}${delayTxt ? ` (${delayTxt})` : ''}`
        : `Confirmed at ${curStop}${delayTxt ? ` (${delayTxt})` : ''}`
      : lang === 'hr'
        ? `Promjena kašnjenja: ${delayTxt}`
        : `Delay updated: ${delayTxt}`;

    setWatchNotice(msg);

    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      void notify(`Kadvlak · ${snapshot.category} ${snapshot.trainNumber}`, {
        body: msg,
        tag: `kadvlak-watch-${snapshot.trainNumber}`,
      });
    }
  }, [watching, snapshot?.delayMinutes, snapshot?.confirmedLastStopName, snapshot?.category, snapshot?.trainNumber, lang]);

  const toggleWatch = async () => {
    if (watching) {
      setWatching(false);
      setWatchNotice(null);
      watchBaselineRef.current = null;
      return;
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try {
        await Notification.requestPermission();
      } catch {
        // Continue with in-page watch strip even if Notification API is blocked
      }
    }
    watchBaselineRef.current = snapshot
      ? { delayMin: snapshot.delayMinutes, confirmedStop: snapshot.confirmedLastStopName }
      : null;
    setWatchNotice(null);
    setWatching(true);
  };

  const defaultAlightTargetStop = snapshot
    ? scopeRange
      ? snapshot.timeline[scopeRange.endPos] ?? snapshot.timeline[snapshot.timeline.length - 1]
      : snapshot.timeline[snapshot.timeline.length - 1]
    : null;
  const activeAlarmTargetStop = snapshot
    ? (alightAlarm
        ? snapshot.timeline.find((s) => s.stopId === alightAlarm.stopId)
        : null) ?? defaultAlightTargetStop
    : null;
  const onboardDistToAlightKm =
    onboardCoords && activeAlarmTargetStop
      ? Number(
          haversineKm(
            onboardCoords.lat,
            onboardCoords.lon,
            activeAlarmTargetStop.lat,
            activeAlarmTargetStop.lon,
          ).toFixed(1),
        )
      : null;
  const remainingMinToAlight =
    activeAlarmTargetStop && isToday
      ? Math.max(0, Math.round(activeAlarmTargetStop.estimatedArrMin - effectiveNowMin))
      : null;

  const playTransitChime = () => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        const now = ctx.currentTime;
        const notes = [659.25, 880]; // E5 -> A5 gentle transit chime
        notes.forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, now + idx * 0.22);
          gain.gain.setValueAtTime(0.001, now + idx * 0.22);
          gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.22 + 0.04);
          gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.22 + 0.35);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + idx * 0.22);
          osc.stop(now + idx * 0.22 + 0.38);
        });
        window.setTimeout(() => void ctx.close().catch(() => {}), 1000);
      }
    } catch {
      // ignore audio autoplay restriction
    }
  };

  // Trigger a one-shot gentle local arrival alarm when within the user's configured min or km threshold
  useEffect(() => {
    if (!alightAlarm || alightAlarmTriggered || !activeAlarmTargetStop || !isToday) return;
    const hitMinutes =
      alightAlarm.mode === 'minutes' &&
      remainingMinToAlight !== null &&
      remainingMinToAlight <= alightAlarm.value;
    const hitKm =
      alightAlarm.mode === 'km' &&
      onboardActive &&
      onboardDistToAlightKm !== null &&
      onboardDistToAlightKm <= alightAlarm.value;
    if (!hitMinutes && !hitKm) return;

    setAlightAlarmTriggered(true);
    playTransitChime();
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const detail =
          alightAlarm.mode === 'minutes'
            ? lang === 'hr'
              ? `Oko ${remainingMinToAlight} min do silaska. Pripremi se za izlazak.`
              : `About ${remainingMinToAlight} min to your stop. Prepare to alight.`
            : lang === 'hr'
              ? `Manje od ${alightAlarm.value} km do silaska (${onboardDistToAlightKm} km). Pripremi se za izlazak.`
              : `Under ${alightAlarm.value} km to your stop (${onboardDistToAlightKm} km). Prepare to alight.`;
        void notify(
          lang === 'hr'
            ? `Približavaš se: ${activeAlarmTargetStop.stopName}`
            : `Approaching: ${activeAlarmTargetStop.stopName}`,
          { body: detail },
        );
      } catch {
        // ignore notification errors
      }
    }
  }, [
    alightAlarm,
    alightAlarmTriggered,
    activeAlarmTargetStop,
    isToday,
    remainingMinToAlight,
    onboardActive,
    onboardDistToAlightKm,
    lang,
  ]);

  // Memoize rail/bus/context polylines so 1-second motion ticks never re-compute or re-upload lines!
  const routeOverlay = useMemo(() => {
    const highlightLines: [number, number][][] = [];
    const contextLines: [number, number][][] = [];
    const busLines: [number, number][][] = [];
    const busStopIds = new Set<string>();
    const busBoardingPoints: BusBoardingPoint[] = [];

    if (!schedule || !match || !snapshotAlerts) {
      return { highlightLines, contextLines, busLines, busStopIds, busBoardingPoints };
    }

    const tripStops = schedule.trips[match.tripIndex]?.s;
    const tripNum = schedule.trips[match.tripIndex]?.n;
    if (!tripStops) {
      return { highlightLines, contextLines, busLines, busStopIds, busBoardingPoints };
    }

    if (scopeRange) {
      const focusSplit = splitRailAndBusForSlice(
        schedule,
        railSegments,
        tripStops.slice(scopeRange.startPos, scopeRange.endPos + 1),
        snapshotAlerts,
        false,
        tripNum,
      );
      highlightLines.push(...focusSplit.highlightLines);
      busLines.push(...focusSplit.busLines);
      contextLines.push(...focusSplit.contextLines);
      for (const sid of focusSplit.busStopIds) busStopIds.add(sid);
      busBoardingPoints.push(...focusSplit.busBoardingPoints);

      if (scopeRange.startPos > 0) {
        const beforeSplit = splitRailAndBusForSlice(
          schedule,
          railSegments,
          tripStops.slice(0, scopeRange.startPos + 1),
          snapshotAlerts,
          true,
          tripNum,
        );
        contextLines.push(...beforeSplit.contextLines);
        for (const sid of beforeSplit.busStopIds) busStopIds.add(sid);
      }
      if (scopeRange.endPos < tripStops.length - 1) {
        const afterSplit = splitRailAndBusForSlice(
          schedule,
          railSegments,
          tripStops.slice(scopeRange.endPos),
          snapshotAlerts,
          true,
          tripNum,
        );
        contextLines.push(...afterSplit.contextLines);
        for (const sid of afterSplit.busStopIds) busStopIds.add(sid);
      }
    } else {
      const fullSplit = splitRailAndBusForSlice(
        schedule,
        railSegments,
        tripStops,
        snapshotAlerts,
        false,
        tripNum,
      );
      highlightLines.push(...fullSplit.highlightLines);
      busLines.push(...fullSplit.busLines);
      contextLines.push(...fullSplit.contextLines);
      for (const sid of fullSplit.busStopIds) busStopIds.add(sid);
      busBoardingPoints.push(...fullSplit.busBoardingPoints);
    }

    return { highlightLines, contextLines, busLines, busStopIds, busBoardingPoints };
  }, [schedule, match, railSegments, scopeRange, snapshotAlerts]);

  const trainLiveMutation = useMemo(() => {
    if (!schedule || !match) {
      return { legs: [], mutations: [], corridorIncidents: [] };
    }
    return getLiveMutationForTrain(schedule, match.trip.n, match.tripIndex, alerts, dateStr);
  }, [schedule, match, alerts, dateStr]);

  const mutatedJourneyUrl = useMemo(() => {
    if (trainLiveMutation.mutations.length === 0 || trainLiveMutation.legs.length === 0) {
      return null;
    }
    return buildJourneyUrl(
      dateStr,
      trainLiveMutation.legs.map((l) => l.spec),
    );
  }, [trainLiveMutation, dateStr]);

  // Only rebuild stop GeoJSON when stop passed/current/upcoming/confirmed states actually change (not every second!)
  const stopStatusSignature = snapshot
    ? `${snapshot.runState}|${snapshot.delayMinutes ?? 0}|${snapshot.timeline.map((s) => `${s.status[0]}${s.confirmed ? 'c' : ''}${s.delayMin}`).join(',')}`
    : '';
  const mapStops = useMemo<MapRouteStop[]>(() => {
    if (!snapshot) return [];
    return snapshot.timeline.map((s, idx) => {
      const outOfScope = Boolean(
        scopeRange && (idx < scopeRange.startPos || idx > scopeRange.endPos),
      );
      const isEndpoint = scopeRange
        ? idx === scopeRange.startPos || idx === scopeRange.endPos
        : idx === 0 || idx === snapshot.timeline.length - 1;
      return {
        id: s.stopId,
        name: s.stopName,
        lat: s.lat,
        lon: s.lon,
        timeLabel: formatMinutesHHMM(
          idx === snapshot.timeline.length - 1 ? s.estimatedArrMin : s.estimatedDepMin,
        ),
        status: s.status,
        confirmed: s.confirmed,
        delayMin: s.delayMin,
        isEndpoint,
        outOfScope,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule, match, scopeRange, stopStatusSignature]);

  const lastStopCoord = useMemo(
    () =>
      snapshot?.lastStopLat && snapshot?.lastStopLon
        ? {
            lat: snapshot.lastStopLat,
            lon: snapshot.lastStopLon,
            name: snapshot.lastStopName ?? '',
          }
        : null,
    [snapshot?.lastStopLat, snapshot?.lastStopLon, snapshot?.lastStopName],
  );

  const confirmedStopCoord = useMemo(
    () =>
      snapshot?.confirmedLastStopLat && snapshot?.confirmedLastStopLon
        ? {
            lat: snapshot.confirmedLastStopLat,
            lon: snapshot.confirmedLastStopLon,
            name: snapshot.confirmedLastStopName ?? '',
            delayMin: snapshot.confirmedLastStopDelayMin,
            isPassing: snapshot.confirmedLastStopIsPassing,
          }
        : null,
    [
      snapshot?.confirmedLastStopLat,
      snapshot?.confirmedLastStopLon,
      snapshot?.confirmedLastStopName,
      snapshot?.confirmedLastStopDelayMin,
      snapshot?.confirmedLastStopIsPassing,
    ],
  );

  const buildLiveStatusText = (): string => {
    const shareUrl = window.location.href;
    if (!snapshot) return shareUrl;
    const fromLabel = scopeRange ? scopeRange.fromName : snapshot.originName;
    const toLabel = scopeRange ? scopeRange.toName : snapshot.destinationName;
    const targetArrMin = scopeRange
      ? snapshot.timeline[scopeRange.endPos]?.estimatedArrMin ?? snapshot.arrMin
      : snapshot.timeline[snapshot.timeline.length - 1]?.estimatedArrMin ?? snapshot.arrMin;
    const delayPart =
      snapshot.delayMinutes !== null && snapshot.delayMinutes > 0
        ? lang === 'hr'
          ? `kasni +${snapshot.delayMinutes} min`
          : `delayed +${snapshot.delayMinutes} min`
        : snapshot.delayMinutes !== null && snapshot.delayMinutes < 0
          ? lang === 'hr'
            ? `${snapshot.delayMinutes} min (ranije)`
            : `${snapshot.delayMinutes} min (early)`
          : snapshot.isLiveConfirmed
            ? lang === 'hr'
              ? 'na vrijeme'
              : 'on time'
            : lang === 'hr'
              ? 'po voznom redu'
              : 'per timetable';
    const stopPart = snapshot.confirmedLastStopName
      ? lang === 'hr'
        ? `, potvrđeno: ${snapshot.confirmedLastStopName}`
        : `, confirmed: ${snapshot.confirmedLastStopName}`
      : '';
    const etaPart =
      lang === 'hr'
        ? `, dolazak ~${formatMinutesHHMM(targetArrMin)}`
        : `, arrival ~${formatMinutesHHMM(targetArrMin)}`;
    return `${snapshot.category} ${snapshot.trainNumber} (${fromLabel} → ${toLabel}): ${delayPart}${stopPart}${etaPart} · ${shareUrl}`;
  };

  const handleCopyStatus = async () => {
    const text = buildLiveStatusText();
    try {
      await navigator.clipboard.writeText(text);
      setStatusCopied(true);
      window.setTimeout(() => setStatusCopied(false), 2200);
    } catch {
      // ignore
    }
  };

  const handleShare = async () => {
    const shareUrl = window.location.href;
    const shareTitle = snapshot
      ? `Kadvlak · ${snapshot.category} ${snapshot.trainNumber}`
      : `Kadvlak · ${trainId}`;
    const shareText = snapshot ? buildLiveStatusText().replace(` · ${shareUrl}`, '') : undefined;
    if (navigator.share) {
      try {
        await navigator.share({
          title: shareTitle,
          text: shareText,
          url: shareUrl,
        });
        return;
      } catch {
        // Fallback to clipboard
      }
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  if (scheduleLoading) {
    return <PageSkeleton label={t.loadingSchedule} />;
  }

  if (!snapshot || !schedule || !match) {
    return (
      <main className="container-shell py-8 flex flex-col gap-4">
        <button
          type="button"
          onClick={goBack}
          className="inline-flex items-center gap-1.5 text-sm text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer self-start"
        >
          <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>{canGoBack ? (lang === 'hr' ? 'Natrag' : 'Back') : t.navSearch}</span>
        </button>
        <h1 className="text-xl font-bold">
          {lang === 'hr' ? `Vlak ${trainId}` : `Train ${trainId}`}
        </h1>
        <p className="text-sm text-[var(--fg-muted)]">{t.trainNotFound}</p>
      </main>
    );
  }

  const stateLabel =
    snapshot.runState === 'running'
      ? t.stateRunning
      : snapshot.runState === 'upcoming'
        ? t.stateUpcoming
        : snapshot.runState === 'finished'
          ? t.stateFinished
          : t.stateNotToday;

  const stateColor =
    snapshot.runState === 'running'
      ? snapshot.delayMinutes
        ? 'var(--status-danger)'
        : 'var(--status-ok)'
      : snapshot.runState === 'not_running_today'
        ? 'var(--status-warn)'
        : 'var(--fg-muted)';

  const provenanceLabel =
    snapshot.provenance === 'live_gps'
      ? t.provenanceLiveGps
      : snapshot.provenance === 'live_hzpp'
        ? t.provenanceLiveHzpp
        : snapshot.provenance === 'live_gtfs_rt'
          ? t.provenanceLiveGtfsRt
          : snapshot.provenance === 'live_npt'
            ? t.provenanceLive
            : snapshot.provenance === 'hzpp_notice'
              ? t.provenanceNotice
              : t.provenanceEstimate;

  const { highlightLines, contextLines, busLines, busStopIds, busBoardingPoints } = routeOverlay;

  const primaryAlert =
    snapshot.alerts.find((a) => isAlertReplacementBusForTrain(a, snapshot.trainNumber)) ??
    snapshot.alerts[0] ??
    null;
  const primaryAlertIsBus = primaryAlert
    ? isAlertReplacementBusForTrain(primaryAlert, snapshot.trainNumber)
    : false;
  const extraAlertsCount = Math.max(0, snapshot.alerts.length - 1);

  const singleMapTrain: ActiveMapTrain[] = [];
  if (snapshot.runState === 'running' || activeHoldPin) {
    const pinnedLabel = activeHoldPin
      ? lang === 'hr'
        ? `Čeka ${activeHoldPin.waitingForCategory} ${activeHoldPin.waitingForTrainNumber} u ${activeHoldPin.stopName}`
        : `Holding for ${activeHoldPin.waitingForCategory} ${activeHoldPin.waitingForTrainNumber} at ${activeHoldPin.stopName}`
      : snapshot.currentPositionLabel;
    singleMapTrain.push({
      tripIndex: snapshot.tripIndex,
      trainNumber: snapshot.trainNumber,
      category: snapshot.category,
      originName: snapshot.originName,
      destinationName: snapshot.destinationName,
      lat: activeHoldPin ? activeHoldPin.lat : snapshot.lat,
      lon: activeHoldPin ? activeHoldPin.lon : snapshot.lon,
      bearingDeg: activeHoldPin ? null : snapshot.bearingDeg,
      progressRatio: snapshot.progressRatio,
      currentPositionLabel: pinnedLabel,
      lastStopName: activeHoldPin ? activeHoldPin.stopName : snapshot.lastStopName,
      lastStopLat: activeHoldPin ? activeHoldPin.lat : snapshot.lastStopLat,
      lastStopLon: activeHoldPin ? activeHoldPin.lon : snapshot.lastStopLon,
      lastStopTimeMin: snapshot.lastStopTimeMin,
      confirmedLastStopName: snapshot.confirmedLastStopName,
      confirmedLastStopLat: snapshot.confirmedLastStopLat,
      confirmedLastStopLon: snapshot.confirmedLastStopLon,
      confirmedLastStopTimeMin: snapshot.confirmedLastStopTimeMin,
      confirmedLastStopDelayMin: snapshot.confirmedLastStopDelayMin,
      confirmedLastStopIsPassing: snapshot.confirmedLastStopIsPassing,
      nextStopName: snapshot.nextStopName,
      nextStopTimeMin: snapshot.nextStopTimeMin,
      delayMinutes: snapshot.delayMinutes,
      hasReplacementBus: snapshot.hasReplacementBus,
      isCurrentlyBus: activeHoldPin ? false : snapshot.isCurrentlyBus,
      hasAlert: snapshot.alerts.length > 0,
      avgSpeedKmh: snapshot.overallAvgSpeedKmh,
      provenance: snapshot.provenance,
      isLiveConfirmed: snapshot.isLiveConfirmed,
      isGpsLive: snapshot.isGpsLive,
      composition: snapshot.composition,
    });
  }
  if (incomingTurnaround && incomingTurnaroundSnap && incomingTurnaroundSnap.runState === 'running') {
    singleMapTrain.push({
      tripIndex: incomingTurnaroundSnap.tripIndex,
      trainNumber: incomingTurnaroundSnap.trainNumber,
      category: incomingTurnaroundSnap.category,
      originName: incomingTurnaroundSnap.originName,
      destinationName: incomingTurnaroundSnap.destinationName,
      lat: incomingTurnaroundSnap.lat,
      lon: incomingTurnaroundSnap.lon,
      bearingDeg: incomingTurnaroundSnap.bearingDeg,
      progressRatio: incomingTurnaroundSnap.progressRatio,
      currentPositionLabel: incomingTurnaroundSnap.currentPositionLabel,
      lastStopName: incomingTurnaroundSnap.lastStopName,
      lastStopLat: incomingTurnaroundSnap.lastStopLat,
      lastStopLon: incomingTurnaroundSnap.lastStopLon,
      lastStopTimeMin: incomingTurnaroundSnap.lastStopTimeMin,
      confirmedLastStopName: incomingTurnaroundSnap.confirmedLastStopName,
      confirmedLastStopLat: incomingTurnaroundSnap.confirmedLastStopLat,
      confirmedLastStopLon: incomingTurnaroundSnap.confirmedLastStopLon,
      confirmedLastStopTimeMin: incomingTurnaroundSnap.confirmedLastStopTimeMin,
      confirmedLastStopDelayMin: incomingTurnaroundSnap.confirmedLastStopDelayMin,
      confirmedLastStopIsPassing: incomingTurnaroundSnap.confirmedLastStopIsPassing,
      nextStopName: incomingTurnaroundSnap.nextStopName,
      nextStopTimeMin: incomingTurnaroundSnap.nextStopTimeMin,
      delayMinutes: incomingTurnaroundSnap.delayMinutes,
      hasReplacementBus: incomingTurnaroundSnap.hasReplacementBus,
      isCurrentlyBus: incomingTurnaroundSnap.isCurrentlyBus,
      hasAlert: incomingTurnaroundSnap.alerts.length > 0,
      avgSpeedKmh: incomingTurnaroundSnap.overallAvgSpeedKmh,
      provenance: incomingTurnaroundSnap.provenance,
      isLiveConfirmed: incomingTurnaroundSnap.isLiveConfirmed,
      isGpsLive: incomingTurnaroundSnap.isGpsLive,
      composition: incomingTurnaroundSnap.composition,
    });
  }

  const clearScope = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('from');
    next.delete('to');
    setSearchParams(next);
  };

  const compensationInfo = buildCompensationInfo({
    trainNumber: snapshot.trainNumber,
    category: snapshot.category,
    originName: scopeRange ? scopeRange.fromName : snapshot.originName,
    destinationName: scopeRange ? scopeRange.toName : snapshot.destinationName,
    dateStr,
    delayMinutes: snapshot.delayMinutes ?? 0,
    lang,
  });

  const nextStopCoord = snapshot.nextStopName
    ? snapshot.timeline.find((s) => s.stopName === snapshot.nextStopName) ?? null
    : null;
  const onboardDistToNextKm =
    onboardCoords && nextStopCoord
      ? Number(haversineKm(onboardCoords.lat, onboardCoords.lon, nextStopCoord.lat, nextStopCoord.lon).toFixed(1))
      : null;

  const handleSaveRide = () => {
    const elapsedMin = onboardStartedAt
      ? Math.max(1, Math.round((Date.now() - onboardStartedAt) / 60000))
      : Math.max(1, snapshot.arrMin - snapshot.depMin);
    const loggedKm =
      onboardDistanceKm >= 1
        ? Number(onboardDistanceKm.toFixed(1))
        : snapshot.totalDistanceKm;
    addTripLogEntry({
      trainNumber: snapshot.trainNumber,
      category: snapshot.category,
      fromName: scopeRange ? scopeRange.fromName : snapshot.originName,
      toName: scopeRange ? scopeRange.toName : snapshot.destinationName,
      dateStr,
      distanceKm: loggedKm,
      durationMin: elapsedMin,
      delayMinutes: snapshot.delayMinutes,
    });
    setRideSavedToast(true);
    window.setTimeout(() => setRideSavedToast(false), 3000);
  };

  const handleCopyCompensation = async () => {
    if (!compensationInfo) return;
    try {
      await navigator.clipboard.writeText(
        `${compensationInfo.recipient}\n${compensationInfo.emailSubject}\n\n${compensationInfo.emailBody}`,
      );
      setCompCopied(true);
      window.setTimeout(() => setCompCopied(false), 2200);
    } catch {
      // ignore
    }
  };

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-5">
      {/* Top Breadcrumb & Utility Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={goBack}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
        >
          <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{canGoBack ? (lang === 'hr' ? 'Natrag' : 'Back') : t.navSearch}</span>
        </button>

        <div className="flex items-center gap-2">
          <span className="text-xs text-[var(--fg-muted)]">
            {formatHumanDate(dateStr, lang)}
          </span>
          <button
            type="button"
            onClick={() =>
              toggleFavorite({
                id: `train:${snapshot.trainNumber}`,
                type: 'train',
                label: `${snapshot.category} ${snapshot.trainNumber} · ${snapshot.originName} → ${snapshot.destinationName}`,
                url: `/vlak/${encodeURIComponent(snapshot.trainNumber)}`,
              })
            }
            aria-pressed={isFavorite(`train:${snapshot.trainNumber}`)}
            title={
              isFavorite(`train:${snapshot.trainNumber}`)
                ? lang === 'hr'
                  ? 'Ukloni iz spremljenih'
                  : 'Remove from saved'
                : lang === 'hr'
                  ? 'Spremi vlak'
                  : 'Save train'
            }
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            <Star
              size={14}
              strokeWidth={1.75}
              className={
                isFavorite(`train:${snapshot.trainNumber}`)
                  ? 'text-[var(--status-warn)] fill-current'
                  : ''
              }
              aria-hidden="true"
            />
            <span className="hidden sm:inline">
              {isFavorite(`train:${snapshot.trainNumber}`)
                ? lang === 'hr'
                  ? 'Spremljeno'
                  : 'Saved'
                : lang === 'hr'
                  ? 'Spremi'
                  : 'Save'}
            </span>
          </button>
          <button
            type="button"
            onClick={handleCopyStatus}
            aria-label={
              statusCopied
                ? lang === 'hr'
                  ? 'Status kopiran'
                  : 'Status copied'
                : lang === 'hr'
                  ? 'Kopiraj kratki status za poruku'
                  : 'Copy short status message'
            }
            title={
              lang === 'hr'
                ? 'Kopiraj kratki status vlaka (kašnjenje, kolodvor, dolazak + link) za poruku'
                : 'Copy short train status (delay, station, ETA + link) to send'
            }
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            {statusCopied ? (
              <Check size={14} strokeWidth={2} className="text-[var(--status-ok)]" aria-hidden="true" />
            ) : (
              <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
            )}
            <span className="hidden sm:inline">
              {statusCopied
                ? lang === 'hr'
                  ? 'Kopirano'
                  : 'Copied'
                : lang === 'hr'
                  ? 'Status'
                  : 'Status'}
            </span>
          </button>
          <button
            type="button"
            onClick={handleShare}
            aria-label={copied ? t.copiedLink : t.share}
            title={copied ? t.copiedLink : t.share}
            className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
          >
            {copied ? <Check size={14} strokeWidth={2} className="text-[var(--status-ok)]" /> : <Share2 size={14} strokeWidth={1.75} />}
            <span className="hidden sm:inline">{copied ? t.copiedLink : t.share}</span>
          </button>
        </div>
      </div>

      {/* Scoped Segment Context Banner (when opened from a specific From -> To leg) */}
      {scopeRange && (
        <div className="px-3.5 py-2.5 rounded-[var(--radius-md)] border border-[var(--accent-border)] bg-[var(--accent-soft)] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="text-[var(--fg)]">
            <strong className="text-[var(--accent-text)]">
              {lang === 'hr' ? 'Fokusirana dionica:' : 'Focused segment:'}
            </strong>{' '}
            {scopeRange.fromName} → {scopeRange.toName}
            <span className="text-[var(--fg-muted)] ml-1.5">
              ({lang === 'hr' ? 'ostatak rute vlaka prikazan je prigušeno da vidiš gdje se vlak nalazi' : 'remaining train route is shown muted so you can track approach'})
            </span>
          </div>
          <button
            type="button"
            onClick={clearScope}
            className="font-semibold text-[var(--accent-text)] hover:underline cursor-pointer shrink-0"
          >
            {lang === 'hr'
              ? `Prikaži cijelu rutu (${snapshot.originName} → ${snapshot.destinationName})`
              : `Show full train (${snapshot.originName} → ${snapshot.destinationName})`}
          </button>
        </div>
      )}

      {/* Train Identity Header */}
      <section className="flex flex-col gap-2 pb-4 border-b border-[var(--border)]">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-2.5">
            <span className="mono text-sm font-bold px-2 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-fg)]">
              {snapshot.category} {snapshot.trainNumber}
            </span>
            <h1 className="text-xl sm:text-2xl font-bold text-[var(--fg)]">
              {scopeRange
                ? `${scopeRange.fromName} → ${scopeRange.toName}`
                : `${snapshot.originName} → ${snapshot.destinationName}`}
            </h1>
          </div>

          <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: stateColor }}>
            <span>{stateLabel}</span>
            <span className="text-[var(--fg-subtle)]">·</span>
            <span className="mono text-[var(--fg-muted)]">
              {scopeRange
                ? `${formatMinutesHHMM(snapshot.timeline[scopeRange.startPos].scheduledDepMin)} → ${formatMinutesHHMM(snapshot.timeline[scopeRange.endPos].scheduledArrMin)} (${formatDuration(snapshot.timeline[scopeRange.endPos].scheduledArrMin - snapshot.timeline[scopeRange.startPos].scheduledDepMin, lang)})`
                : `${formatMinutesHHMM(snapshot.depMin)} → ${formatMinutesHHMM(snapshot.arrMin)} (${formatDuration(snapshot.arrMin - snapshot.depMin, lang)})`}
            </span>
          </div>
        </div>

        <p className="text-xs text-[var(--fg-subtle)]">
          {provenanceLabel}
          {snapshot.learnedSamples > 0 && Math.abs(snapshot.learnedAdjustmentMin) >= 1 && (
            <>
              {' · '}
              {lang === 'hr'
                ? `Povijesni trend (${snapshot.learnedSamples}+ vožnji): obično ${snapshot.learnedAdjustmentMin > 0 ? '+' : ''}${Math.round(snapshot.learnedAdjustmentMin)} min · službeni vozni red ostaje nepromijenjen`
                : `Historical trend (${snapshot.learnedSamples}+ runs): typically ${snapshot.learnedAdjustmentMin > 0 ? '+' : ''}${Math.round(snapshot.learnedAdjustmentMin)} min · official timetable unchanged`}
            </>
          )}
          {scopeRange && (
            <>
              {' · '}
              {lang === 'hr' ? 'Cijela linija:' : 'Full service:'} {snapshot.originName} →{' '}
              {snapshot.destinationName}
            </>
          )}
        </p>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {isToday && (snapshot.runState === 'running' || snapshot.runState === 'upcoming') && (
            <>
              <button
                type="button"
                onClick={toggleWatch}
                aria-pressed={watching}
                title={
                  watching
                    ? lang === 'hr'
                      ? 'Zaustavi praćenje promjena kašnjenja'
                      : 'Stop watching delay changes'
                    : lang === 'hr'
                      ? 'Obavijesti me ako se promijeni kašnjenje ili kolodvor (lokalno)'
                      : 'Notify me when delay or station changes (local)'
                }
                className={`btn-ghost !min-h-[36px] !px-3 text-xs ${
                  watching ? '!border-[var(--accent)] !text-[var(--accent-text)] !bg-[var(--accent-soft)]' : ''
                }`}
              >
                {watching ? (
                  <BellRing size={14} strokeWidth={2} aria-hidden="true" />
                ) : (
                  <Bell size={14} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span>
                  {watching
                    ? lang === 'hr'
                      ? 'Pratim promjene'
                      : 'Watching'
                    : lang === 'hr'
                      ? 'Prati kašnjenje'
                      : 'Watch delay'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setOnboardActive((prev) => {
                    const next = !prev;
                    if (!next && alightAlarm?.mode === 'km') {
                      setAlightAlarm(null);
                      setAlightAlarmTriggered(false);
                    }
                    return next;
                  });
                }}
                aria-pressed={onboardActive}
                title={
                  onboardActive
                    ? lang === 'hr'
                      ? 'Isključi način „U vlaku sam” (GPS)'
                      : 'Turn off onboard GPS mode'
                    : lang === 'hr'
                      ? 'Uključi lokalnu GPS brzinu i udaljenost do iduće stanice'
                      : 'Enable local GPS speed & distance to next station'
                }
                className={`btn-ghost !min-h-[36px] !px-3 text-xs ${
                  onboardActive ? '!border-[var(--status-ok)] !text-[var(--status-ok)] !bg-[var(--status-ok-soft)]' : ''
                }`}
              >
                <Navigation size={14} strokeWidth={onboardActive ? 2 : 1.75} aria-hidden="true" />
                <span>
                  {onboardActive
                    ? lang === 'hr'
                      ? 'U vlaku (GPS)'
                      : 'Onboard (GPS)'
                    : lang === 'hr'
                      ? 'U vlaku sam'
                      : 'Onboard'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setAlightAlarmOpen(true)}
                aria-pressed={alightAlarm !== null}
                title={
                  alightAlarm
                    ? lang === 'hr'
                      ? `Uredi ili obriši alarm (${alightAlarm.value} ${alightAlarm.mode === 'minutes' ? 'min' : 'km'} prije ${alightAlarm.stopName})`
                      : `Edit or delete alert (${alightAlarm.value} ${alightAlarm.mode === 'minutes' ? 'min' : 'km'} before ${alightAlarm.stopName})`
                    : lang === 'hr'
                      ? 'Postavi alarm za silazak (minute prije dolaska ili km)'
                      : 'Set alighting alert (minutes before arrival or km)'
                }
                className={`btn-ghost !min-h-[36px] !px-3 text-xs ${
                  alightAlarm
                    ? '!border-[var(--accent)] !text-[var(--accent-text)] !bg-[var(--accent-soft)]'
                    : ''
                }`}
              >
                <AlarmClock size={14} strokeWidth={alightAlarm ? 2 : 1.75} aria-hidden="true" />
                <span>
                  {alightAlarm
                    ? `${alightAlarm.value} ${alightAlarm.mode === 'minutes' ? 'min' : 'km'} · ${alightAlarm.stopName}`
                    : lang === 'hr'
                      ? 'Alarm silaska'
                      : 'Alight alert'}
                </span>
              </button>
            </>
          )}

          <a
            href="https://prodaja.hzpp.hr/"
            target="_blank"
            rel="noopener noreferrer"
            title={lang === 'hr' ? 'Kupnja karte na službenoj prodaja.hzpp.hr' : 'Buy ticket on official prodaja.hzpp.hr'}
            className="btn-ghost !min-h-[36px] !px-3 text-xs"
          >
            <Ticket size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{lang === 'hr' ? 'Kupi kartu' : 'Buy ticket'}</span>
          </a>
        </div>

        {onboardActive && (
          <div className="mt-1 px-3 py-2.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface)] text-xs flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[var(--fg)]">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--status-ok)]">
                  <Navigation size={13} strokeWidth={2} aria-hidden="true" />
                  {onboardShareState === 'sharing'
                    ? lang === 'hr'
                      ? `Dijeli se na pruzi · ${onboardContributors} ${onboardContributors === 1 ? 'putnik' : 'putnika'}`
                      : `Sharing on track · ${onboardContributors} ${onboardContributors === 1 ? 'rider' : 'riders'}`
                    : lang === 'hr'
                      ? 'Način u vlaku'
                      : 'Onboard mode'}
                </span>
                <span className="mono">
                  {lang === 'hr' ? 'Brzina:' : 'Speed:'}{' '}
                  <strong>{onboardSpeedKmh !== null ? `${onboardSpeedKmh} km/h` : '—'}</strong>
                </span>
                {onboardDistToNextKm !== null && snapshot.nextStopName && (
                  <span className="mono text-[var(--fg-muted)]">
                    {lang === 'hr' ? 'Do stanice' : 'To'} {snapshot.nextStopName}:{' '}
                    <strong className="text-[var(--fg)]">{onboardDistToNextKm} km</strong>
                  </span>
                )}
                <span className="mono text-[var(--fg-muted)]">
                  {lang === 'hr' ? 'Prijeđeno:' : 'Tracked:'}{' '}
                  <strong className="text-[var(--fg)]">{onboardDistanceKm.toFixed(1)} km</strong>
                </span>
                {onboardAccuracyM !== null && (
                  <span
                    className={`mono text-[11px] ${
                      onboardAccuracyM > PASSENGER_GPS_MAX_ACCURACY_M
                        ? 'text-[var(--status-warn)]'
                        : 'text-[var(--fg-subtle)]'
                    }`}
                  >
                    {onboardAccuracyM > PASSENGER_GPS_MAX_ACCURACY_M
                      ? lang === 'hr'
                        ? `Wi-Fi/IP ±${onboardAccuracyM} m (bez GPS čipa)`
                        : `Coarse ±${onboardAccuracyM} m (no GPS chip)`
                      : `GPS ±${onboardAccuracyM} m`}
                  </span>
                )}
                {onboardError && (
                  <span className="text-[var(--status-warn)]">{onboardError}</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {isToday && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = !shareOnboardGps;
                      setShareOnboardGps(next);
                      if (!next) {
                        setOnboardShareState('local_only');
                        setOnboardRejectReason(null);
                        clearSharedPassengerGps(trainId.trim());
                      } else {
                        lastGpsPostMsRef.current = 0;
                      }
                    }}
                    className={`btn-ghost !min-h-[28px] !px-2 text-[11px] ${
                      shareOnboardGps
                        ? '!border-[var(--status-ok)]/50 !text-[var(--status-ok)]'
                        : ''
                    }`}
                  >
                    <span>
                      {shareOnboardGps
                        ? lang === 'hr'
                          ? 'Dijeljenje: UKLJ.'
                          : 'Sharing: ON'
                        : lang === 'hr'
                          ? 'Samo lokalno'
                          : 'Local only'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleSaveRide}
                  className="btn-ghost !min-h-[28px] !px-2 text-[11px]"
                >
                  {rideSavedToast ? (
                    <>
                      <Check size={12} strokeWidth={2} className="text-[var(--status-ok)]" aria-hidden="true" />
                      <span>{lang === 'hr' ? 'Spremljeno u moje vožnje' : 'Saved to my rides'}</span>
                    </>
                  ) : (
                    <>
                      <Save size={12} strokeWidth={1.75} aria-hidden="true" />
                      <span>{lang === 'hr' ? 'Spremi vožnju' : 'Save ride'}</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    clearSharedPassengerGps(trainId.trim());
                    setOnboardActive(false);
                    if (alightAlarm?.mode === 'km') {
                      setAlightAlarm(null);
                      setAlightAlarmTriggered(false);
                    }
                  }}
                  className="font-semibold text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
                >
                  {lang === 'hr' ? 'Završi' : 'Stop'}
                </button>
              </div>
            </div>

            {onboardShareState === 'rejected' && onboardRejectReason && (
              <div className="pt-1.5 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--status-warn)]">
                <span>
                  {onboardRejectReason === 'coarse_accuracy'
                    ? lang === 'hr'
                      ? `Samo lokalno (preciznost ±${onboardAccuracyM ?? '>120'} m; za dijeljenje drugima potreban je GPS ≤ ${PASSENGER_GPS_MAX_ACCURACY_M} m).`
                      : `Local only (accuracy ±${onboardAccuracyM ?? '>120'} m; sharing requires GPS ≤ ${PASSENGER_GPS_MAX_ACCURACY_M} m).`
                    : onboardRejectReason === 'wrong_direction'
                      ? lang === 'hr'
                        ? 'Samo lokalno (krećeš se u suprotnom smjeru od ovog vlaka, pa pozicija nije objavljena).'
                        : 'Local only (moving opposite to this train, so position was not shared).'
                      : onboardRejectReason === 'out_of_corridor_window'
                        ? lang === 'hr'
                          ? 'Samo lokalno (lokacija je predaleko od trenutne pozicije ovog vlaka).'
                          : 'Local only (your location is too far from this train’s current position).'
                        : onboardRejectReason === 'train_not_running'
                          ? lang === 'hr'
                            ? 'Samo lokalno (ovaj vlak trenutno nije u vožnji).'
                            : 'Local only (this train is not currently running).'
                          : lang === 'hr'
                            ? 'Samo lokalno (tvoja lokacija nije na pruzi ovog vlaka, pa pozicija nije objavljena).'
                            : 'Local only (your location is not on this train’s rail corridor, so it was not shared).'}
                </span>
                {suggestedOtherTrain && (
                  <Link
                    to={`/vlak/${encodeURIComponent(suggestedOtherTrain.train.trainNumber)}?onboard=1`}
                    className="font-semibold text-[var(--accent-text)] hover:underline shrink-0"
                  >
                    {lang === 'hr'
                      ? `Izgleda da si u ${suggestedOtherTrain.train.category} ${suggestedOtherTrain.train.trainNumber} → Prebaci`
                      : `Looks like you’re on ${suggestedOtherTrain.train.category} ${suggestedOtherTrain.train.trainNumber} → Switch`}
                  </Link>
                )}
              </div>
            )}
          </div>
        )}

        {alightAlarm && !alightAlarmTriggered && activeAlarmTargetStop && (
          <div className="mt-1 px-3 py-2 rounded-[var(--radius-sm)] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-xs flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[var(--fg)]">
              <AlarmClock size={13} strokeWidth={2} className="text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <span>
                <strong>
                  {lang === 'hr' ? 'Alarm aktivan:' : 'Alert active:'}
                </strong>{' '}
                <span className="mono font-semibold">
                  {alightAlarm.value} {alightAlarm.mode === 'minutes' ? 'min' : 'km'}
                </span>{' '}
                {lang === 'hr' ? 'prije' : 'before'}{' '}
                <strong>{activeAlarmTargetStop.stopName}</strong>
                {remainingMinToAlight !== null && (
                  <span className="mono text-[var(--fg-muted)]">
                    {' '}
                    ({lang === 'hr' ? `preostalo ~${remainingMinToAlight} min` : `~${remainingMinToAlight} min left`}
                    {onboardDistToAlightKm !== null ? `, ${onboardDistToAlightKm} km` : ''})
                  </span>
                )}
              </span>
              <span className="text-[11px] text-[var(--fg-muted)]">
                ·{' '}
                {wakeLockActive
                  ? lang === 'hr'
                    ? 'zaslon ostaje budan, ostavi karticu otvorenom'
                    : 'screen stays awake, keep tab open'
                  : lang === 'hr'
                    ? 'ostavi karticu otvorenom'
                    : 'keep this tab open'}
              </span>
            </div>
            <div className="flex items-center gap-3 text-[11px] shrink-0">
              <button
                type="button"
                onClick={playTransitChime}
                className="font-semibold text-[var(--accent-text)] hover:underline cursor-pointer"
              >
                {lang === 'hr' ? 'Test zvuka' : 'Test sound'}
              </button>
              <button
                type="button"
                onClick={() => setAlightAlarmOpen(true)}
                className="font-semibold text-[var(--fg)] hover:underline cursor-pointer"
              >
                {lang === 'hr' ? 'Uredi' : 'Edit'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAlightAlarm(null);
                  setAlightAlarmTriggered(false);
                }}
                className="font-semibold text-[var(--status-danger)] hover:underline cursor-pointer"
              >
                {lang === 'hr' ? 'Obriši' : 'Delete'}
              </button>
            </div>
          </div>
        )}

        {alightAlarmTriggered && activeAlarmTargetStop && alightAlarm && (
          <div className="mt-1 px-3 py-2.5 rounded-[var(--radius-sm)] border border-[var(--status-warn)] bg-[var(--status-warn-soft)] text-xs flex flex-wrap items-center justify-between gap-2 text-[var(--status-warn)] font-semibold">
            <span className="inline-flex items-center gap-1.5">
              <AlarmClock size={14} strokeWidth={2} className="shrink-0" aria-hidden="true" />
              {alightAlarm.mode === 'minutes'
                ? lang === 'hr'
                  ? `Približavaš se kolodvoru ${activeAlarmTargetStop.stopName} (~${remainingMinToAlight ?? alightAlarm.value} min do dolaska). Pripremi se za silazak.`
                  : `Approaching ${activeAlarmTargetStop.stopName} (~${remainingMinToAlight ?? alightAlarm.value} min remaining). Prepare to alight.`
                : lang === 'hr'
                  ? `Približavaš se kolodvoru ${activeAlarmTargetStop.stopName} (${onboardDistToAlightKm ?? `< ${alightAlarm.value}`} km). Pripremi se za silazak.`
                  : `Approaching ${activeAlarmTargetStop.stopName} (${onboardDistToAlightKm ?? `< ${alightAlarm.value}`} km). Prepare to alight.`}
            </span>
            <button
              type="button"
              onClick={() => {
                setAlightAlarmTriggered(false);
                setAlightAlarm(null);
              }}
              className="text-xs underline cursor-pointer shrink-0"
            >
              {lang === 'hr' ? 'U redu' : 'Dismiss'}
            </button>
          </div>
        )}

        {watching && (
          <div className="mt-1 px-3 py-2 rounded-[var(--radius-sm)] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-xs flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-2 text-[var(--fg)]">
              <BellRing size={13} strokeWidth={2} className="text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <span>
                {watchNotice
                  ? watchNotice
                  : lang === 'hr'
                    ? `Pratim promjene kašnjenja (±3 min) i potvrđene kolodvore za vlak ${snapshot.trainNumber} dok je stranica otvorena.`
                    : `Watching delay changes (±3 min) and confirmed stations for train ${snapshot.trainNumber} while this tab stays open.`}
              </span>
            </div>
            <button
              type="button"
              onClick={toggleWatch}
              className="font-semibold text-[var(--accent-text)] hover:underline cursor-pointer shrink-0"
            >
              {lang === 'hr' ? 'Isključi' : 'Stop'}
            </button>
          </div>
        )}

        {snapshot.runState === 'not_running_today' && (
          <div className="mt-2 px-3.5 py-2.5 rounded-[var(--radius-sm)] bg-[var(--status-warn-soft)] text-[var(--status-warn)] text-sm flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium">
              <AlertTriangle size={16} strokeWidth={2} aria-hidden="true" />
              <span>
                {lang === 'hr'
                  ? `Vlak ${snapshot.trainNumber} ne prometuje na datum ${formatShortHumanDate(dateStr, 'hr')}.`
                  : `Train ${snapshot.trainNumber} does not run on ${formatShortHumanDate(dateStr, 'en')}.`}
              </span>
            </div>
            {snapshot.nextActiveDates.length > 0 && (
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-[var(--fg-muted)]">{t.nextRunsOn}:</span>
                {snapshot.nextActiveDates.map((d) => (
                  <Link
                    key={d}
                    to={`/vlak/${encodeURIComponent(snapshot.trainNumber)}?date=${d}`}
                    className="px-2 py-0.5 rounded bg-[var(--bg)] text-[var(--fg)] border border-[var(--border)] hover:border-[var(--border-strong)]"
                  >
                    {formatShortHumanDate(d, lang)}
                  </Link>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Unboxed Hairline Telemetry Ledger */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4 pb-4 border-b border-[var(--border)]">
        {snapshot.runState === 'running' ? (
          <>
            <div>
              <div className="text-xs text-[var(--fg-subtle)] mb-1">
                {snapshot.passengerGps
                  ? lang === 'hr'
                    ? `GPS putnika uživo · ${snapshot.passengerGps.contributorCount} ${
                        snapshot.passengerGps.contributorCount === 1 ? 'putnik' : 'putnika'
                      }`
                    : `Passenger GPS live · ${snapshot.passengerGps.contributorCount} ${
                        snapshot.passengerGps.contributorCount === 1 ? 'rider' : 'riders'
                      }`
                  : snapshot.isGpsLive
                    ? lang === 'hr'
                      ? 'GPS lokacija uživo'
                      : 'Live GPS position'
                    : lang === 'hr'
                      ? 'Predviđena lokacija'
                      : 'Predicted position'}
              </div>
              <div className="text-base sm:text-lg font-bold text-[var(--fg)] leading-snug">
                {snapshot.currentPositionLabel}
              </div>
              {snapshot.passengerGps && (
                <div className="text-xs text-[var(--status-ok)] font-medium mt-0.5 mono">
                  {snapshot.passengerGps.speedKmh !== null
                    ? snapshot.passengerGps.speedKmh <= 2
                      ? lang === 'hr'
                        ? 'Vlak stoji (0 km/h)'
                        : 'Train stopped (0 km/h)'
                      : `${snapshot.passengerGps.speedKmh} km/h`
                    : lang === 'hr'
                      ? 'Na pruzi uživo'
                      : 'Live on track'}
                </div>
              )}
              {snapshot.confirmedLastStopName && (
                <div className="text-xs text-[var(--status-ok)] font-medium mt-0.5">
                  {snapshot.confirmedLastStopIsPassing
                    ? lang === 'hr'
                      ? 'Prolaz potvrđen:'
                      : 'Passed (non-stop):'
                    : lang === 'hr'
                      ? 'Potvrđeno:'
                      : 'Confirmed:'}{' '}
                  {snapshot.confirmedLastStopName}
                  {snapshot.confirmedLastStopTimeMin !== null ? (
                    <span className="mono ml-1 text-[var(--fg-muted)]">
                      ({formatMinutesHHMM(snapshot.confirmedLastStopTimeMin)})
                    </span>
                  ) : null}
                </div>
              )}
              {snapshot.lastStopName &&
                snapshot.lastStopName !== snapshot.confirmedLastStopName && (
                  <div className="text-xs text-[var(--fg-muted)] mt-0.5">
                    {lang === 'hr' ? 'Procjena:' : 'Estimated:'} {snapshot.lastStopName}
                    {snapshot.lastStopTimeMin !== null ? (
                      <span className="mono ml-1">({formatMinutesHHMM(snapshot.lastStopTimeMin)})</span>
                    ) : null}
                  </div>
                )}
            </div>

            <div>
              <div className="text-xs text-[var(--fg-subtle)] mb-1">{t.nextStop}</div>
              <div className="text-base sm:text-lg font-bold text-[var(--fg)] leading-snug">
                {snapshot.nextStopName ?? '—'}
              </div>
              {snapshot.nextStopTimeMin !== null && (
                <div className="mono text-xs text-[var(--fg-muted)] mt-0.5">
                  {formatMinutesHHMM(snapshot.nextStopTimeMin)}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div>
              <div className="text-xs text-[var(--fg-subtle)] mb-1">
                {lang === 'hr' ? 'Polazak' : 'Departure'}
              </div>
              <div className="text-base sm:text-lg font-bold text-[var(--fg)] leading-snug">
                {scopeRange ? scopeRange.fromName : snapshot.originName}
              </div>
              <div className="mono text-xs text-[var(--fg-muted)] mt-0.5">
                {formatMinutesHHMM(
                  scopeRange
                    ? snapshot.timeline[scopeRange.startPos].scheduledDepMin
                    : snapshot.depMin,
                )}
              </div>
            </div>

            <div>
              <div className="text-xs text-[var(--fg-subtle)] mb-1">
                {lang === 'hr' ? 'Odredište' : 'Destination'}
              </div>
              <div className="text-base sm:text-lg font-bold text-[var(--fg)] leading-snug">
                {scopeRange ? scopeRange.toName : snapshot.destinationName}
              </div>
              <div className="mono text-xs text-[var(--fg-muted)] mt-0.5">
                {formatMinutesHHMM(
                  scopeRange
                    ? snapshot.timeline[scopeRange.endPos].scheduledArrMin
                    : snapshot.arrMin,
                )}
              </div>
            </div>
          </>
        )}

        <div>
          <div className="text-xs text-[var(--fg-subtle)] mb-1">{t.delayLabel}</div>
          {snapshot.delayMinutes !== null && snapshot.delayMinutes > 0 ? (
            <div
              className="mono text-lg font-bold"
              style={{
                color: getPunctualityHex(
                  classifyPunctuality(snapshot.delayMinutes, snapshot.isLiveConfirmed, false),
                  theme === 'dark',
                  cvdMode,
                ),
              }}
            >
              +{snapshot.delayMinutes} min
            </div>
          ) : snapshot.delayMinutes !== null && snapshot.delayMinutes < 0 ? (
            <div
              className="mono text-lg font-bold"
              style={{ color: getPunctualityHex('early', theme === 'dark', cvdMode) }}
            >
              {snapshot.delayMinutes} min{' '}
              <span className="text-xs font-medium">
                ({lang === 'hr' ? 'ranije' : 'early'})
              </span>
            </div>
          ) : snapshot.isLiveConfirmed && snapshot.delayMinutes === 0 ? (
            <div
              className="text-sm font-semibold pt-0.5"
              style={{ color: getPunctualityHex('on_time', theme === 'dark', cvdMode) }}
            >
              {lang === 'hr' ? 'Na vrijeme (potvrđeno)' : 'On time (confirmed)'}
            </div>
          ) : (
            <div className="text-sm font-medium text-[var(--fg-muted)] pt-0.5">
              {t.provenanceNoLive}
            </div>
          )}
        </div>

        <div>
          <div className="text-xs text-[var(--fg-subtle)] mb-1">
            {t.avgSpeed} · {t.distance}
          </div>
          <div className="mono text-base sm:text-lg font-bold text-[var(--fg)] inline-flex items-center gap-1.5">
            <Gauge size={16} strokeWidth={1.75} className="text-[var(--fg-muted)]" aria-hidden="true" />
            <span>{snapshot.overallAvgSpeedKmh} km/h</span>
          </div>
          <div className="mono text-xs text-[var(--fg-muted)] mt-0.5">
            {snapshot.totalDistanceKm} km
            {snapshot.learnedOverallAvgSpeedKmh !== null
              ? ` · ${lang === 'hr' ? 'stvarno' : 'actual'} ~${snapshot.learnedOverallAvgSpeedKmh} km/h`
              : snapshot.segmentSpeedKmh
                ? ` · ${lang === 'hr' ? 'dionica' : 'segment'} ${snapshot.segmentSpeedKmh} km/h`
                : ''}
          </div>
        </div>
      </section>

      {/* Live Active Station Hold Callout (explains WHY train is currently sitting at a station: crossing vs scheduled departure) */}
      {isToday && snapshot.runState === 'running' && stationHolds?.currentStopHold && (
        <ActiveStationHoldBanner
          hold={stationHolds.currentStopHold}
          dateStr={dateStr}
          lang={lang}
        />
      )}

      {/* EU 2021/782 Passenger Rights & Delay Compensation Card (auto-shown at >= 60 min delay) */}
      {compensationInfo && (
        <section className="rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--surface)] px-3.5 py-3 flex flex-col gap-2">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <ShieldAlert
                size={16}
                strokeWidth={2}
                className="text-[var(--status-danger)] shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="flex flex-col gap-0.5 min-w-0">
                <span className="text-xs sm:text-sm font-bold text-[var(--fg)]">
                  {lang === 'hr'
                    ? `Pravo na povrat ${compensationInfo.percent}% cijene karte (EU 2021/782)`
                    : `Eligible for ${compensationInfo.percent}% ticket refund (EU 2021/782)`}
                </span>
                <p className="text-xs text-[var(--fg-muted)] m-0 leading-relaxed">
                  {lang === 'hr'
                    ? `Zabilježeno kašnjenje od +${Math.round(snapshot.delayMinutes ?? 0)} min prelazi prag od ${compensationInfo.thresholdMin} min. Za kašnjenje na dolasku možeš zatražiti povrat od ${compensationInfo.percent}% (ako iznos povrata prelazi minimalni prag od 4 €).`
                    : `Recorded delay of +${Math.round(snapshot.delayMinutes ?? 0)} min exceeds the ${compensationInfo.thresholdMin}-minute threshold. You may claim a ${compensationInfo.percent}% fare refund on arrival (when the refund exceeds the 4 € minimum threshold).`}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <a
                href={compensationInfo.mailtoHref}
                className="btn-primary !min-h-[32px] !px-2.5 text-xs"
              >
                <Mail size={13} strokeWidth={2} aria-hidden="true" />
                <span>{lang === 'hr' ? 'Pripremi e-mail' : 'Draft email'}</span>
              </a>
              <button
                type="button"
                onClick={handleCopyCompensation}
                className="btn-ghost !min-h-[32px] !px-2.5 text-xs"
              >
                {compCopied ? (
                  <>
                    <Check size={13} strokeWidth={2} className="text-[var(--status-ok)]" aria-hidden="true" />
                    <span>{lang === 'hr' ? 'Kopirano' : 'Copied'}</span>
                  </>
                ) : (
                  <>
                    <Copy size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span>{lang === 'hr' ? 'Kopiraj zahtjev' : 'Copy draft'}</span>
                  </>
                )}
              </button>
              <a
                href="https://www.hzpp.hr/prava-putnika"
                target="_blank"
                rel="noopener noreferrer"
                className="btn-ghost !min-h-[32px] !px-2 text-xs"
                title={lang === 'hr' ? 'Službene informacije HŽPP o pravima putnika' : 'Official HŽPP passenger rights info'}
              >
                <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
                <span className="sr-only">{lang === 'hr' ? 'Prava putnika na hzpp.hr' : 'Passenger rights on hzpp.hr'}</span>
              </a>
            </div>
          </div>
        </section>
      )}

      {/* Compact Active Notice Bar (never bombards with stacked walls of banners) */}
      {trainLiveMutation.mutations.length > 0 && (
        <section className="rounded-[var(--radius-md)] border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <AlertTriangle
              size={16}
              strokeWidth={2}
              className="text-[var(--status-danger)] shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div className="flex flex-col gap-0.5 min-w-0">
              <span className="text-xs font-bold text-[var(--status-danger)]">
                {lang === 'hr' ? 'Aktualna izmjena rute danas' : 'Live route change today'}
              </span>
              <p className="text-xs text-[var(--fg)] leading-snug m-0">
                {lang === 'hr'
                  ? trainLiveMutation.mutations[0].summaryHr
                  : trainLiveMutation.mutations[0].summaryEn}
              </p>
            </div>
          </div>
          {mutatedJourneyUrl && (
            <Link
              to={mutatedJourneyUrl}
              className="btn-primary !min-h-[34px] !px-3 text-xs shrink-0"
            >
              <TrainFront size={13} strokeWidth={2} aria-hidden="true" />
              <span>
                {lang === 'hr' ? 'Prati aktualnu rutu →' : 'Track updated route →'}
              </span>
            </Link>
          )}
        </section>
      )}

      {primaryAlert && (
        <section className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--status-warn-soft)] px-3.5 py-2.5 flex flex-col gap-2">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              {primaryAlertIsBus ? (
                <Bus size={16} strokeWidth={2} className="text-[var(--status-warn)] shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <AlertTriangle size={16} strokeWidth={2} className="text-[var(--status-warn)] shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <div className="flex flex-col gap-0.5 min-w-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
                  <span className="text-xs sm:text-sm font-bold text-[var(--status-warn)] leading-snug">
                    {primaryAlert.title}
                  </span>
                  {primaryAlert.category !== 'daily' && primaryAlert.timeWindow && (
                    <span className="mono text-xs text-[var(--fg-muted)] whitespace-nowrap">
                      ({primaryAlert.timeWindow})
                    </span>
                  )}
                  {primaryAlert.busDistanceKm ? (
                    <span className="mono text-xs text-[var(--fg-muted)] whitespace-nowrap">
                      · {primaryAlert.busDistanceKm} km {lang === 'hr' ? 'cestom' : 'by road'}
                    </span>
                  ) : null}
                </div>
                {!alertsExpanded && primaryAlert.category === 'daily' && (
                  <p className="text-xs text-[var(--fg-muted)] leading-snug m-0">
                    {formatNoticeDisplayText(getAlertSummaryForTrain(primaryAlert, snapshot.trainNumber))}
                  </p>
                )}
                {(() => {
                  const chip = extractAlertTrainInsights(primaryAlert).chips.find(
                    (c) =>
                      c.trainNumber === snapshot.trainNumber &&
                      (c.kind === 'replaced_by_train' ||
                        c.kind === 'bus_to_train' ||
                        c.kind === 'cancelled'),
                  );
                  if (!chip) return null;
                  if (chip.kind === 'replaced_by_train' && chip.targetTrainNumber) {
                    return (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
                        <span className="mono font-semibold px-1.5 py-0.5 rounded bg-[var(--status-danger-soft)] text-[var(--status-danger)] line-through">
                          {chip.trainNumber}
                        </span>
                        <span className="text-[var(--fg-muted)]">
                          {lang === 'hr' ? 'izostaje → zamjenski vlak' : 'cancelled → replacement train'}
                        </span>
                        <Link
                          to={`/vlak/${encodeURIComponent(chip.targetTrainNumber)}?date=${dateStr}`}
                          className="mono font-semibold px-2 py-0.5 rounded border border-[var(--accent-border)] bg-[var(--bg)] text-[var(--accent-text)] hover:underline"
                        >
                          {chip.targetTrainNumber}
                        </Link>
                      </div>
                    );
                  }
                  if (chip.kind === 'bus_to_train' && chip.targetTrainNumber) {
                    return (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
                        <span className="text-[var(--fg-muted)]">
                          {lang === 'hr' ? 'Presjedanje na vlak' : 'Transfer onto train'}
                        </span>
                        <Link
                          to={`/vlak/${encodeURIComponent(chip.targetTrainNumber)}?date=${dateStr}`}
                          className="mono font-semibold px-2 py-0.5 rounded border border-[var(--accent-border)] bg-[var(--bg)] text-[var(--accent-text)] hover:underline"
                        >
                          {chip.targetTrainNumber}
                        </Link>
                      </div>
                    );
                  }
                  return (
                    <div className="pt-1">
                      <span className="inline-flex items-center px-2 py-0.5 rounded bg-[var(--status-danger-soft)] text-[var(--status-danger)] text-xs font-semibold">
                        {lang === 'hr' ? 'Vlak izostaje iz prometa' : 'Train cancelled'}
                      </span>
                    </div>
                  );
                })()}
              </div>
            </div>

            <button
              type="button"
              onClick={() => setAlertsExpanded((v) => !v)}
              aria-expanded={alertsExpanded}
              className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--fg)] hover:underline cursor-pointer shrink-0"
            >
              <span>
                {alertsExpanded
                  ? lang === 'hr'
                    ? 'Sakrij detalje'
                    : 'Hide details'
                  : extraAlertsCount > 0
                    ? lang === 'hr'
                      ? `Detalji i stajališta (+${extraAlertsCount})`
                      : `Details & stops (+${extraAlertsCount})`
                    : primaryAlertIsBus
                      ? lang === 'hr'
                        ? 'Detalji i stajališta busa'
                        : 'Details & bus stops'
                      : lang === 'hr'
                        ? 'Detalji obavijesti'
                        : 'Notice details'}
              </span>
              <ChevronDown
                size={14}
                className="chevron-rotate shrink-0"
                data-open={alertsExpanded}
                aria-hidden="true"
              />
            </button>
          </div>

          <div className="collapsible-grid" data-open={alertsExpanded}>
            <div className="collapsible-inner">
              <div className="pt-2 border-t border-[var(--border)] flex flex-col gap-3 text-xs text-[var(--fg)]">
                {snapshot.alerts.map((alert) => (
                  <div key={alert.id} className="flex flex-col gap-1.5">
                    <div className="font-semibold text-[var(--status-warn)]">
                      {alert.title}
                      {alert.category !== 'daily' && alert.timeWindow ? ` (${alert.timeWindow})` : ''}
                    </div>
                    <p className="text-[var(--fg-muted)] leading-relaxed m-0">
                      {formatNoticeDisplayText(getAlertSummaryForTrain(alert, snapshot.trainNumber))}
                    </p>
                    {alert.busStopLocations && alert.busStopLocations.length > 0 && (
                      <div className="mt-0.5">
                        <div className="font-medium text-[var(--fg)] mb-1">
                          {lang === 'hr'
                            ? 'Mjesta zaustavljanja zamjenskog autobusa:'
                            : 'Replacement bus boarding locations:'}
                        </div>
                        <ul className="m-0 pl-4 flex flex-col gap-0.5 text-[11px] text-[var(--fg-muted)] leading-relaxed">
                          {alert.busStopLocations.map((loc, idx) => (
                            <li key={idx}>{loc}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Honest Train Amenities Strip */}
      <section className="flex flex-col gap-3 pb-4 border-b border-[var(--border)] text-xs text-[var(--fg-muted)]">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <span className="font-semibold text-[var(--fg)]">{t.amenitiesTitle}:</span>

          {snapshot.amenities.lowFloorConfirmed ? (
            <span
              title={
                snapshot.composition?.isLowFloor
                  ? lang === 'hr'
                    ? 'Niskopodni ulaz bez stepenica (potvrđeno današnjom garniturom)'
                    : 'Step-free low-floor boarding (confirmed by today’s consist)'
                  : lang === 'hr'
                    ? 'Niskopodni ulaz bez stepenica (potvrđeno u HŽPP voznom redu)'
                    : 'Step-free low-floor boarding (confirmed in HŽPP timetable)'
              }
              className="inline-flex items-center gap-1.5 text-[var(--status-ok)] font-medium"
            >
              <TrainFront size={14} strokeWidth={1.75} aria-hidden="true" />
              {t.lowFloorYes}
            </span>
          ) : snapshot.amenities.lowFloorStatus === 2 ? (
            <span
              title={
                lang === 'hr'
                  ? 'HŽPP vozni red ili sastav navodi da ulaz nije bez stepenica'
                  : 'HŽPP timetable or consist indicates step-free boarding is not available'
              }
              className="inline-flex items-center gap-1.5 text-[var(--fg-muted)]"
            >
              <TrainFront size={14} strokeWidth={1.75} aria-hidden="true" />
              {t.lowFloorNo}
            </span>
          ) : null}

          {snapshot.amenities.bikesConfirmed ? (
            <span className="inline-flex items-center gap-1.5 text-[var(--fg)] font-medium">
              <Bike size={14} strokeWidth={1.75} aria-hidden="true" />
              {t.bikesYes}
            </span>
          ) : snapshot.amenities.bikesStatus === 2 ? (
            <span
              title={
                lang === 'hr'
                  ? 'HŽPP vozni red navodi da prijevoz bicikala nije dopušten u ovom vlaku'
                  : 'HŽPP timetable indicates bicycles are not permitted on this train'
              }
              className="inline-flex items-center gap-1.5 text-[var(--fg-muted)]"
            >
              <Bike size={14} strokeWidth={1.75} aria-hidden="true" />
              {t.bikesNo}
            </span>
          ) : null}

          <span className="inline-flex items-center gap-1.5">
            {snapshot.amenities.wifiStatus === 'typical_low_floor' ? (
              <>
                <Wifi size={14} strokeWidth={1.75} aria-hidden="true" />
                <Plug size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{t.wifiLowFloor}</span>
              </>
            ) : snapshot.amenities.outletsStatus === 'select_compartments' ? (
              <>
                <Plug size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{t.outletsFast}</span>
              </>
            ) : (
              <span>{t.amenitiesUnknown}</span>
            )}
          </span>
        </div>

        {(snapshot.composition || history?.typicalComposition) && (() => {
          const liveComp = snapshot.composition;
          const typComp = history?.typicalComposition ?? null;
          const liveUnits = liveComp?.units ?? [];
          const typicalUnits =
            !liveComp && typComp?.rawLabel
              ? decodeHzppComposition(typComp.rawLabel)?.units ?? []
              : [];
          const consistUnits = liveUnits.length > 0 ? liveUnits : typicalUnits;
          const isLive = Boolean(liveComp);
          const hasBikeCoach = consistUnits.some(
            (u) => u.tagEn.toLowerCase().includes('bike') || u.tagHr.toLowerCase().includes('bicikl'),
          );
          const unitWordHr =
            consistUnits.length === 1
              ? 'jedinica'
              : consistUnits.length >= 2 && consistUnits.length <= 4
                ? 'jedinice'
                : 'jedinica';

          const liveExtraNote = isLive
            ? liveComp?.hasSleeper
              ? lang === 'hr'
                ? 'Uključuje spavaći vagon'
                : 'Includes sleeping car'
              : hasBikeCoach
                ? lang === 'hr'
                  ? 'Uključuje vagon za bicikle'
                  : 'Includes bicycle coach'
                : null
            : lang === 'hr'
              ? `Zabilježeno na ${typComp!.count} od ${typComp!.totalDays} praćenih dana`
              : `Observed on ${typComp!.count} of ${typComp!.totalDays} tracked days`;

          return (
            <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3 sm:p-3.5 flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <TrainConsistVisual
                  family={liveComp ? liveComp.family : typComp!.family}
                  coachCount={liveComp ? liveComp.coachCount : undefined}
                  isLowFloor={liveComp ? liveComp.isLowFloor : typComp!.isLowFloor}
                  hasSleeper={liveComp?.hasSleeper}
                  hasCouchette={liveComp?.hasCouchette}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-[var(--fg)] leading-snug">
                    {liveComp
                      ? lang === 'hr'
                        ? liveComp.labelHr
                        : liveComp.labelEn
                      : `${lang === 'hr' ? 'Najčešće:' : 'Typically:'} ${
                          lang === 'hr' ? typComp!.labelHr : typComp!.labelEn
                        }`}
                  </div>
                  {liveExtraNote && (
                    <div className="text-xs text-[var(--fg-muted)] mt-0.5">{liveExtraNote}</div>
                  )}
                </div>
              </div>

              {consistUnits.length > 0 && (
                <div className="pt-2.5 border-t border-[var(--border)]">
                  <button
                    type="button"
                    onClick={() => setConsistExpanded((v) => !v)}
                    aria-expanded={consistExpanded}
                    className="inline-flex items-center gap-1.5 cursor-pointer text-xs font-semibold text-[var(--accent-text)] hover:underline select-none"
                  >
                    <ChevronDown
                      size={14}
                      strokeWidth={2}
                      className="chevron-rotate shrink-0"
                      data-open={consistExpanded}
                      aria-hidden="true"
                    />
                    <span>
                      {lang === 'hr'
                        ? `Detaljan raspored vagona (${consistUnits.length} ${unitWordHr})`
                        : `Detailed car breakdown (${consistUnits.length} ${
                            consistUnits.length === 1 ? 'unit' : 'units'
                          })`}
                    </span>
                  </button>
                  <div className="collapsible-grid" data-open={consistExpanded}>
                    <div className="collapsible-inner">
                      <div className="mt-2.5 flex flex-col gap-1.5">
                        {consistUnits.map((unit) => (
                          <div
                            key={`${unit.index}-${unit.code}-${unit.uicCode ?? ''}`}
                            className="px-3 py-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] flex items-center justify-between gap-3 text-xs"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span className="mono text-[11px] font-bold text-[var(--fg)] w-6 h-6 rounded-full bg-[var(--surface-subtle)] border border-[var(--border)] inline-flex items-center justify-center shrink-0">
                                {unit.index}
                              </span>
                              <div className="min-w-0">
                                <div className="font-semibold text-[var(--fg)] truncate">
                                  <span className="mono">{unit.code}</span>
                                  <span className="font-normal text-[var(--fg-muted)]">
                                    {' · '}
                                    {lang === 'hr' ? unit.roleHr : unit.roleEn}
                                  </span>
                                </div>
                                {unit.uicCode && (
                                  <div className="mono text-[11px] text-[var(--fg-subtle)] mt-0.5">
                                    UIC {unit.uicCode}
                                  </div>
                                )}
                              </div>
                            </div>
                            <span className="px-2 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] text-[11px] font-medium text-[var(--fg-muted)] shrink-0">
                              {lang === 'hr' ? unit.tagHr : unit.tagEn}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })()}
      </section>

      {/* Primary Split: Interactive Map Immediately Visible + Stops / History Ledger */}
      <div className="grid grid-cols-1 lg:grid-cols-[1.15fr_1fr] gap-6 items-start">
        <section className="lg:sticky lg:top-20 flex flex-col gap-2">
          <RailMap
            theme={theme}
            railNetwork={railNetwork}
            trains={singleMapTrain}
            stops={mapStops}
            highlightLines={highlightLines}
            contextLines={contextLines}
            approachLines={incomingApproachLines}
            busLines={busLines}
            busBoardingPoints={busBoardingPoints}
            hasContextLegend={contextLines.length > 0}
            hasApproachLegend={incomingApproachLines.length > 0}
            hasBusRouteLegend={busLines.length > 0}
            fitKey={`train-${snapshot.trainNumber}-${scopeFromId ?? 'all'}-${scopeToId ?? 'all'}-${busLines.length}-${incomingApproachLines.length > 0 ? 'inc' : 'noinc'}`}
            lastStopCoord={lastStopCoord}
            confirmedStopCoord={confirmedStopCoord}
            userLocation={onboardActive ? onboardCoords : null}
            selectedTrainNumber={snapshot.trainNumber}
            onOpenStation={(sid) => navigate(`/kolodvor/${encodeURIComponent(sid)}`)}
            heightClass="h-[300px] sm:h-[360px] lg:h-[520px]"
            lang={lang}
          />
          {busLines.length > 0 && (
            <p className="text-xs text-[var(--fg-muted)] m-0">
              {lang === 'hr'
                ? 'Žuta linija prikazuje cestu zamjenskog autobusa (klikni na stanicu ili žutu točku za mjesto ukrcaja); isprekidana linija označava zatvoreni dio pruge.'
                : 'Amber line shows the replacement bus road route (click any stop or amber dot for exact pickup location); dashed line marks the closed railway section.'}
            </p>
          )}
        </section>

        <div>
          <div role="tablist" className="flex items-center gap-1 border-b border-[var(--border)] mb-3">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'stops'}
              onClick={() => setTab('stops')}
              className={`px-3.5 py-2.5 text-sm font-semibold border-b-2 -mb-px cursor-pointer transition-colors ${
                tab === 'stops'
                  ? 'border-[var(--accent)] text-[var(--fg)]'
                  : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              {t.stopsTab} ({scopeRange ? scopeRange.endPos - scopeRange.startPos + 1 : snapshot.timeline.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'history'}
              onClick={() => setTab('history')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2.5 text-sm font-semibold border-b-2 -mb-px cursor-pointer transition-colors ${
                tab === 'history'
                  ? 'border-[var(--accent)] text-[var(--fg)]'
                  : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              <Clock size={14} strokeWidth={1.75} aria-hidden="true" />
              {t.historyTab}
            </button>
          </div>

          {tab === 'stops' && (
            <div key="train-tab-stops" className="card-reveal flex flex-col">
              {incomingTurnaround && (!scopeRange || scopeRange.startPos === 0 || showBeforeStops) && (
                <Link
                  to={`/vlak/${encodeURIComponent(incomingTurnaround.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
                  className="mb-2 py-2 px-3 rounded-[var(--radius-sm)] border border-[#14B8A6]/40 bg-[#14B8A6]/10 text-xs flex flex-wrap items-center justify-between gap-2 hover:bg-[#14B8A6]/15 transition-colors"
                >
                  <span className="text-[var(--fg)] font-medium">
                    <span style={{ color: theme === 'dark' ? '#5EEAD4' : '#0F766E' }} className="font-semibold">
                      {incomingTurnaround.confidence === 'confirmed'
                        ? lang === 'hr'
                          ? `← Dolazeća garnitura${incomingTurnaround.unitCode ? ` (${incomingTurnaround.unitCode})` : ''}`
                          : `← Incoming consist${incomingTurnaround.unitCode ? ` (${incomingTurnaround.unitCode})` : ''}`
                        : lang === 'hr'
                          ? '← Moguća dolazeća garnitura'
                          : '← Probable incoming consist'}
                    </span>
                    {': '}
                    <span className="mono font-bold">
                      {incomingTurnaround.category} {incomingTurnaround.trainNumber}
                    </span>{' '}
                    <span className="text-[var(--fg-muted)]">
                      ({incomingTurnaround.originName} → {incomingTurnaround.stationName})
                    </span>
                  </span>
                  <span className="mono text-[11px] font-semibold text-[var(--fg)] shrink-0">
                    {incomingTurnaround.hasArrived
                      ? lang === 'hr'
                        ? `stigao ${formatMinutesHHMM(incomingTurnaround.liveArrMin)}`
                        : `arrived ${formatMinutesHHMM(incomingTurnaround.liveArrMin)}`
                      : lang === 'hr'
                        ? `stiže ${formatMinutesHHMM(incomingTurnaround.liveArrMin)}`
                        : `ETA ${formatMinutesHHMM(incomingTurnaround.liveArrMin)}`}
                    {incomingTurnaround.delayMin > 0 ? ` (+${incomingTurnaround.delayMin}m)` : ''}
                  </span>
                </Link>
              )}

              {scopeRange && scopeRange.startPos > 0 && (
                <button
                  type="button"
                  onClick={() => setShowBeforeStops((v) => !v)}
                  aria-expanded={showBeforeStops}
                  className="mb-2 py-2 px-3 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-subtle)] text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] flex items-center justify-between gap-2 text-left cursor-pointer transition-colors"
                >
                  <span>
                    {showBeforeStops
                      ? lang === 'hr'
                        ? `↑ Sakrij stanice prije ukrcaja (${scopeRange.startPos})`
                        : `↑ Hide stops before boarding (${scopeRange.startPos})`
                      : lang === 'hr'
                        ? `↑ Vlak dolazi iz smjera ${snapshot.originName} (${scopeRange.startPos} stanica prije ukrcaja) · prikaži`
                        : `↑ Train approaches from ${snapshot.originName} (${scopeRange.startPos} stops before boarding) · show`}
                  </span>
                  <ChevronDown
                    size={14}
                    className="chevron-rotate shrink-0"
                    data-open={showBeforeStops}
                    aria-hidden="true"
                  />
                </button>
              )}

              {(() => {
                const primaryMutation = trainLiveMutation.mutations[0] ?? null;
                const handoverPos =
                  primaryMutation?.transferStopId
                    ? snapshot.timeline.findIndex(
                        (s) => s.stopId === primaryMutation.transferStopId,
                      )
                    : -1;
                return snapshot.timeline.map((stop, idx) => {
                const isBeforeScope = Boolean(scopeRange && idx < scopeRange.startPos);
                const isAfterScope = Boolean(scopeRange && idx > scopeRange.endPos);
                const outOfScope = isBeforeScope || isAfterScope;
                if (isBeforeScope && !showBeforeStops) return null;
                if (isAfterScope && !showAfterStops) return null;

                const isSuperseded = Boolean(
                  primaryMutation &&
                    ((primaryMutation.kind === 'replaced_whole_leg') ||
                      ((primaryMutation.kind === 'split_bus_then_train' ||
                        primaryMutation.kind === 'split_midroute_pickup') &&
                        handoverPos >= 0 &&
                        idx > handoverPos) ||
                      (primaryMutation.kind === 'split_train_then_bus' &&
                        handoverPos >= 0 &&
                        idx < handoverPos)),
                );
                const isFirstSuperseded =
                  isSuperseded &&
                  ((handoverPos >= 0 &&
                    (primaryMutation?.kind === 'split_bus_then_train' ||
                      primaryMutation?.kind === 'split_midroute_pickup') &&
                    idx === handoverPos + 1) ||
                    (idx === 0 &&
                      (primaryMutation?.kind === 'split_train_then_bus' ||
                        primaryMutation?.kind === 'replaced_whole_leg')));

                const isPassed = !isSuperseded && stop.status === 'passed';
                const isCurrent = !isSuperseded && stop.status === 'current';
                const isFinalStop = idx === snapshot.timeline.length - 1;
                const isBoard = Boolean(scopeRange && idx === scopeRange.startPos);
                const isAlight = Boolean(scopeRange && idx === scopeRange.endPos);
                const isBusStop = !isSuperseded && busStopIds.has(stop.stopId);
                const shownEstMin = isFinalStop ? stop.estimatedArrMin : stop.estimatedDepMin;
                const shownSchedMin = isFinalStop ? stop.scheduledArrMin : stop.scheduledDepMin;
                const shownDelayMin = isSuperseded ? 0 : Math.round(shownEstMin - shownSchedMin);
                const isConfirmedReached = Boolean(
                  !isSuperseded && stop.confirmed && (isPassed || isCurrent),
                );
                const isUnconfirmedPast = Boolean(
                  !isSuperseded && isPassed && !stop.confirmed && snapshot.isLiveConfirmed,
                );
                const hasLaterConfirmedDelay =
                  isUnconfirmedPast &&
                  shownDelayMin === 0 &&
                  ((snapshot.confirmedLastStopDelayMin !== null &&
                    Math.abs(snapshot.confirmedLastStopDelayMin) >= 5) ||
                    snapshot.timeline
                      .slice(idx + 1)
                      .some((later) => later.confirmed && Math.abs(later.delayMin) >= 5));
                const isEstimatedPast = isUnconfirmedPast && shownDelayMin !== 0;
                let prevConfirmedDelayMin: number | null = null;
                if (isConfirmedReached) {
                  for (let p = idx - 1; p >= 0; p--) {
                    const prevSt = snapshot.timeline[p];
                    if (prevSt.confirmed && (prevSt.status === 'passed' || prevSt.status === 'current')) {
                      prevConfirmedDelayMin = prevSt.delayMin;
                      break;
                    }
                  }
                }
                const confirmedSegmentDelta =
                  prevConfirmedDelayMin !== null ? stop.delayMin - prevConfirmedDelayMin : null;

                const prevStop = idx > 0 ? snapshot.timeline[idx - 1] : null;
                const prevShownDelayMin = prevStop
                  ? Math.round(prevStop.estimatedDepMin - prevStop.scheduledDepMin)
                  : null;
                const delayChangedHere =
                  prevShownDelayMin === null || shownDelayMin !== prevShownDelayMin;
                // Only show strikethrough + ±Xm on meaningful points (confirmed stops, delay transitions
                // like layover recovery +7m -> +4m, boarding/alighting stops, and final destination)
                // so long lists stay clean instead of repeating "+4m" on every single row!
                const showDelayDetail =
                  !isSuperseded &&
                  shownDelayMin !== 0 &&
                  (isConfirmedReached || delayChangedHere || isFinalStop || isBoard || isAlight);

                const stopToneColor = isSuperseded
                  ? null
                  : isConfirmedReached
                  ? getPunctualityHex(
                      classifyPunctuality(stop.delayMin, true, false),
                      theme === 'dark',
                      cvdMode,
                    )
                  : shownDelayMin !== 0
                    ? getPunctualityHex(
                        classifyPunctuality(shownDelayMin, false, false),
                        theme === 'dark',
                        cvdMode,
                      )
                    : null;

                return (
                  <div
                    key={`${stop.stopId}-${idx}`}
                    className={`grid grid-cols-[60px_22px_1fr_auto] gap-2.5 items-stretch ${
                      outOfScope || isSuperseded ? 'opacity-50' : ''
                    }`}
                  >
                    <div
                      className="py-2 mono text-right"
                      title={
                        isSuperseded && primaryMutation?.replacementTrainNumber
                          ? lang === 'hr'
                            ? `Vlak ${snapshot.trainNumber} danas ne vozi na ovoj dionici (nastavak vlakom ${primaryMutation.replacementTrainNumber})`
                            : `Train ${snapshot.trainNumber} does not run on this section today (replaced by train ${primaryMutation.replacementTrainNumber})`
                          : hasLaterConfirmedDelay
                          ? lang === 'hr'
                            ? `Samo po voznom redu (${formatMinutesHHMM(shownSchedMin)}): HŽPP nije potvrdio stvarni prolazak na ovoj stanici`
                            : `Timetable time only (${formatMinutesHHMM(shownSchedMin)}): HŽPP did not confirm this stop`
                          : isEstimatedPast
                            ? lang === 'hr'
                              ? `Procijenjeno na temelju potvrđenih kolodvora · redovno ${formatMinutesHHMM(shownSchedMin)} (${shownDelayMin > 0 ? '+' : ''}${shownDelayMin} min)`
                              : `Estimated from confirmed stations · scheduled ${formatMinutesHHMM(shownSchedMin)} (${shownDelayMin > 0 ? '+' : ''}${shownDelayMin} min)`
                            : shownDelayMin !== 0
                              ? lang === 'hr'
                                ? `Redovno ${formatMinutesHHMM(shownSchedMin)} (${shownDelayMin > 0 ? '+' : ''}${shownDelayMin} min)`
                                : `Scheduled ${formatMinutesHHMM(shownSchedMin)} (${shownDelayMin > 0 ? '+' : ''}${shownDelayMin} min)`
                              : undefined
                      }
                    >
                      <div
                        className={`text-sm font-semibold ${
                          isSuperseded
                            ? 'line-through text-[var(--fg-subtle)]'
                            : isCurrent
                              ? 'text-[var(--accent-text)]'
                              : isPassed
                                ? 'text-[var(--fg-subtle)]'
                                : 'text-[var(--fg)]'
                        }`}
                      >
                        {isSuperseded
                          ? formatMinutesHHMM(shownSchedMin)
                          : isEstimatedPast
                            ? `~${formatMinutesHHMM(shownEstMin)}`
                            : formatMinutesHHMM(shownEstMin)}
                      </div>
                      {showDelayDetail ? (
                        <div className="flex items-center justify-end gap-1 text-[11px]">
                          <span className="text-[var(--fg-subtle)] line-through">
                            {formatMinutesHHMM(shownSchedMin)}
                          </span>
                          <span
                            className="font-semibold"
                            style={{
                              color:
                                stopToneColor ??
                                (shownDelayMin > 0 ? 'var(--status-danger)' : 'var(--status-ok)'),
                            }}
                          >
                            {shownDelayMin > 0 ? `+${shownDelayMin}m` : `${shownDelayMin}m`}
                          </span>
                        </div>
                      ) : stop.typicalTimeMin !== null &&
                        stop.typicalTimeMin !== undefined &&
                        stop.typicalDeltaMin !== undefined &&
                        ((shownDelayMin === 0 && Math.abs(stop.typicalDeltaMin) >= 2) ||
                          (shownDelayMin !== 0 &&
                            snapshot.learnedSamples >= 10 &&
                            Math.abs(stop.typicalDeltaMin) >= 3)) ? (
                        <div
                          className="text-[10px] text-[var(--fg-subtle)]"
                          title={
                            lang === 'hr'
                              ? 'Višetjedni povijesni prosjek prethodnih vožnji. Uvijek dođi na stanicu po službenom vremenu gore.'
                              : 'Multi-week historical average from prior runs. Always arrive by the official time above.'
                          }
                        >
                          {lang === 'hr' ? 'obično ~' : 'typ. ~'}
                          {formatMinutesHHMM(stop.typicalTimeMin)}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex flex-col items-center">
                      <div
                        className="w-0.5 flex-1"
                        style={{
                          backgroundColor:
                            idx === 0
                              ? 'transparent'
                              : outOfScope || isSuperseded
                                ? 'var(--border)'
                                : isBusStop
                                  ? 'var(--status-warn)'
                                  : isPassed || isCurrent
                                    ? 'var(--accent)'
                                    : 'var(--border-strong)',
                        }}
                      />
                      <div
                        className="w-2.5 h-2.5 rounded-full shrink-0 border-2"
                        style={{
                          borderColor:
                            outOfScope || isSuperseded
                              ? 'var(--border-strong)'
                              : isConfirmedReached && stopToneColor
                                ? stopToneColor
                                : isBusStop
                                  ? 'var(--status-warn)'
                                  : isCurrent || isPassed || isBoard || isAlight
                                    ? 'var(--accent)'
                                    : 'var(--border-strong)',
                          backgroundColor:
                            isSuperseded
                              ? 'var(--bg)'
                              : isConfirmedReached && stopToneColor
                                ? stopToneColor
                                : isCurrent || isBoard || isAlight
                                  ? isBusStop
                                    ? 'var(--status-warn)'
                                    : 'var(--accent)'
                                  : 'var(--bg)',
                        }}
                      />
                      <div
                        className="w-0.5 flex-1"
                        style={{
                          backgroundColor:
                            idx === snapshot.timeline.length - 1
                              ? 'transparent'
                              : outOfScope ||
                                  isSuperseded ||
                                  (handoverPos >= 0 &&
                                    (primaryMutation?.kind === 'split_bus_then_train' ||
                                      primaryMutation?.kind === 'split_midroute_pickup') &&
                                    idx === handoverPos)
                                ? 'var(--border)'
                                : isBusStop
                                  ? 'var(--status-warn)'
                                  : isPassed
                                    ? 'var(--accent)'
                                    : 'var(--border-strong)',
                        }}
                      />
                    </div>

                    <div className="py-2 border-b border-[var(--border)] min-w-0 flex flex-col justify-center">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <Link
                          to={`/kolodvor/${encodeURIComponent(stop.stopId)}`}
                          className={`text-sm hover:underline truncate ${
                            isCurrent || isBoard || isAlight
                              ? 'font-bold text-[var(--fg)]'
                              : isPassed
                                ? 'text-[var(--fg-subtle)]'
                                : 'font-medium text-[var(--fg)]'
                          }`}
                        >
                          {stop.stopName}
                        </Link>
                        {isFirstSuperseded && primaryMutation?.replacementTrainNumber && (
                          <Link
                            to={`/vlak/${encodeURIComponent(primaryMutation.replacementTrainNumber)}?date=${encodeURIComponent(dateStr)}`}
                            className="mono text-[10px] font-semibold px-1.5 py-0.5 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] hover:underline shrink-0"
                          >
                            {lang === 'hr'
                              ? `Ne vozi · vlak ${primaryMutation.replacementTrainNumber} →`
                              : `Not running · train ${primaryMutation.replacementTrainNumber} →`}
                          </Link>
                        )}
                        {trainLiveMutation.mutations.some(
                          (m) => m.transferStopId === stop.stopId,
                        ) && (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-[var(--status-danger-soft)] text-[var(--status-danger)] shrink-0">
                            {(() => {
                              const m = trainLiveMutation.mutations.find(
                                (x) => x.transferStopId === stop.stopId,
                              )!;
                              if (m.kind === 'split_train_then_bus') {
                                return lang === 'hr'
                                  ? `Presjedanje: ${m.replacementTrainNumber} → bus`
                                  : `Transfer: ${m.replacementTrainNumber} → bus`;
                              }
                              if (m.kind === 'split_bus_then_train') {
                                return lang === 'hr'
                                  ? `Presjedanje: bus → vlak ${m.replacementTrainNumber}`
                                  : `Transfer: bus → train ${m.replacementTrainNumber}`;
                              }
                              return lang === 'hr'
                                ? `Nastavak vlakom ${m.replacementTrainNumber}`
                                : `Continue on train ${m.replacementTrainNumber}`;
                            })()}
                          </span>
                        )}
                        {isConfirmedReached && stopToneColor ? (
                          <span
                            className="mono text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0"
                            style={{
                              color: stopToneColor,
                              backgroundColor: `${stopToneColor}1F`,
                            }}
                            title={
                              confirmedSegmentDelta !== null && Math.abs(confirmedSegmentDelta) >= 2
                                ? lang === 'hr'
                                  ? `Službeno potvrđeno (HŽPP) · promjena od zadnje potvrde: ${confirmedSegmentDelta > 0 ? `+${confirmedSegmentDelta}` : confirmedSegmentDelta} min`
                                  : `Officially confirmed (HŽPP) · change since last confirmation: ${confirmedSegmentDelta > 0 ? `+${confirmedSegmentDelta}` : confirmedSegmentDelta} min`
                                : lang === 'hr'
                                  ? 'Službeno potvrđeno (HŽPP)'
                                  : 'Officially confirmed (HŽPP)'
                            }
                          >
                            ✓{' '}
                            {stop.delayMin === 0
                              ? '0m'
                              : stop.delayMin > 0
                                ? `+${stop.delayMin}m`
                                : `${stop.delayMin}m`}
                            {confirmedSegmentDelta !== null && Math.abs(confirmedSegmentDelta) >= 2 && (
                              <span className="ml-1 opacity-75 font-normal">
                                ({confirmedSegmentDelta > 0 ? `+${confirmedSegmentDelta}` : `−${Math.abs(confirmedSegmentDelta)}`})
                              </span>
                            )}
                          </span>
                        ) : hasLaterConfirmedDelay ? (
                          <span
                            className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-[var(--surface-subtle)] text-[var(--fg-subtle)] border border-[var(--border)] shrink-0"
                            title={
                              lang === 'hr'
                                ? 'Vrijeme iz voznog reda (HŽPP nije poslao potvrdu polaska/prolaska na ovoj stanici)'
                                : 'Timetable time only (HŽPP did not report a live confirmation at this stop)'
                            }
                          >
                            {lang === 'hr' ? 'po VR' : 'sched.'}
                          </span>
                        ) : null}
                        {isBusStop && (
                          <span className="mono text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[var(--status-warn-soft)] text-[var(--status-warn)] shrink-0">
                            BUS
                          </span>
                        )}
                        {isBoard && (
                          <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-text)] shrink-0">
                            {lang === 'hr' ? 'Ukrcaj' : 'Board'}
                          </span>
                        )}
                        {isAlight && (
                          <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-text)] shrink-0">
                            {lang === 'hr' ? 'Silazak' : 'Alight'}
                          </span>
                        )}
                      </div>
                      {(() => {
                        const holdInfo = stationHolds?.byPos.get(idx);
                        if (!holdInfo) return null;
                        return (
                          <StationHoldBadge
                            hold={holdInfo}
                            dateStr={dateStr}
                            isCurrent={isCurrent}
                            isPassed={isPassed}
                            lang={lang}
                          />
                        );
                      })()}
                    </div>

                    <div
                      className="py-2 border-b border-[var(--border)] text-right mono text-xs text-[var(--fg-subtle)]"
                      title={
                        stop.learnedSegmentSpeedKmh && stop.segmentSpeedKmh
                          ? lang === 'hr'
                            ? `Po voznom redu: ${stop.segmentSpeedKmh} km/h · Stvarni prosjek dionice: ~${stop.learnedSegmentSpeedKmh} km/h`
                            : `Scheduled: ${stop.segmentSpeedKmh} km/h · Learned actual average: ~${stop.learnedSegmentSpeedKmh} km/h`
                          : undefined
                      }
                    >
                      <div>{stop.segmentSpeedKmh ? `${stop.segmentSpeedKmh} km/h` : '—'}</div>
                      {stop.learnedSegmentSpeedKmh ? (
                        <div className="text-[10px] text-[var(--fg-muted)]">
                          ~{stop.learnedSegmentSpeedKmh} km/h
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              });
              })()}

              {scopeRange && scopeRange.endPos < snapshot.timeline.length - 1 && (
                <button
                  type="button"
                  onClick={() => setShowAfterStops((v) => !v)}
                  aria-expanded={showAfterStops}
                  className="mt-2 py-2 px-3 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-subtle)] text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] flex items-center justify-between gap-2 text-left cursor-pointer transition-colors"
                >
                  <span>
                    {showAfterStops
                      ? lang === 'hr'
                        ? `↓ Sakrij stanice nakon silaska (${snapshot.timeline.length - 1 - scopeRange.endPos})`
                        : `↓ Hide stops after alighting (${snapshot.timeline.length - 1 - scopeRange.endPos})`
                      : lang === 'hr'
                        ? `↓ Vlak nastavlja prema ${snapshot.destinationName} (${snapshot.timeline.length - 1 - scopeRange.endPos} stanica nakon silaska) · prikaži`
                        : `↓ Train continues to ${snapshot.destinationName} (${snapshot.timeline.length - 1 - scopeRange.endPos} stops after alighting) · show`}
                  </span>
                  <ChevronDown
                    size={14}
                    className="chevron-rotate shrink-0"
                    data-open={showAfterStops}
                    aria-hidden="true"
                  />
                </button>
              )}
            </div>
          )}

          {tab === 'history' && (() => {
            const activeDist =
              historyWindow === '7d'
                ? (history?.stats7d ?? history?.stats30d ?? null)
                : (history?.stats30d ?? history?.stats7d ?? null);
            const has7d = Boolean(history?.stats7d && history.stats7d.sampleCount > 0);
            const has30d = Boolean(history?.stats30d && history.stats30d.sampleCount > 0);
            const distRows = activeDist
              ? [
                  {
                    key: 'onTime',
                    label: lang === 'hr' ? 'Na vrijeme' : 'On time',
                    pct: activeDist.buckets.onTime,
                    barColor: 'var(--status-ok)',
                  },
                  {
                    key: 'd1_5',
                    label: '+1-5 min',
                    pct: activeDist.buckets.d1_5,
                    barColor: 'var(--accent)',
                  },
                  {
                    key: 'd6_15',
                    label: '+6-15 min',
                    pct: activeDist.buckets.d6_15,
                    barColor: 'var(--status-warn)',
                  },
                  {
                    key: 'd16_30',
                    label: '+16-30 min',
                    pct: activeDist.buckets.d16_30,
                    barColor: getPunctualityHex('minor_delay', theme === 'dark', cvdMode),
                  },
                  {
                    key: 'd30Plus',
                    label: '> 30 min',
                    pct: activeDist.buckets.d30Plus,
                    barColor: 'var(--status-danger)',
                  },
                ]
              : [];

            return (
              <div key="train-tab-history" className="card-reveal flex flex-col gap-4">
                <p className="text-xs text-[var(--fg-subtle)]">{t.historyNoticeOnlyNote}</p>

                {activeDist && activeDist.sampleCount > 0 && (
                  <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3.5 sm:p-4 flex flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold text-[var(--fg)]">
                          {lang === 'hr' ? 'Raspodjela kašnjenja' : 'Delay distribution'}
                        </div>
                        <div className="text-[11px] text-[var(--fg-subtle)]">
                          {lang === 'hr'
                            ? `${activeDist.sampleCount} praćenih vožnji`
                            : `${activeDist.sampleCount} tracked runs`}
                        </div>
                      </div>
                      {(has7d || has30d) && (
                        <div
                          role="group"
                          aria-label={lang === 'hr' ? 'Vremenski raspon' : 'Time window'}
                          className="inline-flex rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] p-0.5 text-[11px]"
                        >
                          <button
                            type="button"
                            disabled={!has7d}
                            onClick={() => setHistoryWindow('7d')}
                            className={`px-2 py-1 rounded-[calc(var(--radius-sm)-2px)] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                              (historyWindow === '7d' && has7d) || (!has30d && has7d)
                                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                            }`}
                          >
                            {lang === 'hr' ? '7 dana' : '7 days'}
                          </button>
                          <button
                            type="button"
                            disabled={!has30d}
                            onClick={() => setHistoryWindow('30d')}
                            className={`px-2 py-1 rounded-[calc(var(--radius-sm)-2px)] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                              (historyWindow === '30d' && has30d) || (!has7d && has30d)
                                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
                            }`}
                          >
                            {lang === 'hr' ? '30 dana' : '30 days'}
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2">
                        <div className="text-[11px] text-[var(--fg-subtle)]">
                          {lang === 'hr' ? 'Medijan (P50)' : 'Median (P50)'}
                        </div>
                        <div className="mono text-sm font-bold text-[var(--fg)] mt-0.5">
                          {activeDist.medianDelayMin > 0 ? `+${activeDist.medianDelayMin} min` : '0 min'}
                        </div>
                      </div>
                      <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2">
                        <div className="text-[11px] text-[var(--fg-subtle)]">
                          {lang === 'hr' ? '90% vožnji (P90)' : '90% of runs (P90)'}
                        </div>
                        <div className="mono text-sm font-bold text-[var(--status-warn)] mt-0.5">
                          {activeDist.p90DelayMin > 0 ? `+${activeDist.p90DelayMin} min` : '0 min'}
                        </div>
                      </div>
                      <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2">
                        <div className="text-[11px] text-[var(--fg-subtle)]">
                          {lang === 'hr' ? 'Kasni' : 'Delayed'}
                        </div>
                        <div className="mono text-sm font-bold text-[var(--fg)] mt-0.5">
                          {activeDist.latePercent}%
                        </div>
                      </div>
                      <div className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2">
                        <div className="text-[11px] text-[var(--fg-subtle)]">
                          {lang === 'hr' ? 'Prosjek' : 'Average'}
                        </div>
                        <div className="mono text-sm font-bold text-[var(--fg)] mt-0.5">
                          {activeDist.avgDelayMin > 0 ? `+${activeDist.avgDelayMin} min` : '0 min'}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5 pt-1">
                      {distRows.map((row) => (
                        <div
                          key={row.key}
                          className="grid grid-cols-[76px_1fr_36px] items-center gap-2.5 text-xs"
                        >
                          <span className="text-[11px] text-[var(--fg-muted)]">{row.label}</span>
                          <div className="h-2 rounded-full bg-[var(--bg)] border border-[var(--border)] overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all"
                              style={{
                                width: `${row.pct > 0 ? Math.max(row.pct, 3) : 0}%`,
                                backgroundColor: row.barColor,
                              }}
                            />
                          </div>
                          <span className="mono text-[11px] text-right text-[var(--fg-muted)]">
                            {row.pct}%
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {history?.recentCompositions && history.recentCompositions.length > 0 && (
                  <div className="flex flex-col gap-1.5 pb-3 border-b border-[var(--border)]">
                    <div className="text-xs font-semibold text-[var(--fg)]">
                      {lang === 'hr'
                        ? 'Zabilježene garniture (zadnjih 30 dana)'
                        : 'Observed rolling stock (last 30 days)'}
                    </div>
                    <div className="flex flex-col">
                      {history.recentCompositions.map((c, idx) => (
                        <div
                          key={`${c.serviceDate}-${idx}`}
                          className="hairline-row py-2 flex items-center justify-between gap-3 text-xs"
                        >
                          <span className="mono text-[var(--fg-muted)] shrink-0">
                            {formatShortHumanDate(c.serviceDate, lang)}
                          </span>
                          <span className="flex-1 text-[var(--fg)] truncate">
                            {lang === 'hr' ? c.labelHr : c.labelEn}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {(!history || history.observations === 0) && !activeDist ? (
                  <div className="py-8 border-t border-b border-[var(--border)] text-sm text-[var(--fg-muted)]">
                    {t.historyEmpty}
                  </div>
                ) : history && history.observations > 0 ? (
                  <>
                    <div className="grid grid-cols-3 gap-4 py-3 border-t border-b border-[var(--border)]">
                      <div>
                        <div className="text-xs text-[var(--fg-subtle)]">
                          {lang === 'hr' ? 'Zabilježeni dani' : 'Recorded events'}
                        </div>
                        <div className="mono text-lg font-bold">{history.observations}</div>
                      </div>
                      <div>
                        <div className="text-xs text-[var(--fg-subtle)]">
                          {lang === 'hr' ? 'Prosječno kašnjenje' : 'Avg delay'}
                        </div>
                        <div className="mono text-lg font-bold">
                          {history.avgDelayMinutes > 0 ? `+${history.avgDelayMinutes} min` : '-'}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-[var(--fg-subtle)]">
                          {lang === 'hr' ? 'Zamjenski bus' : 'Bus replacement'}
                        </div>
                        <div className="mono text-lg font-bold">{history.busReplacementDays}</div>
                      </div>
                    </div>

                    <div className="flex flex-col">
                      {history.recent.map((row, idx) => (
                        <div
                          key={`${row.serviceDate}-${idx}`}
                          className="hairline-row py-2.5 flex items-center justify-between gap-3 text-sm"
                        >
                          <span className="mono text-xs text-[var(--fg-muted)]">
                            {formatShortHumanDate(row.serviceDate, lang)}
                          </span>
                          <span className="flex-1 truncate text-[var(--fg)]">{row.note || '-'}</span>
                          <span className="mono text-xs font-semibold text-[var(--status-warn)]">
                            {row.isReplacementBus
                              ? 'BUS'
                              : row.delayMinutes > 0
                                ? `+${row.delayMinutes} min`
                                : '-'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                ) : null}
              </div>
            );
          })()}
        </div>
      </div>
      <AlightAlarmModal
        open={alightAlarmOpen}
        lang={lang}
        stops={snapshot.timeline.map((s) => ({
          stopId: s.stopId,
          stopName: s.stopName,
          lat: s.lat,
          lon: s.lon,
          estimatedArrMin: s.estimatedArrMin,
          status: s.status,
        }))}
        defaultStopId={defaultAlightTargetStop?.stopId ?? ''}
        effectiveNowMin={effectiveNowMin}
        onboardActive={onboardActive}
        onboardCoords={onboardCoords}
        onboardError={onboardError}
        onEnableGps={() => setOnboardActive(true)}
        currentConfig={alightAlarm}
        onSave={(cfg) => {
          setAlightAlarm(cfg);
          setAlightAlarmTriggered(false);
          if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
            void Notification.requestPermission().catch(() => {});
          }
        }}
        onDelete={() => {
          setAlightAlarm(null);
          setAlightAlarmTriggered(false);
        }}
        onTestSound={playTransitChime}
        onClose={() => setAlightAlarmOpen(false)}
      />
    </main>
  );
}
