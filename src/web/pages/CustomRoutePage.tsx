import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  Bus,
  CalendarPlus,
  Check,
  Clock,
  GitBranch,
  MapPin,
  RotateCcw,
  Share2,
  TrainFront,
  Undo2,
  X,
} from 'lucide-react';
import { formatHumanDate, formatTransfersCount } from '../../lib/i18n';
import {
  addDaysToDateStr,
  formatDuration,
  formatMinutesHHMM,
} from '../../lib/transit/calendar';
import { buildJourneyIcs } from '../../lib/transit/calendarExport';
import { downloadJourneyIcs } from '../utils/downloadIcs';
import {
  buildCustomLeg,
  buildReachableCorridorLines,
  computeCustomPlanSummary,
  findCandidateDepartures,
  getInitialHubStops,
  getTopDirectionChips,
  type CandidateDeparture,
  type CustomPlannedLeg,
} from '../../lib/transit/customPlanner';
import { buildTrainTrackCoords, splitRailAndBusForSlice } from '../../lib/transit/geometry';
import { classifyPunctuality, getPunctualityHex } from '../../lib/transit/punctuality';
import { matchAlertsForTrip } from '../../lib/transit/raptor';
import type { BusBoardingPoint } from '../../lib/transit/types';
import { RailMap, type MapRouteStop, type MapTransferStop } from '../components/LazyRailMap';
import { PageSkeleton } from '../components/PageSkeleton';
import { StationAutocomplete } from '../components/StationAutocomplete';
import { useApp } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';

const LAYOVER_PRESETS = [3, 30, 60, 120, 180] as const;

