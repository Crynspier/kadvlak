import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeHzppComposition } from '../realtime/composition';
import {
  decodeGtfsRtFeedMessage,
  resolveGtfsRtEntitiesToTelemetry,
} from '../realtime/gtfsRtProtobuf';
import {
  buildActiveHzppTrainQuery,
  matchHzppStationToStop,
  parseHzppLivePayload,
  stabilizeSameStationDelay,
} from '../realtime/hzppLive';
import {
  buildSegmentLookupKey,
  computeBaselineDelayAtTarget,
  computeDelayDistributionStats,
  getDayTypeForDateStr,
  SEGMENT_EWMA_ALPHA,
  updateWinsorizedEwma,
} from '../realtime/learning';
import { mergeLiveState } from '../realtime/liveMerge';
import { parseGtfsRtJsonPayload } from '../realtime/provider';
import { buildCompensationInfo } from '../transit/tripLog';
import {
  classifyTrainCategory,
  describeTrainAmenities,
  formatMinutesHHMM,
  getNextActiveDates,
  getScheduleDateBounds,
  isTripActiveOnDate,
  parseDateStr,
} from '../transit/calendar';
import { buildJourneyIcs, formatIcsLocalDateTime } from '../transit/calendarExport';
import {
  aggregatePassengerPings,
  detectLikelyOnboardTrains,
  validateAndSnapPassengerPing,
} from '../transit/crowdGps';
import {
  applyHoldPinsToActiveTrains,
  computeActiveHoldPinsByTrain,
  detectIncomingTurnaround,
  detectTrainStationHolds,
  resolveActiveHoldPin,
} from '../transit/crossings';
import {
  buildCustomLeg,
  buildReachableCorridorLines,
  computeCustomPlanSummary,
  findCandidateDepartures,
} from '../transit/customPlanner';
import {
  computeBearingDeg,
  interpolateAlongPolyline,
  slicePolylineFromPoint,
  snapGpsToTrack,
  splitRailAndBusForSlice,
} from '../transit/geometry';
import {
  buildJourneyUrl,
  computeLiveTransferMetrics,
  parseJourneyLegsParam,
  resolveJourneyLegSpec,
} from '../transit/journeyTracking';
import {
  computeTrainSnapshot,
  extrapolateAlongStopsKm,
  findNearestStops,
  findTripForTrainOnDate,
  getAllActiveTrains,
  getStationBoard,
} from '../transit/position';
import { classifyPunctuality, formatPunctualityText } from '../transit/punctuality';
import { evaluateTransferRisk, findJourneys } from '../transit/raptor';
import { parseHzppTicketPayload, parseHzppTicketText } from '../transit/ticketParser';
import type { LiveTrainTelemetry, ScheduleBundle, ServiceAlert } from '../transit/types';

function createSyntheticBundle(): ScheduleBundle {
  return {
    version: '2026-12-04',
    generatedAt: '2026-12-04T02:00:00Z',
    sourceLastModified: null,
    stops: [
      { id: 's-vz', name: 'Varaždin', lat: 46.3057, lon: 16.3455 },
      { id: 's-kc', name: 'Koprivnica', lat: 46.1628, lon: 16.8275 },
      { id: 's-kl', name: 'Kloštar', lat: 45.9819, lon: 17.1526 },
      { id: 's-os', name: 'Osijek', lat: 45.555, lon: 18.685 },
    ],
    routes: [
      { id: 'r1', name: 'Varaždin - Koprivnica' },
      { id: 'r2', name: 'Koprivnica - Kloštar' },
      { id: 'r3', name: 'Kloštar - Osijek' },
      { id: 'r4', name: 'Varaždin - Osijek (spori)' },
    ],
    trips: [
      // Leg 1: Varaždin 12:15 -> Koprivnica 13:05 (weekdays Mon-Fri = mask 31)
      {
        n: '3011',
        r: 0,
        b: 1,
        w: 1,
        s: [0, 1],
        a: [735, 785],
        d: [735, 785],
        c: [[20261201, 20261231, 31]],
        km: 48.5,
      },
      // Leg 2: Koprivnica 13:15 -> Kloštar 13:55 (10 min transfer -> tight)
      {
        n: '6105',
        r: 1,
        b: 0,
        w: 1,
        s: [1, 2],
        a: [795, 835],
        d: [795, 835],
        c: [[20261201, 20261231, 127]],
        km: 34.2,
      },
      // Leg 3: Kloštar 14:20 -> Osijek 16:40 (25 min transfer -> safe)
      {
        n: '783',
        r: 2,
        b: 1,
        w: 0,
        s: [2, 3],
        a: [860, 1000],
        d: [860, 1000],
        c: [[20261201, 20261231, 127]],
        km: 138.0,
      },
      // Slow direct option departing 12:10 -> arriving 21:30
      {
        n: '1781',
        r: 3,
        b: 0,
        w: 0,
        s: [0, 3],
        a: [730, 1290],
        d: [730, 1290],
        c: [[20261201, 20261231, 127]],
        km: 220.7,
      },
    ],
  };
}

