import { describe, expect, it } from 'vitest';
import { isAlertActiveOnDateAndTime, isAlertExpiredOnDate } from '../alerts/alertMatcher';
import {
  classifyStopAccessMode,
  matchBusStopNotes,
  stripNonStationSpurs,
} from '../alerts/enrichAlerts';
import {
  extractCorridorAndStops,
  extractDelayMinutes,
  extractTrainNumbers,
  parseHzppInfoHtml,
} from '../alerts/hzppParser';
import { sliceBusRoadToStops } from '../transit/geometry';
import {
  decodePolyline5,
  deserializeBusRouteFromStorage,
  encodePolyline5,
  serializeBusRouteForStorage,
} from '../transit/polyline';
import type { BusBoardingPoint, ScheduleBundle, ServiceAlert, StopRecord } from '../transit/types';

const SAMPLE_HZPP_HTML = `
<html><body>
  <h2>Stanje u prometu</h2>
  <h3>Dnevne obavijesti za 4. prosinca 2026.</h3>
  <p>Vlak 4061 kasni oko 18 minuta zbog čekanja veze. Na relaciji Varaždin - Koprivnica putnike umjesto vlaka 3008 prevoze zamjenski autobusi.</p>
  <h2>Radovi na pruzi</h2>
  <h3>Varaždin - Koprivnica (2. - 11.12.)</h3>
  <p>Zbog radova na pruzi umjesto pojedinih vlakova voze autobusi prema posebnom voznom redu.</p>
  <h3>Koprivnica - Kloštar (7. - 11.12.)</h3>
  <p>Radovi na dionici Koprivnica - Kloštar od 08:00 do 14:00, očekuju se kašnjenja do 15 minuta.</p>
  <h3>HŽ Putnički prijevoz</h3>
  <p>Footer content should be ignored.</p>
</body></html>
`;

describe('hzppParser', () => {
  it('extracts train numbers and delay minutes accurately', () => {
    expect(extractTrainNumbers('Vlak 4061 i vlakovi 3008, 701 voze redovno u 2026.')).toEqual([
      '4061',
      '3008',
      '701',
    ]);
    expect(extractDelayMinutes('Vlak kasni oko 18 minuta na dionici')).toBe(18);
    expect(extractDelayMinutes('Očekuju se kašnjenja do 25 min.')).toBe(25);
  });

  it('parses corridors and date ranges from works headings', () => {
    const parsed = extractCorridorAndStops('Križevci - Koprivnica - Kloštar - Virovitica (2.11. - 5.12.)');
    expect(parsed.corridor).toBe('Križevci - Koprivnica - Kloštar - Virovitica');
    expect(parsed.stopNames).toEqual(['Križevci', 'Koprivnica', 'Kloštar', 'Virovitica']);
    expect(parsed.validFrom).toBe('2.11.');
    expect(parsed.validTo).toBe('5.12.');
  });

  it('parses HŽPP info HTML into structured daily and works alerts', () => {
    const alerts = parseHzppInfoHtml(SAMPLE_HZPP_HTML);
    expect(alerts).toHaveLength(3);

    const daily = alerts.find((a) => a.category === 'daily');
    expect(daily).toBeDefined();
    expect(daily?.trainNumbers).toContain('4061');
    expect(daily?.trainNumbers).toContain('3008');
    expect(daily?.delayMinutes).toBe(18);
    expect(daily?.isReplacementBus).toBe(true);

    const vzKc = alerts.find((a) => a.corridor === 'Varaždin - Koprivnica');
    expect(vzKc?.category).toBe('works');
    expect(vzKc?.isReplacementBus).toBe(true);
    expect(vzKc?.stopNames).toEqual(['Varaždin', 'Koprivnica']);

    const kcKl = alerts.find((a) => a.corridor === 'Koprivnica - Kloštar');
    expect(kcKl?.delayMinutes).toBe(15);
  });

  it('handles open-start ("do 12.12."), year-crossing, and multi-range weekend exclusions', () => {
    const base: ServiceAlert = {
      id: 't',
      category: 'works',
      title: 'Test',
      summary: 'Test',
      corridor: 'Test',
      isReplacementBus: true,
      trainNumbers: [],
      stopNames: [],
      delayMinutes: null,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr/hr/informacije?type=info',
      lastSeenAt: '2026-12-04T10:00:00Z',
    };

    const openStart: ServiceAlert = { ...base, validFrom: 'do 12.12.', validTo: null };
    expect(isAlertActiveOnDateAndTime(openStart, '2026-12-09')).toBe(true);
    expect(isAlertActiveOnDateAndTime(openStart, '2026-12-12')).toBe(true);
    expect(isAlertActiveOnDateAndTime(openStart, '2026-12-13')).toBe(false);

    const crossYear: ServiceAlert = {
      ...base,
      validFrom: '13.12.2026.',
      validTo: '31.1.2027.',
    };
    expect(isAlertActiveOnDateAndTime(crossYear, '2026-12-09')).toBe(false);
    expect(isAlertActiveOnDateAndTime(crossYear, '2026-12-20')).toBe(true);
    expect(isAlertActiveOnDateAndTime(crossYear, '2027-01-15')).toBe(true);
    expect(isAlertActiveOnDateAndTime(crossYear, '2027-02-01')).toBe(false);

    const multiRange: ServiceAlert = {
      ...base,
      title: 'Varaždin - Koprivnica (2. - 11.12.)',
      summary: 'Zatvorena za promet od 2. do 4. prosinca te od 7. do 11. prosinca 2026.',
      validFrom: '2.',
      validTo: '11.12.',
    };
    expect(isAlertActiveOnDateAndTime(multiRange, '2026-12-04')).toBe(true);
    expect(isAlertActiveOnDateAndTime(multiRange, '2026-12-05')).toBe(false); // Sat gap
    expect(isAlertActiveOnDateAndTime(multiRange, '2026-12-06')).toBe(false); // Sun gap
    expect(isAlertActiveOnDateAndTime(multiRange, '2026-12-09')).toBe(true);
    expect(isAlertActiveOnDateAndTime(multiRange, '2026-12-12')).toBe(false); // Works finished -> normal rail!
  });

  it('detects strictly expired alerts while keeping active and upcoming notices visible', () => {
    const base: ServiceAlert = {
      id: 'exp',
      category: 'works',
      title: 'Test',
      summary: '',
      corridor: null,
      isReplacementBus: true,
      trainNumbers: [],
      stopNames: [],
      delayMinutes: null,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr',
      lastSeenAt: '2026-12-09T00:00:00Z',
    };
    expect(isAlertExpiredOnDate({ ...base, validFrom: '1.', validTo: '8.12.' }, '2026-12-09')).toBe(true);
    expect(isAlertExpiredOnDate({ ...base, validFrom: '9.11.', validTo: '9.12.' }, '2026-12-09')).toBe(false);
    expect(isAlertExpiredOnDate({ ...base, validFrom: '14.', validTo: '18.12.' }, '2026-12-09')).toBe(false);
    expect(isAlertExpiredOnDate({ ...base, validFrom: 'do 8.12.', validTo: null }, '2026-12-09')).toBe(true);
    expect(isAlertExpiredOnDate({ ...base, validFrom: 'do 12.12.', validTo: null }, '2026-12-09')).toBe(false);
    expect(
      isAlertExpiredOnDate(
        { ...base, category: 'daily', title: 'Dnevne obavijesti za 8. prosinca 2026.' },
        '2026-12-09',
      ),
    ).toBe(true);
    expect(
      isAlertExpiredOnDate(
        { ...base, category: 'daily', title: 'Dnevne obavijesti za 9. prosinca 2026.' },
        '2026-12-09',
      ),
    ).toBe(false);
  });
});