export function CustomRoutePage() {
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
    clock,
    nearestStops,
  } = useApp();

  const [searchParams] = useSearchParams();
  const initialDate = searchParams.get('date') || clock.dateStr;
  const initialFromParam = searchParams.get('from');

  const [dateStr, setDateStr] = useState(initialDate);
  const [originStopIdx, setOriginStopIdx] = useState<number | null>(null);
  const [legs, setLegs] = useState<CustomPlannedLeg[]>([]);
  const [selectedCandidateKey, setSelectedCandidateKey] = useState<string | null>(null);
  const [hoveredCandidateKey, setHoveredCandidateKey] = useState<string | null>(null);
  const [targetFilterStopIdx, setTargetFilterStopIdx] = useState<number | null>(null);
  const [firstLegMinDepMode, setFirstLegMinDepMode] = useState<'now' | number>(() =>
    initialDate === clock.dateStr ? 'now' : 0,
  );
  const firstLegMinDep =
    firstLegMinDepMode === 'now'
      ? dateStr === clock.dateStr
        ? Math.max(0, clock.minutesOfDay - 10)
        : 0
      : firstLegMinDepMode;
  const setFirstLegMinDep = (val: 'now' | number) => setFirstLegMinDepMode(val);
  const [minLayoverMin, setMinLayoverMin] = useState<number>(3);
  const [copied, setCopied] = useState(false);

  const isHr = lang === 'hr';
  const isToday = dateStr === clock.dateStr;
  const tomorrowStr = addDaysToDateStr(clock.dateStr, 1);

  useDocumentTitle(isHr ? 'Složi rutu po karti' : 'Custom map route builder');

  const stops = schedule?.stops ?? [];
  const seededFromRef = useRef<string | null>(null);

  // Seed origin stop ONCE per ?from=<stopId> param so Reset/Undo can cleanly pick another origin!
  useEffect(() => {
    if (!schedule || !initialFromParam || seededFromRef.current === initialFromParam) return;
    const idx = schedule.stops.findIndex(
      (s) => s.id === initialFromParam || s.name === initialFromParam,
    );
    seededFromRef.current = initialFromParam;
    if (idx >= 0) setOriginStopIdx(idx);
  }, [schedule, initialFromParam]);

  const stopIdxById = useMemo(() => {
    const map = new Map<string, number>();
    stops.forEach((s, i) => map.set(s.id, i));
    return map;
  }, [stops]);

  const currentStopIdx = legs.length > 0 ? legs[legs.length - 1].toStopIdx : originStopIdx;
  const currentStop = currentStopIdx !== null ? stops[currentStopIdx] ?? null : null;

  const effectiveMinDepMin =
    legs.length > 0
      ? legs[legs.length - 1].arrMin + minLayoverMin
      : firstLegMinDep;

  // All direct candidate departures from currentStopIdx after effectiveMinDepMin
  const allCandidates = useMemo<CandidateDeparture[]>(() => {
    if (!schedule || currentStopIdx === null) return [];
    return findCandidateDepartures(schedule, currentStopIdx, dateStr, effectiveMinDepMin, alerts);
  }, [schedule, currentStopIdx, dateStr, effectiveMinDepMin, alerts]);

  const filteredCandidates = useMemo(() => {
    if (targetFilterStopIdx === null) return allCandidates;
    return allCandidates.filter((c) =>
      c.stopsAhead.some((st) => st.stopIdx === targetFilterStopIdx),
    );
  }, [allCandidates, targetFilterStopIdx]);

  const directionChips = useMemo(
    () => getTopDirectionChips(allCandidates, 6),
    [allCandidates],
  );

  const candidateKey = (c: CandidateDeparture) => `${c.tripIndex}:${c.depMin}`;

  const selectedCandidate = useMemo(
    () =>
      selectedCandidateKey
        ? allCandidates.find((c) => candidateKey(c) === selectedCandidateKey) ?? null
        : null,
    [allCandidates, selectedCandidateKey],
  );

  const previewCandidate = useMemo(() => {
    if (selectedCandidate) return selectedCandidate;
    if (hoveredCandidateKey) {
      return allCandidates.find((c) => candidateKey(c) === hoveredCandidateKey) ?? null;
    }
    return null;
  }, [selectedCandidate, hoveredCandidateKey, allCandidates]);

  const summary = useMemo(
    () => (schedule ? computeCustomPlanSummary(schedule, legs, dateStr) : null),
    [schedule, legs, dateStr],
  );

  // Committed route geometry (Cobalt Blue rail + Amber replacement buses)
  const committedOverlay = useMemo(() => {
    const highlightLines: [number, number][][] = [];
    const contextLines: [number, number][][] = [];
    const busLines: [number, number][][] = [];
    const busBoardingPoints: BusBoardingPoint[] = [];
    const seenBp = new Set<string>();

    if (!schedule || legs.length === 0) {
      return { highlightLines, contextLines, busLines, busBoardingPoints };
    }

    for (const leg of legs) {
      const trip = schedule.trips[leg.tripIndex];
      if (!trip) continue;
      const slice = trip.s.slice(leg.boardPos, leg.alightPos + 1);
      const matchedAlerts = matchAlertsForTrip(
        schedule,
        trip,
        slice,
        alerts,
        dateStr,
        leg.depMin,
        leg.arrMin,
      );
      const split = splitRailAndBusForSlice(schedule, railSegments, slice, matchedAlerts, false, trip.n);
      highlightLines.push(...split.highlightLines);
      busLines.push(...split.busLines);
      contextLines.push(...split.contextLines);
      for (const bp of split.busBoardingPoints) {
        if (!seenBp.has(bp.stopId)) {
          seenBp.add(bp.stopId);
          busBoardingPoints.push(bp);
        }
      }
    }

    return { highlightLines, contextLines, busLines, busBoardingPoints };
  }, [schedule, railSegments, legs, alerts, dateStr]);

  // Teal preview lines: either the selected/hovered train's exact remaining route,
  // or all directly reachable corridors from the current station!
  const previewApproachLines = useMemo<[number, number][][]>(() => {
    if (!schedule || currentStopIdx === null) return [];
    if (previewCandidate) {
      const trip = schedule.trips[previewCandidate.tripIndex];
      if (!trip) return [];
      const slice = trip.s.slice(previewCandidate.boardPos);
      const coords = buildTrainTrackCoords(schedule, railSegments, slice);
      return coords.length >= 2 ? [coords] : [];
    }
    return buildReachableCorridorLines(schedule, railSegments, filteredCandidates);
  }, [schedule, railSegments, currentStopIdx, previewCandidate, filteredCandidates]);

  // Interactive clickable map stops matching the current step
  const mapStops = useMemo<MapRouteStop[]>(() => {
    if (!schedule) return [];
    const out: MapRouteStop[] = [];
    const seen = new Set<string>();

    // Step 0: No origin yet -> show major clickable hubs across Croatia
    if (currentStopIdx === null) {
      for (const idx of getInitialHubStops(schedule)) {
        const st = schedule.stops[idx];
        if (!st || seen.has(st.id)) continue;
        seen.add(st.id);
        out.push({
          id: st.id,
          name: st.name,
          lat: st.lat,
          lon: st.lon,
          status: 'upcoming',
          isEndpoint: true,
        });
      }
      return out;
    }

    // Always include endpoints of committed legs first
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      const fromSt = schedule.stops[leg.fromStopIdx];
      const toSt = schedule.stops[leg.toStopIdx];
      if (fromSt && !seen.has(fromSt.id)) {
        seen.add(fromSt.id);
        out.push({
          id: fromSt.id,
          name: fromSt.name,
          lat: fromSt.lat,
          lon: fromSt.lon,
          timeLabel: formatMinutesHHMM(leg.depMin),
          status: 'passed',
          isEndpoint: i === 0,
        });
      }
      if (toSt && !seen.has(toSt.id)) {
        seen.add(toSt.id);
        out.push({
          id: toSt.id,
          name: toSt.name,
          lat: toSt.lat,
          lon: toSt.lon,
          timeLabel: formatMinutesHHMM(leg.arrMin),
          status: i === legs.length - 1 ? 'current' : 'passed',
          isEndpoint: true,
        });
      }
    }

    // Highlight current active hub stop
    if (currentStop && !seen.has(currentStop.id)) {
      seen.add(currentStop.id);
      out.push({
        id: currentStop.id,
        name: currentStop.name,
        lat: currentStop.lat,
        lon: currentStop.lon,
        status: 'current',
        isEndpoint: true,
      });
    }

    // Step C: Candidate train selected -> show ALL downstream stops of this train for direct map click!
    if (previewCandidate) {
      for (const st of previewCandidate.stopsAhead) {
        if (seen.has(st.stopId)) continue;
        seen.add(st.stopId);
        out.push({
          id: st.stopId,
          name: st.stopName,
          lat: st.lat,
          lon: st.lon,
          timeLabel: formatMinutesHHMM(st.arrMin),
          status: 'upcoming',
          isEndpoint: st.isHub || st.stopIdx === targetFilterStopIdx,
        });
      }
      return out;
    }

    // Step B: Choosing next train -> show reachable hubs & destinations on the map so user can click a direction!
    for (const cand of filteredCandidates) {
      for (const st of cand.stopsAhead) {
        if (!st.isHub && st.stopIdx !== targetFilterStopIdx) continue;
        if (seen.has(st.stopId)) continue;
        seen.add(st.stopId);
        out.push({
          id: st.stopId,
          name: st.stopName,
          lat: st.lat,
          lon: st.lon,
          status: 'upcoming',
          isEndpoint: st.stopIdx === targetFilterStopIdx || st.stopIdx === cand.finalStopIdx,
        });
      }
    }

    return out;
  }, [schedule, currentStopIdx, currentStop, legs, previewCandidate, filteredCandidates, targetFilterStopIdx]);

  const mapTransferStops = useMemo<MapTransferStop[]>(() => {
    if (!summary) return [];
    return summary.transfers.map((tr) => ({
      lat: tr.lat,
      lon: tr.lon,
      name: tr.stationName,
      label: `${tr.stationName} · ${formatDuration(tr.waitMin, lang)}`,
      risk: tr.risk,
    }));
  }, [summary, lang]);

  const handleDateChange = (nextDate: string) => {
    setDateStr(nextDate);
    setLegs([]);
    setSelectedCandidateKey(null);
    setHoveredCandidateKey(null);
    setTargetFilterStopIdx(null);
    setFirstLegMinDep(nextDate === clock.dateStr ? Math.max(0, clock.minutesOfDay - 10) : 0);
  };

  const handleSelectOrigin = (idx: number | null) => {
    setOriginStopIdx(idx);
    setLegs([]);
    setSelectedCandidateKey(null);
    setHoveredCandidateKey(null);
    setTargetFilterStopIdx(null);
  };

  const handleCommitAlight = (cand: CandidateDeparture, alightPos: number) => {
    if (!schedule) return;
    const leg = buildCustomLeg(schedule, cand, alightPos, dateStr, alerts);
    if (!leg) return;
    setLegs((prev) => [...prev, leg]);
    setSelectedCandidateKey(null);
    setHoveredCandidateKey(null);
    setTargetFilterStopIdx(null);
    setMinLayoverMin(3);
  };

  const handleUndo = () => {
    if (selectedCandidateKey) {
      setSelectedCandidateKey(null);
      return;
    }
    if (targetFilterStopIdx !== null) {
      setTargetFilterStopIdx(null);
      return;
    }
    if (legs.length > 0) {
      setLegs((prev) => prev.slice(0, -1));
      setSelectedCandidateKey(null);
      setHoveredCandidateKey(null);
      return;
    }
    setOriginStopIdx(null);
  };

  const handleReset = () => {
    setOriginStopIdx(null);
    setLegs([]);
    setSelectedCandidateKey(null);
    setHoveredCandidateKey(null);
    setTargetFilterStopIdx(null);
    setMinLayoverMin(3);
  };

  const handleMapStopClick = (stopId: string) => {
    const idx = stopIdxById.get(stopId);
    if (idx === undefined) return;

    // Step 0: Pick origin station straight from map
    if (currentStopIdx === null) {
      handleSelectOrigin(idx);
      return;
    }

    // Step C: Candidate train already selected -> clicking any downstream stop locks the leg!
    if (selectedCandidate) {
      const target = selectedCandidate.stopsAhead.find((st) => st.stopIdx === idx);
      if (target) {
        handleCommitAlight(selectedCandidate, target.pos);
        return;
      }
    }

    // Step B: No train selected -> clicking a reachable station filters direct departures to that station!
    if (idx !== currentStopIdx) {
      const hasDirect = allCandidates.some((c) => c.stopsAhead.some((st) => st.stopIdx === idx));
      if (hasDirect) {
        setTargetFilterStopIdx((prev) => (prev === idx ? null : idx));
      }
    }
  };

  const handleCopyLink = async () => {
    if (!summary) return;
    const fullUrl = `${window.location.origin}${summary.journeyUrl}`;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleDownloadIcs = () => {
    if (!summary || legs.length === 0) return;
    const ics = buildJourneyIcs({
      dateStr,
      fromName: legs[0].fromStopName,
      toName: legs[legs.length - 1].toStopName,
      legs: legs.map((l) => ({
        trainNumber: l.trainNumber,
        category: l.category,
        fromStopName: l.fromStopName,
        toStopName: l.toStopName,
        depMin: l.depMin,
        arrMin: l.arrMin,
        hasReplacementBus: l.hasReplacementBus,
      })),
      url: `${window.location.origin}${summary.journeyUrl}`,
    });
    const trainTag = legs.map((l) => l.trainNumber).join('-');
    downloadJourneyIcs(`kadvlak-${dateStr}-${trainTag}.ics`, ics);
  };

  if (scheduleLoading) {
    return <PageSkeleton label={t.loadingSchedule} />;
  }

  const targetFilterStop = targetFilterStopIdx !== null ? stops[targetFilterStopIdx] ?? null : null;

  const fitKey = [
    'planner',
    dateStr,
    originStopIdx ?? 'none',
    legs.map((l) => `${l.trainNumber}-${l.toStopIdx}`).join(','),
    selectedCandidateKey ?? 'nosel',
    targetFilterStopIdx ?? 'nofilt',
  ].join('|');

  const mapStepHint =
    currentStopIdx === null
      ? isHr
        ? 'Klikni polazni kolodvor na karti ili ga upiši desno.'
        : 'Click a starting station on the map or search on the right.'
      : selectedCandidate
        ? isHr
          ? `Klikni na karti (ili u listi) stanicu na kojoj silaziš s vlaka ${selectedCandidate.category} ${selectedCandidate.trainNumber}.`
          : `Click any stop on the map (or list) to hop off ${selectedCandidate.category} ${selectedCandidate.trainNumber}.`
        : targetFilterStop
          ? isHr
            ? `Prikazani su izravni vlakovi ${currentStop?.name ?? ''} → ${targetFilterStop.name}. Odaberi polazak.`
            : `Showing direct trains ${currentStop?.name ?? ''} → ${targetFilterStop.name}. Pick a departure.`
          : isHr
            ? `Tirkizno pokazuje dokle idu izravni vlakovi iz ${currentStop?.name ?? ''}. Klikni stanicu na karti ili odaberi vlak desno.`
            : `Teal shows direct lines reachable from ${currentStop?.name ?? ''}. Click a station on the map or pick a train on the right.`;

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-5">
      {/* Header + Date / Reset Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--border)]">
        <div className="flex flex-col gap-1 min-w-0">
          <div className="flex items-center gap-2">
            <GitBranch
              size={18}
              strokeWidth={2}
              className="text-[var(--accent-text)] shrink-0"
              aria-hidden="true"
            />
            <h1 className="text-xl sm:text-2xl font-bold text-[var(--fg)]">
              {isHr ? 'Složi rutu po karti' : 'Custom map route builder'}
            </h1>
          </div>
          <p className="text-xs text-[var(--fg-muted)] m-0">
            {isHr
              ? 'Odaberi polazak, vidi na karti dokle ide svaki vlak, presjedaj gdje želiš i prati cijelo putovanje uživo.'
              : 'Pick a start station, see on the map how far each train goes, chain custom transfers, and track the full journey live.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleDateChange(clock.dateStr)}
            className={`min-h-[34px] px-2.5 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
              dateStr === clock.dateStr
                ? 'border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)]'
                : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            {t.today}
          </button>
          <button
            type="button"
            onClick={() => handleDateChange(tomorrowStr)}
            className={`min-h-[34px] px-2.5 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer ${
              dateStr === tomorrowStr
                ? 'border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)]'
                : 'border-transparent text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            {t.tomorrow}
          </button>
          <input
            type="date"
            value={dateStr}
            onChange={(e) => e.target.value && handleDateChange(e.target.value)}
            aria-label={isHr ? 'Datum putovanja' : 'Travel date'}
            className="field-input !w-auto !min-h-[34px] mono text-xs cursor-pointer"
          />

          {(originStopIdx !== null || legs.length > 0) && (
            <>
              <button
                type="button"
                onClick={handleUndo}
                className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
                title={isHr ? 'Korak natrag' : 'Undo step'}
              >
                <Undo2 size={14} strokeWidth={1.75} aria-hidden="true" />
                <span className="hidden sm:inline">{isHr ? 'Natrag' : 'Undo'}</span>
              </button>
              <button
                type="button"
                onClick={handleReset}
                className="btn-ghost !min-h-[34px] !px-2.5 text-xs"
                title={isHr ? 'Kreni ispočetka' : 'Reset route'}
              >
                <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
                <span className="hidden sm:inline">{isHr ? 'Ispočetka' : 'Reset'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Main 2-Column Split: LEFT Interactive Map + RIGHT Step-by-Step Leg Builder */}
      <div className="grid grid-cols-1 lg:grid-cols-[1.15fr_1fr] gap-5 items-start">
        {/* LEFT COLUMN: Sticky Interactive Map */}
        <section className="lg:sticky lg:top-20 flex flex-col gap-2">
          <RailMap
            theme={theme}
            railNetwork={railNetwork}
            trains={[]}
            stops={mapStops}
            highlightLines={committedOverlay.highlightLines}
            contextLines={committedOverlay.contextLines}
            approachLines={previewApproachLines}
            busLines={committedOverlay.busLines}
            busBoardingPoints={committedOverlay.busBoardingPoints}
            transferStops={mapTransferStops}
            hasApproachLegend={previewApproachLines.length > 0}
            approachLegendLabel={
              previewCandidate
                ? isHr
                  ? `Ruta vlaka ${previewCandidate.category} ${previewCandidate.trainNumber}`
                  : `Route of ${previewCandidate.category} ${previewCandidate.trainNumber}`
                : isHr
                  ? 'Dostupne izravne linije'
                  : 'Directly reachable lines'
            }
            hasBusRouteLegend={committedOverlay.busLines.length > 0}
            hasContextLegend={committedOverlay.contextLines.length > 0}
            onSelectStop={handleMapStopClick}
            fitKey={fitKey}
            heightClass="h-[320px] sm:h-[380px] lg:h-[560px]"
            lang={lang}
          />
          <p className="text-xs text-[var(--fg-muted)] m-0 flex items-center gap-1.5">
            <MapPin size={13} strokeWidth={1.75} className="text-[#14B8A6] shrink-0" aria-hidden="true" />
            <span>{mapStepHint}</span>
          </p>
        </section>

        {/* RIGHT COLUMN: Locked Route Chain + Active Step Picker */}
        <section className="flex flex-col gap-4 min-w-0">
          {/* Compact 3-Step Visual Breadcrumb */}
          <ol
            aria-label={isHr ? 'Koraci slaganja rute' : 'Route builder steps'}
            className="grid grid-cols-3 gap-1.5 text-[11px] m-0 p-0 list-none"
          >
            {(
              [
                {
                  num: 1,
                  label: isHr ? 'Polazak' : 'Start',
                  active: currentStopIdx === null,
                  done: currentStopIdx !== null,
                },
                {
                  num: 2,
                  label: isHr ? 'Vlak i silazak' : 'Train & stop',
                  active: currentStopIdx !== null && legs.length === 0,
                  done: legs.length > 0,
                },
                {
                  num: 3,
                  label: isHr ? 'Dalje ili Prati' : 'Chain or Track',
                  active: legs.length > 0,
                  done: false,
                },
              ] as const
            ).map((step) => (
              <li
                key={step.num}
                className={`px-2.5 py-1.5 rounded-[var(--radius-sm)] border flex items-center gap-1.5 truncate ${
                  step.active
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                    : step.done
                      ? 'border-[var(--border)] bg-[var(--surface)] text-[var(--fg)]'
                      : 'border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--fg-subtle)]'
                }`}
              >
                <span className="mono font-bold shrink-0">
                  {step.done ? '✓' : step.num}
                </span>
                <span className="truncate">{step.label}</span>
              </li>
            ))}
          </ol>

          {/* 1. Committed Route Summary Card (appears as soon as Leg 1 is locked) */}
          {legs.length > 0 && summary && (
            <div className="rounded-[var(--radius-md)] border border-[var(--accent-border)] bg-[var(--surface)] overflow-hidden divide-y divide-[var(--border)]">
              <div className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-bold text-[var(--fg)] truncate">
                    {legs[0].fromStopName} → {legs[legs.length - 1].toStopName}
                  </div>
                  <div className="mono text-xs text-[var(--fg-muted)]">
                    {formatMinutesHHMM(legs[0].depMin)} →{' '}
                    {formatMinutesHHMM(legs[legs.length - 1].arrMin)} ·{' '}
                    {formatDuration(summary.totalDurationMin, lang)} · {summary.totalDistanceKm} km
                    {' · '}
                    {formatTransfersCount(summary.transfers.length, lang)}
                  </div>
                </div>
                <span className="mono text-[11px] text-[var(--fg-subtle)] shrink-0">
                  {formatHumanDate(dateStr, lang)}
                </span>
              </div>

              {/* Locked legs chain */}
              <div className="divide-y divide-[var(--border)]">
                {legs.map((leg, idx) => {
                  const trAfter = summary.transfers[idx] ?? null;
                  return (
                    <div key={`${leg.trainNumber}-${idx}`} className="px-3.5 py-2 text-xs flex flex-col gap-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="mono text-[10px] font-bold w-4 h-4 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)] inline-flex items-center justify-center shrink-0">
                            {idx + 1}
                          </span>
                          <span className="mono font-bold text-[var(--accent-text)] shrink-0">
                            {leg.category} {leg.trainNumber}
                          </span>
                          <span className="font-medium text-[var(--fg)] truncate">
                            {leg.fromStopName} → {leg.toStopName}
                          </span>
                          {leg.hasReplacementBus && (
                            <span className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded text-[10px] font-semibold bg-[var(--status-warn-soft)] text-[var(--status-warn)] shrink-0">
                              <Bus size={10} strokeWidth={2} aria-hidden="true" />
                              BUS
                            </span>
                          )}
                        </div>
                        <span className="mono text-[var(--fg-muted)] shrink-0">
                          {formatMinutesHHMM(leg.depMin)} → {formatMinutesHHMM(leg.arrMin)} (
                          {formatDuration(leg.durationMin, lang)})
                        </span>
                      </div>

                      {trAfter && (
                        <div className="pl-5 text-[11px] text-[var(--fg-muted)] flex items-center gap-1.5">
                          <Clock size={11} strokeWidth={1.75} className="text-[#14B8A6] shrink-0" aria-hidden="true" />
                          <span>
                            {isHr ? 'Presjedanje u' : 'Transfer at'}{' '}
                            <strong className="text-[var(--fg)]">{trAfter.stationName}</strong>
                            {' · '}
                            <span className="mono font-semibold text-[var(--fg)]">
                              {formatDuration(trAfter.waitMin, lang)}
                            </span>
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Action bar: launch full /putovanje live view or copy shareable URL */}
              <div className="px-3.5 py-2.5 bg-[var(--surface-subtle)] flex flex-wrap items-center gap-2">
                <Link
                  to={summary.journeyUrl}
                  className="btn-primary !min-h-[38px] !px-3.5 text-xs flex-1 sm:flex-none"
                >
                  <TrainFront size={14} strokeWidth={2} aria-hidden="true" />
                  <span>{isHr ? 'Prati cijelo putovanje →' : 'Track full journey →'}</span>
                </Link>
                <button
                  type="button"
                  onClick={handleDownloadIcs}
                  className="btn-ghost !min-h-[38px] !px-3 text-xs"
                  title={isHr ? 'Dodaj putovanje u kalendar (.ics)' : 'Add journey to calendar (.ics)'}
                >
                  <CalendarPlus size={14} strokeWidth={1.75} aria-hidden="true" />
                  <span>{isHr ? 'Kalendar' : 'Calendar'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleCopyLink}
                  className="btn-ghost !min-h-[38px] !px-3 text-xs"
                >
                  {copied ? (
                    <Check size={14} strokeWidth={2} className="text-[var(--status-ok)]" aria-hidden="true" />
                  ) : (
                    <Share2 size={14} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <span>{copied ? t.copiedLink : t.share}</span>
                </button>
              </div>
            </div>
          )}

          {/* 2. Step 0: Pick Starting Station */}
          {currentStopIdx === null ? (
            <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-4 flex flex-col gap-3">
              <div className="text-sm font-bold text-[var(--fg)]">
                {isHr ? 'Korak 1 · Odakle krećeš?' : 'Step 1 · Where are you starting?'}
              </div>
              <StationAutocomplete
                id="planner-origin-input"
                label={isHr ? 'Polazni kolodvor' : 'Starting station'}
                placeholder={t.fromPlaceholder}
                stops={stops}
                selectedIdx={originStopIdx}
                onSelect={(idx) => handleSelectOrigin(idx)}
              />

              {nearestStops.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-[var(--fg-subtle)]">{t.nearestLabel}:</span>
                  <button
                    type="button"
                    onClick={() => handleSelectOrigin(nearestStops[0].stopIdx)}
                    className="px-2.5 py-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] text-[var(--fg)] hover:border-[var(--border-strong)] cursor-pointer font-medium"
                  >
                    {nearestStops[0].stop.name}{' '}
                    <span className="mono text-[var(--fg-subtle)]">
                      ({nearestStops[0].distanceKm} km)
                    </span>
                  </button>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
                <span className="text-[var(--fg-subtle)]">
                  {isHr ? 'Česta čvorišta:' : 'Major hubs:'}
                </span>
                {['Zagreb Glavni kolodvor', 'Varaždin', 'Koprivnica', 'Osijek', 'Vinkovci', 'Rijeka', 'Split'].map(
                  (hubName) => {
                    const idx = stops.findIndex((s) => s.name === hubName);
                    if (idx < 0) return null;
                    return (
                      <button
                        key={hubName}
                        type="button"
                        onClick={() => handleSelectOrigin(idx)}
                        className="px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:border-[var(--border-strong)] cursor-pointer"
                      >
                        {hubName === 'Zagreb Glavni kolodvor' ? 'Zagreb GK' : hubName}
                      </button>
                    );
                  },
                )}
              </div>
            </div>
          ) : selectedCandidate ? (
            /* 3. Step C: Candidate Train Selected -> Pick Alighting / Transfer Stop */
            <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col">
              <div className="px-3.5 py-3 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    onClick={() => setSelectedCandidateKey(null)}
                    className="btn-ghost !min-h-[30px] !px-2 text-xs shrink-0"
                  >
                    <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                    <span>{isHr ? 'Vlakovi' : 'Trains'}</span>
                  </button>
                  <span className="mono text-xs font-bold px-2 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-fg)] shrink-0">
                    {selectedCandidate.category} {selectedCandidate.trainNumber}
                  </span>
                  <span className="text-xs font-semibold text-[var(--fg)] truncate">
                    {currentStop?.name} ({formatMinutesHHMM(selectedCandidate.depMin)}) →{' '}
                    {selectedCandidate.finalStopName}
                  </span>
                </div>
              </div>

              <div className="px-3.5 py-2 bg-[var(--surface-subtle)] border-b border-[var(--border)] text-xs text-[var(--fg-muted)]">
                {isHr
                  ? `Odaberi kolodvor/stajalište dokle ideš ovim vlakom (${selectedCandidate.stopsAhead.length} stanica naprijed):`
                  : `Pick where to get off or transfer (${selectedCandidate.stopsAhead.length} stops ahead):`}
              </div>

              <div className="max-h-[420px] overflow-y-auto divide-y divide-[var(--border)]">
                {selectedCandidate.stopsAhead.map((st) => {
                  const legDur = Math.max(1, st.arrMin - selectedCandidate.depMin);
                  return (
                    <button
                      key={`${st.stopId}-${st.pos}`}
                      type="button"
                      onClick={() => handleCommitAlight(selectedCandidate, st.pos)}
                      className="w-full px-3.5 py-2.5 text-left flex items-center justify-between gap-3 hover:bg-[var(--surface-hover)] cursor-pointer transition-colors"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            st.isHub ? 'bg-[#14B8A6]' : 'bg-[var(--border-strong)]'
                          }`}
                          aria-hidden="true"
                        />
                        <span
                          className={`text-sm truncate ${
                            st.isHub ? 'font-bold text-[var(--fg)]' : 'font-medium text-[var(--fg)]'
                          }`}
                        >
                          {st.stopName}
                        </span>
                        {st.isHub && (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[#14B8A6]/15 text-[#14B8A6] shrink-0">
                            {isHr ? 'Čvorište' : 'Hub'}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0 mono text-xs">
                        <span className="text-[var(--fg-subtle)]">{formatDuration(legDur, lang)}</span>
                        <span className="font-bold text-[var(--fg)]">
                          {formatMinutesHHMM(st.arrMin)}
                        </span>
                        <ArrowRight size={13} strokeWidth={2} className="text-[var(--accent-text)]" aria-hidden="true" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            /* 4. Step B: Pick Next Train Departing from Current Stop */
            <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col">
              <div className="px-3.5 py-3 border-b border-[var(--border)] flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-bold text-[var(--fg)]">
                    {legs.length === 0
                      ? isHr
                        ? `Korak 2 · Polasci iz ${currentStop?.name ?? ''}`
                        : `Step 2 · Departures from ${currentStop?.name ?? ''}`
                      : isHr
                        ? `Dionica ${legs.length + 1} · Nastavak iz ${currentStop?.name ?? ''}`
                        : `Leg ${legs.length + 1} · Continue from ${currentStop?.name ?? ''}`}
                  </div>
                  <span className="mono text-xs text-[var(--fg-subtle)]">
                    {filteredCandidates.length}{' '}
                    {isHr ? 'vlakova' : 'trains'}
                  </span>
                </div>

                {/* Time / Layover filter presets */}
                {legs.length === 0 ? (
                  <div className="flex flex-wrap items-center gap-1">
                    {(isToday
                      ? ([
                          ['now', isHr ? 'Od sada' : 'From now'],
                          [0, isHr ? 'Cijeli dan' : 'Full day'],
                          [300, '05:00+'],
                          [720, '12:00+'],
                          [1020, '17:00+'],
                        ] as const)
                      : ([
                          [0, isHr ? 'Cijeli dan' : 'Full day'],
                          [300, '05:00+'],
                          [720, '12:00+'],
                          [1020, '17:00+'],
                        ] as const)
                    ).map(([m, label]) => (
                      <button
                        key={label}
                        type="button"
                        onClick={() => setFirstLegMinDep(m)}
                        className={`min-h-[30px] px-2 rounded-[var(--radius-sm)] text-xs font-medium border cursor-pointer transition-colors ${
                          firstLegMinDepMode === m
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                            : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-[11px] text-[var(--fg-subtle)] mr-1">
                      {isHr ? 'Min. pauza:' : 'Min. layover:'}
                    </span>
                    {LAYOVER_PRESETS.map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setMinLayoverMin(m)}
                        className={`min-h-[30px] px-2 rounded-[var(--radius-sm)] mono text-xs font-medium border cursor-pointer transition-colors ${
                          minLayoverMin === m
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                            : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                        }`}
                      >
                        {m < 60 ? `≥${m}m` : `≥${m / 60}h`}
                      </button>
                    ))}
                  </div>
                )}

                {/* Quick outgoing direction chips (huge clarity win on busy hubs & mobile!) */}
                {directionChips.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setTargetFilterStopIdx(null)}
                      className={`min-h-[28px] px-2 rounded-[var(--radius-sm)] text-[11px] font-medium border cursor-pointer transition-colors ${
                        targetFilterStopIdx === null
                          ? 'border-[#14B8A6] bg-[#14B8A6]/15 text-[var(--fg)] font-semibold'
                          : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                      }`}
                    >
                      {isHr ? 'Svi smjerovi' : 'All'} ({allCandidates.length})
                    </button>
                    {directionChips.map((chip) => {
                      const isSel = targetFilterStopIdx === chip.stopIdx;
                      const shortName =
                        chip.stopName === 'Zagreb Glavni kolodvor' ? 'Zagreb GK' : chip.stopName;
                      return (
                        <button
                          key={chip.stopId}
                          type="button"
                          onClick={() =>
                            setTargetFilterStopIdx(isSel ? null : chip.stopIdx)
                          }
                          className={`min-h-[28px] px-2 rounded-[var(--radius-sm)] text-[11px] font-medium border cursor-pointer transition-colors ${
                            isSel
                              ? 'border-[#14B8A6] bg-[#14B8A6]/15 text-[var(--fg)] font-semibold'
                              : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                          }`}
                        >
                          → {shortName}{' '}
                          <span className="mono opacity-75">({chip.trainCount})</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Optional direction / target station filter */}
                {targetFilterStop ? (
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[#14B8A6]/45 bg-[#14B8A6]/10 text-xs">
                    <span className="font-medium text-[var(--fg)] truncate">
                      {isHr ? 'Smjer / silazak:' : 'Towards:'}{' '}
                      <strong>{targetFilterStop.name}</strong>
                    </span>
                    <button
                      type="button"
                      onClick={() => setTargetFilterStopIdx(null)}
                      className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer shrink-0"
                    >
                      <X size={13} strokeWidth={2} aria-hidden="true" />
                      <span>{isHr ? 'Očisti' : 'Clear'}</span>
                    </button>
                  </div>
                ) : (
                  <StationAutocomplete
                    id="planner-direction-filter"
                    label=""
                    placeholder={
                      isHr
                        ? 'Filtriraj po stanici na ruti (ili klikni na karti)…'
                        : 'Filter by stop along route (or click on map)…'
                    }
                    stops={stops}
                    selectedIdx={targetFilterStopIdx}
                    onSelect={(idx) => setTargetFilterStopIdx(idx)}
                  />
                )}
              </div>

              {/* Candidate departures list */}
              {filteredCandidates.length === 0 ? (
                <div className="p-4 text-xs text-[var(--fg-muted)] flex flex-col gap-2.5">
                  <span>
                    {legs.length === 0 && isToday && firstLegMinDep > 0
                      ? isHr
                        ? 'Nema više polazaka danas iz ovog kolodvora nakon odabranog vremena.'
                        : 'No more departures today from this station after the selected time.'
                      : isHr
                        ? 'Nema daljnjih polazaka iz ovog kolodvora za odabrano vrijeme/filter.'
                        : 'No further departures from this station for the selected time/filter.'}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {targetFilterStopIdx !== null && (
                      <button
                        type="button"
                        onClick={() => setTargetFilterStopIdx(null)}
                        className="btn-ghost !min-h-[34px] text-xs"
                      >
                        {isHr ? 'Prikaži sve smjerove' : 'Show all directions'}
                      </button>
                    )}
                    {legs.length === 0 && firstLegMinDep > 0 && (
                      <button
                        type="button"
                        onClick={() => setFirstLegMinDep(0)}
                        className="btn-ghost !min-h-[34px] text-xs"
                      >
                        {isHr ? 'Prikaži cijeli dan' : 'Show full day'}
                      </button>
                    )}
                    {legs.length === 0 && isToday && (
                      <button
                        type="button"
                        onClick={() => handleDateChange(tomorrowStr)}
                        className="btn-primary !min-h-[34px] text-xs"
                      >
                        {isHr ? 'Prebaci na sutra →' : 'Switch to tomorrow →'}
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="max-h-[430px] overflow-y-auto divide-y divide-[var(--border)]">
                  {filteredCandidates.map((cand) => {
                    const key = candidateKey(cand);
                    const liveDelay = isToday ? liveByTrain[cand.trainNumber]?.delayMinutes ?? null : null;
                    const waitBefore =
                      legs.length > 0 ? Math.round(cand.depMin - legs[legs.length - 1].arrMin) : null;
                    const targetStopMatch =
                      targetFilterStopIdx !== null
                        ? cand.stopsAhead.find((s) => s.stopIdx === targetFilterStopIdx) ?? null
                        : null;

                    return (
                      <div
                        key={key}
                        onMouseEnter={() => setHoveredCandidateKey(key)}
                        onMouseLeave={() =>
                          setHoveredCandidateKey((cur) => (cur === key ? null : cur))
                        }
                        className="px-3.5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-[var(--surface-hover)] transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedCandidateKey(key)}
                          className="flex-1 min-w-0 text-left flex items-center gap-3 cursor-pointer"
                        >
                          <div className="flex flex-col shrink-0 w-[56px]">
                            <span className="mono text-base font-bold text-[var(--fg)] leading-tight">
                              {formatMinutesHHMM(cand.depMin)}
                            </span>
                            {waitBefore !== null && (
                              <span className="mono text-[10px] text-[#14B8A6] font-semibold">
                                +{formatDuration(waitBefore, lang)}
                              </span>
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="mono text-xs font-bold text-[var(--accent-text)]">
                                {cand.category} {cand.trainNumber}
                              </span>
                              {liveDelay !== null && liveDelay !== 0 && (
                                <span
                                  className="mono text-[11px] font-bold"
                                  style={{
                                    color: getPunctualityHex(
                                      classifyPunctuality(liveDelay, true, false),
                                      theme === 'dark',
                                      cvdMode,
                                    ),
                                  }}
                                >
                                  {liveDelay > 0 ? `+${liveDelay}m` : `${liveDelay}m`}
                                </span>
                              )}
                              {cand.hasReplacementBus && (
                                <span className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded text-[10px] font-semibold bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
                                  <Bus size={10} strokeWidth={2} aria-hidden="true" />
                                  BUS
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-[var(--fg)] font-medium truncate mt-0.5">
                              → {cand.finalStopName}{' '}
                              <span className="mono text-[var(--fg-subtle)] font-normal">
                                ({formatMinutesHHMM(cand.finalArrMin)} · {cand.stopsAhead.length}{' '}
                                {t.stopsCount})
                              </span>
                            </div>
                          </div>
                        </button>

                        {targetStopMatch ? (
                          <button
                            type="button"
                            onClick={() => handleCommitAlight(cand, targetStopMatch.pos)}
                            className="btn-primary !min-h-[32px] !px-2.5 text-[11px] shrink-0"
                            title={
                              isHr
                                ? `Zaključaj dionicu do ${targetStopMatch.stopName}`
                                : `Add leg to ${targetStopMatch.stopName}`
                            }
                          >
                            <span className="mono">
                              + {isHr ? 'Dodaj' : 'Add'} ({formatMinutesHHMM(targetStopMatch.arrMin)})
                            </span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setSelectedCandidateKey(key)}
                            className="btn-ghost !min-h-[32px] !px-2 text-xs shrink-0"
                            aria-label={isHr ? 'Odaberi stanicu silaska' : 'Pick alighting stop'}
                          >
                            <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