describe('RAPTOR multi-hop routing & transfer risk', () => {
  it('finds faster 2-transfer chain (Varaždin -> Koprivnica -> Kloštar -> Osijek) ahead of slow direct option', () => {
    const bundle = createSyntheticBundle();
    const journeys = findJourneys(bundle, {
      fromStopIdx: 0,
      toStopIdx: 3,
      dateStr: '2026-12-04', // Friday
      departureMin: 720,
      minTransferMin: 5,
      maxTransfers: 3,
    });

    expect(journeys.length).toBeGreaterThanOrEqual(1);
    const fastChain = journeys.find((j) => j.legs.length === 3);
    expect(fastChain).toBeDefined();
    expect(fastChain?.legs.map((l) => l.trainNumber)).toEqual(['3011', '6105', '783']);
    expect(formatMinutesHHMM(fastChain!.depMin)).toBe('12:15');
    expect(formatMinutesHHMM(fastChain!.arrMin)).toBe('16:40');
    expect(fastChain?.transfers[0].scheduledWaitMin).toBe(10);
    expect(fastChain?.transfers[0].risk).toBe('tight');
    expect(fastChain?.transfers[1].risk).toBe('safe');
  });

  it('escalates transfer risk when leg 1 is delayed or affected by replacement bus', () => {
    expect(evaluateTransferRisk(20, 0, false)).toBe('safe');
    expect(evaluateTransferRisk(10, 0, false)).toBe('tight');
    expect(evaluateTransferRisk(10, 6, false)).toBe('risky');
    expect(evaluateTransferRisk(10, 9, false)).toBe('missed');
    expect(evaluateTransferRisk(10, 0, true)).toBe('risky');
    expect(evaluateTransferRisk(20, 0, true)).toBe('tight');
    expect(evaluateTransferRisk(72, 0, true)).toBe('safe');

    const bundle = createSyntheticBundle();
    const busAlert: ServiceAlert = {
      id: 'a1',
      category: 'works',
      title: 'Varaždin - Koprivnica (2. - 11.12.)',
      summary: 'Zamjenski autobusi',
      corridor: 'Varaždin - Koprivnica',
      isReplacementBus: true,
      trainNumbers: ['3011'],
      stopNames: ['Varaždin', 'Koprivnica'],
      delayMinutes: 10,
      validFrom: '2.12.',
      validTo: '11.12.',
      sourceUrl: 'https://www.hzpp.hr/hr/informacije?type=info',
      lastSeenAt: '2026-12-04T10:00:00Z',
    };

    const journeys = findJourneys(bundle, {
      fromStopIdx: 0,
      toStopIdx: 3,
      dateStr: '2026-12-04',
      departureMin: 720,
      alerts: [busAlert],
    });
    const chain = journeys.find((j) => j.legs.length === 3)!;
    expect(chain.hasReplacementBus).toBe(true);
    expect(chain.transfers[0].risk).toBe('missed');
  });

  it('detects weekend non-running trains and computes next active date', () => {
    const bundle = createSyntheticBundle();
    const weekdayOnlyTrip = bundle.trips[0]; // Mon-Fri only
    const sat = parseDateStr('2026-12-05'); // Saturday
    expect(isTripActiveOnDate(weekdayOnlyTrip, sat.dateNum, sat.weekdayBit)).toBe(false);
    expect(getNextActiveDates(weekdayOnlyTrip, '2026-12-05', 7, 2)).toEqual([
      '2026-12-07',
      '2026-12-08',
    ]);

    const snap = computeTrainSnapshot(bundle, 0, '2026-12-05', 750, false);
    expect(snap.runState).toBe('not_running_today');
    expect(snap.nextActiveDates[0]).toBe('2026-12-07');
  });

  it('classifies train categories, amenities, and nearest stops', () => {
    const bundle = createSyntheticBundle();
    expect(classifyTrainCategory('783')).toBe('B');
    expect(classifyTrainCategory('3011')).toBe('P');

    const lowFloorAmenities = describeTrainAmenities(bundle.trips[0], 'P');
    expect(lowFloorAmenities.lowFloorConfirmed).toBe(true);
    expect(lowFloorAmenities.wifiStatus).toBe('typical_low_floor');

    const fastAmenities = describeTrainAmenities(bundle.trips[2], 'B');
    expect(fastAmenities.lowFloorConfirmed).toBe(false);
    expect(fastAmenities.outletsStatus).toBe('select_compartments');

    const nearest = findNearestStops(bundle.stops, 46.306, 16.345, 2);
    expect(nearest[0].stop.name).toBe('Varaždin');
  });

  it('routes real compiled HŽPP GTFS Varaždin -> Osijek including tight 3-min Kloštar connection (12:46 -> 19:20)', () => {
    const schedulePath = path.resolve(process.cwd(), 'public/data/schedule.json');
    if (!fs.existsSync(schedulePath)) return;
    const bundle = JSON.parse(fs.readFileSync(schedulePath, 'utf8')) as ScheduleBundle;
    const bounds = getScheduleDateBounds(bundle);
    if (!bounds || '2026-12-04' < bounds.minDateStr || '2026-12-04' > bounds.maxDateStr) return;
    const vzIdx = bundle.stops.findIndex((s) => s.name === 'Varaždin');
    const osIdx = bundle.stops.findIndex((s) => s.name === 'Osijek');
    expect(vzIdx).toBeGreaterThanOrEqual(0);
    expect(osIdx).toBeGreaterThanOrEqual(0);

    const journeys = findJourneys(bundle, {
      fromStopIdx: vzIdx,
      toStopIdx: osIdx,
      dateStr: '2026-12-04',
      departureMin: 0,
      minTransferMin: 2,
      maxTransfers: 3,
      maxResults: 40,
    });
    expect(journeys.length).toBeGreaterThan(0);

    // Must find the exact Varaždin 12:46 -> Koprivnica -> Kloštar (3-min transfer) -> Osijek 19:20 chain!
    const middayFast = journeys.find(
      (j) => formatMinutesHHMM(j.depMin) === '12:46' && formatMinutesHHMM(j.arrMin) === '19:20',
    );
    expect(middayFast).toBeDefined();
    expect(middayFast?.legs.map((l) => l.trainNumber)).toEqual(['3609', '2350', '985']);
    expect(middayFast?.transfers[1].stationName).toBe('Kloštar');
    expect(middayFast?.transfers[1].scheduledWaitMin).toBe(3);
    expect(middayFast?.transfers[1].risk).toBe('risky');
  });

  // Self-contained HŽPP Dec 2026 notice fixtures so CI/nightly GTFS sync never breaks
  // when HŽPP removes expired notices from hzpp.hr!
  function buildDec2026FixtureAlerts(bundle: ScheduleBundle): ServiceAlert[] {
    const stopById = new Map(bundle.stops.map((s) => [s.id, s]));
    const buildLine = (ids: string[]): [number, number][] => {
      const pts: [number, number][] = [];
      for (let i = 0; i < ids.length - 1; i++) {
        const a = stopById.get(ids[i]);
        const b = stopById.get(ids[i + 1]);
        if (!a || !b) continue;
        for (let k = 0; k < 6; k++) {
          const t = k / 6;
          pts.push([a.lon + (b.lon - a.lon) * t, a.lat + (b.lat - a.lat) * t]);
        }
      }
      const last = stopById.get(ids[ids.length - 1]);
      if (last) pts.push([last.lon, last.lat]);
      return pts;
    };
    const mk = (
      id: string,
      title: string,
      corridor: string,
      validFrom: string | null,
      validTo: string | null,
      timeWindow: string | null,
      trainNumbers: string[],
      stopNames: string[],
      corridorStopIds: string[],
      corridorStopNames: string[],
    ): ServiceAlert => ({
      id,
      category: 'works',
      title,
      summary: `${corridor} zamjenski autobusi`,
      corridor,
      isReplacementBus: true,
      trainNumbers,
      stopNames,
      corridorStopIds,
      corridorStopNames,
      busRouteCoords: buildLine(corridorStopIds),
      ...(timeWindow ? { timeWindow } : {}),
      delayMinutes: null,
      validFrom,
      validTo,
      sourceUrl: 'https://www.hzpp.hr/hr/informacije?type=info',
      lastSeenAt: '2026-12-06T12:00:00Z',
    });

    const kcKlIds = ['i-o603', 'i-o589', 'i-o588', 'i-o587', 'i-o586', 'i-o585', 'i-o584'];
    const kcKlNames = ['Koprivnica', 'Bregi', 'Novigrad Podravski', 'Virje', 'Đurđevac', 'Kalinovac', 'Kloštar'];
    const vzKcIds = ['i-o741', 'i-o678', 'i-o677', 'i-o679', 'i-o676', 'i-o675', 'i-o674', 'i-o673', 'i-o672', 'i-o603'];
    const vzKcNames = ['Varaždin', 'Zbelava', 'Jalžabet', 'Novakovec', 'Martijanec', 'Ludbreg', 'Čukovec', 'Rasinja', 'Kunovec-Subotica', 'Koprivnica'];
    const kzKcIds = ['i-o596', 'i-o595', 'i-o594', 'i-o593', 'i-o592', 'i-o591', 'i-o590', 'i-o603'];
    const kzKcNames = ['Križevci', 'Majurec', 'Vojakovački Kloštar', 'Carevdar', 'Lepavina', 'Sokolovac', 'Mučna Reka', 'Koprivnica'];
    const cacIds = ['i-o685', 'i-o684', 'i-o683', 'i-o682'];
    const cacNames = ['Čačinci', 'Zdenci-Orahovica', 'Feričanci', 'Đurđenovac'];
    const bubIds = ['i-o835', 'i-o834', 'i-o833', 'i-o832', 'i-o831', 'i-o830', 'i-o829', 'i-o793', 'i-o792', 'i-o794', 'i-o795'];
    const bubNames = ['Bubnjarci', 'Brlog Grad', 'Kamanje', 'Zaluka', 'Ozalj', 'Zorkovac', 'Mahično', 'Karlovac', 'Karlovac Centar', 'Mrzlo Polje', 'Duga Resa'];
    const bjVtIds = ['i-o526', 'i-o669', 'i-o668', 'i-o667', 'i-o666', 'i-o665', 'i-o664', 'i-o663', 'i-o662', 'i-o661', 'i-o660', 'i-o659', 'i-o658', 'i-o657', 'i-o656', 'i-o655', 'i-o671', 'i-o654', 'i-o670', 'i-o653', 'i-o652', 'i-o651', 'i-o577', 'i-o578', 'i-o579'];
    const bjVtNames = ['Banova Jaruga', 'Međurić', 'Poljana', 'Brezine-Bujavica', 'Kukunjevac', 'Dobrovac', 'Lipik', 'Pakrac Grad', 'Pakrac', 'Badljevina', 'Sirač', 'Bijela', 'Daruvar', 'Vukovje', 'Donja Vrijeska', 'Maslenjača', 'Škodinovac', 'Koreničani', 'Potočani-Katinac', 'Đulovac', 'Pivnica', 'Pepelana', 'Pčelić', 'Suhopolje', 'Virovitica'];

    return [
      mk('fx-kz-kl', 'Križevci - Koprivnica - Novo Drnje - Kloštar (1. -11.12.)', 'Križevci - Koprivnica - Novo Drnje - Kloštar', '1.', '11.12.', '08:15 – 16:15', [], ['Križevci', 'Koprivnica', 'Novo Drnje', 'Kloštar'], kzKcIds, kzKcNames),
      mk('fx-kz-vt', 'Križevci - Koprivnica - Kloštar - Virovitica (21.11. - 7.12.)', 'Križevci - Koprivnica - Kloštar - Virovitica', '21.11.', '7.12.', null, [], ['Križevci', 'Koprivnica', 'Kloštar', 'Virovitica'], kcKlIds, kcKlNames),
      mk('fx-kc-kl-1', 'Koprivnica - Kloštar (8. - 11.12.)', 'Koprivnica - Kloštar', '8.', '11.12.', '09:30 – 17:30', [], ['Koprivnica', 'Kloštar'], kcKlIds, kcKlNames),
      mk('fx-kc-kl-2', 'Koprivnica - Kloštar (14. - 18.12.)', 'Koprivnica - Kloštar', '14.', '18.12.', '09:30 – 17:30', [], ['Koprivnica', 'Kloštar'], kcKlIds, kcKlNames),
      mk('fx-vz-kc-1', 'Varaždin - Koprivnica (2. - 11.12.)', 'Varaždin - Koprivnica', '2.', '11.12.', '09:15 – 15:55', [], ['Varaždin', 'Koprivnica'], vzKcIds, vzKcNames),
      mk('fx-vz-kc-2', 'Varaždin - Koprivnica (14. - 18.12.)', 'Varaždin - Koprivnica', '14.', '18.12.', '09:20 – 15:50', [], ['Varaždin', 'Koprivnica'], vzKcIds, vzKcNames),
      mk('fx-cac', 'Čačinci - Zdenci-Orahovica - Đurđenovac (7. - 11.12.)', 'Čačinci - Zdenci-Orahovica - Đurđenovac', '7.', '11.12.', null, ['983', '781', '6012'], ['Čačinci', 'Zdenci-Orahovica', 'Đurđenovac'], cacIds, cacNames),
      mk('fx-bub', 'Bubnjarci - Karlovac - Duga Resa (do 12.12.)', 'Bubnjarci - Karlovac - Duga Resa', 'do 12.12.', null, null, [], ['Bubnjarci', 'Karlovac', 'Duga Resa'], bubIds, bubNames),
      mk('fx-bj-vt', 'Banova Jaruga - Daruvar - Virovitica (do 12.12.)', 'Banova Jaruga - Daruvar - Virovitica', 'do 12.12.', null, null, [], ['Banova Jaruga', 'Daruvar', 'Virovitica'], bjVtIds, bjVtNames),
    ];
  }

  it('matches active replacement bus alerts by exact date & time window for Varaždin -> Osijek on 9.12.', () => {
    const schedulePath = path.resolve(process.cwd(), 'public/data/schedule.json');
    if (!fs.existsSync(schedulePath)) return;

    const bundle = JSON.parse(fs.readFileSync(schedulePath, 'utf8')) as ScheduleBundle;
    const bounds = getScheduleDateBounds(bundle);
    if (!bounds || '2026-12-09' < bounds.minDateStr || '2026-12-09' > bounds.maxDateStr) return;
    const fixtureAlerts = buildDec2026FixtureAlerts(bundle);
    const vzIdx = bundle.stops.findIndex((s) => s.name === 'Varaždin');
    const osIdx = bundle.stops.findIndex((s) => s.name === 'Osijek');

    const journeys = findJourneys(bundle, {
      fromStopIdx: vzIdx,
      toStopIdx: osIdx,
      dateStr: '2026-12-09',
      departureMin: 0,
      minTransferMin: 0,
      maxTransfers: 3,
      maxResults: 40,
      alerts: fixtureAlerts,
    });

    const midday = journeys.find(
      (j) => formatMinutesHHMM(j.depMin) === '12:46' && formatMinutesHHMM(j.arrMin) === '19:20',
    );
    expect(midday).toBeDefined();
    expect(midday?.hasReplacementBus).toBe(true);

    // Leg 1 (3609, 12:46 -> 13:37) falls inside Varaždin - Koprivnica (2. - 11.12.) 09:15 - 15:55
    const leg1 = midday!.legs[0];
    expect(leg1.hasReplacementBus).toBe(true);
    expect(leg1.matchedAlerts.some((a) => a.title.includes('2. - 11.12.'))).toBe(true);
    expect(leg1.matchedAlerts.some((a) => a.title.includes('14. - 18.12.'))).toBe(false);
    expect(leg1.matchedAlerts[0].busRouteCoords?.length).toBeGreaterThan(5);
    expect(leg1.matchedAlerts[0].corridorStopNames?.length).toBeGreaterThanOrEqual(8);

    // Leg 2 (2350, 14:49 -> 15:33) falls inside Koprivnica - Kloštar (8. - 11.12.) 09:30 - 17:30
    // Must pick tight Koprivnica - Kloštar (not wider Križevci - Kloštar!)
    const leg2 = midday!.legs[1];
    expect(leg2.hasReplacementBus).toBe(true);
    expect(leg2.matchedAlerts.length).toBe(1);
    expect(leg2.matchedAlerts[0].title).toContain('Koprivnica - Kloštar');
    expect(leg2.matchedAlerts[0].title).toContain('8. - 11.12.');

    // Leg 3 (U 985, Kloštar -> Osijek, 15:36 -> 19:20) must NOT match Banova Jaruga - Daruvar - Virovitica branch
    // and must NOT match Čačinci (which applies only to trains 983, 781, 6012)!
    const leg3 = midday!.legs[2];
    expect(leg3.hasReplacementBus).toBe(false);
    expect(leg3.matchedAlerts.length).toBe(0);

    // Morning fast chain (06:38 -> 12:16, P 3603 -> B 781):
    // B 781 must NEVER match Banova Jaruga - Daruvar - Virovitica branch!
    // It legitimately matches Čačinci (explicitly listed train 781) and Koprivnica-Kloštar (08:15-16:15),
    // and splitRailAndBusForSlice clips bus roads strictly to B 781's Koprivnica->Osijek stops (NO Križevci tail!)
    const morning = journeys.find(
      (j) => formatMinutesHHMM(j.depMin) === '06:38' && formatMinutesHHMM(j.arrMin) === '12:16',
    );
    expect(morning).toBeDefined();
    const leg781 = morning!.legs[1];
    expect(leg781.trainNumber).toBe('781');
    expect(leg781.matchedAlerts.some((a) => a.corridor?.includes('Banova Jaruga'))).toBe(false);
    expect(leg781.matchedAlerts.some((a) => a.corridor?.includes('Čačinci'))).toBe(true);
    const split781 = splitRailAndBusForSlice(
      bundle,
      null,
      leg781.stopSliceIndices,
      leg781.matchedAlerts,
      false,
    );
    expect(split781.highlightLines.length).toBeGreaterThanOrEqual(2);
    expect(split781.busLines.length).toBeGreaterThanOrEqual(1);
    expect(split781.busLines.every((line) => line.length > 10)).toBe(true);
    // Clipped bus routes must never extend west of Koprivnica (lon 16.80) toward Križevci (lon 16.54)!
    for (const line of split781.busLines) {
      for (const [lon] of line) {
        expect(lon).toBeGreaterThan(16.78);
      }
    }
  });

  it('filters alerts strictly by date/time on train 973 without future-week alert bombardment', () => {
    const schedulePath = path.resolve(process.cwd(), 'public/data/schedule.json');
    if (!fs.existsSync(schedulePath)) return;

    const bundle = JSON.parse(fs.readFileSync(schedulePath, 'utf8')) as ScheduleBundle;
    const bounds = getScheduleDateBounds(bundle);
    if (!bounds || '2026-12-04' < bounds.minDateStr || '2026-12-04' > bounds.maxDateStr) return;
    const fixtureAlerts = buildDec2026FixtureAlerts(bundle);
    const match = findTripForTrainOnDate(bundle, '973', '2026-12-04');
    expect(match).not.toBeNull();

    const snap = computeTrainSnapshot(
      bundle,
      match!.tripIndex,
      '2026-12-04',
      17 * 60 + 30,
      match!.activeToday,
      fixtureAlerts,
    );
    // Must not match future 14. - 18.12. or 7. - 11.12. notices on Dec 4
    expect(snap.alerts.every((a) => !a.title.includes('14. - 18.12.'))).toBe(true);
    expect(snap.alerts.every((a) => !a.title.includes('7. - 11.12.'))).toBe(true);
    expect(snap.alerts.length).toBeLessThanOrEqual(3);
  });

  it('does not falsely tag mainline train 4058 (Zagreb -> Ogulin) with Bubnjarci-Karlovac-Duga Resa branch bus', () => {
    const schedulePath = path.resolve(process.cwd(), 'public/data/schedule.json');
    if (!fs.existsSync(schedulePath)) return;

    const bundle = JSON.parse(fs.readFileSync(schedulePath, 'utf8')) as ScheduleBundle;
    const bounds = getScheduleDateBounds(bundle);
    if (!bounds || '2026-12-06' < bounds.minDateStr || '2026-12-06' > bounds.maxDateStr) return;
    const fixtureAlerts = buildDec2026FixtureAlerts(bundle);
    const match = findTripForTrainOnDate(bundle, '4058', '2026-12-06');
    expect(match).not.toBeNull();

    const snap = computeTrainSnapshot(
      bundle,
      match!.tripIndex,
      '2026-12-06',
      15 * 60 + 56,
      match!.activeToday,
      fixtureAlerts,
    );
    expect(snap.hasReplacementBus).toBe(false);
    expect(snap.alerts.some((a) => a.corridor?.includes('Bubnjarci'))).toBe(false);
  });

  it('deduplicates overlapping GTFS duplicate trips for the same train number (e.g. 2214)', () => {
    const schedulePath = path.resolve(process.cwd(), 'public/data/schedule.json');
    if (!fs.existsSync(schedulePath)) return;

    const bundle = JSON.parse(fs.readFileSync(schedulePath, 'utf8')) as ScheduleBundle;
    const bounds = getScheduleDateBounds(bundle);
    if (!bounds || '2026-12-06' < bounds.minDateStr || '2026-12-06' > bounds.maxDateStr) return;
    const active = getAllActiveTrains(bundle, '2026-12-06', 16 * 60 + 33);
    const matches2214 = active.filter((t) => t.trainNumber === '2214');
    expect(matches2214).toHaveLength(1);
    expect(matches2214[0].destinationName).toBe('Zagreb Glavni kolodvor');

    const picked = findTripForTrainOnDate(bundle, '2214', '2026-12-06');
    expect(picked).not.toBeNull();
    expect(bundle.stops[picked!.trip.s[picked!.trip.s.length - 1]].name).toBe(
      'Zagreb Glavni kolodvor',
    );

    const kcIdx = bundle.stops.findIndex((s) => s.name === 'Koprivnica');
    const board = getStationBoard(bundle, kcIdx, '2026-12-06', 16 * 60 + 10);
    expect(board.departures.filter((d) => d.trainNumber === '2214')).toHaveLength(1);
  });

  it('keeps train 780 blue on open rail and narrows its replacement bus strictly to Kloštar-Koprivnica', () => {
    const schedulePath = path.resolve(process.cwd(), 'public/data/schedule.json');
    const segsPath = path.resolve(process.cwd(), 'public/data/rail-segments.json');
    if (!fs.existsSync(schedulePath)) return;

    const bundle = JSON.parse(fs.readFileSync(schedulePath, 'utf8')) as ScheduleBundle;
    const bounds = getScheduleDateBounds(bundle);
    if (!bounds || '2026-12-06' < bounds.minDateStr || '2026-12-06' > bounds.maxDateStr) return;
    const fixtureAlerts = buildDec2026FixtureAlerts(bundle);
    const segs = fs.existsSync(segsPath) ? JSON.parse(fs.readFileSync(segsPath, 'utf8')) : null;
    const match = findTripForTrainOnDate(bundle, '780', '2026-12-06');
    expect(match).not.toBeNull();

    // At 16:40 B 780 is on open rail near Bizovac (NOT on the bus yet!)
    const snapRail = computeTrainSnapshot(
      bundle,
      match!.tripIndex,
      '2026-12-06',
      16 * 60 + 40,
      match!.activeToday,
      fixtureAlerts,
      null,
      segs,
    );
    expect(snapRail.hasReplacementBus).toBe(true);
    expect(snapRail.isCurrentlyBus).toBe(false);

    // At 20:05 B 780 is between Đurđevac and Virje (INSIDE the closed Kloštar-Koprivnica bus section!)
    const snapBus = computeTrainSnapshot(
      bundle,
      match!.tripIndex,
      '2026-12-06',
      20 * 60 + 5,
      match!.activeToday,
      fixtureAlerts,
      null,
      segs,
    );
    expect(snapBus.isCurrentlyBus).toBe(true);

    // Only Kloštar..Koprivnica stops should be tagged BUS (not Virovitica, Pitomača, or Križevci!)
    const split = splitRailAndBusForSlice(bundle, segs, match!.trip.s, snapRail.alerts, false);
    const busStopNames = [...split.busStopIds].map(
      (id) => bundle.stops.find((s) => s.id === id)?.name,
    );
    expect(busStopNames).toContain('Kloštar');
    expect(busStopNames).toContain('Koprivnica');
    expect(busStopNames).not.toContain('Virovitica');
    expect(busStopNames).not.toContain('Pitomača');
    expect(busStopNames).not.toContain('Križevci');
  });

  it('enforces whole-network data invariants across all trips and snapped rail segments', () => {
    const schedulePath = path.resolve(process.cwd(), 'public/data/schedule.json');
    const segsPath = path.resolve(process.cwd(), 'public/data/rail-segments.json');
    if (!fs.existsSync(schedulePath) || !fs.existsSync(segsPath)) return;

    const bundle = JSON.parse(fs.readFileSync(schedulePath, 'utf8')) as ScheduleBundle;
    const segs = JSON.parse(fs.readFileSync(segsPath, 'utf8')) as Record<string, [number, number][]>;
    const bounds = getScheduleDateBounds(bundle);
    const sampleDate = bounds?.maxDateStr ?? '2026-12-06';

    // 1. Zero non-monotonic stop times and zero duplicate stops inside any trip
    for (const trip of bundle.trips) {
      const seen = new Set<number>();
      for (let i = 0; i < trip.s.length; i++) {
        expect(seen.has(trip.s[i])).toBe(false);
        seen.add(trip.s[i]);
        if (i > 0) {
          expect(trip.a[i]).toBeGreaterThanOrEqual(trip.d[i - 1]);
        }
      }
    }

    // 2. Zero duplicate simultaneously-active train numbers on the live map
    for (const hour of [7, 12, 16, 20]) {
      const active = getAllActiveTrains(bundle, sampleDate, hour * 60 + 30);
      const uniqueNums = new Set(active.map((t) => t.trainNumber));
      expect(uniqueNums.size).toBe(active.length);
    }

    // 3. Every snapped rail segment meets both canonical station endpoints within 5 m
    for (const [key, coords] of Object.entries(segs)) {
      const [a, b] = key.split('-').map(Number);
      const sA = bundle.stops[a];
      const sB = bundle.stops[b];
      const gapStartM = Math.hypot((coords[0][0] - sA.lon) * 78000, (coords[0][1] - sA.lat) * 111000);
      const gapEndM = Math.hypot(
        (coords[coords.length - 1][0] - sB.lon) * 78000,
        (coords[coords.length - 1][1] - sB.lat) * 111000,
      );
      expect(gapStartM).toBeLessThan(5);
      expect(gapEndM).toBeLessThan(5);
    }
  });

  it('propagates cumulative delays with layover recovery and handles early arrivals cleanly', () => {
    const bundle = createSyntheticBundle();
    // Add a 4-stop synthetic trip with a 10-min layover at Koprivnica (780 -> 790)
    bundle.trips.push({
      n: '9999',
      r: 0,
      b: 1,
      w: 1,
      s: [0, 1, 2, 3],
      a: [720, 780, 820, 900],
      d: [720, 790, 820, 900],
      c: [[20260101, 20261231, 127]],
      km: 200,
    });
    const tripIdx = bundle.trips.length - 1;

    // 1. Without live telemetry: strictly schedule estimate (never marked confirmed)
    const estOnly = computeTrainSnapshot(bundle, tripIdx, '2026-12-06', 785, true);
    expect(estOnly.isLiveConfirmed).toBe(false);
    expect(estOnly.lastStopName).toBe('Koprivnica');
    expect(estOnly.confirmedLastStopName).toBeNull();
    expect(estOnly.timeline.every((s) => !s.confirmed)).toBe(true);

    // 2. Live GTFS-RT: +12 min late into Koprivnica (10-min layover trims to 2-min dwell -> +4 min downstream!)
    const parsedLate = parseGtfsRtJsonPayload(
      {
        entity: [
          {
            trip_update: {
              trip: { trip_id: 'T9999' },
              stop_time_update: [{ stop_id: 's-kc', arrival: { delay: 12 * 60 } }],
            },
            vehicle: { trip: { trip_id: 'T9999' }, stop_id: 's-kc' },
          },
        ],
      },
      '2026-12-06T12:12:00Z',
    );
    const snapLate = computeTrainSnapshot(
      bundle,
      tripIdx,
      '2026-12-06',
      792,
      true,
      [],
      parsedLate['9999'],
    );
    expect(snapLate.isLiveConfirmed).toBe(true);
    expect(snapLate.lastStopName).toBe('Koprivnica');
    expect(snapLate.confirmedLastStopName).toBe('Koprivnica');
    expect(snapLate.timeline[1].confirmed).toBe(true);
    expect(snapLate.timeline[1].estimatedArrMin).toBe(792); // 780 + 12
    expect(snapLate.timeline[1].estimatedDepMin).toBe(794); // 792 + 2 min dwell recovery (recovered 8 min!)
    expect(snapLate.timeline[2].estimatedArrMin).toBe(824); // +4 min cumulative
    expect(snapLate.timeline[3].estimatedArrMin).toBe(904); // +4 min cumulative

    // 2b. Later on the same trip: estimated last stop has advanced past Kloštar (824),
    // while Koprivnica remains the last officially confirmed stop (earlier than estimated!)
    const snapAhead = computeTrainSnapshot(
      bundle,
      tripIdx,
      '2026-12-06',
      835,
      true,
      [],
      parsedLate['9999'],
    );
    expect(snapAhead.lastStopName).toBe('Kloštar');
    expect(snapAhead.confirmedLastStopName).toBe('Koprivnica');
    expect(snapAhead.confirmedLastStopLat).toBe(bundle.stops[1].lat);
    expect(snapAhead.confirmedLastStopLon).toBe(bundle.stops[1].lon);

    // 3. Live GTFS-RT: early arrival (-4 min into Koprivnica) re-anchors arrival early while holding departure at 790
    const parsedEarly = parseGtfsRtJsonPayload(
      {
        entity: [
          {
            trip_update: {
              trip: { trip_id: 'T9999' },
              stop_time_update: [{ stop_id: 's-kc', arrival: { delay: -4 * 60 } }],
            },
          },
        ],
      },
      '2026-12-06T11:57:00Z',
    );
    const snapEarly = computeTrainSnapshot(
      bundle,
      tripIdx,
      '2026-12-06',
      777, // 3 min BEFORE scheduled arrival 780, but train already arrived at 776!
      true,
      [],
      parsedEarly['9999'],
    );
    expect(snapEarly.timeline[1].estimatedArrMin).toBe(776);
    expect(snapEarly.timeline[1].estimatedDepMin).toBe(790); // Holds until scheduled departure!
    expect(snapEarly.timeline[1].status).toBe('current');
    expect(snapEarly.currentPositionLabel).toBe('Koprivnica');
    expect(snapEarly.delayMinutes).toBe(-4);
    expect(snapEarly.timeline[2].estimatedArrMin).toBe(820); // Back on schedule after holding at Koprivnica
  });

  it('parses official HŽPP live status, matches stations, and anchors dual confirmed+estimated stops', () => {
    const bundle = createSyntheticBundle();
    // 4-stop trip: Varaždin (720) -> Koprivnica (780-790, 10m layover) -> Kloštar (820) -> Osijek (900)
    bundle.trips.push({
      n: '2017',
      r: 0,
      b: 1,
      w: 1,
      s: [0, 1, 2, 3],
      a: [720, 780, 820, 900],
      d: [720, 790, 820, 900],
      c: [[20260101, 20261231, 127]],
      km: 200,
    });
    const tripIdx = bundle.trips.length - 1;

    // 1. Active train query builder includes the running train with clean ISO local timestamps
    const query = buildActiveHzppTrainQuery(bundle, '2026-12-06', 835);
    expect(query.some((q) => q.trainNumber === '2017' && q.departureDateTime === '2026-12-06T12:00:00')).toBe(
      true,
    );

    // 2. Parse official HŽPP live payload (Koprivnica confirmed +12m, while time 835 is past Kloštar 824!)
    const parsed = parseHzppLivePayload(
      {
        '2017': {
          TrainNumber: 2017,
          Station: 'Koprivnica',
          StationCode: 73201,
          Delay: 12,
          FinishedAt: null,
          Status: null,
        },
        '522': {
          TrainNumber: 522,
          Station: 'Medak',
          StationCode: 76110,
          Delay: 20,
          FinishedAt: null,
          Status: null,
        },
      },
      '2026-12-06T12:55:00Z',
    );
    expect(parsed['2017'].provenance).toBe('live_hzpp');
    expect(parsed['2017'].confirmedStopName).toBe('Koprivnica');
    expect(parsed['2017'].delayMinutes).toBe(12);

    // Dual markers: confirmed stop is Koprivnica (earlier), estimated last stop is Kloštar (further ahead)
    const snap = computeTrainSnapshot(bundle, tripIdx, '2026-12-06', 835, true, [], parsed['2017']);
    expect(snap.provenance).toBe('live_hzpp');
    expect(snap.isLiveConfirmed).toBe(true);
    expect(snap.confirmedLastStopName).toBe('Koprivnica');
    expect(snap.confirmedLastStopLat).toBe(bundle.stops[1].lat);
    expect(snap.lastStopName).toBe('Kloštar');
    // Direct HŽPP confirmation at Koprivnica (+12m) is the station departure/passage delay,
    // so it preserves +12m out of Koprivnica (790 + 12 = 802) instead of falsely trimming the layover!
    expect(snap.timeline[1].estimatedArrMin).toBe(792);
    expect(snap.timeline[1].estimatedDepMin).toBe(802);
    expect(snap.timeline[2].estimatedArrMin).toBe(832);
    expect(snap.delayMinutes).toBe(12);

    // Early arrival: HŽPP already reports train at Koprivnica 3 min before scheduled 780
    const earlyLive = parseHzppLivePayload(
      { '2017': { TrainNumber: 2017, Station: 'Koprivnica', Delay: 0, FinishedAt: null, Status: null } },
      '2026-12-06T11:57:00Z',
    )['2017'];
    const snapEarly = computeTrainSnapshot(bundle, tripIdx, '2026-12-06', 777, true, [], earlyLive);
    expect(snapEarly.confirmedLastStopName).toBe('Koprivnica');
    expect(snapEarly.currentPositionLabel).toBe('Koprivnica');
    expect(snapEarly.delayMinutes).toBe(-3);

    // Dispatcher-only passing point (not in GTFS stops) still shows confirmed text & preserves +20m forward!
    const snapMedak = computeTrainSnapshot(bundle, tripIdx, '2026-12-06', 835, true, [], parsed['522']);
    expect(snapMedak.confirmedLastStopName).toBe('Medak');
    expect(snapMedak.confirmedLastStopLat).toBeNull();
    expect(snapMedak.confirmedLastStopIsPassing).toBe(true);
    expect(snapMedak.delayMinutes).toBe(20); // Already past Koprivnica, so +20m carries forward cleanly!

    // Station matcher handles border "DG" suffix and diacritic-free fallback
    expect(matchHzppStationToStop('Varazdin DG', bundle, [0, 1, 2, 3])?.stopName).toBe('Varaždin');
  });

  it('learns outlier-safe EWMA segment drift and refines downstream predicted positions', () => {
    // 1. Weekday vs weekend bucketing (2026-12-06 is Sunday, 2026-12-07 is Monday)
    expect(getDayTypeForDateStr('2026-12-06')).toBe('weekend');
    expect(getDayTypeForDateStr('2026-12-07')).toBe('weekday');

    // 2. Outlier-safe Winsorized EWMA rejects extreme breakdown (+95m) and smooths consistent +4m drift
    const rejected = updateWinsorizedEwma(2, 6, 95, {
      hardMin: -15,
      hardMax: 45,
      clampMin: -6,
      clampMax: 18,
      alpha: SEGMENT_EWMA_ALPHA,
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.nextValue).toBe(2);
    expect(rejected.nextCount).toBe(6);

    const accepted = updateWinsorizedEwma(2, 6, 6, {
      hardMin: -15,
      hardMax: 45,
      clampMin: -6,
      clampMax: 18,
      alpha: SEGMENT_EWMA_ALPHA,
    });
    expect(accepted.accepted).toBe(true);
    expect(accepted.nextCount).toBe(7);
    expect(accepted.nextValue).toBeCloseTo(2.72, 2);

    // 3. Deterministic baseline isolates true segment drift after scheduled layover recovery
    const bundle = createSyntheticBundle();
    bundle.trips.push({
      n: '2019',
      r: 0,
      b: 1,
      w: 1,
      s: [0, 1, 2, 3],
      a: [720, 780, 820, 900],
      d: [720, 790, 820, 900], // 10-min layover at Koprivnica
      c: [[20260101, 20261231, 127]],
      km: 200,
    });
    const tripIdx = bundle.trips.length - 1;
    // Direct HŽPP confirmation at pos 1 (+12m) is already the departure delay out of Koprivnica -> baseline at pos 2 is +12m
    expect(computeBaselineDelayAtTarget(bundle.trips[tripIdx], 1, 12, 2)).toBe(12);
    // Across an INTERMEDIATE layover station (pos 0 -> pos 2 via Koprivnica pos 1 with 10m layover),
    // dwell trims to 2m at pos 1 -> baseline at Kloštar (pos 2) is +4m!
    expect(computeBaselineDelayAtTarget(bundle.trips[tripIdx], 0, 12, 2)).toBe(4);

    // 4. Multi-stop learned kolodvor span (Koprivnica -> Osijek = +4 min over 10 samples)
    // distributes proportionally across Koprivnica->Kloštar (30m) and Kloštar->Osijek (80m)!
    const learned = {
      dayType: 'weekend' as const,
      updatedAt: '2026-12-06T12:00:00Z',
      segments: {
        [buildSegmentLookupKey('s-kc', 's-os', 'P')]: { deltaMin: 4, samples: 10 },
      },
      trains: {
        '2019': { delayMin: 5, samples: 10 },
      },
    };

    // With live confirmation at Koprivnica (Delay: 0): official timetable stays safe & uncrossed (900 at Osijek),
    // while learned +4m drift is exposed as a dual `typicalTimeMin` (904) and calibrates moving-dot pace!
    const liveAtKc = parseHzppLivePayload(
      { '2019': { TrainNumber: 2019, Station: 'Koprivnica', Delay: 0, FinishedAt: null, Status: null } },
      '2026-12-06T13:15:00Z',
    )['2019'];
    const snapLiveLearned = computeTrainSnapshot(
      bundle,
      tripIdx,
      '2026-12-06',
      805,
      true,
      [],
      liveAtKc,
      null,
      { learned },
    );
    expect(snapLiveLearned.timeline[1].estimatedArrMin).toBe(780); // Live 0m at Koprivnica preserved!
    expect(snapLiveLearned.timeline[2].estimatedArrMin).toBe(820); // Official time NEVER overwritten by habit!
    expect(snapLiveLearned.timeline[3].estimatedArrMin).toBe(900); // Official time stays 900 so passenger never misses train!
    expect(snapLiveLearned.timeline[3].typicalDeltaMin).toBe(4);
    expect(snapLiveLearned.timeline[3].typicalTimeMin).toBe(904); // Dual informational "obično ~15:04"
    expect(snapLiveLearned.timeline[3].segmentSpeedKmh).not.toBeNull();
    expect(snapLiveLearned.timeline[3].learnedSegmentSpeedKmh).toBeLessThan(
      snapLiveLearned.timeline[3].segmentSpeedKmh!,
    );
    expect(snapLiveLearned.learnedAdjustmentMin).toBe(4);
    expect(snapLiveLearned.learnedSamples).toBe(10);

    // Without live feed: official timetable stays 780 (NEVER overwritten!), while dual typicalTimeMin shows 785 (+5m)
    const snapPrior = computeTrainSnapshot(
      bundle,
      tripIdx,
      '2026-12-06',
      750,
      true,
      [],
      null,
      null,
      { learned },
    );
    expect(snapPrior.isLiveConfirmed).toBe(false);
    expect(snapPrior.provenance).toBe('schedule_estimate');
    expect(snapPrior.timeline[1].estimatedDepMin).toBe(790); // Official timetable untouched!
    expect(snapPrior.timeline[1].typicalDeltaMin).toBe(5);
    expect(snapPrior.timeline[1].typicalTimeMin).toBe(795); // Dual informational hint (790 + 5m)
    expect(snapPrior.learnedSamples).toBe(10);
  });

  it('classifies unified punctuality shades and preserves per-stop confirmed trail history', () => {
    expect(classifyPunctuality(-2, true, false)).toBe('early');
    expect(classifyPunctuality(0, true, false)).toBe('on_time');
    expect(classifyPunctuality(3, true, false)).toBe('minor_delay');
    expect(classifyPunctuality(12, true, false)).toBe('moderate_delay');
    expect(classifyPunctuality(22, true, false)).toBe('severe_delay');
    expect(classifyPunctuality(0, false, false)).toBe('estimated');
    expect(classifyPunctuality(10, true, true)).toBe('bus');

    // Train confirmed +7m at Koprivnica earlier today, then caught up to 0m at Kloštar:
    // both confirmed stops retain their own exact punctuality in snapshot.timeline!
    const bundle = createSyntheticBundle();
    bundle.trips.push({
      n: '2025',
      r: 0,
      b: 1,
      w: 1,
      s: [0, 1, 2, 3],
      a: [720, 780, 820, 900],
      d: [720, 790, 820, 900],
      c: [[20260101, 20261231, 127]],
      km: 200,
    });
    const tripIdx = bundle.trips.length - 1;
    const liveWithTrail = {
      ...parseHzppLivePayload(
        { '2025': { TrainNumber: 2025, Station: 'Kloštar', Delay: 0, FinishedAt: null, Status: null } },
        '2026-12-06T13:50:00Z',
      )['2025'],
      confirmedStops: {
        's-kc': { delayMin: 7, observedMin: 787 },
        's-kl': { delayMin: 0, observedMin: 820 },
      },
    };
    const snap = computeTrainSnapshot(bundle, tripIdx, '2026-12-06', 840, true, [], liveWithTrail);
    expect(snap.timeline[0].confirmed).toBe(false); // Varaždin not confirmed -> muted grey
    expect(snap.timeline[1].confirmed).toBe(true); // Koprivnica confirmed +7m -> red!
    expect(snap.timeline[1].delayMin).toBe(7);
    expect(snap.timeline[2].confirmed).toBe(true); // Kloštar confirmed 0m -> green!
    expect(snap.timeline[2].delayMin).toBe(0);
    expect(snap.confirmedLastStopName).toBe('Kloštar');
    expect(snap.confirmedLastStopDelayMin).toBe(0);

    // Regression: +26m confirmed late in the trip (Kloštar) must NOT retroactively smear +26m
    // onto earlier unconfirmed stops (Varaždin), while propagating +26m forward to Osijek!
    const liveLateAtKl = {
      ...parseHzppLivePayload(
        { '2025': { TrainNumber: 2025, Station: 'Kloštar', Delay: 26, FinishedAt: null, Status: null } },
        '2026-12-06T14:06:00Z',
      )['2025'],
      confirmedStops: {
        's-kc': { delayMin: 2, observedMin: 782 },
        's-kl': { delayMin: 26, observedMin: 846 },
      },
    };
    const snapLateKl = computeTrainSnapshot(bundle, tripIdx, '2026-12-06', 850, true, [], liveLateAtKl);
    expect(snapLateKl.timeline[0].delayMin).toBe(0); // Varaždin unconfirmed -> stays clean 720, NOT +26m!
    expect(snapLateKl.timeline[0].estimatedDepMin).toBe(720);
    expect(snapLateKl.timeline[1].delayMin).toBe(2); // Koprivnica keeps its own confirmed +2m!
    expect(snapLateKl.timeline[2].delayMin).toBe(26); // Kloštar anchored at +26m
    expect(snapLateKl.timeline[3].delayMin).toBe(26); // Osijek propagates +26m forward
    expect(snapLateKl.timeline[3].estimatedArrMin).toBe(926);
  });

  it('handles express passing-through stations (e.g. ICN 522 at Draganići) and Croatian HŽPP station aliases', () => {
    const schedulePath = path.resolve(process.cwd(), 'public/data/schedule.json');
    if (!fs.existsSync(schedulePath)) return;
    const bundle = JSON.parse(fs.readFileSync(schedulePath, 'utf8')) as ScheduleBundle;

    // 1. Croatian HŽPP naming aliases match cleanly against real GTFS stops
    expect(matchHzppStationToStop('Zagreb GK', bundle, [])?.stopName).toBe('Zagreb Glavni kolodvor');
    expect(matchHzppStationToStop('Zagreb Glavni kol.', bundle, [])?.stopName).toBe(
      'Zagreb Glavni kolodvor',
    );
    expect(matchHzppStationToStop('Zagreb Zap. kol.', bundle, [])?.stopName).toBe(
      'Zagreb Zapadni Kolodvor',
    );
    expect(matchHzppStationToStop('Zagreb Borongaj', bundle, [])?.stopName).toBe('Maksimir');
    expect(matchHzppStationToStop('Sesvetska Sopnica stj.', bundle, [])?.stopName).toBe(
      'Sesvetska Sopnica',
    );
    expect(matchHzppStationToStop('Pakrac-Grad', bundle, [])?.stopName).toBe('Pakrac Grad');
    expect(matchHzppStationToStop('Špišić-Bukovica', bundle, [])?.stopName).toBe('Špišić Bukovica');

    // 2. ICN 522 passing through Draganići (+25m): flags isPassing=true and does NOT smear +25m back to Split!
    const bounds = getScheduleDateBounds(bundle);
    const probeDate = bounds?.minDateStr ?? '2026-12-13';
    let match522 = findTripForTrainOnDate(bundle, '522', probeDate);
    let activeDate522 = probeDate;
    if (match522 && !match522.activeToday) {
      const nextActive = getNextActiveDates(match522.trip, probeDate, 1)[0];
      if (nextActive) {
        activeDate522 = nextActive;
        match522 = findTripForTrainOnDate(bundle, '522', activeDate522);
      }
    }
    expect(match522).not.toBeNull();
    expect(match522?.activeToday).toBe(true);
    const live522 = parseHzppLivePayload(
      { '522': { TrainNumber: 522, Station: 'Draganići', Delay: 25, FinishedAt: null, Status: null } },
      `${activeDate522}T20:08:00Z`,
    )['522'];
    const midRunMin = Math.min(
      match522!.trip.a[match522!.trip.a.length - 1] + 10,
      Math.max(match522!.trip.d[0] + 60, match522!.trip.a[match522!.trip.a.length - 1] - 35),
    );
    const snap522 = computeTrainSnapshot(
      bundle,
      match522!.tripIndex,
      activeDate522,
      midRunMin,
      match522!.activeToday,
      [],
      live522,
    );
    expect(snap522.confirmedLastStopName).toBe('Draganići');
    expect(snap522.confirmedLastStopIsPassing).toBe(true);
    expect(snap522.confirmedLastStopLat).not.toBeNull();
    expect(snap522.timeline[0].delayMin).toBe(0); // Split stays clean, NOT +25m!
    expect(snap522.timeline[snap522.timeline.length - 1].delayMin).toBe(25); // Zagreb GK gets +25m!

    // 3. Same-station delay reset guard (e.g. 3073 Zabok 21:11 confirmed +8m at 21:19, then HŽPP flips same stop to 0)
    expect(stabilizeSameStationDelay(8, 0, 21 * 60 + 11, 21 * 60 + 20)).toBe(8);
    // Genuine updated non-zero delay at the same station is accepted immediately
    expect(stabilizeSameStationDelay(8, 11, 21 * 60 + 11, 21 * 60 + 22)).toBe(11);
    // Pre-departure provisional delay cleared BEFORE scheduled departure is accepted as 0
    expect(stabilizeSameStationDelay(8, 0, 21 * 60 + 11, 21 * 60 + 5)).toBe(0);

    // 4. Origin staging before scheduled departure (e.g. HŽPP reports Station=origin, Delay=0 eight minutes early)
    //    must NEVER be misclassified as "-8 min early"!
    const synthetic = createSyntheticBundle();
    const liveOriginStaged = parseHzppLivePayload(
      { '3601': { TrainNumber: 3601, Station: 'Varaždin', Delay: 0, FinishedAt: null, Status: null } },
      '2026-12-13T05:52:00Z',
    )['3601'];
    const snapStaged = computeTrainSnapshot(
      synthetic,
      0,
      '2026-12-13',
      360 - 8, // 8 min before 06:00 origin departure
      true,
      [],
      liveOriginStaged,
    );
    expect(snapStaged.runState).toBe('upcoming');
    expect(snapStaged.delayMinutes).toBe(0);
    expect(snapStaged.timeline[0].delayMin).toBe(0);

    // 5. Express passing-through station (e.g. 415 Zaprešić -> Zagreb GK confirmed at Zagreb ZK +47m)
    //    clamps live marker at/past Zagreb ZK and keeps timeline delay consistent with estimated times.
    const match415 = findTripForTrainOnDate(bundle, '415', activeDate522);
    if (match415 && match415.activeToday) {
      const zkStop = matchHzppStationToStop('Zagreb ZK', bundle, []);
      const live415 = parseHzppLivePayload(
        { '415': { TrainNumber: 415, Station: 'Zagreb ZK', Delay: 47, FinishedAt: null, Status: null } },
        `${activeDate522}T10:31:00Z`,
      )['415'];
      const snap415 = computeTrainSnapshot(
        bundle,
        match415.tripIndex,
        activeDate522,
        match415.trip.a[match415.trip.a.length - 1] + 45, // 2 min before delayed Zagreb GK arrival
        true,
        [],
        live415,
      );
      expect(snap415.confirmedLastStopName).toBe('Zagreb Zapadni Kolodvor');
      expect(snap415.confirmedLastStopIsPassing).toBe(true);
      expect(snap415.timeline[0].delayMin).toBe(47);
      if (zkStop) {
        expect(snap415.lon).toBeGreaterThanOrEqual(zkStop.lon - 0.002);
      }
    }
  });

  it('decodes HŽPP rolling-stock compositions, GTFS-RT binary protobufs, and GPS track snapping', () => {
    // 1. Rolling-stock composition decoder
    const koncar = decodeHzppComposition('6112-109');
    expect(koncar?.family).toBe('koncar_emu');
    expect(koncar?.isLowFloor).toBe(true);
    expect(koncar?.labelHr).toContain('Končar HŽ 6112-109');

    const coupledKoncar = decodeHzppComposition('947861121095,6112-109;947861121129,6112-112');
    expect(coupledKoncar?.isLowFloor).toBe(true);
    expect(coupledKoncar?.labelHr).toContain('2× garnitura');

    const macosa = decodeHzppComposition('7121-017, 4121-017');
    expect(macosa?.family).toBe('macosa_dmu');
    expect(macosa?.isLowFloor).toBe(false);
    expect(macosa?.labelHr).toContain('Macosa');

    const sleeperLoco = decodeHzppComposition('2044-028, Bee, WLee, Bee, Bee');
    expect(sleeperLoco?.family).toBe('loco_coaches');
    expect(sleeperLoco?.isLowFloor).toBe(false);
    expect(sleeperLoco?.hasSleeper).toBe(true);
    expect(sleeperLoco?.coachCount).toBe(4);
    expect(sleeperLoco?.labelHr).toContain('spavaći vagon');

    // 2. Zero-dependency GTFS-RT 2.0 binary Protobuf encoder helper for testing
    const encVarint = (n: number): number[] => {
      let v = BigInt.asUintN(64, BigInt(n));
      const out: number[] = [];
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return out;
    };
    const encFieldBytes = (field: number, payload: number[]): number[] => [
      ...encVarint((field << 3) | 2),
      ...encVarint(payload.length),
      ...payload,
    ];
    const encStr = (field: number, s: string): number[] =>
      encFieldBytes(field, Array.from(new TextEncoder().encode(s)));
    const encVarField = (field: number, n: number): number[] => [
      ...encVarint((field << 3) | 0),
      ...encVarint(n),
    ];
    const encFloat32Field = (field: number, val: number): number[] => {
      const ab = new ArrayBuffer(4);
      new DataView(ab).setFloat32(0, val, true);
      return [...encVarint((field << 3) | 5), ...Array.from(new Uint8Array(ab))];
    };

    // Entity 1: TripUpdate for synthetic trip i-tr1052_52 with +7m (420s) delay & Končar 6112-109
    const tuBytes = [
      ...encFieldBytes(1, [...encStr(1, 'i-tr1052_52'), ...encStr(3, '20261206')]), // TripDescriptor
      ...encFieldBytes(2, [
        ...encVarField(1, 2), // stop_sequence = 2
        ...encFieldBytes(2, encVarField(1, 420)), // arrival delay = +420s (+7m)
        ...encFieldBytes(3, encVarField(1, -120)), // departure delay = -120s (-2m signed int32 test!)
        ...encStr(4, 's-kc'), // stop_id
      ]),
      ...encFieldBytes(3, [...encStr(1, '947861121095'), ...encStr(2, '6112-109')]), // VehicleDescriptor
      ...encVarField(5, 420), // trip delay = +420s
    ];
    const entity1 = [...encStr(1, '20261206_12:00_1052'), ...encFieldBytes(3, tuBytes)];

    // Entity 2: VehiclePosition with raw GPS float32 coords slightly off-track (~85m north of polyline)
    const vpBytes = [
      ...encFieldBytes(1, [...encStr(1, 'i-tr2099_1')]),
      ...encFieldBytes(2, [...encFloat32Field(1, 46.2458), ...encFloat32Field(2, 16.585)]),
      ...encStr(7, 's-kc'),
      ...encFieldBytes(8, [...encStr(2, '7121-017, 4121-017')]),
    ];
    const entity2 = [...encStr(1, 'vp-2099'), ...encFieldBytes(4, vpBytes)];

    const feedBytes = new Uint8Array([
      ...encFieldBytes(1, [...encStr(1, '2.0'), ...encVarField(3, 1796588000)]),
      ...encFieldBytes(2, entity1),
      ...encFieldBytes(2, entity2),
    ]);

    const decoded = decodeGtfsRtFeedMessage(feedBytes);
    expect(decoded.timestampUnix).toBe(1796588000);
    expect(decoded.entities).toHaveLength(2);
    expect(decoded.entities[0].tripId).toBe('i-tr1052_52');
    expect(decoded.entities[0].delaySec).toBe(420);
    expect(decoded.entities[0].stopUpdates[0].departureDelaySec).toBe(-120);
    expect(decoded.entities[0].vehicleLabel).toBe('6112-109');
    expect(decoded.entities[1].lat).toBeCloseTo(46.2458, 3);
    expect(decoded.entities[1].lon).toBeCloseTo(16.585, 3);

    const bundle = createSyntheticBundle();
    bundle.trips.push(
      {
        id: 'i-tr1052',
        n: '1052',
        r: 0,
        b: 1,
        w: 0, // GTFS didn't flag low-floor, live Končar 6112 will confirm it!
        s: [0, 1, 2],
        a: [720, 760, 800],
        d: [720, 762, 800],
        c: [[20260101, 20261231, 127]],
        km: 90,
      },
      {
        id: 'i-tr2099',
        n: '2099',
        r: 0,
        b: 0,
        w: 1, // GTFS guessed low-floor, live Macosa 7121 overrides to false!
        s: [0, 1],
        a: [720, 760],
        d: [720, 760],
        c: [[20260101, 20261231, 127]],
        km: 45,
      },
    );

    const resolved = resolveGtfsRtEntitiesToTelemetry(decoded.entities, bundle, '2026-12-06T12:20:00Z');
    expect(resolved['1052']).toBeDefined();
    expect(resolved['1052'].delayMinutes).toBe(7);
    expect(resolved['1052'].composition?.unitCode).toBe('6112-109');
    expect(resolved['1052'].provenance).toBe('live_gtfs_rt');
    expect(resolved['2099']).toBeDefined();
    expect(resolved['2099'].isGpsLive).toBe(true);
    expect(resolved['2099'].provenance).toBe('live_gps');

    // 3. GPS map-matching snaps ~85m drift onto polyline, leaves >500m outlier untouched
    const trackLine: [number, number][] = [
      [16.34, 46.305],
      [16.585, 46.245],
      [16.83, 46.16],
    ];
    const snappedNear = snapGpsToTrack(46.2458, 16.585, trackLine, 280);
    expect(snappedNear.snapped).toBe(true);
    expect(snappedNear.distMeters).toBeLessThan(120);
    expect(snappedNear.lat).toBeCloseTo(46.245, 3);

    const snappedFar = snapGpsToTrack(46.26, 16.585, trackLine, 280);
    expect(snappedFar.snapped).toBe(false);
    expect(snappedFar.lat).toBe(46.26);

    // 4. Snapshot honors live GPS provenance, snaps coords to track, and updates lowFloor from consist
    const snapKoncar = computeTrainSnapshot(
      bundle,
      bundle.trips.length - 2,
      '2026-12-06',
      740,
      true,
      [],
      resolved['1052'],
    );
    expect(snapKoncar.provenance).toBe('live_gtfs_rt');
    expect(snapKoncar.isGpsLive).toBe(false);
    expect(snapKoncar.composition?.unitCode).toBe('6112-109');
    expect(snapKoncar.amenities.lowFloorConfirmed).toBe(true);

    const snapMacosaGps = computeTrainSnapshot(
      bundle,
      bundle.trips.length - 1,
      '2026-12-06',
      740,
      true,
      [],
      resolved['2099'],
      { '0-1': trackLine },
    );
    expect(snapMacosaGps.provenance).toBe('live_gps');
    expect(snapMacosaGps.isGpsLive).toBe(true);
    expect(snapMacosaGps.lat).toBeCloseTo(46.245, 3); // snapped onto trackLine!
    expect(snapMacosaGps.amenities.lowFloorConfirmed).toBe(false); // Macosa overrides stale GTFS flag!

    // 5. Compass bearing along curved segments (N=0, E=90, S=180, W=270)
    expect(computeBearingDeg(16.0, 45.0, 16.0, 46.0)).toBe(0);
    expect(computeBearingDeg(16.0, 45.0, 17.0, 45.0)).toBe(90);
    expect(computeBearingDeg(16.0, 46.0, 16.0, 45.0)).toBe(180);
    expect(computeBearingDeg(17.0, 45.0, 16.0, 45.0)).toBe(270);
    const interp = interpolateAlongPolyline(
      [
        [16.0, 45.0],
        [17.0, 45.0],
      ],
      0.5,
    );
    expect(interp.bearingDeg).toBe(90);
    expect(snapKoncar.bearingDeg).not.toBeNull();
  });

  it('parses HŽPP tickets (UIC #UT zlib Aztec & text) and wires live delays into station boards', async () => {
    const bundle = createSyntheticBundle();

    // 1. Plain Croatian HŽPP ticket text
    const parsedText = parseHzppTicketText(
      'HŽPP KARTA Broj vlaka: 3011 Polazak: Varaždin Odredište: Koprivnica Datum: 07.12.2026',
      bundle,
    );
    expect(parsedText.trainNumber).toBe('3011');
    expect(parsedText.dateStr).toBe('2026-12-07');
    expect(parsedText.fromStopId).toBe('s-vz');
    expect(parsedText.toStopId).toBe('s-kc');
    expect(parsedText.targetUrl).toBe('/vlak/3011?date=2026-12-07&from=s-vz&to=s-kc');

    // 2. Synthetic UIC 918.3 #UT Aztec payload with real zlib-compressed U_TLAY block
    const inner = Buffer.from(
      'U_HEAD011178U_TLAY01Vlak 3011 Varaždin -> Koprivnica 08.12.2026',
      'utf8',
    );
    const compressed = zlib.deflateSync(inner);
    const uicBytes = new Uint8Array([
      ...Buffer.from('#UT01117800000000000000', 'ascii'),
      ...compressed,
    ]);
    const parsedUic = await parseHzppTicketPayload(uicBytes, bundle);
    expect(parsedUic.sourceFormat).toBe('uic_aztec');
    expect(parsedUic.trainNumber).toBe('3011');
    expect(parsedUic.dateStr).toBe('2026-12-08');
    expect(parsedUic.fromStopId).toBe('s-vz');
    expect(parsedUic.toStopId).toBe('s-kc');

    // 3. Live station board propagates live HŽPP delay + rolling stock onto departures/arrivals
    const live3011 = {
      ...parseHzppLivePayload(
        { '3011': { TrainNumber: 3011, Station: 'Varaždin', Delay: 9, FinishedAt: null, Status: null } },
        '2026-12-07T12:24:00Z',
      )['3011'],
      composition: decodeHzppComposition('6112-109'),
    };
    const board = getStationBoard(bundle, 0, '2026-12-07', 12 * 60 + 26, [], { '3011': live3011 });
    const row3011 = board.departures.find((r) => r.trainNumber === '3011');
    expect(row3011).toBeDefined();
    expect(row3011?.isLiveConfirmed).toBe(true);
    expect(row3011?.delayMinutes).toBe(9);
    expect(row3011?.estimatedTimeMin).toBe((row3011?.timeMin ?? 0) + 9);
    expect(row3011?.compositionUnit).toBe('6112-109');
  });

  it('computes EU 2021/782 delay compensation tiers and reklamacije@hzpp.hr draft', () => {
    const base = {
      trainNumber: '521',
      category: 'ICN',
      originName: 'Zagreb Glavni kolodvor',
      destinationName: 'Split',
      dateStr: '2026-12-07',
      lang: 'hr' as const,
    };
    expect(buildCompensationInfo({ ...base, delayMinutes: 59 })).toBeNull();

    const tier25 = buildCompensationInfo({ ...base, delayMinutes: 74 });
    expect(tier25).not.toBeNull();
    expect(tier25?.percent).toBe(25);
    expect(tier25?.thresholdMin).toBe(60);
    expect(tier25?.mailtoHref).toContain('mailto:reklamacije@hzpp.hr?');
    expect(tier25?.emailBody).toContain('ICN 521');
    expect(tier25?.emailBody).toContain('+74 min');

    const tier50 = buildCompensationInfo({ ...base, delayMinutes: 132, lang: 'en' });
    expect(tier50?.percent).toBe(50);
    expect(tier50?.thresholdMin).toBe(120);
    expect(tier50?.emailSubject).toContain('ICN 521');
  });

  it('tracks multi-leg journeys, shrinking approach tracks, and live two-train transfer countdowns', () => {
    // 1. Shrinking ("eaten") approach polyline trims cleanly as train moves toward transfer stop
    const approachLine: [number, number][] = [
      [16.0, 45.8],
      [16.4, 46.0],
      [16.82, 46.16],
    ];
    const halfRemaining = slicePolylineFromPoint(approachLine, 46.0, 16.4);
    expect(halfRemaining.length).toBe(2);
    expect(halfRemaining[0][0]).toBeCloseTo(16.4, 3);
    expect(halfRemaining[0][1]).toBeCloseTo(46.0, 3);
    expect(halfRemaining[1]).toEqual([16.82, 46.16]);

    // Once the connecting train arrives at the transfer station, the approach track disappears
    const arrivedRemaining = slicePolylineFromPoint(approachLine, 46.16, 16.82);
    expect(arrivedRemaining).toEqual([]);

    // 2. Journey URL encode/decode round-trip
    const url = buildJourneyUrl('2026-12-09', [
      { trainNumber: '3605', fromStopId: 's-vz', toStopId: 's-kc' },
      { trainNumber: '780', fromStopId: 's-kc', toStopId: 's-os' },
    ]);
    expect(url).toContain('/putovanje?');
    const qs = new URLSearchParams(url.split('?')[1]);
    expect(qs.get('date')).toBe('2026-12-09');
    expect(parseJourneyLegsParam(qs.get('legs'))).toEqual([
      { trainNumber: '3605', fromStopId: 's-vz', toStopId: 's-kc' },
      { trainNumber: '780', fromStopId: 's-kc', toStopId: 's-os' },
    ]);
    expect(parseJourneyLegsParam('bad,3605:s-vz:s-vz')).toEqual([]);

    // 3. Live transfer metrics account for BOTH leg 1 & leg 2 live delays + waiting-at-transfer pickup countdown
    const bundle = createSyntheticBundle();
    // Add Zagreb (stop 4) so Leg 2 approaches Koprivnica from another line before picking up passenger!
    bundle.stops.push({ id: 's-zg', name: 'Zagreb GK', lat: 45.804, lon: 15.979 });
    // Leg 1: Varaždin (0, 13:00=780) -> Koprivnica (1, 13:40=820)
    bundle.trips.push({
      n: '3605',
      r: 0,
      b: 1,
      w: 1,
      s: [0, 1],
      a: [780, 820],
      d: [780, 820],
      c: [[20260101, 20261231, 127]],
      km: 46,
    });
    // Leg 2: Zagreb GK (4, 12:50=770) -> Koprivnica (1, arr 13:55=835, dep 14:00=840) -> Kloštar (2, 14:30=870) -> Osijek (3, 15:40=940)
    bundle.trips.push({
      n: '780',
      r: 1,
      b: 1,
      w: 1,
      s: [4, 1, 2, 3],
      a: [770, 835, 870, 940],
      d: [770, 840, 870, 940],
      c: [[20260101, 20261231, 127]],
      km: 240,
    });

    const leg1 = resolveJourneyLegSpec(
      bundle,
      { trainNumber: '3605', fromStopId: 's-vz', toStopId: 's-kc' },
      '2026-12-09',
    );
    const leg2 = resolveJourneyLegSpec(
      bundle,
      { trainNumber: '780', fromStopId: 's-kc', toStopId: 's-os' },
      '2026-12-09',
    );
    expect(leg1).not.toBeNull();
    expect(leg2).not.toBeNull();
    expect(leg2?.boardPos).toBe(1); // Koprivnica is stop #1 (Zagreb GK is before boarding)

    // Current time 13:45 (825): passenger already arrived in Koprivnica on Leg 1 (+0m at 13:40),
    // while connecting train 780 is confirmed at Zagreb GK with +10m delay -> ETA Koprivnica 14:05 (845), dep 14:07 (847)!
    const live780 = parseHzppLivePayload(
      { '780': { TrainNumber: 780, Station: 'Zagreb GK', Delay: 10, FinishedAt: null, Status: null } },
      '2026-12-09T12:44:00Z',
    )['780'];

    const snap1 = computeTrainSnapshot(bundle, leg1!.tripIndex, '2026-12-09', 825, true, [], null);
    const snap2 = computeTrainSnapshot(bundle, leg2!.tripIndex, '2026-12-09', 825, true, [], live780);

    const transfer = computeLiveTransferMetrics(
      snap1,
      leg1!.alightPos,
      snap2,
      leg2!.boardPos,
      825,
      true,
    );
    expect(transfer.stationName).toBe('Koprivnica');
    expect(transfer.transferPhase).toBe('waiting_at_transfer');
    expect(transfer.isApproachingTransfer).toBe(true);
    expect(transfer.hasIncomingApproach).toBe(true);
    expect(transfer.approachOriginName).toBe('Zagreb GK');
    expect(transfer.minutesUntilPickupArrival).toBe(20); // 845 - 825
    expect(transfer.liveWaitMin).toBeGreaterThanOrEqual(25); // 20m scheduled + Leg 2 live delay
    expect(transfer.liveRisk).toBe('safe');
    expect(transfer.outgoingConfirmedStopName).toBe('Zagreb GK');
    expect(transfer.outgoingDepartureStatus).toBe('approaching');
    expect(transfer.outgoingDepartedConfirmed).toBe(false);
  });

  it('distinguishes possibly holding vs confirmed departed at transfer stations and detects single-track crossings', () => {
    // Build a realistic single-track corridor: Našice -> Đurđenovac -> Feričanci -> Čačinci
    const bundle: ScheduleBundle = {
      version: 'test-crossing',
      generatedAt: '2026-12-09T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 's-na', name: 'Našice', lat: 45.49, lon: 18.09 },
        { id: 's-dj', name: 'Đurđenovac', lat: 45.537, lon: 18.038 },
        { id: 's-fe', name: 'Feričanci', lat: 45.529, lon: 17.977 },
        { id: 's-ca', name: 'Čačinci', lat: 45.603, lon: 17.871 },
        { id: 's-os', name: 'Osijek', lat: 45.554, lon: 18.682 },
      ],
      routes: [{ id: 'r1', name: 'Osijek - Virovitica' }],
      trips: [
        // Train 780 (Westbound): Osijek(4) -> Našice(0) -> Đurđenovac(1, 17:41-17:49, 8m dwell!) -> Feričanci(2) -> Čačinci(3)
        {
          n: '780',
          r: 0,
          b: 1,
          w: 1,
          s: [4, 0, 1, 2, 3],
          a: [1010, 1050, 1061, 1076, 1090],
          d: [1010, 1052, 1069, 1077, 1090],
          c: [[20260101, 20261231, 127]],
          km: 80,
        },
        // Train 985 (Eastbound): Čačinci(3) -> Feričanci(2) -> Đurđenovac(1, 17:46-17:47, 1m dwell) -> Našice(0) -> Osijek(4)
        {
          n: '985',
          r: 0,
          b: 1,
          w: 1,
          s: [3, 2, 1, 0, 4],
          a: [1035, 1055, 1066, 1084, 1160],
          d: [1035, 1056, 1067, 1086, 1160],
          c: [[20260101, 20261231, 127]],
          km: 80,
        },
        // Train 2350 (Feeder into Đurđenovac, arrives 17:45 normally, +4m late = 17:49 vs 985 dep 17:47 -> -2m overlap)
        {
          n: '2350',
          r: 0,
          b: 1,
          w: 1,
          s: [0, 1],
          a: [1050, 1065],
          d: [1050, 1065],
          c: [[20260101, 20261231, 127]],
          km: 12,
        },
      ],
    };

    // 1. Scheduled single-track crossing on 780 @ Đurđenovac while 985 is +8m late (ETA 17:54 > 780 dep 17:49)
    const live985Late = parseHzppLivePayload(
      { '985': { TrainNumber: 985, Station: 'Čačinci', Delay: 8, FinishedAt: null, Status: null } },
      '2026-12-09T16:40:00Z',
    )['985'];
    const snap780AtDj = computeTrainSnapshot(bundle, 0, '2026-12-09', 1064, true, [], null);
    const holds780 = detectTrainStationHolds(bundle, 0, '2026-12-09', 1064, true, snap780AtDj, {
      '985': live985Late,
    });
    const djHold780 = holds780.byPos.get(2);
    expect(djHold780?.reason).toBe('crossing');
    expect(djHold780?.opposingTrain?.trainNumber).toBe('985');
    expect(djHold780?.opposingTrain?.status).toBe('approaching');
    expect(djHold780?.opposingTrain?.mayDelayDepartureMin).toBeGreaterThanOrEqual(5);
    expect(holds780.currentStopHold?.stopName).toBe('Đurđenovac');

    // 2. Once 985 confirms Našice (past Đurđenovac!), crossing is officially cleared!
    const live985Past = parseHzppLivePayload(
      { '985': { TrainNumber: 985, Station: 'Našice', Delay: 0, FinishedAt: null, Status: null } },
      '2026-12-09T17:00:00Z',
    )['985'];
    const holds780Cleared = detectTrainStationHolds(bundle, 0, '2026-12-09', 1068, true, snap780AtDj, {
      '985': live985Past,
    });
    expect(holds780Cleared.byPos.get(2)?.opposingTrain?.confirmedCleared).toBe(true);
    expect(holds780Cleared.byPos.get(2)?.opposingTrain?.status).toBe('cleared');

    // 3. Reverse side ("bio taj koji ga je čekao ili drugi"): 985 normally has only a 1m stop in Đurđenovac,
    //    so when 780 is on time 985 has NO crossing wait; when 780 is +10m late (ETA 17:51 > 985 dep 17:47),
    //    985 dynamically gets a `live_crossing` alert!
    const snap985 = computeTrainSnapshot(bundle, 1, '2026-12-09', 1064, true, [], null);
    const holds985OnTime = detectTrainStationHolds(bundle, 1, '2026-12-09', 1064, true, snap985, {});
    expect(holds985OnTime.byPos.get(2)).toBeUndefined();

    const live780Late = parseHzppLivePayload(
      { '780': { TrainNumber: 780, Station: 'Našice', Delay: 10, FinishedAt: null, Status: null } },
      '2026-12-09T16:40:00Z',
    )['780'];
    const holds985Dynamic = detectTrainStationHolds(bundle, 1, '2026-12-09', 1064, true, snap985, {
      '780': live780Late,
    });
    expect(holds985Dynamic.byPos.get(2)?.reason).toBe('live_crossing');
    expect(holds985Dynamic.byPos.get(2)?.opposingTrain?.trainNumber).toBe('780');

    // 4. Transfer departure confirmation: at 17:48 (1 min past 985's 17:47 dep), incoming 2350 is +4m (ETA 17:49):
    //    - While 985 is NOT confirmed past Đurđenovac -> `possibly_holding` ("Čeka vezu?")
    //    - Once 985 IS confirmed at Našice -> `departed_confirmed` ("✓ Prošao")
    const live2350Late = parseHzppLivePayload(
      { '2350': { TrainNumber: 2350, Station: 'Našice', Delay: 4, FinishedAt: null, Status: null } },
      '2026-12-09T16:40:00Z',
    )['2350'];
    const live985AtDj = parseHzppLivePayload(
      { '985': { TrainNumber: 985, Station: 'Đurđenovac', Delay: 0, FinishedAt: null, Status: null } },
      '2026-12-09T16:46:00Z',
    )['985'];

    const snap2350 = computeTrainSnapshot(bundle, 2, '2026-12-09', 1068, true, [], live2350Late);
    const snap985Holding = computeTrainSnapshot(bundle, 1, '2026-12-09', 1068, true, [], live985AtDj);
    const trHolding = computeLiveTransferMetrics(snap2350, 1, snap985Holding, 2, 1068, true);
    expect(trHolding.outgoingDepartureStatus).toBe('possibly_holding');
    expect(trHolding.outgoingDepartedConfirmed).toBe(false);

    const snap985Departed = computeTrainSnapshot(bundle, 1, '2026-12-09', 1068, true, [], live985Past);
    const trDeparted = computeLiveTransferMetrics(snap2350, 1, snap985Departed, 2, 1068, true);
    expect(trDeparted.outgoingDepartureStatus).toBe('departed_confirmed');
    expect(trDeparted.outgoingDepartedConfirmed).toBe(true);
    expect(trDeparted.outgoingDepartedConfirmedStopName).toBe('Našice');

    // 5. Never flag a single-track halt (like Vodovod right before Osijek) or a future non-overlapping
    //    opposing train departing Osijek AFTER our arrival (e.g. 985 arrives Osijek 19:20, 6050 departs 19:26 -> Vodovod 19:30)
    bundle.stops.push({ id: 's-vo', name: 'Vodovod', lat: 45.556, lon: 18.64 });
    // Train 985b: Našice(0) -> Vodovod(5, 19:16-19:16, 0m dwell halt) -> Osijek(4, 19:20)
    bundle.trips.push({
      n: '9850',
      r: 0,
      b: 1,
      w: 1,
      s: [0, 5, 4],
      a: [1100, 1156, 1160],
      d: [1100, 1156, 1160],
      c: [[20260101, 20261231, 127]],
      km: 50,
    });
    // Train 6050: Osijek(4, 19:26) -> Vodovod(5, 19:30) -> Našice(0, 20:10) — departs Osijek 6 min AFTER 9850 arrives!
    bundle.trips.push({
      n: '6050',
      r: 0,
      b: 1,
      w: 1,
      s: [4, 5, 0],
      a: [1166, 1170, 1210],
      d: [1166, 1170, 1210],
      c: [[20260101, 20261231, 127]],
      km: 50,
    });
    const snap9850 = computeTrainSnapshot(bundle, 3, '2026-12-09', 1120, true, [], null);
    const holds9850 = detectTrainStationHolds(bundle, 3, '2026-12-09', 1120, true, snap9850, {});
    expect(holds9850.byPos.get(1)).toBeUndefined();

    // 6. Unstaffed halt sitting BETWEEN two confirmed stations (e.g. Feričanci between Čačinci +13m and Đurđenovac +6m)
    //    must smoothly interpolate delay and NEVER jump backwards in time, while remaining unconfirmed (`confirmed: false`).
    const liveTrailBetween = {
      trainNumber: '985',
      delayMinutes: 6,
      lat: null,
      lon: null,
      confirmedStopName: 'Đurđenovac',
      confirmedStops: {
        's-ca': { delayMin: 13 },
        's-dj': { delayMin: 6 },
      },
      provenance: 'live_hzpp' as const,
      updatedAt: '2026-12-09T16:50:00Z',
    };
    const snapInterp = computeTrainSnapshot(bundle, 1, '2026-12-09', 1072, true, [], liveTrailBetween);
    // Stop 0: Čačinci (1035 + 13 = 1048, confirmed)
    // Stop 1: Feričanci (sched 1055, between +13 and +6 -> interpolated ~+9m -> ~1064, NEVER < 1048, unconfirmed)
    // Stop 2: Đurđenovac (1066 + 6 = 1072, confirmed)
    expect(snapInterp.timeline[0].confirmed).toBe(true);
    expect(snapInterp.timeline[1].confirmed).toBe(false);
    expect(snapInterp.timeline[2].confirmed).toBe(true);
    expect(snapInterp.timeline[1].estimatedArrMin).toBeGreaterThan(snapInterp.timeline[0].estimatedDepMin);
    expect(snapInterp.timeline[1].estimatedArrMin).toBeLessThan(snapInterp.timeline[2].estimatedArrMin);
    expect(snapInterp.timeline[1].delayMin).toBeGreaterThanOrEqual(6);
    expect(snapInterp.timeline[1].delayMin).toBeLessThanOrEqual(13);

    // 7. Distinct-branch junction feeder connection (spajanje dviju grana u čvorištu, e.g. Koprivnica->Kloštar + Bjelovar->Osijek)
    const junctionBundle: ScheduleBundle = {
      version: 'test-junction',
      generatedAt: '2026-12-09T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 's-bj', name: 'Bjelovar', lat: 45.898, lon: 16.842 },
        { id: 's-kl', name: 'Kloštar', lat: 45.989, lon: 17.152 },
        { id: 's-ka', name: 'Kalinovac', lat: 46.026, lon: 17.115 },
        { id: 's-pi', name: 'Pitomača', lat: 45.951, lon: 17.229 },
      ],
      routes: [{ id: 'r1', name: 'Zagreb - Osijek' }],
      trips: [
        // Main train 9851: Bjelovar(0) -> Kloštar(1, 15:30-15:36, 6m dwell) -> Pitomača(3, 15:46)
        {
          n: '9851',
          r: 0,
          b: 1,
          w: 1,
          s: [0, 1, 3],
          a: [889, 930, 946],
          d: [889, 936, 946],
          c: [[20260101, 20261231, 127]],
          km: 40,
        },
        // Distinct-branch feeder 2351: Kalinovac(2) -> Kloštar(1, arr 15:33)
        {
          n: '2351',
          r: 0,
          b: 1,
          w: 1,
          s: [2, 1],
          a: [926, 933],
          d: [926, 933],
          c: [[20260101, 20261231, 127]],
          km: 8,
        },
      ],
    };

    const live2351Late = parseHzppLivePayload(
      { '2351': { TrainNumber: 2351, Station: 'Kalinovac', Delay: 19, FinishedAt: null, Status: null } },
      '2026-12-09T14:42:00Z',
    )['2351'];
    const live9851AtKl = parseHzppLivePayload(
      { '9851': { TrainNumber: 9851, Station: 'Kloštar', Delay: 5, FinishedAt: null, Status: null } },
      '2026-12-09T14:36:00Z',
    )['9851'];

    const snapMain = computeTrainSnapshot(junctionBundle, 0, '2026-12-09', 942, true, [], live9851AtKl);
    const snapFeeder = computeTrainSnapshot(junctionBundle, 1, '2026-12-09', 942, true, [], live2351Late);

    const holdsMain = detectTrainStationHolds(junctionBundle, 0, '2026-12-09', 942, true, snapMain, {
      '2351': live2351Late,
    });
    expect(holdsMain.byPos.get(1)?.reason).toBe('junction_connection');
    expect(holdsMain.byPos.get(1)?.opposingTrain?.trainNumber).toBe('2351');

    const jTransfer = computeLiveTransferMetrics(snapFeeder, 1, snapMain, 1, 942, true);
    expect(jTransfer.isJunctionFeederConnection).toBe(true);
    expect(jTransfer.outgoingDepartureStatus).toBe('possibly_holding');

    // 8. Active hold pin keeps waiting train (9851) pinned at Kloštar while late feeder (2351) is still approaching,
    //    and releases immediately once 9851 confirms departure at Pitomača!
    const holdPin = resolveActiveHoldPin(snapMain, holdsMain, 942, true);
    expect(holdPin).not.toBeNull();
    expect(holdPin?.stopName).toBe('Kloštar');
    expect(holdPin?.waitingForTrainNumber).toBe('2351');

    const live9851Departed = parseHzppLivePayload(
      { '9851': { TrainNumber: 9851, Station: 'Pitomača', Delay: 12, FinishedAt: null, Status: null } },
      '2026-12-09T14:58:00Z',
    )['9851'];
    const snapMainDeparted = computeTrainSnapshot(
      junctionBundle,
      0,
      '2026-12-09',
      958,
      true,
      [],
      live9851Departed,
    );
    const holdsMainDeparted = detectTrainStationHolds(
      junctionBundle,
      0,
      '2026-12-09',
      958,
      true,
      snapMainDeparted,
      { '2351': live2351Late },
    );
    expect(resolveActiveHoldPin(snapMainDeparted, holdsMainDeparted, 958, true)).toBeNull();

    // 9. HŽPP direct anchor preserves departure delay (does NOT trim scheduled hub dwell at confirmed station)
    //    Reproduces Varaždin 3613 (arr 17:07, dep 17:12, HŽPP confirmed Varaždin +11m -> dep 17:23, NOT 17:20!)
    const hubBundle = createSyntheticBundle();
    hubBundle.trips.push({
      n: '3613',
      r: 0,
      b: 1,
      w: 1,
      s: [0, 1, 2, 3],
      a: [1000, 1027, 1038, 1060],
      d: [1000, 1032, 1038, 1060], // 5-min dwell at pos 1 (17:07-17:12)
      c: [[20260101, 20261231, 127]],
      km: 80,
    });
    const tIdx3613 = hubBundle.trips.length - 1;
    const live3613AtHub = parseHzppLivePayload(
      { '3613': { TrainNumber: 3613, Station: 'Koprivnica', Delay: 11, FinishedAt: null, Status: null } },
      '2026-12-20T16:26:00Z',
    )['3613'];
    const snap3613 = computeTrainSnapshot(hubBundle, tIdx3613, '2026-12-20', 1047, true, [], live3613AtHub);
    expect(snap3613.timeline[1].estimatedDepMin).toBe(1043); // 1032 + 11 = 17:23 (NOT trimmed to 1040!)
    expect(snap3613.timeline[2].estimatedArrMin).toBe(1049); // 1038 + 11 = 17:29 (still before Zbelava at 17:27!)

    // 10. Incoming turnaround consist detection (e.g. Koprivnica->Varaždin 3614 feeding Varaždin->Kotoriba 3312)
    //     and automatic removal once the outgoing train confirms departure past origin!
    const turnBundle: ScheduleBundle = {
      version: 'test-turnaround',
      generatedAt: '2026-12-20T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 's-kc', name: 'Koprivnica', lat: 46.163, lon: 16.827 },
        { id: 's-vz', name: 'Varaždin', lat: 46.308, lon: 16.342 },
        { id: 's-ck', name: 'Čakovec', lat: 46.384, lon: 16.433 },
      ],
      routes: [{ id: 'r1', name: 'Regional' }],
      trips: [
        // 3614: Koprivnica(0, 16:15) -> Varaždin(1, 16:57)
        {
          n: '3614',
          r: 0,
          b: 1,
          w: 1,
          s: [0, 1],
          a: [975, 1017],
          d: [975, 1017],
          c: [[20260101, 20261231, 127]],
          km: 42,
        },
        // 3312: Varaždin(1, 17:10) -> Čakovec(2, 17:25)
        {
          n: '3312',
          r: 0,
          b: 1,
          w: 1,
          s: [1, 2],
          a: [1030, 1045],
          d: [1030, 1045],
          c: [[20260101, 20261231, 127]],
          km: 14,
        },
      ],
    };
    const snap3312Before = computeTrainSnapshot(turnBundle, 1, '2026-12-20', 1010, true, [], null);
    const turnaround = detectIncomingTurnaround(turnBundle, 1, '2026-12-20', 1010, true, snap3312Before, {});
    expect(turnaround).not.toBeNull();
    expect(turnaround?.trainNumber).toBe('3614');
    expect(turnaround?.originName).toBe('Koprivnica');
    expect(turnaround?.isApproaching).toBe(true);

    // Once 3312 confirms departure from origin Varaždin (even before reaching Čakovec), hide incoming turnaround!
    const live3312OriginDep = parseHzppLivePayload(
      { '3312': { TrainNumber: 3312, Station: 'Varaždin', Delay: 5, FinishedAt: null, Status: null } },
      '2026-12-20T16:17:00Z',
    )['3312'];
    const snap3312OriginDep = computeTrainSnapshot(turnBundle, 1, '2026-12-20', 1037, true, [], live3312OriginDep);
    expect(
      detectIncomingTurnaround(turnBundle, 1, '2026-12-20', 1037, true, snap3312OriginDep, { '3312': live3312OriginDep }),
    ).toBeNull();

    // Once 3312 confirms Čakovec (past origin!), incoming turnaround vanishes automatically
    const live3312Past = parseHzppLivePayload(
      { '3312': { TrainNumber: 3312, Station: 'Čakovec', Delay: 2, FinishedAt: null, Status: null } },
      '2026-12-20T16:27:00Z',
    )['3312'];
    const snap3312Past = computeTrainSnapshot(turnBundle, 1, '2026-12-20', 1047, true, [], live3312Past);
    expect(
      detectIncomingTurnaround(turnBundle, 1, '2026-12-20', 1047, true, snap3312Past, { '3312': live3312Past }),
    ).toBeNull();
  });

  it('chains custom multi-leg routes step by step and exports a valid /putovanje URL', () => {
    const bundle = createSyntheticBundle();
    // Leg 1 candidates from Varaždin (idx 0) after 06:00 (360)
    const cands1 = findCandidateDepartures(bundle, 0, '2026-12-24', 360);
    expect(cands1.length).toBeGreaterThan(0);
    const corridors = buildReachableCorridorLines(bundle, null, cands1);
    expect(corridors.length).toBeGreaterThan(0);

    // Pick a candidate train from Varaždin (idx 0) that stops at Koprivnica (stopIdx 1)
    const firstTrain = cands1.find((c) => c.stopsAhead.some((s) => s.stopIdx === 1));
    expect(firstTrain).toBeDefined();
    const kcStop = firstTrain!.stopsAhead.find((s) => s.stopIdx === 1);
    expect(kcStop).toBeDefined();
    const leg1 = buildCustomLeg(bundle, firstTrain!, kcStop!.pos, '2026-12-24');
    expect(leg1).not.toBeNull();
    expect(leg1?.fromStopId).toBe('s-vz');
    expect(leg1?.toStopId).toBe('s-kc');

    // Chain Leg 2 from Koprivnica (idx 1) after leg1.arrMin + 3m
    const cands2 = findCandidateDepartures(bundle, 1, '2026-12-24', leg1!.arrMin + 3);
    expect(cands2.length).toBeGreaterThan(0);
    const leg2 = buildCustomLeg(bundle, cands2[0], cands2[0].stopsAhead[cands2[0].stopsAhead.length - 1].pos, '2026-12-24');
    expect(leg2).not.toBeNull();

    const summary = computeCustomPlanSummary(bundle, [leg1!, leg2!], '2026-12-24');
    expect(summary).not.toBeNull();
    expect(summary?.transfers.length).toBe(1);
    expect(summary?.transfers[0].stationName).toBe('Koprivnica');
    expect(summary?.journeyUrl).toContain('/putovanje?');

    // Verify round-trip parsing of the generated /putovanje legs query param
    const urlObj = new URL(`https://kadvlak.pages.dev${summary!.journeyUrl}`);
    const parsedSpecs = parseJourneyLegsParam(urlObj.searchParams.get('legs'));
    expect(parsedSpecs).toHaveLength(2);
    expect(parsedSpecs[0].trainNumber).toBe(leg1!.trainNumber);
    expect(parsedSpecs[1].trainNumber).toBe(leg2!.trainNumber);
  });

  it('builds valid RFC 5545 .ics calendar exports including post-midnight rollover and multi-leg transfers', () => {
    expect(formatIcsLocalDateTime('2026-12-31', 23 * 60 + 45)).toBe('20261231T234500');
    expect(formatIcsLocalDateTime('2026-12-31', 24 * 60 + 35)).toBe('20270101T003500');

    const ics = buildJourneyIcs(
      {
        dateStr: '2026-12-24',
        fromName: 'Varaždin',
        toName: 'Zagreb GK',
        legs: [
          {
            trainNumber: '3601',
            category: 'P',
            fromStopName: 'Varaždin',
            toStopName: 'Koprivnica',
            depMin: 6 * 60,
            arrMin: 6 * 60 + 50,
          },
          {
            trainNumber: '2203',
            category: 'U',
            fromStopName: 'Koprivnica',
            toStopName: 'Zagreb GK',
            depMin: 7 * 60 + 5,
            arrMin: 8 * 60 + 25,
            hasReplacementBus: true,
          },
        ],
        url: 'https://kadvlak.pages.dev/putovanje?date=2026-12-24&legs=3601:s-vz:s-kc,2203:s-kc:s-zg',
      },
      new Date('2026-12-24T05:00:00Z'),
    );

    const unfolded = ics.replace(/\r\n /g, '');
    // Verify RFC 5545 Section 3.1 75-octet folding on every physical line
    const enc = new TextEncoder();
    for (const line of ics.split('\r\n')) {
      expect(enc.encode(line).length).toBeLessThanOrEqual(75);
    }

    expect(ics).toContain('BEGIN:VCALENDAR\r\n');
    expect(ics).toContain('TZID:Europe/Zagreb\r\n');
    expect(ics).toContain('DTSTART;TZID=Europe/Zagreb:20261224T060000\r\n');
    expect(ics).toContain('DTEND;TZID=Europe/Zagreb:20261224T082500\r\n');
    expect(unfolded).toContain('SUMMARY:Vlak Varaždin → Zagreb GK (3601+2203)');
    expect(unfolded).toContain('Presjedanje: Koprivnica (15 min)');
    expect(unfolded).toContain('[Zamjenski autobus]');
    expect(ics).toContain('END:VCALENDAR\r\n');

    // Overnight midnight-crossing transfer (Leg 1 arrives 23:40, Leg 2 departs 00:50 next day -> 70 min transfer & next-day DTEND)
    const overnightIcs = buildJourneyIcs(
      {
        dateStr: '2026-12-24',
        fromName: 'Split',
        toName: 'Varaždin',
        legs: [
          { trainNumber: '1820', fromStopName: 'Split', toStopName: 'Zagreb GK', depMin: 21 * 60, arrMin: 23 * 60 + 40 },
          { trainNumber: '3001', fromStopName: 'Zagreb GK', toStopName: 'Varaždin', depMin: 50, arrMin: 140 },
        ],
      },
      new Date('2026-12-24T20:00:00Z'),
    );
    const unfoldedOvernight = overnightIcs.replace(/\r\n /g, '');
    expect(overnightIcs).toContain('DTSTART;TZID=Europe/Zagreb:20261224T210000\r\n');
    expect(overnightIcs).toContain('DTEND;TZID=Europe/Zagreb:20261225T022000\r\n');
    expect(unfoldedOvernight).toContain('Presjedanje: Zagreb GK (70 min)');
  });

  it('prevents GTFS-RT stopSequence bleed onto next stop, preserves positive HŽPP delays, scopes daily bus flags, keeps disjoint open rail blue, and fixes ticket/consist/punctuality edge cases', () => {
    const baseBundle = createSyntheticBundle();
    const threeStopBundle: ScheduleBundle = {
      ...baseBundle,
      trips: [
        {
          n: '3601',
          r: 0,
          b: 1,
          w: 1,
          s: [0, 1, 2],
          a: [360, 410, 440],
          d: [360, 415, 440],
          c: [[20260101, 20271231, 127]],
          km: 65,
        },
      ],
    };

    // 1. GTFS-RT stopSequence = 2 for stop index 1 must NOT falsely confirm stop index 2!
    const snapRt = computeTrainSnapshot(
      threeStopBundle,
      0, // 3601: s-vz (0) -> s-kc (1) -> s-kl (2)
      '2026-12-09',
      10 * 60,
      true,
      [],
      {
        trainNumber: '3601',
        delayMinutes: 7,
        lat: null,
        lon: null,
        stopTimeUpdates: [{ stopId: 's-kc', stopSequence: 2, arrivalDelayMin: 7, departureDelayMin: -2 }],
        provenance: 'live_gtfs_rt',
        updatedAt: '2026-12-09T09:00:00Z',
      },
    );
    expect(snapRt.timeline[1].confirmed).toBe(true);
    expect(snapRt.timeline[2].confirmed).toBe(false);

    // 2. Positive HŽPP delay (+11m) at confirmed intermediate station must NOT be wiped when nowMin < schedArr + 11!
    const snapPos = computeTrainSnapshot(
      threeStopBundle,
      0, // 3601 arrives s-kc at 06:50 (410), departs 06:55 (415)
      '2026-12-09',
      411, // 06:51 (< 410 + 11 = 421)
      true,
      [],
      {
        trainNumber: '3601',
        delayMinutes: 11,
        lat: null,
        lon: null,
        confirmedStopName: 'Koprivnica',
        provenance: 'live_hzpp',
        updatedAt: '2026-12-09T05:51:00Z',
      },
    );
    expect(snapPos.timeline[1].delayMin).toBe(11);
    expect(snapPos.timeline[2].delayMin).toBe(11);

    // 3. Daily digest with bus for 5826 and normal notice for 3601 must NOT tag 3601 as replacement bus
    const mixedDaily: ServiceAlert = {
      id: 'daily-mix',
      category: 'daily',
      title: 'Dnevne obavijesti za 9. prosinca 2026.',
      summary: '5826 Šibenik – Perković zamjenski autobus',
      changes: [
        'Zbog poteškoća vlak 5826 Šibenik – Perković zamijenjen je autobusom.',
        'Putnici vlaka 971 koriste redovni vlak 3601.',
      ],
      corridor: null,
      isReplacementBus: true,
      trainNumbers: ['5826', '971', '3601'],
      stopNames: [],
      delayMinutes: null,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr',
      lastSeenAt: '2026-12-09T06:00:00Z',
    };
    const snapNonBus = computeTrainSnapshot(threeStopBundle, 0, '2026-12-09', 380, true, [mixedDaily]);
    expect(snapNonBus.hasReplacementBus).toBe(false);
    expect(snapNonBus.isCurrentlyBus).toBe(false);

    // 4. Disjoint bus alerts on A->B and C->D must leave open rail B->C in highlightLines (not muted contextLines!)
    const fourStopBundle: ScheduleBundle = {
      ...baseBundle,
      stops: [
        { id: 'a', name: 'A', lat: 45.8, lon: 16.0 },
        { id: 'b', name: 'B', lat: 45.85, lon: 16.1 },
        { id: 'c', name: 'C', lat: 45.9, lon: 16.2 },
        { id: 'd', name: 'D', lat: 45.95, lon: 16.3 },
      ],
    };
    const busAB: ServiceAlert = {
      ...mixedDaily,
      id: 'bus-ab',
      category: 'works',
      corridorStopIds: ['a', 'b'],
      busRouteCoords: [
        [16.0, 45.8],
        [16.1, 45.85],
      ],
    };
    const busCD: ServiceAlert = {
      ...mixedDaily,
      id: 'bus-cd',
      category: 'works',
      corridorStopIds: ['c', 'd'],
      busRouteCoords: [
        [16.2, 45.9],
        [16.3, 45.95],
      ],
    };
    const split = splitRailAndBusForSlice(fourStopBundle, null, [0, 1, 2, 3], [busAB, busCD], false);
    expect(split.busLines).toHaveLength(2);
    expect(split.highlightLines).toHaveLength(1); // B -> C remains active blue rail!

    // 5. ticketParser handles suffix-overlapping station names ("Brod Moravice" vs "Moravice") and header dashes
    const moraviceBundle: ScheduleBundle = {
      ...baseBundle,
      stops: [
        { id: 's-bm', name: 'Brod Moravice', lat: 45.46, lon: 14.97 },
        { id: 's-m', name: 'Moravice', lat: 45.42, lon: 15.01 },
        { id: 's-zg', name: 'Zagreb Glavni kolodvor', lat: 45.8, lon: 15.98 },
      ],
    };
    const parsedTicket = parseHzppTicketText(
      'HŽPP - Putnički prijevoz d.o.o. Karta 24.12.2026. Brod Moravice Zagreb GK',
      moraviceBundle,
    );
    expect(parsedTicket.fromStopName).toBe('Brod Moravice');
    expect(parsedTicket.toStopName).toBe('Zagreb Glavni kolodvor');

    // 6. Composition & punctuality safety
    expect(decodeHzppComposition('AUTOBUS')?.family).toBe('unknown');
    expect(decodeHzppComposition('947861121095')?.unitCode).toBe('6112-109');
    expect(decodeHzppComposition('5111-012')?.family).toBe('macosa_emu');
    expect(formatPunctualityText(0, false, 'hr')).toBe('Procjena');
    expect(classifyPunctuality(Number.NaN, true, false)).toBe('on_time');
    expect(formatPunctualityText(Number.NaN, false, 'en')).toBe('Estimated');
  });
});