describe('bus routing geometry & station access classification', () => {
  it('classifies forecourt vs main-road HŽPP pickup descriptions accurately', () => {
    expect(classifyStopAccessMode('kod kolodvorske zgrade')).toBe('forecourt');
    expect(classifyStopAccessMode('ispred željezničkog kolodvora')).toBe('forecourt');
    expect(classifyStopAccessMode('kod zgrade stajališta')).toBe('forecourt');
    expect(classifyStopAccessMode('uređeno parkiralište između zgrade skladišta i ceste')).toBe(
      'forecourt',
    );

    expect(classifyStopAccessMode('na DC228 kod skretanja prema stajalištu')).toBe('main_road');
    expect(classifyStopAccessMode('na D23, pored stajališta')).toBe('main_road');
    expect(classifyStopAccessMode('na glavnoj cesti, kod željezničkog stajališta')).toBe(
      'main_road',
    );
    expect(
      classifyStopAccessMode('na DC3 autobusno ugibalište kod križanja sa ŽC3181'),
    ).toBe('main_road');
    expect(classifyStopAccessMode('autobusno stajalište (kod škole)')).toBe('main_road');
    expect(classifyStopAccessMode('kod kolodvorske zgrade (kombi)')).toBe('skip_detour');
    expect(classifyStopAccessMode('AUTOBUS SE NE ZAUSTAVLJA')).toBe('skip_detour');
    expect(
      classifyStopAccessMode('nije moguć prilaz minibusom, preporučujemo kolodvor Roč'),
    ).toBe('skip_detour');
    expect(classifyStopAccessMode(undefined)).toBe('auto');
  });

  it('matches multi-line, dash-separated, and comma-separated busStopLocations to GTFS stops', () => {
    const stops: StopRecord[] = [
      { id: 's1', name: 'Zaluka', lat: 45.6246, lon: 15.4632 },
      { id: 's2', name: 'Ozalj', lat: 45.61196, lon: 15.48241 },
      { id: 's3', name: 'Kukača', lat: 45.32, lon: 15.32 },
      { id: 's4', name: 'Virovitica', lat: 45.83, lon: 17.38 },
      { id: 's5', name: 'Bijela', lat: 45.58, lon: 17.24 },
    ];
    const notes = matchBusStopNotes(stops, [
      'stajalište Zaluka - na DC228 kod skretanja prema stajalištu',
      'kolodvor Ozalj - kod kolodvorske zgrade',
      'kolodvor KUKAČA:',
      '➢ za smjer Karlovac – Ogulin: ugibalište uz cestu D23',
      '➢ za smjer Ogulin – Karlovac: ugibalište ispred objekta Napoleon',
      'kolodvor VIROVITICA, ispred kolodvorske zgrade',
      'stajalište Bijela, AUTOBUS SE NE ZAUSTAVLJA',
    ]);
    expect(notes.get('s1')).toBe('na DC228 kod skretanja prema stajalištu');
    expect(notes.get('s2')).toBe('kod kolodvorske zgrade');
    expect(notes.get('s3')).toContain('ugibalište uz cestu D23');
    expect(notes.get('s3')).toContain('Napoleon');
    expect(notes.get('s4')).toBe('ispred kolodvorske zgrade');
    expect(notes.get('s5')).toBe('AUTOBUS SE NE ZAUSTAVLJA');
  });

  it('preserves station forecourt turn-in spurs while stripping off-station dead-end artifacts', () => {
    const ozaljForecourt: [number, number] = [15.48226, 45.6117];
    const routeWithTwoSpurs: [number, number][] = [
      [15.475, 45.614],
      [15.478, 45.613], // Junction into Kolodvorska cesta
      [15.4805, 45.6122],
      [15.48225, 45.6117], // Ozalj forecourt turnaround!
      [15.4805, 45.6122],
      [15.47805, 45.61298], // Back onto Karlovacka (< 140 m from junction)
      [15.48, 45.605], // Junction into bogus off-station side street
      [15.485, 45.605], // Bogus dead-end far from any station
      [15.48004, 45.60498], // Back onto main road
      [15.482, 45.598],
    ];

    const cleaned = stripNonStationSpurs(routeWithTwoSpurs, [ozaljForecourt]);
    // Ozalj turn-in MUST remain
    expect(cleaned.some(([lon, lat]) => Math.abs(lon - 15.48225) < 0.0005 && Math.abs(lat - 45.6117) < 0.0005)).toBe(true);
    // Bogus side-street dead-end MUST be removed
    expect(cleaned.some(([lon]) => Math.abs(lon - 15.485) < 0.0005)).toBe(false);
  });

  it('round-trips polyline5 and v2/v1 D1 storage cleanly at 1e5 precision', () => {
    const coords: [number, number][] = [
      [15.46322, 45.6246],
      [15.47811, 45.61302],
      [15.48226, 45.6117],
    ];
    const stopPoints: BusBoardingPoint[] = [
      {
        stopId: 'i-o831',
        stopName: 'Ozalj',
        lat: 45.6117,
        lon: 15.48226,
        mode: 'forecourt',
        routeIdx: 2,
        note: 'kod kolodvorske zgrade',
      },
    ];

    const decoded = decodePolyline5(encodePolyline5(coords));
    expect(decoded).toEqual(coords);

    const v2Json = serializeBusRouteForStorage(coords, stopPoints);
    const v2 = deserializeBusRouteFromStorage(v2Json);
    expect(v2.version).toBe(2);
    expect(v2.coords).toEqual(coords);
    expect(v2.stopPoints).toEqual(stopPoints);

    const v1 = deserializeBusRouteFromStorage(JSON.stringify(coords));
    expect(v1.version).toBe(1);
    expect(v1.coords).toEqual(coords);
    expect(v1.stopPoints).toBeUndefined();
  });

  it('slices bus routes using exact stop anchor indices', () => {
    const bundle: ScheduleBundle = {
      version: 'test',
      generatedAt: '2026-12-06T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 'a', name: 'Zaluka', lat: 45.6246, lon: 15.46322 },
        { id: 'b', name: 'Ozalj', lat: 45.61196, lon: 15.48241 },
        { id: 'c', name: 'Karlovac', lat: 45.49, lon: 15.55 },
      ],
      routes: [],
      trips: [],
    };
    const busCoords: [number, number][] = [
      [15.45, 45.63],
      [15.458, 45.625], // idx 1: Zaluka on DC228
      [15.478, 45.613],
      [15.48226, 45.6117], // idx 3: Ozalj forecourt
      [15.478, 45.613],
      [15.55, 45.49], // idx 5: Karlovac
    ];
    const anchors: BusBoardingPoint[] = [
      { stopId: 'a', stopName: 'Zaluka', lat: 45.625, lon: 15.458, mode: 'main_road', routeIdx: 1 },
      { stopId: 'b', stopName: 'Ozalj', lat: 45.6117, lon: 15.48226, mode: 'forecourt', routeIdx: 3 },
      { stopId: 'c', stopName: 'Karlovac', lat: 45.49, lon: 15.55, mode: 'forecourt', routeIdx: 5 },
    ];

    const slice = sliceBusRoadToStops(bundle, busCoords, [1, 2], anchors);
    expect(slice[0]).toEqual([15.48226, 45.6117]);
    expect(slice[slice.length - 1]).toEqual([15.55, 45.49]);
    expect(slice).toHaveLength(3);
  });
});