describe('Delay distribution statistics & car-by-car UIC consist decoding', () => {
  it('computes P50 median, P90 percentile, late %, avg, and 5 distribution buckets accurately', () => {
    expect(computeDelayDistributionStats([])).toBeNull();

    const stats = computeDelayDistributionStats([0, 0, -2, 2, 4, 5, 10, 14, 22, 35]);
    expect(stats).not.toBeNull();
    expect(stats!.sampleCount).toBe(10);
    expect(stats!.latePercent).toBe(70);
    expect(stats!.medianDelayMin).toBe(5);
    expect(stats!.p90DelayMin).toBe(22);
    expect(stats!.avgDelayMin).toBe(9.2);
    expect(stats!.buckets).toEqual({
      onTime: 30,
      d1_5: 30,
      d6_15: 20,
      d16_30: 10,
      d30Plus: 10,
    });
  });

  it('decodes semicolon UIC EVN consists and comma consists into ordered car-by-car units', () => {
    const uicConsist = decodeHzppComposition(
      '927820440174,2044-017;517820700338,Bee;617820000645,Beelmt;517871700012,WLee',
    );
    expect(uicConsist).not.toBeNull();
    expect(uicConsist!.family).toBe('loco_coaches');
    expect(uicConsist!.hasSleeper).toBe(true);
    expect(uicConsist!.coachCount).toBe(3);
    expect(uicConsist!.units).toHaveLength(4);
    expect(uicConsist!.units![0]).toMatchObject({
      index: 1,
      code: '2044-017',
      uicCode: '9278 2044 017-4',
      tagHr: 'Lokomotiva',
    });
    expect(uicConsist!.units![1]).toMatchObject({
      index: 2,
      code: 'Bee',
      uicCode: '5178 2070 033-8',
      tagHr: '2. razred',
    });
    expect(uicConsist!.units![2]).toMatchObject({
      index: 3,
      code: 'Beelmt',
      uicCode: '6178 2000 064-5',
      tagHr: '2. raz. · Bicikli',
    });
    expect(uicConsist!.units![3]).toMatchObject({
      index: 4,
      code: 'WLee',
      uicCode: '5178 7170 001-2',
      tagHr: 'Spavaći',
    });

    const commaConsist = decodeHzppComposition('1142-013, Aee, Bee');
    expect(commaConsist?.units).toHaveLength(3);
    expect(commaConsist?.units?.[0].tagHr).toBe('Lokomotiva');
    expect(commaConsist?.units?.[1].tagHr).toBe('1. razred');
    expect(commaConsist?.units?.[2].tagHr).toBe('2. razred');
    expect(commaConsist?.units?.[0].uicCode).toBeUndefined();
  });

  it('renders daily-digest replacement bus trains (e.g. P 3906 Čakovec-Macinec) in amber busLines instead of blue rail', () => {
    const medjimurjeBundle: ScheduleBundle = {
      version: '2026-12-24',
      generatedAt: '2026-12-24T02:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 's-ck', name: 'Čakovec', lat: 46.384, lon: 16.434 },
        { id: 's-du', name: 'Dunjkovec', lat: 46.382, lon: 16.375 },
        { id: 's-mc', name: 'Macinec', lat: 46.381, lon: 16.332 },
      ],
      routes: [{ id: 'r-cm', name: 'Čakovec - Macinec' }],
      trips: [
        {
          n: '3906',
          r: 0,
          b: 0,
          w: 0,
          s: [0, 1, 2],
          a: [900, 908, 916],
          d: [900, 908, 916],
          c: [[20261201, 20261231, 31]],
          km: 8.5,
        },
      ],
    };
    const dailyDigestBus: ServiceAlert = {
      id: 'hzpp-daily-3906',
      category: 'daily',
      title: 'Dnevne obavijesti za 24. prosinca 2026.',
      summary: 'Zbog smanjenja zakašnjenja vlaka 971 izostaje vlak 971.',
      changes: [
        'Zbog smanjenja zakašnjenja vlaka 971 izostaje vlak 971.',
        'Zamjenski autobus: između kolodvora Čakovec i Macinec umjesto vlakova 3900, 3902, 3904, 3906 od ponedjeljka do petka, osim blagdana.',
      ],
      corridor: null,
      isReplacementBus: true,
      trainNumbers: ['971', '3900', '3902', '3904', '3906'],
      stopNames: [],
      delayMinutes: null,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr',
      lastSeenAt: '2026-12-24T22:30:00Z',
    };

    const splitBus = splitRailAndBusForSlice(
      medjimurjeBundle,
      null,
      [0, 1, 2],
      [dailyDigestBus],
      false,
      '3906',
    );
    expect(splitBus.busLines).toHaveLength(1);
    expect(splitBus.highlightLines).toHaveLength(0);
    expect(splitBus.busStopIds.has('s-ck')).toBe(true);
    expect(splitBus.busStopIds.has('s-mc')).toBe(true);

    // Non-bus train (971) in the same daily digest MUST remain blue rail (highlightLines), NOT amber bus!
    const splitNonBus = splitRailAndBusForSlice(
      medjimurjeBundle,
      null,
      [0, 1, 2],
      [dailyDigestBus],
      false,
      '971',
    );
    expect(splitNonBus.busLines).toHaveLength(0);
    expect(splitNonBus.highlightLines).toHaveLength(1);
  });

  it('validates and snaps anonymous passenger GPS pings to rail while rejecting off-track, coarse, wrong-direction, and out-of-window spoofs', () => {
    const podravskaBundle: ScheduleBundle = {
      version: 'test',
      generatedAt: '2026-12-30T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 'na', name: 'Našice', lat: 45.489, lon: 18.088 },
        { id: 'dj', name: 'Đurđenovac', lat: 45.537, lon: 18.038 },
        { id: 'zd', name: 'Zdenci-Orahovica', lat: 45.585, lon: 17.95 },
        { id: 'sl', name: 'Slatina', lat: 45.702, lon: 17.702 },
      ],
      routes: [{ id: 'r1', name: 'Podravska' }],
      trips: [
        {
          n: '780',
          r: 0,
          b: 1,
          w: 1,
          s: [0, 1, 2, 3],
          a: [1051, 1068, 1085, 1110],
          d: [1052, 1069, 1085, 1110],
          c: [[20261201, 20270131, 127]],
          km: 39,
        },
        {
          n: '985',
          r: 0,
          b: 1,
          w: 1,
          s: [3, 2, 1, 0],
          a: [1025, 1049, 1064, 1090],
          d: [1025, 1049, 1073, 1092],
          c: [[20261201, 20270131, 127]],
          km: 39,
        },
      ],
    };

    const live780: LiveTrainTelemetry = {
      trainNumber: '780',
      delayMinutes: 10,
      lat: null,
      lon: null,
      confirmedStopName: 'Đurđenovac',
      provenance: 'live_hzpp',
      updatedAt: '2026-12-30T17:02:00Z',
    };

    // 1. Valid ping right on the track between Đurđenovac and Zdenci-Orahovica (~50 m offset), heading NW (~307°)
    const midLat = (45.537 + 45.585) / 2 + 0.0004;
    const midLon = (18.038 + 17.95) / 2;
    const ok = validateAndSnapPassengerPing(
      podravskaBundle,
      null,
      { trainNumber: '780', lat: midLat, lon: midLon, accuracyM: 12, speedKmh: 72, headingDeg: 307 },
      '2026-12-30',
      1085,
      live780,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.distMeters).toBeLessThanOrEqual(60);
      expect(ok.speedKmh).toBe(72);
    }

    // 2. Coarse laptop Wi-Fi accuracy (600 m) is rejected
    const coarse = validateAndSnapPassengerPing(
      podravskaBundle,
      null,
      { trainNumber: '780', lat: midLat, lon: midLon, accuracyM: 600, speedKmh: 72 },
      '2026-12-30',
      1085,
      live780,
    );
    expect(coarse.ok).toBe(false);
    if (!coarse.ok) expect(coarse.reason).toBe('coarse_accuracy');

    // 3. Off-track coordinate (Zagreb, ~180 km away) can NEVER teleport train 780
    const offTrack = validateAndSnapPassengerPing(
      podravskaBundle,
      null,
      { trainNumber: '780', lat: 45.8045, lon: 15.9788, accuracyM: 8, speedKmh: 60 },
      '2026-12-30',
      1085,
      live780,
    );
    expect(offTrack.ok).toBe(false);
    if (!offTrack.ok) expect(offTrack.reason).toBe('off_track');

    // 4. Opposing heading (SE ~127° while moving 70 km/h) is rejected as wrong_direction
    const wrongDir = validateAndSnapPassengerPing(
      podravskaBundle,
      null,
      { trainNumber: '780', lat: midLat, lon: midLon, accuracyM: 10, speedKmh: 70, headingDeg: 127 },
      '2026-12-30',
      1085,
      live780,
    );
    expect(wrongDir.ok).toBe(false);
    if (!wrongDir.ok) expect(wrongDir.reason).toBe('wrong_direction');

    // 5. Behind HŽPP confirmed Đurđenovac by > 3 km (back at Našice, ~6.6 km behind) is rejected
    const behind = validateAndSnapPassengerPing(
      podravskaBundle,
      null,
      { trainNumber: '780', lat: 45.489, lon: 18.088, accuracyM: 8, speedKmh: 40 },
      '2026-12-30',
      1085,
      live780,
    );
    expect(behind.ok).toBe(false);
    if (!behind.ok) expect(behind.reason).toBe('out_of_corridor_window');

    // 6. Cluster-consensus aggregation:
    // 2 valid riders staying on train + 1 alighted/outlier + 1 expired -> majority cluster (2) wins and excludes outlier from count!
    const nowMs = Date.parse('2026-12-30T17:10:00Z');
    const agg = aggregatePassengerPings(
      [
        { sessionHash: 's1', snappedLat: 45.55, snappedLon: 18.01, alongFrac: 0.30, speedKmh: 70, updatedAt: '2026-12-30T17:09:45Z' },
        { sessionHash: 's2', snappedLat: 45.552, snappedLon: 18.006, alongFrac: 0.31, speedKmh: 72, updatedAt: '2026-12-30T17:09:50Z' },
        { sessionHash: 'troll', snappedLat: 45.69, snappedLon: 17.72, alongFrac: 0.95, speedKmh: 10, updatedAt: '2026-12-30T17:09:40Z' },
        { sessionHash: 'stale', snappedLat: 45.50, snappedLon: 18.08, alongFrac: 0.05, speedKmh: 0, updatedAt: '2026-12-30T17:01:00Z' },
      ],
      nowMs,
    );
    expect(agg).not.toBeNull();
    expect(agg!.contributorCount).toBe(2);
    expect(agg!.alongFrac).toBe(0.31);
    expect(agg!.speedKmh).toBe(72);

    // 6b. 1-vs-1 split: 1 rider stayed on moving train (75 km/h ahead) while 1 alighted at station (0 km/h behind) -> moving rider wins!
    const splitAgg = aggregatePassengerPings(
      [
        { sessionHash: 'alighted', snappedLat: 45.537, snappedLon: 18.038, alongFrac: 0.25, speedKmh: 0, updatedAt: '2026-12-30T17:09:55Z' },
        { sessionHash: 'onboard', snappedLat: 45.585, snappedLon: 17.95, alongFrac: 0.55, speedKmh: 75, updatedAt: '2026-12-30T17:09:50Z' },
      ],
      nowMs,
    );
    expect(splitAgg).not.toBeNull();
    expect(splitAgg!.contributorCount).toBe(1);
    expect(splitAgg!.alongFrac).toBe(0.55);
    expect(splitAgg!.speedKmh).toBe(75);

    // 7. Auto-detect likely onboard train ranks heading-aligned train 780 ahead of opposing 985 and skips distant users
    const active = getAllActiveTrains(podravskaBundle, '2026-12-30', 1082, [], { '780': live780 });
    const detected = detectLikelyOnboardTrains(podravskaBundle, null, active, midLat, midLon, {
      accuracyM: 12,
      headingDeg: 307,
      speedKmh: 72,
    });
    expect(detected.length).toBe(1);
    expect(detected[0].train.trainNumber).toBe('780');
    expect(detected[0].confidence).toBe('high');

    const detectedFarAway = detectLikelyOnboardTrains(podravskaBundle, null, active, 45.8045, 15.9788);
    expect(detectedFarAway).toHaveLength(0);

    // 8. Moving passenger GPS releases a speculative crossing hold pin at a station and updates currentPositionLabel
    const live780WithMovingGps = {
      ...live780,
      lat: midLat,
      lon: midLon,
      provenance: 'live_gps' as const,
      isGpsLive: true,
      passengerGps: {
        lat: midLat,
        lon: midLon,
        alongFrac: ok.ok ? ok.alongFrac : 0.30,
        speedKmh: 61,
        updatedAt: new Date().toISOString(),
        contributorCount: 1,
      },
    };
    const snapMovingGps = computeTrainSnapshot(
      podravskaBundle,
      0,
      '2026-12-30',
      1075, // timetable thinks train is still stopped at Đurđenovac (1074..1076)
      true,
      [],
      live780WithMovingGps,
      null,
    );
    expect(snapMovingGps.currentPositionLabel).toBe('Đurđenovac → Zdenci-Orahovica');
    const holdsMoving = detectTrainStationHolds(
      podravskaBundle,
      0,
      '2026-12-30',
      1075,
      true,
      snapMovingGps,
      { '780': live780WithMovingGps },
    );
    // Even if a crossing hold existed at Đurđenovac, moving passenger GPS (61 km/h) must never freeze the pin there!
    expect(resolveActiveHoldPin(snapMovingGps, holdsMoving, 1075, true, null)).toBeNull();

    // 9. mergeLiveState never rewinds a freshly accepted passengerGps behind an older edge-cached /api/live
    const freshTs = new Date(Date.now() - 2_000).toISOString();
    const staleTs = new Date(Date.now() - 40_000).toISOString();
    const merged = mergeLiveState(
      {
        updatedAt: freshTs,
        live: {
          '780': {
            ...live780WithMovingGps,
            passengerGps: { ...live780WithMovingGps.passengerGps, speedKmh: 61, updatedAt: freshTs },
          },
        },
      },
      {
        updatedAt: staleTs,
        live: {
          '780': {
            ...live780WithMovingGps,
            passengerGps: { ...live780WithMovingGps.passengerGps, speedKmh: 0, updatedAt: staleTs },
          },
        },
      },
    );
    expect(merged.live['780']?.passengerGps?.speedKmh).toBe(61);
    expect(merged.live['780']?.passengerGps?.updatedAt).toBe(freshTs);

    // 10. Station-aware braking & dwell during GPS extrapolation: approaching a scheduled stop at 72 km/h
    // smoothly decelerates into the platform and holds there instead of overshooting past it!
    const stopsKm = [
      { alongKm: 0, schedDwellSec: 0, nextSegSpeedKmh: 72 },
      { alongKm: 5.0, schedDwellSec: 60, nextSegSpeedKmh: 72 },
      { alongKm: 12.0, schedDwellSec: 0, nextSegSpeedKmh: 0 },
    ];
    // Start 400 m before stop at 5.0 km going 72 km/h (20 m/s):
    // braking distance at 0.55 m/s² is ~364 m -> after 20 s it should be decelerating and NOT past 5.0 km
    const midBrake = extrapolateAlongStopsKm(4.6, 72, 20, stopsKm, 12.0);
    expect(midBrake.alongKm).toBeGreaterThan(4.6);
    expect(midBrake.alongKm).toBeLessThan(5.0);
    expect(midBrake.speedKmh).toBeLessThan(55);

    // After 50 s (arrived + dwelling at 5.0 km platform): holds right at 5.0 km with speed 0 km/h!
    const dwelling = extrapolateAlongStopsKm(4.6, 72, 50, stopsKm, 12.0);
    expect(dwelling.alongKm).toBeCloseTo(5.0, 3);
    expect(dwelling.speedKmh).toBe(0);

    // After 115 s (past 60 s dwell): gently accelerates past 5.0 km toward the 12.0 km stop
    const departed = extrapolateAlongStopsKm(4.6, 72, 115, stopsKm, 12.0);
    expect(departed.alongKm).toBeGreaterThan(5.0);
    expect(departed.speedKmh).toBeGreaterThan(0);

    // 11. Crossing hold with live GPS: moving passenger GPS clears `currentStopHold` immediately,
    // and an opposing train with a long 8-min dwell expires 6 min past estimated arrival instead of lingering!
    expect(holdsMoving.currentStopHold).toBeNull();
    const vtBundle: ScheduleBundle = {
      ...podravskaBundle,
      stops: [
        { id: 's-su', name: 'Suhopolje', lat: 45.794, lon: 17.487 },
        { id: 's-vt', name: 'Virovitica', lat: 45.825, lon: 17.399 },
        { id: 's-pi', name: 'Pitomača', lat: 45.951, lon: 17.229 },
      ],
      trips: [
        {
          n: '780',
          r: 0,
          b: 1,
          w: 1,
          s: [0, 1, 2],
          a: [1151, 1160, 1184],
          d: [1151, 1162, 1184],
          c: [[20261201, 20270131, 127]],
          km: 30,
        },
        {
          n: '581',
          r: 0,
          b: 1,
          w: 1,
          s: [2, 1, 0],
          a: [1136, 1155, 1172],
          d: [1136, 1163, 1172], // 8-min scheduled dwell at Virovitica (19:15-19:23)
          c: [[20261201, 20270131, 127]],
          km: 30,
        },
      ],
    };
    const liveVt780 = {
      trainNumber: '780',
      delayMinutes: 7,
      lat: null,
      lon: null,
      confirmedStopName: 'Virovitica',
      provenance: 'live_hzpp' as const,
      updatedAt: '2026-12-30T18:30:00Z',
    };
    const liveVt581 = {
      trainNumber: '581',
      delayMinutes: 20, // arrives Virovitica ~19:35 (1175), departs ~19:43 (1183)
      lat: null,
      lon: null,
      confirmedStopName: 'Pitomača',
      provenance: 'live_hzpp' as const,
      updatedAt: '2026-12-30T18:30:00Z',
    };
    // At 19:38 (1178, 3 min past 19:35): IC 581 is in `at_station` awaiting HŽPP confirmation (NOT approaching)
    const snapVt1938 = computeTrainSnapshot(vtBundle, 0, '2026-12-30', 1178, true, [], liveVt780);
    const holdsVt1938 = detectTrainStationHolds(vtBundle, 0, '2026-12-30', 1178, true, snapVt1938, {
      '780': liveVt780,
      '581': liveVt581,
    });
    expect(holdsVt1938.currentStopHold?.opposingTrain?.status).toBe('at_station');
    expect(holdsVt1938.currentStopHold?.opposingTrain?.confirmedAtThisStation).toBe(false);

    // At 19:42 (1182, > 6 min past 19:35): crossing banner expires cleanly (does NOT wait for 19:44 departure)
    const snapVt1942 = computeTrainSnapshot(vtBundle, 0, '2026-12-30', 1182, true, [], liveVt780);
    const holdsVt1942 = detectTrainStationHolds(vtBundle, 0, '2026-12-30', 1182, true, snapVt1942, {
      '780': liveVt780,
      '581': liveVt581,
    });
    expect(holdsVt1942.currentStopHold).toBeNull();

    // 12. Real-world Dec 30 regressions:
    // (a) DEPARTURE_NOT_CONFIRMED keeps P 3620 pinned at Koprivnica even 60+ min past scheduled departure
    // (b) U 973 -> P 3620 at Koprivnica is classified as a `feeder` (electric trunk -> diesel branch),
    //     NEVER fabricates `hasArrived: true` while live-confirmed at Sesvete/Križevci past 20:08,
    //     and remains tracked across an 80-min wait!
    // (c) Single-track origin departure crossing (`3617` leaving Varaždin into late `3620` at Zbelava)
    //     pins `3617` cleanly at Varaždin on MapPage/HomePage via `computeActiveHoldPinsByTrain`!
    const kcVzBundle: ScheduleBundle = {
      ...podravskaBundle,
      stops: [
        { id: 's-zg', name: 'Zagreb Glavni kolodvor', lat: 45.8045, lon: 15.9788 },
        { id: 's-kz', name: 'Križevci', lat: 46.017, lon: 16.544 },
        { id: 's-kc', name: 'Koprivnica', lat: 46.1655, lon: 16.8176 },
        { id: 's-lu', name: 'Ludbreg', lat: 46.256, lon: 16.615 },
        { id: 's-zb', name: 'Zbelava', lat: 46.289, lon: 16.404 },
        { id: 's-vz', name: 'Varaždin', lat: 46.307, lon: 16.345 },
      ],
      trips: [
        {
          n: '973',
          r: 0,
          b: 1,
          w: 1,
          s: [0, 1, 2],
          a: [1120, 1177, 1208], // Zagreb 18:40 -> Križevci 19:37 -> Koprivnica 20:08
          d: [1120, 1178, 1208],
          c: [[20261201, 20270131, 127]],
          km: 90,
        },
        {
          n: '3620',
          r: 0,
          b: 1,
          w: 1,
          s: [2, 3, 4, 5],
          a: [1239, 1262, 1286, 1292], // Koprivnica 20:39 -> Ludbreg 21:02 -> Zbelava 21:26 -> Varaždin 21:32
          d: [1239, 1263, 1286, 1292],
          c: [[20261201, 20270131, 127]],
          km: 47.5,
        },
        {
          n: '3617',
          r: 0,
          b: 1,
          w: 1,
          s: [5, 4, 3, 2],
          a: [1338, 1344, 1366, 1388], // Varaždin 22:18 -> Zbelava 22:24 -> Ludbreg 22:46 -> Koprivnica 23:08
          d: [1338, 1344, 1366, 1388],
          c: [[20261201, 20270131, 127]],
          km: 47.5,
        },
      ],
    };

    const liveKc2024: Record<string, any> = {
      '973': {
        trainNumber: '973',
        delayMinutes: 0,
        lat: null,
        lon: null,
        confirmedStopName: 'Zagreb Glavni kolodvor',
        provenance: 'live_hzpp',
        updatedAt: '2026-12-30T19:24:00Z',
      },
    };
    const snap3620At2024 = computeTrainSnapshot(kcVzBundle, 1, '2026-12-30', 1224, true, [], null);
    const incAt2024 = detectIncomingTurnaround(
      kcVzBundle,
      1,
      '2026-12-30',
      1224,
      true,
      snap3620At2024,
      liveKc2024,
    );
    expect(incAt2024).not.toBeNull();
    expect(incAt2024!.relation).toBe('feeder');
    expect(incAt2024!.hasArrived).toBe(false);
    expect(incAt2024!.isOverdueUnconfirmed).toBe(true);
    expect(incAt2024!.isApproaching).toBe(true);

    const liveKc2104: Record<string, any> = {
      '973': {
        trainNumber: '973',
        delayMinutes: 79,
        lat: null,
        lon: null,
        confirmedStopName: 'Križevci',
        provenance: 'live_hzpp',
        updatedAt: '2026-12-30T20:04:00Z',
      },
      '3620': {
        trainNumber: '3620',
        delayMinutes: 25,
        lat: null,
        lon: null,
        confirmedStopName: 'Koprivnica',
        liveStatus: 'DEPARTURE_NOT_CONFIRMED',
        provenance: 'live_hzpp',
        updatedAt: '2026-12-30T20:04:00Z',
      },
    };
    const snap3620At2104 = computeTrainSnapshot(
      kcVzBundle,
      1,
      '2026-12-30',
      1264,
      true,
      [],
      liveKc2104['3620'],
    );
    expect(snap3620At2104.departureNotConfirmed).toBe(true);
    expect(snap3620At2104.runState).toBe('running');
    const incAt2104 = detectIncomingTurnaround(
      kcVzBundle,
      1,
      '2026-12-30',
      1264,
      true,
      snap3620At2104,
      liveKc2104,
    );
    expect(incAt2104).not.toBeNull();
    expect(incAt2104!.trainNumber).toBe('973');
    expect(incAt2104!.delayMin).toBe(79);
    expect(incAt2104!.isApproaching).toBe(true);
    // P 3620 IS held at Koprivnica specifically because live feeder U 973 hasn't arrived yet!
    const holds3620At2104 = detectTrainStationHolds(
      kcVzBundle,
      1,
      '2026-12-30',
      1264,
      true,
      snap3620At2104,
      liveKc2104,
    );
    const pin3620At2104 = resolveActiveHoldPin(
      snap3620At2104,
      holds3620At2104,
      1264,
      true,
      incAt2104,
    );
    expect(pin3620At2104?.stopName).toBe('Koprivnica');
    expect(pin3620At2104?.waitingForTrainNumber).toBe('973');

    // Conversely, if U 973 ALREADY arrived (no unarrived feeder/crossing), DEPARTURE_NOT_CONFIRMED alone
    // must NOT freeze P 3620 at Koprivnica once it should have departed!
    const liveKcArrived: Record<string, any> = {
      '973': {
        trainNumber: '973',
        delayMinutes: 0,
        lat: null,
        lon: null,
        confirmedStopName: 'Koprivnica',
        finishedAt: '2026-12-30T19:08:00Z',
        provenance: 'live_hzpp',
        updatedAt: '2026-12-30T19:08:00Z',
      },
      '3620': {
        trainNumber: '3620',
        delayMinutes: 0,
        lat: null,
        lon: null,
        confirmedStopName: 'Koprivnica',
        liveStatus: 'DEPARTURE_NOT_CONFIRMED',
        provenance: 'live_hzpp',
        updatedAt: '2026-12-30T19:45:00Z',
      },
    };
    const snap3620Normal = computeTrainSnapshot(
      kcVzBundle,
      1,
      '2026-12-30',
      1250, // 20:50 (11 min after 20:39)
      true,
      [],
      liveKcArrived['3620'],
    );
    expect(snap3620Normal.currentPositionLabel).toBe('Koprivnica → Ludbreg');
    const incNormal = detectIncomingTurnaround(
      kcVzBundle,
      1,
      '2026-12-30',
      1250,
      true,
      snap3620Normal,
      liveKcArrived,
    );
    expect(incNormal).toBeNull();
    const holdsNormal = detectTrainStationHolds(
      kcVzBundle,
      1,
      '2026-12-30',
      1250,
      true,
      snap3620Normal,
      liveKcArrived,
    );
    expect(resolveActiveHoldPin(snap3620Normal, holdsNormal, 1250, true, incNormal)).toBeNull();

    const liveVz2222: Record<string, any> = {
      '3620': {
        trainNumber: '3620',
        delayMinutes: 60, // Ludbreg 22:02 -> Zbelava 22:26 -> Varaždin 22:32
        lat: null,
        lon: null,
        confirmedStopName: 'Ludbreg',
        provenance: 'live_hzpp',
        updatedAt: '2026-12-30T21:22:00Z',
      },
    };
    const activeAt2222 = getAllActiveTrains(kcVzBundle, '2026-12-30', 1342, [], liveVz2222);
    const pinsAt2222 = computeActiveHoldPinsByTrain(
      kcVzBundle,
      activeAt2222,
      '2026-12-30',
      1342,
      liveVz2222,
    );
    expect(pinsAt2222.get('3617')?.stopName).toBe('Varaždin');
    expect(pinsAt2222.get('3617')?.waitingForTrainNumber).toBe('3620');
    const heldMapTrains = applyHoldPinsToActiveTrains(activeAt2222, pinsAt2222, 'hr');
    const m3617 = heldMapTrains.find((t) => t.trainNumber === '3617');
    expect(m3617?.lat).toBeCloseTo(46.307, 3);
    expect(m3617?.lon).toBeCloseTo(16.345, 3);
    expect(m3617?.currentPositionLabel).toContain('Varaždin');
  });
});
