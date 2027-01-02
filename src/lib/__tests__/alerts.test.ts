import { describe, expect, it } from 'vitest';
import {
  classifyBulletTrainRoles,
  extractAlertTrainInsights,
  extractDailyBusSubEntries,
  getAlertDelayMinutesForTrain,
  getAlertSummaryForTrain,
  getTrainCancellationInfo,
  isAlertActiveOnDateAndTime,
  isAlertExpiredOnDate,
  isAlertReplacementBusForTrain,
  isCroatianPublicHoliday,
  isDailyBulletFinished,
  matchAlertsForTripOnDate,
  resolveAlertLinkDateStr,
  resolveDailyBulletDateStr,
} from '../alerts/alertMatcher';
import {
  classifyDailyNoticeScope,
  computeDailyItemKey,
  computeDailyTopicKey,
  formatNoticeDisplayText,
  noticeWordSimilarity,
} from '../alerts/dailyItems';
import {
  applyLiveMutationsToJourneyLegs,
  applyLiveMutationsToJourneyOptions,
} from '../alerts/routeMutations';
import { resolveJourneyLegSpec } from '../transit/journeyTracking';
import { findJourneys } from '../transit/raptor';
import { inspectAlertParseDiagnostics } from '../alerts/diagnostics';
import {
  classifyStopAccessMode,
  matchBusStopNotes,
  stripNonStationSpurs,
} from '../alerts/enrichAlerts';
import {
  extractCorridorAndStops,
  extractDelayMinutes,
  extractTimeWindow,
  extractTrainNumbers,
  formatNoticeText,
  parseHzppInfoHtml,
  parseHzppInfoHtmlWithAudit,
} from '../alerts/hzppParser';
import { sliceBusRoadToStops, splitRailAndBusForSlice } from '../transit/geometry';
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

  it('parses real HŽPP daily notice colon intros, replacement-bus subheadings, strips footer, and matches train-specific summaries', () => {
    const dailyHtml = `
      <html><body>
        <h2>Stanje u prometu</h2>
        <h3>Dnevne obavijesti za 24. prosinca 2026.</h3>
        <p>Zbog poteškoća na infrastrukturi sljedeći vlakovi bit će supstituirani sa autobusom na relaciji:</p>
        <ul>
          <li>5826 Šibenik 14.27 - Perković 14.56</li>
          <li>5827 Perković 15.10 - Šibenik 15.39</li>
        </ul>
        <p>Zbog kvara vozila ne vozi vlak 971 na relaciji Koprivnica - Osijek, putnici koriste vlak 2212.</p>
        <p><strong>Obavijest o zamjenskom prijevozu autobusom</strong></p>
        <ul>
          <li>između kolodvora Koprivnica i Varaždin umjesto vlaka 3604 putnike prevoze autobusi. Ovdje možete preuzeti vozni red zamjenskih autobusa.</li>
          <li>između kolodvora Karlovac i Ozalj umjesto vlakova 3900 i 3907 voze autobusi. Ovdje možete preuzeti detalje.</li>
        </ul>
        <p><strong>Međunarodni promet</strong></p>
        <p>Više informacija možete dobiti na broj 060 333 444 ili na informacije@hzpp.hr.</p>
      </body></html>
    `;

    const alerts = parseHzppInfoHtml(dailyHtml);
    expect(alerts).toHaveLength(1);
    const daily = alerts[0];
    expect(daily.category).toBe('daily');
    expect(daily.changes).toBeDefined();
    expect(daily.changes!.length).toBe(4);

    // Colon intro is merged with its train bullets and dot-times are normalized to HH:MM
    expect(daily.changes![0]).toContain('supstituirani sa autobusom na relaciji:');
    expect(daily.changes![0]).toContain('5826 Šibenik 14:27 – Perković 14:56');
    expect(daily.changes![0]).toContain('5827 Perković 15:10 – Šibenik 15:39');

    // Replacement-bus lowercase bullets get "Zamjenski autobus:" prefix and strip download boilerplate
    expect(daily.changes![2]).toMatch(/^Zamjenski autobus: između kolodvora Koprivnica i Varaždin/);
    expect(daily.changes![2]).not.toContain('Ovdje možete preuzeti');
    expect(daily.changes![3]).toMatch(/^Zamjenski autobus: između kolodvora Karlovac i Ozalj/);

    // Footer boilerplate ("Međunarodni promet", 060 333 444) is excluded
    const joined = daily.changes!.join(' ');
    expect(joined).not.toContain('Međunarodni promet');
    expect(joined).not.toContain('060 333 444');

    // Per-train summary matching returns ONLY the relevant daily notice item
    expect(getAlertSummaryForTrain(daily, '971')).toContain('ne vozi vlak 971');
    expect(getAlertSummaryForTrain(daily, '971')).not.toContain('5826');
    expect(getAlertSummaryForTrain(daily, '3604')).toContain('Zamjenski autobus:');
    expect(getAlertSummaryForTrain(daily, '3604')).toContain('3604');
    expect(getAlertSummaryForTrain(daily, '3900')).toContain('Karlovac i Ozalj');
    expect(getAlertSummaryForTrain(daily, '5826')).toContain('5826 Šibenik');
    // Unmatched train falls back cleanly to overall summary
    expect(getAlertSummaryForTrain(daily, '9999')).toBe(daily.summary);

    // Per-train replacement-bus scoping prevents normal/cancelled trains in daily digest from becoming BUS
    expect(isAlertReplacementBusForTrain(daily, '5826')).toBe(true);
    expect(isAlertReplacementBusForTrain(daily, '3604')).toBe(true);
    expect(isAlertReplacementBusForTrain(daily, '971')).toBe(false);
    expect(isAlertReplacementBusForTrain(daily, '2212')).toBe(false);
    expect(getAlertDelayMinutesForTrain(daily, '971')).toBeNull();
  });

  it('keeps real HŽPP trains 2020/2022/2024, parses sata/optional-sati windows, preserves works colon intros, and strips website footers', () => {
    expect(extractTrainNumbers('Vlakovi 2020, 2022 i 2024 voze u 2026.')).toEqual([
      '2020',
      '2022',
      '2024',
    ]);
    expect(extractTimeWindow('od 22.00 do 4.00 sata')).toBe('22:00 – 04:00');
    expect(extractTimeWindow('od 08:00 do 14:00')).toBe('08:00 – 14:00');

    const worksHtml = `
      <html><body>
        <h2>Radovi na pruzi</h2>
        <h3>Novska - Sunja (11. - 29.1.)</h3>
        <p>Zbog radova na pruzi sljedeći vlakovi bit će supstituirani autobusom:</p>
        <ul>
          <li>5004 Novska 11.00 – Sunja 11.51 – Zagreb GK 13.08</li>
          <li>5003 Zagreb GK 11.14 – Sunja 12.36 – Novska 13.26</li>
        </ul>
        <p>Mjesta zaustavljanja autobusa:</p>
        <p>kolodvor BANOVA JARUGA – kod kolodvorske zgrade.</p>
        <footer><p>HŽ Putnički prijevoz društvo s ograničenom odgovornošću</p><p>Pravila privatnosti © 2026 HŽ Putnički prijevoz</p></footer>
      </body></html>
    `;
    const alerts = parseHzppInfoHtml(worksHtml);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].summary).toContain('supstituirani autobusom:');
    expect(alerts[0].summary).toContain('5004 Novska');
    expect(alerts[0].busStopLocations).toHaveLength(1);
    expect(alerts[0].busStopLocations![0]).not.toContain('Pravila privatnosti');
    expect(alerts[0].busStopLocations![0]).not.toContain('HŽ Putnički');
  });

  it('handles Dec->Jan/Feb year rollovers, holiday+weekend exclusions, multi-range month/time closures, and overnight windows', () => {
    const base: ServiceAlert = {
      id: 'yr',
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
      sourceUrl: 'https://www.hzpp.hr',
      lastSeenAt: '2026-12-24T10:00:00Z',
    };

    // "do 31.1." published in Dec 2026 is active in Dec 2026 and Jan 2027, expired in Feb 2027
    const doJan: ServiceAlert = { ...base, validFrom: 'do 31.1.', validTo: null };
    expect(isAlertActiveOnDateAndTime(doJan, '2026-12-24')).toBe(true);
    expect(isAlertActiveOnDateAndTime(doJan, '2027-01-31')).toBe(true);
    expect(isAlertActiveOnDateAndTime(doJan, '2027-02-01')).toBe(false);

    // "do 12.12." published in Dec 2026 does NOT resurrect on Jan 5, 2027
    const doDec: ServiceAlert = { ...base, validFrom: 'do 12.12.', validTo: null };
    expect(isAlertActiveOnDateAndTime(doDec, '2027-01-05')).toBe(false);

    // "od 13.12." published in Dec 2026 stays active on Jan 5, 2027
    const odDec: ServiceAlert = { ...base, validFrom: 'od 13.12.', validTo: null };
    expect(isAlertActiveOnDateAndTime(odDec, '2027-01-05')).toBe(true);

    // Future Feb 2027 notice seen on Dec 24, 2026 is NOT expired; stale Dec 2026 notice IS expired on Feb 1, 2027
    expect(isAlertExpiredOnDate({ ...base, validFrom: '1.', validTo: '15.2.' }, '2026-12-24')).toBe(false);
    expect(isAlertExpiredOnDate({ ...base, validFrom: '14.', validTo: '30.12.' }, '2027-02-01')).toBe(true);

    // Holiday + weekend exclusion: "osim 6. siječnja te subotom i nedjeljom"
    const dugoSelo: ServiceAlert = {
      ...base,
      title: 'Dugo Selo - Novo Drnje (4. - 29.1.)',
      summary: 'Zatvorena od 4. do 29. siječnja 2027., osim 6. siječnja te subotom i nedjeljom, od 8.15 do 16.15 sati.',
      validFrom: '4.',
      validTo: '29.1.',
      timeWindow: '08:15 – 16:15',
    };
    expect(isAlertActiveOnDateAndTime(dugoSelo, '2027-01-05')).toBe(true); // Tue
    expect(isAlertActiveOnDateAndTime(dugoSelo, '2027-01-06')).toBe(false); // Epiphany excluded
    expect(isAlertActiveOnDateAndTime(dugoSelo, '2027-01-09')).toBe(false); // Saturday excluded
    expect(isAlertActiveOnDateAndTime(dugoSelo, '2027-01-10')).toBe(false); // Sunday excluded

    // Explicit multi-day exclusion: "osim 16. i 17. siječnja"
    const golubovec: ServiceAlert = {
      ...base,
      title: 'Varaždin - Golubovec (7. - 31.1.)',
      summary: 'Zatvorena od 7. do 31. siječnja 2027., osim 16. i 17. siječnja, od 7.50 do 17.20 sati.',
      validFrom: '7.',
      validTo: '31.1.',
    };
    expect(isAlertActiveOnDateAndTime(golubovec, '2027-01-15')).toBe(true);
    expect(isAlertActiveOnDateAndTime(golubovec, '2027-01-16')).toBe(false);
    expect(isAlertActiveOnDateAndTime(golubovec, '2027-01-17')).toBe(false);

    // Multi-range with timestamps: Buzet - Pazin
    const buzet: ServiceAlert = {
      ...base,
      title: 'Buzet - Lupoglav - Pazin (11. - 29.1.)',
      summary:
        'Zatvorena od 11. siječnja u 4.00 sata do 15. siječnja 2027. u 18.30 sati, od 18. siječnja u 4.00 sata do 22. siječnja 2027. u 18.30 sati.',
      validFrom: '11.',
      validTo: '29.1.',
    };
    expect(isAlertActiveOnDateAndTime(buzet, '2027-01-14')).toBe(true);
    expect(isAlertActiveOnDateAndTime(buzet, '2027-01-16')).toBe(false); // Open Sat between ranges

    // Overnight train (20:48 -> 12:15+1) overlaps daytime 08:15-16:15 closure, and overnight 22:00-04:00 closure matches 23:00 & 01:00
    expect(isAlertActiveOnDateAndTime(dugoSelo, '2027-01-05', 1248, 2175)).toBe(true);
    const nightWork: ServiceAlert = { ...base, validFrom: '1.', validTo: '31.12.', timeWindow: '22:00 – 04:00' };
    expect(isAlertActiveOnDateAndTime(nightWork, '2026-12-24', 23 * 60, 23 * 60 + 40)).toBe(true);
    expect(isAlertActiveOnDateAndTime(nightWork, '2026-12-24', 60, 90)).toBe(true);
    expect(isAlertActiveOnDateAndTime(nightWork, '2026-12-24', 12 * 60, 13 * 60)).toBe(false);
  });

  it('matches express corridor spans and intra-corridor slices while rejecting Vojakovački Kloštar substring collision', () => {
    const stops: StopRecord[] = [
      { id: 's0', name: 'Dugo Selo', lat: 45.8, lon: 16.24 },
      { id: 's1', name: 'Božjakovina', lat: 45.82, lon: 16.28 },
      { id: 's2', name: 'Vrbovec', lat: 45.88, lon: 16.42 },
      { id: 's3', name: 'Gradec', lat: 45.91, lon: 16.48 },
      { id: 's4', name: 'Vojakovački Kloštar', lat: 45.95, lon: 16.51 },
      { id: 's5', name: 'Križevci', lat: 46.02, lon: 16.54 },
      { id: 's6', name: 'Lepavina', lat: 46.09, lon: 16.65 },
      { id: 's7', name: 'Sokolovac', lat: 46.11, lon: 16.71 },
      { id: 's8', name: 'Koprivnica', lat: 46.16, lon: 16.83 },
      { id: 's9', name: 'Novo Drnje', lat: 46.21, lon: 16.92 },
      { id: 's10', name: 'Kloštar', lat: 45.98, lon: 17.15 },
    ];
    const bundle: ScheduleBundle = {
      version: 'test',
      generatedAt: '2026-12-24T00:00:00Z',
      sourceLastModified: null,
      stops,
      routes: [{ id: 'r1', name: 'Test' }],
      trips: [
        // Express train stopping only at Dugo Selo, Vrbovec, Križevci, Koprivnica (4 of 10 corridor stops)
        { r: 0, n: '780', s: [0, 2, 5, 8], d: [600, 615, 635, 660], a: [600, 614, 634, 660], w: 0, b: 0, km: 70, c: [[20260101, 20271231, 127]] },
        // Local train Dugo Selo -> Vojakovački Kloštar -> Koprivnica (must NOT match Koprivnica-Kloštar!)
        { r: 0, n: '2202', s: [0, 4, 8], d: [600, 630, 660], a: [600, 629, 660], w: 0, b: 0, km: 70, c: [[20260101, 20271231, 127]] },
      ],
    };
    const corridorAlert: ServiceAlert = {
      id: 'ds-nd',
      category: 'works',
      title: 'Dugo Selo - Vrbovec - Križevci - Koprivnica - Novo Drnje (4. - 29.1.)',
      summary: 'Zatvorena od 4. do 29. siječnja 2027.',
      corridor: 'Dugo Selo - Vrbovec - Križevci - Koprivnica - Novo Drnje',
      isReplacementBus: true,
      trainNumbers: [],
      stopNames: ['Dugo Selo', 'Vrbovec', 'Križevci', 'Koprivnica', 'Novo Drnje'],
      corridorStopIds: ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9'],
      corridorStopNames: stops.slice(0, 10).map((s) => s.name),
      delayMinutes: null,
      validFrom: '4.',
      validTo: '29.1.',
      sourceUrl: 'https://www.hzpp.hr',
      lastSeenAt: '2026-12-24T10:00:00Z',
    };
    const klostarAlert: ServiceAlert = {
      id: 'kc-kl',
      category: 'works',
      title: 'Koprivnica - Kloštar (4. - 29.1.)',
      summary: 'Zatvorena od 4. do 29. siječnja 2027.',
      corridor: 'Koprivnica - Kloštar',
      isReplacementBus: true,
      trainNumbers: [],
      stopNames: ['Koprivnica', 'Kloštar'],
      corridorStopIds: ['s8', 's10'],
      corridorStopNames: ['Koprivnica', 'Kloštar'],
      delayMinutes: null,
      validFrom: '4.',
      validTo: '29.1.',
      sourceUrl: 'https://www.hzpp.hr',
      lastSeenAt: '2026-12-24T10:00:00Z',
    };

    // Express B 780 MUST match corridor works even though it only stops at 4 of 10 stops
    expect(
      matchAlertsForTripOnDate(bundle, bundle.trips[0], [0, 2, 5, 8], [corridorAlert], '2027-01-12'),
    ).toHaveLength(1);
    // Short intra-corridor passenger slice Dugo Selo -> Vrbovec MUST also match
    expect(
      matchAlertsForTripOnDate(bundle, bundle.trips[0], [0, 2], [corridorAlert], '2027-01-12'),
    ).toHaveLength(1);
    // Train 2202 stopping at Vojakovački Kloštar + Koprivnica must NOT match Koprivnica - Kloštar
    expect(
      matchAlertsForTripOnDate(bundle, bundle.trips[1], [0, 4, 8], [klostarAlert], '2027-01-12'),
    ).toHaveLength(0);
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

describe('semantic Croatian daily-notice train classification', () => {
  it('classifies cancelled->replacement pairs, bus->train transfers, standalone cancellations, delays, coupled trains, and never flags 2207/580 as buses', () => {
    const daily20261228: ServiceAlert = {
      id: 'hzpp-daily-2026-12-28',
      category: 'daily',
      title: 'Dnevne obavijesti za 28. prosinca 2026.',
      summary:
        'Zbog tehničkih poteškoća iz prometa izostaje vlak 2313 Zagreb GK 10.58- Gradec stj. 11.53, putnici će bit prevezeni vlakom 2205 Zagreb GK 11.06- Gradec stj. 12.02.',
      changes: [
        'Zbog tehničkih poteškoća iz prometa izostaje vlak 2313 Zagreb GK 10.58- Gradec stj. 11.53, putnici će bit prevezeni vlakom 2205 Zagreb GK 11.06- Gradec stj. 12.02.',
        'Iz prometa izostaje vlak 984 Gradec stj. 10.42- Zagreb GK 12.40, putnici će bit prevezeni vlakom 2208 Gradec stj. 12.01- Zagreb GK 12.56.',
        'Iz prometa izostaje vlak 931 Zagreb GK 14.35- Gradec stj. 15.17,putnici će bit prevezeni vlakom 2207 Zagreb GK 14.45- Gradec stj. 15.38 gdje presjedaju na zamjenski autobus.',
        'Putnici slijedećih vlakova bit će prevezeni autobusom: 932 Bjelovar 8.51 – Gradec stj. 9.27. Putnici u stajalištu Gradec presjedaju na vlak 580 do Zagreba GK.; 931 Gradec stj. 15.23 – Bjelovar 16.02',
        'Zbog prestanka napajanja električnom energijom putnička blagajna u stajalištu Vrapče do daljnjega ne ispostavlja prijevozne karte.',
        'Od 14 do 31. prosinca, izuzev vikenda i blagdana, zbog tehničkih poteškoća, putnici vlaka bit će prevezeni autobusom: 5829 Perković 13.26 – Šibenik 13.56',
        'U dane 24.,28.,29.,30. i 31.12.2026. te 04.,05.,07., i 08.01.2027. putnici vlaka 5201 Sunja 15.15- Novska 16.05 bit će prevezeni zamjenskim autobusom.',
        'Zamjenski autobus: između kolodvora Koprivnica i Varaždin umjesto vlaka 3604 od ponedjeljka do petka, osim blagdana.',
      ],
      corridor: null,
      isReplacementBus: true,
      trainNumbers: ['2313', '2205', '984', '2208', '931', '2207', '932', '580', '5829', '5201', '3604'],
      stopNames: [],
      delayMinutes: null,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr/hr/informacije?type=info',
      lastSeenAt: '2026-12-28T09:56:59Z',
    };

    const insights = extractAlertTrainInsights(daily20261228);

    // Cancelled -> replacement train pairs
    expect(insights.chips).toContainEqual(
      expect.objectContaining({
        kind: 'replaced_by_train',
        trainNumber: '2313',
        targetTrainNumber: '2205',
        thenBus: false,
      }),
    );
    expect(insights.chips).toContainEqual(
      expect.objectContaining({
        kind: 'replaced_by_train',
        trainNumber: '984',
        targetTrainNumber: '2208',
        thenBus: false,
      }),
    );
    expect(insights.chips).toContainEqual(
      expect.objectContaining({
        kind: 'replaced_by_train',
        trainNumber: '931',
        targetTrainNumber: '2207',
        thenBus: true,
      }),
    );
    // 931 is unified into the replaced_by_train+thenBus chip (not duplicated as a separate bus chip)
    expect(insights.chips.filter((c) => c.trainNumber === '931')).toHaveLength(1);

    // Bus -> onward connecting train pair
    expect(insights.chips).toContainEqual(
      expect.objectContaining({
        kind: 'bus_to_train',
        trainNumber: '932',
        targetTrainNumber: '580',
      }),
    );

    // Pure replacement buses
    expect(insights.chips).toContainEqual(expect.objectContaining({ kind: 'bus', trainNumber: '5829' }));
    expect(insights.chips).toContainEqual(expect.objectContaining({ kind: 'bus', trainNumber: '5201' }));
    expect(insights.chips).toContainEqual(expect.objectContaining({ kind: 'bus', trainNumber: '3604' }));

    // Replacement/connecting trains 2207 and 580 MUST NOT be flagged as replacement buses!
    expect(isAlertReplacementBusForTrain(daily20261228, '2207')).toBe(false);
    expect(isAlertReplacementBusForTrain(daily20261228, '580')).toBe(false);
    expect(isAlertReplacementBusForTrain(daily20261228, '2313')).toBe(false);
    expect(isAlertReplacementBusForTrain(daily20261228, '2205')).toBe(false);
    expect(isAlertReplacementBusForTrain(daily20261228, '984')).toBe(false);
    expect(isAlertReplacementBusForTrain(daily20261228, '2208')).toBe(false);
    // Actual bus-replaced trains MUST return true
    expect(isAlertReplacementBusForTrain(daily20261228, '932')).toBe(true);
    expect(isAlertReplacementBusForTrain(daily20261228, '931')).toBe(true);
    expect(isAlertReplacementBusForTrain(daily20261228, '5829')).toBe(true);
    expect(isAlertReplacementBusForTrain(daily20261228, '5201')).toBe(true);
    expect(isAlertReplacementBusForTrain(daily20261228, '3604')).toBe(true);

    // Daily bus sub-entries for OSRM enrichment exclude 2207 and 580, and separate 932 vs 931 cleanly
    const validSet = new Set(daily20261228.trainNumbers);
    expect(extractDailyBusSubEntries(daily20261228.changes![2], validSet)).toEqual([]);
    const bullet4Subs = extractDailyBusSubEntries(daily20261228.changes![3], validSet);
    expect(bullet4Subs).toHaveLength(2);
    expect(bullet4Subs[0].trainNumbers).toEqual(['932']);
    expect(bullet4Subs[1].trainNumbers).toEqual(['931']);

    // Per-bullet inline roles distinguish 931 cancelled in bullet 3 vs bus in bullet 4
    const bullet3Roles = classifyBulletTrainRoles(daily20261228.changes![2], daily20261228.trainNumbers);
    expect(bullet3Roles.get('931')).toBe('cancelled');
    expect(bullet3Roles.get('2207')).toBe('replacement');
    const bullet4Roles = classifyBulletTrainRoles(daily20261228.changes![3], daily20261228.trainNumbers);
    expect(bullet4Roles.get('932')).toBe('bus');
    expect(bullet4Roles.get('580')).toBe('connecting');
    expect(bullet4Roles.get('931')).toBe('bus');

    // Cross-page cancellation helper identifies cancelled trains + replacement numbers on active date only
    expect(getTrainCancellationInfo([daily20261228], '2313', '2026-12-28')).toEqual(
      expect.objectContaining({ cancelled: true, replacementTrain: '2205' }),
    );
    expect(getTrainCancellationInfo([daily20261228], '931', '2026-12-28')).toEqual(
      expect.objectContaining({ cancelled: true, replacementTrain: '2207', thenBus: true }),
    );
    expect(getTrainCancellationInfo([daily20261228], '2205', '2026-12-28')).toBeNull();
    expect(getTrainCancellationInfo([daily20261228], '2313', '2026-12-29')).toBeNull();
  });

  it('handles standalone cancellations, coupled trains, mixed delay+bus paragraphs, and shortened routes', () => {
    const mixed: ServiceAlert = {
      id: 'hzpp-mixed',
      category: 'daily',
      title: 'Dnevne obavijesti za 29. prosinca 2026.',
      summary: 'Test',
      changes: [
        'Zbog kvara iz prometa izostaje vlak 971.',
        'Vlak 4061 kasni oko 18 minuta zbog čekanja veze. Na relaciji Varaždin - Koprivnica putnike umjesto vlaka 3008 prevoze zamjenski autobusi.',
        'Vlak 790 vozi spojen s vlakom 792 na dionici Zagreb GK - Koprivnica.',
        'Vlak 2204 vozi skraćeno do kolodvora Križevci.',
      ],
      corridor: null,
      isReplacementBus: true,
      trainNumbers: ['971', '4061', '3008', '790', '792', '2204'],
      stopNames: [],
      delayMinutes: 18,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr/hr/informacije?type=info',
      lastSeenAt: '2026-12-29T08:00:00Z',
    };

    const insights = extractAlertTrainInsights(mixed);
    expect(insights.chips).toContainEqual(expect.objectContaining({ kind: 'cancelled', trainNumber: '971' }));
    expect(insights.chips).toContainEqual(
      expect.objectContaining({ kind: 'delayed', trainNumber: '4061', delayMinutes: 18 }),
    );
    expect(insights.chips).toContainEqual(expect.objectContaining({ kind: 'bus', trainNumber: '3008' }));
    expect(insights.chips).toContainEqual(
      expect.objectContaining({ kind: 'coupled_with', trainNumber: '790', targetTrainNumber: '792' }),
    );
    expect(insights.chips).toContainEqual(expect.objectContaining({ kind: 'modified', trainNumber: '2204' }));

    expect(isAlertReplacementBusForTrain(mixed, '3008')).toBe(true);
    expect(isAlertReplacementBusForTrain(mixed, '4061')).toBe(false);
    expect(isAlertReplacementBusForTrain(mixed, '971')).toBe(false);
    expect(isAlertReplacementBusForTrain(mixed, '790')).toBe(false);
    expect(isAlertReplacementBusForTrain(mixed, '2204')).toBe(false);
  });

  it('normalizes HŽPP dot-formatted clock times to HH:MM and tidies spacing without corrupting Croatian dates', () => {
    expect(
      formatNoticeText(
        'Zbog tehničkih poteškoća iz prometa izostaje vlak 2313 Zagreb GK 10.58- Gradec stj. 11.53, putnici će bit prevezeni vlakom 2205 Zagreb GK 11.06- Gradec stj. 12.02.',
      ),
    ).toBe(
      'Zbog tehničkih poteškoća iz prometa izostaje vlak 2313 Zagreb GK 10:58 – Gradec stj. 11:53, putnici će bit prevezeni vlakom 2205 Zagreb GK 11:06 – Gradec stj. 12:02.',
    );

    expect(
      formatNoticeText(
        'Iz prometa izostaje vlak 931 Zagreb GK 14.35- Gradec stj. 15.17,putnici će bit prevezeni vlakom 2207 Zagreb GK 14.45- Gradec stj. 15.38 gdje presjedaju na zamjenski autobus.',
      ),
    ).toBe(
      'Iz prometa izostaje vlak 931 Zagreb GK 14:35 – Gradec stj. 15:17, putnici će bit prevezeni vlakom 2207 Zagreb GK 14:45 – Gradec stj. 15:38 gdje presjedaju na zamjenski autobus.',
    );

    expect(
      formatNoticeText(
        'Putnici slijedećih vlakova bit će prevezeni autobusom: 932 Bjelovar 8.51 – Gradec stj. 9.27.; 931 Gradec stj. 15.23 – Bjelovar 16.02',
      ),
    ).toBe(
      'Putnici slijedećih vlakova bit će prevezeni autobusom: 932 Bjelovar 08:51 – Gradec stj. 09:27.; 931 Gradec stj. 15:23 – Bjelovar 16:02',
    );

    // Dates MUST stay completely untouched, while times on the same line become HH:MM
    expect(
      formatNoticeText(
        'U dane 24.,28.,29.,30. i 31.12.2026. te 04.,05.,07., i 08.01.2027. putnici vlaka 5201 Sunja 15.15- Novska 16.05 bit će prevezeni zamjenskim autobusom.',
      ),
    ).toBe(
      'U dane 24., 28., 29., 30. i 31.12.2026. te 04., 05., 07., i 08.01.2027. putnici vlaka 5201 Sunja 15:15 – Novska 16:05 bit će prevezeni zamjenskim autobusom.',
    );

    expect(
      formatNoticeText(
        'Zatvorena od 2.11. do 5.12. (do 12.12.) od 8.05 do 16.10 sati, te u 4.00 sata.',
      ),
    ).toBe('Zatvorena od 2.11. do 5.12. (do 12.12.) od 08:05 do 16:10 sati, te u 04:00 sata.');
  });

  it('detects finished daily bullets with a 30-min buffer while never dimming recurring notices', () => {
    // 10:58-11:53 / 11:06-12:02 -> active at 12:15 (within 30m grace), finished at 12:40
    const bullet =
      'Iz prometa izostaje vlak 2313 Zagreb GK 10.58- Gradec stj. 11.53, putnici će bit prevezeni vlakom 2205 Zagreb GK 11.06- Gradec stj. 12.02.';
    expect(isDailyBulletFinished(bullet, 11 * 60 + 30)).toBe(false);
    expect(isDailyBulletFinished(bullet, 12 * 60 + 15)).toBe(false);
    expect(isDailyBulletFinished(bullet, 12 * 60 + 40)).toBe(true);

    // Recurring weekday notice must NEVER be marked finished even at 22:00
    expect(
      isDailyBulletFinished(
        'Zamjenski autobus: umjesto vlaka 2251 Križevci 5.15 – Koprivnica 5.51 od ponedjeljka do petka, osim blagdana.',
        22 * 60,
      ),
    ).toBe(false);

    // Open-ended station notice without clock times is never marked finished
    expect(
      isDailyBulletFinished(
        'Putnička blagajna u stajalištu Vrapče do daljnjega ne ispostavlja karte.',
        20 * 60,
      ),
    ).toBe(false);
  });

  it('captures parser anomalies and deduplicated daily-notice snapshots in inspectAlertParseDiagnostics', () => {
    const fetchErr = inspectAlertParseDiagnostics([], null, {
      httpStatus: 503,
      fetchError: 'HTTP 503 Service Unavailable',
    });
    expect(fetchErr).toHaveLength(1);
    expect(fetchErr[0].kind).toBe('fetch_error');

    const empty = inspectAlertParseDiagnostics([], null, {
      httpStatus: 200,
      htmlSnippet: '<html><body>Maintenance</body></html>',
    });
    expect(empty).toHaveLength(1);
    expect(empty[0].kind).toBe('empty_parse');

    const weirdAlert: ServiceAlert = {
      id: 'hzpp-weird',
      category: 'daily',
      title: 'Dnevne obavijesti za 29. prosinca 2026.',
      summary: 'Posebna obavijest za vlak 99999.',
      changes: [
        'Posebna nepoznata formulacija za vlak 99999 bez ikakve ključne riječi.',
        'Više informacija na 060 333 444.',
      ],
      corridor: null,
      isReplacementBus: false,
      trainNumbers: ['99999'],
      stopNames: [],
      delayMinutes: null,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr',
      lastSeenAt: '2026-12-29T08:00:00Z',
    };
    const fakeBundle: ScheduleBundle = {
      version: 'test',
      generatedAt: '2026-12-28T00:00:00Z',
      sourceLastModified: null,
      stops: [],
      routes: [],
      trips: [],
    };
    const diags = inspectAlertParseDiagnostics([weirdAlert], fakeBundle);
    const kinds = diags.map((d) => d.kind);
    expect(kinds).toContain('daily_snapshot');
    expect(kinds).toContain('unclassified_train');
    expect(kinds).toContain('footer_leak');
    expect(kinds).toContain('unknown_gtfs_train');
  });

  it('formats Place Time - Place Time pairs into Place → Place (Time–Time) for passenger display', () => {
    expect(
      formatNoticeDisplayText(
        'Zbog tehničkih poteškoća iz prometa izostaje vlak 2313 Zagreb GK 10.58- Gradec stj. 11.53, putnici će bit prevezeni vlakom 2205 Zagreb GK 11.06- Gradec stj. 12.02.',
      ),
    ).toBe(
      'Zbog tehničkih poteškoća iz prometa izostaje vlak 2313 Zagreb GK → Gradec stj. (10:58–11:53), putnici će biti prevezeni vlakom 2205 Zagreb GK → Gradec stj. (11:06–12:02).',
    );

    expect(
      formatNoticeDisplayText(
        'U dane 24., 28., 29., 30. i 31.12.2026. putnici vlaka 5201 Sunja 15.15 – Novska 16.05 bit će prevezeni zamjenskim autobusom.',
      ),
    ).toBe(
      'U dane 24., 28., 29., 30. i 31.12.2026. putnici vlaka 5201 Sunja → Novska (15:15–16:05) bit će prevezeni zamjenskim autobusom.',
    );

    expect(
      formatNoticeDisplayText(
        'Od 14 do 31. prosinca, izuzev vikenda i blagdana, putnici vlaka bit će prevezeni autobusom: 5829 Perković 13.26 – Šibenik 13.56',
      ),
    ).toBe(
      'Od 14. do 31. prosinca, izuzev vikenda i blagdana, putnici vlaka bit će prevezeni autobusom: 5829 Perković → Šibenik (13:26–13:56)',
    );
  });

  it('classifies daily notice bullets into breaking, today, recurring, and station_info scopes', () => {
    expect(
      classifyDailyNoticeScope(
        'Zbog izvanrednog događaja na području kolodvora Gradec moguća su kašnjenja vlakova. Putnici vlakova 984 i 2208 nastavit će putovanje vlakom 986.',
      ),
    ).toBe('breaking');

    expect(
      classifyDailyNoticeScope(
        'Iz prometa izostaje vlak 931 Zagreb GK 14:35 – Gradec stj. 15:17, putnici će biti prevezeni vlakom 2207.',
      ),
    ).toBe('today');

    expect(
      classifyDailyNoticeScope(
        'Zamjenski autobus: između kolodvora Koprivnica i Varaždin umjesto vlaka 3604 od ponedjeljka do petka, osim blagdana.',
      ),
    ).toBe('recurring');

    expect(
      classifyDailyNoticeScope(
        'Od 14 do 31. prosinca, izuzev vikenda i blagdana, putnici vlaka 5829 bit će prevezeni autobusom.',
      ),
    ).toBe('recurring');

    expect(
      classifyDailyNoticeScope(
        'U dane 24., 28., 29., 30. i 31.12.2026. putnici vlaka 5201 bit će prevezeni zamjenskim autobusom.',
      ),
    ).toBe('recurring');

    expect(
      classifyDailyNoticeScope(
        'Zbog prestanka napajanja električnom energijom putnička blagajna u stajalištu Vrapče do daljnjega ne ispostavlja prijevozne karte.',
      ),
    ).toBe('station_info');
  });

  it('never leaks call-center hours (05:00-23:00) onto daily notices and records raw vs displayed audit', () => {
    const html = `
      <h2>Stanje u prometu</h2>
      <h3>Dnevne obavijesti za 28. prosinca 2026.</h3>
      <p>Iz prometa izostaje vlak 984 Gradec stj. 10.42 - Zagreb GK 12.40, putnici će biti prevezeni vlakom 2208 Gradec stj. 12.01 - Zagreb GK 12.56.</p>
      <p>Informacije možete dobiti na telefon 060 333 444 radnim danom od 5.00 do 23.00 sata.</p>
      <h2>Radovi na pruzi</h2>
      <h3>Križevci - Koprivnica (14. - 30.12.)</h3>
      <p>Pruga je zatvorena od 8.15 do 16.15 sati.</p>
    `;
    const { alerts, audits } = parseHzppInfoHtmlWithAudit(html);
    const daily = alerts.find((a) => a.category === 'daily');
    const works = alerts.find((a) => a.category === 'works');
    expect(daily?.timeWindow).toBeNull();
    expect(works?.timeWindow).toBe('08:15 – 16:15');

    const dailyAudit = audits.find((a) => a.category === 'daily');
    expect(dailyAudit?.rawParagraphs.length).toBe(2);
    expect(dailyAudit?.displayedChanges.length).toBe(1);
    expect(dailyAudit?.droppedParagraphs.some((d) => d.reason === 'footer')).toBe(true);

    // Silent copy-edit detection keeps topicKey & word similarity high
    const v1 = 'Iz prometa izostaje vlak 984 Gradec stj. 10.42 - Zagreb GK 12.40, putnici će bit prevezeni vlakom 2208.';
    const v2 = 'Iz prometa izostaje vlak 984 Gradec stj. 10:42 - Zagreb GK 12:40, putnici će biti prevezeni vlakom 2208.';
    expect(computeDailyItemKey(v1)).not.toBe(computeDailyItemKey(v2));
    expect(computeDailyTopicKey(v1)).toBe(computeDailyTopicKey(v2));
    expect(noticeWordSimilarity(v1, v2)).toBeGreaterThan(0.75);
  });

  it('recognizes stranded-train pickup and future-tense passenger handover phrasings and morphs journeys automatically on the fly', () => {
    // Mini synthetic GTFS network modelling Zagreb GK - Gradec stajalište - Koprivnica / Bjelovar
    const bundle: ScheduleBundle = {
      version: 'test',
      generatedAt: '2026-12-28T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 'zg', name: 'Zagreb Glavni kolodvor', lat: 45.804, lon: 15.978 },
        { id: 'gr', name: 'Gradec stajalište', lat: 45.908, lon: 16.484 },
        { id: 'bj', name: 'Bjelovar', lat: 45.899, lon: 16.842 },
        { id: 'kc', name: 'Koprivnica', lat: 46.163, lon: 16.827 },
      ],
      routes: [{ id: 'r1', name: 'ZG-KC-BJ' }],
      trips: [
        // 931: Zagreb GK 14:35 -> Gradec stj. 15:17 -> Bjelovar 16:02
        { n: '931', r: 0, b: 1, w: 1, s: [0, 1, 2], a: [875, 917, 962], d: [875, 923, 962], c: [[20261201, 20270131, 127]], km: 85 },
        // 2207: Zagreb GK 14:45 -> Gradec stj. 15:38 -> Koprivnica 16:25
        { n: '2207', r: 0, b: 1, w: 1, s: [0, 1, 3], a: [885, 938, 985], d: [885, 939, 985], c: [[20261201, 20270131, 127]], km: 90 },
        // 984: Koprivnica 10:00 -> Gradec stj. 10:42 -> Zagreb GK 12:40
        { n: '984', r: 0, b: 1, w: 1, s: [3, 1, 0], a: [600, 642, 760], d: [600, 642, 760], c: [[20261201, 20270131, 127]], km: 90 },
        // 2208: Koprivnica 11:20 -> Gradec stj. 12:01 -> Zagreb GK 12:56
        { n: '2208', r: 0, b: 1, w: 1, s: [3, 1, 0], a: [680, 721, 776], d: [680, 721, 776], c: [[20261201, 20270131, 127]], km: 90 },
        // 2210: Koprivnica 13:45 -> Gradec stj. 14:27 -> Zagreb GK 15:21
        { n: '2210', r: 0, b: 1, w: 1, s: [3, 1, 0], a: [825, 867, 921], d: [825, 867, 921], c: [[20261201, 20270131, 127]], km: 90 },
        // 986: Koprivnica 12:30 -> Gradec stj. 13:15 -> Zagreb GK 14:10
        { n: '986', r: 0, b: 1, w: 1, s: [3, 1, 0], a: [750, 795, 850], d: [750, 795, 850], c: [[20261201, 20270131, 127]], km: 90 },
      ],
    };

    const b1 =
      'Zbog izvanrednog događaja na infrastrukturi, vlaku 2208 Gradec stajalište 12:01 – Zagreb GK 12:56 nije moguće daljnje prometovanje, zbog navedenog će se vlak 2210 zaustaviti kod vlaka 2208 kako bi putnici koji to žele, mogli nastaviti putovanje vlakom 2210 Gradec Stajalište 14:27 – Zagreb GK 15:21.';
    const b2 =
      'Zbog izvanrednog događaja na području kolodvora Gradec moguća su kašnjenja vlakova. Putnici vlakova 984 i 2208 nastavit će putovanje vlakom 986 na relaciji Gradec – Zagreb GK.';
    const b3 =
      'Iz prometa izostaje vlak 931 Zagreb GK 14:35 – Gradec stj. 15:17, putnici će biti prevezeni vlakom 2207 Zagreb GK 14:45 – Gradec stj. 15:38 gdje presjedaju na zamjenski autobus.';
    const b4 =
      'Zbog izvanrednog događaja, putnici vlaka bit će prevezeni autobusom: 931 Gradec stj. 15:23 – Bjelovar 16:02';

    const dailyAlert: ServiceAlert = {
      id: 'hzpp-daily-20261228',
      category: 'daily',
      title: 'Dnevne obavijesti za 28. prosinca 2026.',
      summary: b1,
      changes: [b1, b2, b3, b4],
      itemMeta: {
        [computeDailyItemKey(b1)]: { firstSeenAt: '2026-12-28T13:30:00Z', scope: 'breaking', isNewToday: true },
        [computeDailyItemKey(b2)]: { firstSeenAt: '2026-12-28T12:15:00Z', scope: 'breaking', isNewToday: true },
        [computeDailyItemKey(b3)]: { firstSeenAt: '2026-12-28T11:00:00Z', scope: 'today', isNewToday: true },
        [computeDailyItemKey(b4)]: { firstSeenAt: '2026-12-28T11:05:00Z', scope: 'breaking', isNewToday: true },
      },
      corridor: null,
      isReplacementBus: true,
      trainNumbers: ['2208', '2210', '984', '986', '931', '2207'],
      stopNames: [],
      delayMinutes: null,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr/hr/informacije?type=info',
      lastSeenAt: '2026-12-28T13:35:00Z',
    };

    // 1. Parser recognizes 2208 -> 2210 AND 984/2208 -> 986
    const insights = extractAlertTrainInsights(dailyAlert);
    expect(
      insights.chips.some(
        (c) => c.kind === 'replaced_by_train' && c.trainNumber === '2208' && c.targetTrainNumber === '2210',
      ),
    ).toBe(true);
    expect(
      insights.chips.some(
        (c) => c.kind === 'replaced_by_train' && c.trainNumber === '984' && c.targetTrainNumber === '986',
      ),
    ).toBe(true);

    // 2. JourneyPage: Passenger watching direct 931 (Zagreb GK -> Bjelovar) automatically gets split 2207 + Bus 931!
    const leg931 = resolveJourneyLegSpec(
      bundle,
      { trainNumber: '931', fromStopId: 'zg', toStopId: 'bj' },
      '2026-12-28',
    )!;
    const mut931 = applyLiveMutationsToJourneyLegs(bundle, [leg931], [dailyAlert], '2026-12-28');
    expect(mut931.mutations).toHaveLength(1);
    expect(mut931.mutations[0].kind).toBe('split_train_then_bus');
    expect(mut931.legs.map((l) => l.spec.trainNumber)).toEqual(['2207', '931']);
    expect(mut931.legs[0].spec.toStopId).toBe('gr');
    expect(mut931.legs[1].spec.fromStopId).toBe('gr');
    expect(mut931.corridorIncidents.some((c) => c.stopId === 'gr')).toBe(true);

    // 3. JourneyPage: Passenger watching Koprivnica -> Zagreb on 2208 automatically gets mid-route pickup by NEWER 2210 at Gradec!
    const leg2208 = resolveJourneyLegSpec(
      bundle,
      { trainNumber: '2208', fromStopId: 'kc', toStopId: 'zg' },
      '2026-12-28',
    )!;
    const mut2208 = applyLiveMutationsToJourneyLegs(bundle, [leg2208], [dailyAlert], '2026-12-28');
    expect(mut2208.mutations).toHaveLength(1);
    expect(mut2208.mutations[0].kind).toBe('split_midroute_pickup');
    expect(mut2208.legs.map((l) => l.spec.trainNumber)).toEqual(['2208', '2210']);
    expect(mut2208.legs[0].spec.toStopId).toBe('gr');
    expect(mut2208.legs[1].spec.fromStopId).toBe('gr');

    // 4. RoutePage: Searching Zagreb GK -> Bjelovar automatically morphs 931 into 2207 + Bus 931 with updated departure 14:45!
    const rawOptions = findJourneys(bundle, {
      fromStopIdx: 0,
      toStopIdx: 2,
      dateStr: '2026-12-28',
      departureMin: 0,
      alerts: [dailyAlert],
    });
    const morphed = applyLiveMutationsToJourneyOptions(bundle, rawOptions, [dailyAlert], '2026-12-28');
    const morphed931 = morphed.journeys.find((j) => j.liveMutations && j.liveMutations.length > 0);
    expect(morphed931).toBeDefined();
    expect(morphed931?.legs.map((l) => l.trainNumber)).toEqual(['2207', '931']);
    expect(morphed931?.depMin).toBe(885); // 14:45 real departure of 2207!
    expect(morphed931?.hasReplacementBus).toBe(true);
    expect(morphed.corridorIncidents.some((c) => c.stopId === 'gr')).toBe(true);

    // 5. Never emit a duplicate fallback rail-track busLine when Pass 1 already rendered dailyBusRoutes OSRM geometry
    const alertWithDailyBus: ServiceAlert = {
      ...dailyAlert,
      dailyBusRoutes: [
        {
          trainNumbers: ['931'],
          corridorStopIds: ['gr', 'bj'],
          corridorStopNames: ['Gradec stajalište', 'Bjelovar'],
          busRouteCoords: [
            [16.484, 45.908],
            [16.65, 45.9],
            [16.842, 45.899],
          ],
        },
      ],
    };
    const split931 = splitRailAndBusForSlice(
      bundle,
      null,
      [0, 1, 2],
      [alertWithDailyBus],
      false,
      '931',
    );
    expect(split931.busLines).toHaveLength(1);
    expect(split931.highlightLines).toHaveLength(1);

    // 6. Never mutate Leg 1 into a later train if Leg 2 already departed before the replacement arrives (no time-travel!)
    const bundleTimeTravel: ScheduleBundle = {
      ...bundle,
      trips: [
        ...bundle.trips,
        // 985: Gradec stj. 13:59 -> Bjelovar 14:36 (departs BEFORE 2210 arrives at 14:27!)
        { n: '985', r: 0, b: 1, w: 1, s: [1, 2], a: [839, 876], d: [839, 876], c: [[20261201, 20270131, 127]], km: 35 },
      ],
    };
    const rawKcBj = findJourneys(bundleTimeTravel, {
      fromStopIdx: 3, // Koprivnica
      toStopIdx: 2,   // Bjelovar
      dateStr: '2026-12-28',
      departureMin: 0,
      alerts: [dailyAlert],
    });
    const mutKcBj = applyLiveMutationsToJourneyOptions(
      bundleTimeTravel,
      rawKcBj,
      [dailyAlert],
      '2026-12-28',
    );
    for (const j of mutKcBj.journeys) {
      for (let i = 0; i < j.legs.length - 1; i++) {
        expect(j.legs[i + 1].depMin).toBeGreaterThanOrEqual(j.legs[i].arrMin);
      }
    }
  });

  it('keeps overnight daily notices alive past midnight when bullets cover today and prevents works bus-stop leaks into changes', () => {
    const overnightDaily: ServiceAlert = {
      id: 'hzpp-daily-overnight',
      category: 'daily',
      title: 'Dnevne obavijesti za 28. prosinca 2026.',
      summary:
        'Dana 29. prosinca, zbog tehničkih poteškoća, putnici vlaka bit će prevezeni autobusom: 2330 Bjelovar 03:55 – Gradec stajalište 04:34',
      changes: [
        'Dana 29. prosinca, zbog tehničkih poteškoća, putnici vlaka bit će prevezeni autobusom: 2330 Bjelovar 03:55 – Gradec stajalište 04:34',
        'Zamjenski autobus: umjesto vlaka 2251 Križevci 05:15 – Koprivnica 05:51 od ponedjeljka do petka, osim blagdana.',
      ],
      corridor: null,
      isReplacementBus: true,
      trainNumbers: ['2330', '2251'],
      stopNames: [],
      delayMinutes: null,
      validFrom: null,
      validTo: null,
      sourceUrl: 'https://www.hzpp.hr/hr/informacije?type=info',
      lastSeenAt: '2026-12-29T00:30:00Z',
    };
    // At 01:30 on Dec 29 (before HŽPP renames the heading), the notice MUST stay alive and active
    expect(isAlertExpiredOnDate(overnightDaily, '2026-12-29')).toBe(false);
    expect(isAlertActiveOnDateAndTime(overnightDaily, '2026-12-29')).toBe(true);
    // Two days later (Dec 30) a stale Dec 28 heading IS expired
    expect(isAlertExpiredOnDate(overnightDaily, '2026-12-30')).toBe(true);

    // Works notice: "Mjesta zaustavljanja autobusa" stops go into busStopLocations, NOT changes or dropped_content
    const worksHtml = `
      <h2>Radovi na pruzi</h2>
      <h3>Novska - Sunja (11. - 29.1.)</h3>
      <p>Zbog radova pruga je zatvorena od 9.00 do 16.00 sati, umjesto vlakova voze autobusi.</p>
      <p>Mjesta zaustavljanja autobusa:</p>
      <p>kolodvor NOVSKA – ispred kolodvorske zgrade</p>
      <p>kolodvor SUNJA – kod kolodvorske zgrade</p>
      <p>Ispričavamo se putnicima zbog znatnih kašnjenja.</p>
    `;
    const { alerts, audits } = parseHzppInfoHtmlWithAudit(worksHtml);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].busStopLocations?.length).toBeGreaterThanOrEqual(2);
    expect(alerts[0].changes?.some((c) => /kolodvor SUNJA/i.test(c))).toBe(false);
    const diags = inspectAlertParseDiagnostics(alerts, null, undefined, audits);
    expect(diags.some((d) => d.kind === 'dropped_content')).toBe(false);
  });

  it('handles Dec 29 live edge cases: long 932->2232 bus-to-train bullets, Zabok same-number transfer, and advance Dana 31. prosinca isolation', () => {
    const html = `
      <h2>Stanje u prometu</h2>
      <h3>Dnevne obavijesti za 29. prosinca 2026.</h3>
      <p>Zbog tehničkih poteškoća, putnici sljedećih vlakova bit će prevezeni autobusima:</p>
      <p>932 Bjelovar 8.51 – Gradec stajalište 9.27 - Putnici vlaka 932 nastavljaju putovanje od Gradeca do Zagreb GK vlakom 2232 Gradec stj. 10.42- Zagreb GK 11.37.</p>
      <p>5805 Knin 08.02 – Perković 09.01</p>
      <p>5802 Perković 09.02 – Knin 10.04</p>
      <p>Zbog tehničkih poteškoća putnici vlakova 3003 i 3000 na relaciji Varaždin – Zagreb GK – Varaždin presjedaju u kolodvoru Zabok te nastavljaju putovanje vlakovima istih brojeva.</p>
      <p>Dana 31. prosinca, zbog tehničkih poteškoća putnici sljedećih vlakova bit će prevezeni autobusima:</p>
      <p>4802 Rijeka 10.30 – Permani stj. 11.19</p>
    `;
    const alerts = parseHzppInfoHtml(html);
    expect(alerts).toHaveLength(1);
    const daily = alerts[0];
    const insights = extractAlertTrainInsights(daily);

    // 1. Long 932->2232 line no longer breaks colon intro: 5805 and 5802 stay classified as 'bus', 932 -> 2232 as 'bus_to_train'
    expect(insights.chips.some((c) => c.kind === 'bus' && c.trainNumber === '5805')).toBe(true);
    expect(insights.chips.some((c) => c.kind === 'bus' && c.trainNumber === '5802')).toBe(true);
    expect(
      insights.chips.some(
        (c) => c.kind === 'bus_to_train' && c.trainNumber === '932' && c.targetTrainNumber === '2232',
      ),
    ).toBe(true);

    // 2. Same-number transfer at Zabok (3003, 3000) classifies cleanly as 'modified' (zero unclassified_train!)
    expect(insights.chips.some((c) => c.kind === 'modified' && c.trainNumber === '3003')).toBe(true);
    expect(insights.chips.some((c) => c.kind === 'modified' && c.trainNumber === '3000')).toBe(true);
    expect(insights.chips.some((c) => c.kind === 'affected')).toBe(false);

    // 3. Advance "Dana 31. prosinca ... 4802" must NOT match train 4802 on Dec 29, MUST match on Dec 31, and must NOT dim as "Prošlo" on Dec 29!
    const miniBundle: ScheduleBundle = {
      version: 'test',
      generatedAt: '2026-12-29T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 'ri', name: 'Rijeka', lat: 45.327, lon: 14.442 },
        { id: 'pe', name: 'Permani', lat: 45.411, lon: 14.316 },
      ],
      routes: [{ id: 'r1', name: 'RI-PE' }],
      trips: [
        { n: '4802', r: 0, b: 0, w: 0, s: [0, 1], a: [630, 679], d: [630, 679], c: [[20261201, 20270131, 127]], km: 20 },
      ],
    };
    expect(matchAlertsForTripOnDate(miniBundle, miniBundle.trips[0], [0, 1], [daily], '2026-12-29')).toHaveLength(0);
    expect(matchAlertsForTripOnDate(miniBundle, miniBundle.trips[0], [0, 1], [daily], '2026-12-31')).toHaveLength(1);
    const dec31Bullet = daily.changes!.find((c) => c.includes('4802'))!;
    expect(isDailyBulletFinished(dec31Bullet, 18 * 60, 30, '2026-12-29')).toBe(false);

    // 4. bus_to_train (932 bus Bjelovar->Gradec + onward train 2232 Gradec->Zagreb GK) auto-splits on the fly!
    const b932Bundle: ScheduleBundle = {
      version: 'test',
      generatedAt: '2026-12-29T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 'bj', name: 'Bjelovar', lat: 45.899, lon: 16.842 },
        { id: 'gr', name: 'Gradec', lat: 45.915, lon: 16.485 },
        { id: 'zg', name: 'Zagreb Glavni kolodvor', lat: 45.804, lon: 15.978 },
      ],
      routes: [{ id: 'r1', name: 'BJ-ZG' }],
      trips: [
        { n: '932', r: 0, b: 1, w: 1, s: [0, 1, 2], a: [531, 568, 623], d: [531, 568, 623], c: [[20261201, 20270131, 127]], km: 85 },
        { n: '2232', r: 0, b: 1, w: 1, s: [1, 2], a: [642, 697], d: [642, 697], c: [[20261201, 20270131, 127]], km: 45 },
      ],
    };
    const leg932 = resolveJourneyLegSpec(
      b932Bundle,
      { trainNumber: '932', fromStopId: 'bj', toStopId: 'zg' },
      '2026-12-29',
    )!;
    const mut932 = applyLiveMutationsToJourneyLegs(b932Bundle, [leg932], [daily], '2026-12-29');
    expect(mut932.mutations).toHaveLength(1);
    expect(mut932.mutations[0].kind).toBe('split_bus_then_train');
    expect(mut932.legs.map((l) => l.spec.trainNumber)).toEqual(['932', '2232']);
    expect(mut932.legs[0].spec.toStopId).toBe('gr');
    expect(mut932.legs[1].spec.fromStopId).toBe('gr');
  });

  it('classifies line stoppages ("promet vlakova u prekidu do opoziva") as breaking and tidies HŽPP infratrukturi typo', () => {
    const raw =
      'Zbog tehničkih poteškoća na infratrukturi u kolodvoru Banova Jaruga, promet vlakova u prekidu do opoziva.';
    expect(classifyDailyNoticeScope(raw)).toBe('breaking');
    expect(
      classifyDailyNoticeScope('Promet vlakova na dionici Kutina – Novska je obustavljen.'),
    ).toBe('breaking');
    expect(formatNoticeDisplayText(raw)).toBe(
      'Zbog tehničkih poteškoća na infrastrukturi u kolodvoru Banova Jaruga, promet vlakova u prekidu do opoziva.',
    );
  });

  it('parses multi-date "U dane 24., 28., 29., 30. i 31.12.2026. te 04., 05., 07., i 08.01.2027.", resolves exact bullet target dates, and marks yesterday evening bullets finished past midnight', () => {
    const title = 'Dnevne obavijesti za 29. prosinca 2026.';
    const b2107 = 'Putnici sljedećih vlakova bit će prevezeni autobusima: 2107 Kutina 22:01 – Banova Jaruga 22:11';
    const b795 = 'Dana 30. prosinca, zbog tehničkih poteškoća putnici sljedećih vlakova bit će prevezeni autobusima: 795 Varaždin 05:02 – Koprivnica 05:47';
    const b4802 = 'Dana 31. prosinca, zbog tehničkih poteškoća putnici sljedećih vlakova bit će prevezeni autobusima: 4802 Rijeka 10:30 – Permani stj. 11:19';
    const b5201 = 'U dane 24., 28., 29., 30. i 31.12.2026. te 04., 05., 07., i 08.01.2027. putnici vlaka 5201 Sunja 15:15 – Novska 16:05 bit će prevezeni zamjenskim autobusom.';
    const bBanova = 'Zbog tehničkih poteškoća na infratrukturi u kolodvoru Banova Jaruga, promet vlakova u prekidu do opoziva.';

    // 1. Target date resolution for clickable train links at 00:08 on Dec 30
    expect(resolveDailyBulletDateStr(b4802, title, '2026-12-30')).toBe('2026-12-31');
    expect(resolveDailyBulletDateStr(b795, title, '2026-12-30')).toBe('2026-12-30');
    expect(resolveDailyBulletDateStr(b2107, title, '2026-12-30')).toBe('2026-12-29');
    expect(resolveDailyBulletDateStr(b5201, title, '2026-12-30')).toBe('2026-12-30');

    // 2. Past-midnight finish detection: yesterday's 22:11 bullet is finished at 00:08 on Dec 30,
    // while today's 05:02, tomorrow's Dec 31, and open-ended Banova Jaruga outage stay active!
    expect(isDailyBulletFinished(b2107, 8, 30, '2026-12-30', title)).toBe(true);
    expect(isDailyBulletFinished(b795, 8, 30, '2026-12-30', title)).toBe(false);
    expect(isDailyBulletFinished(b4802, 8, 30, '2026-12-30', title)).toBe(false);
    expect(isDailyBulletFinished(bBanova, 8, 30, '2026-12-30', title)).toBe(false);

    // 3. Train 5201 "U dane ..." multi-month enumeration matches Dec 30 & Jan 4, not Dec 25 or Jan 2
    const alert5201: ServiceAlert = {
      id: 'hzpp-daily-5201',
      category: 'daily',
      title,
      corridor: 'Sunja – Novska',
      summary: b5201,
      changes: [b5201],
      isReplacementBus: true,
      delayMinutes: null,
      trainNumbers: ['5201'],
      stopNames: ['Sunja', 'Novska'],
      validFrom: null,
      validTo: null,
      timeWindow: null,
      sourceUrl: 'https://www.hzpp.hr/stanje-u-prometu',
      lastSeenAt: '2026-12-29T22:00:00Z',
    };
    const mini5201: ScheduleBundle = {
      version: 'test',
      generatedAt: '2026-12-29T00:00:00Z',
      sourceLastModified: null,
      stops: [
        { id: 'su', name: 'Sunja', lat: 45.367, lon: 16.567 },
        { id: 'no', name: 'Novska', lat: 45.341, lon: 16.976 },
      ],
      routes: [{ id: 'r1', name: 'SU-NO' }],
      trips: [
        { n: '5201', r: 0, b: 0, w: 0, s: [0, 1], a: [915, 965], d: [915, 965], c: [[20261201, 20270131, 127]], km: 40 },
      ],
    };
    expect(matchAlertsForTripOnDate(mini5201, mini5201.trips[0], [0, 1], [alert5201], '2026-12-30')).toHaveLength(1);
    expect(matchAlertsForTripOnDate(mini5201, mini5201.trips[0], [0, 1], [alert5201], '2026-12-31')).toHaveLength(1);
    expect(matchAlertsForTripOnDate(mini5201, mini5201.trips[0], [0, 1], [alert5201], '2026-12-25')).toHaveLength(0);
    expect(matchAlertsForTripOnDate(mini5201, mini5201.trips[0], [0, 1], [alert5201], '2027-01-02')).toHaveLength(0);

    // 4. Long works intro ("Novska - Sunja ... umjesto vlakova: 5004 ...; 5003 ...; 5201 ...")
    // classifies ALL 3 inline train numbers as 'bus' AND links upcoming works chips to validFrom (2027-01-11)
    const novskaText =
      'Zbog radova pruga Velika Gorica - Sisak - Novska bit će zatvorena za promet između kolodvora Novska, Hrvatska Dubica i Sunja od 11. do 29. siječnja 2027., osim subotom i nedjeljom, od 09:00 do 16:00 sati. U tim razdobljima putnike će na relaciji Novska - Sunja i obratno prevoziti autobusi umjesto vlakova: 5004 Novska 11:00 – Sunja 11:51 - Zagreb GK 13:08; 5003 Zagreb GK 11:14 – Sunja 12:36 - Novska 13:26; 5201 Sunja 15:15 – Novska 16:05.';
    const novskaRoles = classifyBulletTrainRoles(novskaText, ['5004', '5003', '5201']);
    expect(novskaRoles.get('5004')).toBe('bus');
    expect(novskaRoles.get('5003')).toBe('bus');
    expect(novskaRoles.get('5201')).toBe('bus');
    const novskaAlert: ServiceAlert = {
      ...alert5201,
      id: 'hzpp-works-novska',
      category: 'works',
      title: 'Novska - Sunja (11. - 29.1.)',
      summary: novskaText,
      changes: [novskaText],
      trainNumbers: ['5004', '5003', '5201'],
      validFrom: '11.',
      validTo: '29.1.',
      timeWindow: '09:00 – 16:00',
    };
    expect(resolveAlertLinkDateStr(novskaAlert, novskaText, '2026-12-30')).toBe('2027-01-11');

    // 5. "otkazuje se vlak 2501" classifies as cancelled (not generic affected)
    const cancel2501Alert: ServiceAlert = {
      ...alert5201,
      id: 'hzpp-daily-2501',
      title: 'Dnevne obavijesti za 30. prosinca 2026.',
      summary: 'Zbog izvanrednog događaja na infrastrukturi, otkazuje se vlak 2501 na relaciji Novska 04:32 – Vinkovci 07:22.',
      changes: ['Zbog izvanrednog događaja na infrastrukturi, otkazuje se vlak 2501 na relaciji Novska 04:32 – Vinkovci 07:22.'],
      isReplacementBus: false,
      trainNumbers: ['2501'],
    };
    const insights2501 = extractAlertTrainInsights(cancel2501Alert);
    expect(insights2501.chips.some((c) => c.kind === 'cancelled' && c.trainNumber === '2501')).toBe(true);
    expect(insights2501.chips.some((c) => c.kind === 'affected')).toBe(false);

    // 6. Jan 1, 2027 (Friday Nova godina) live regressions:
    // (a) Croatian public holidays: Jan 1, Jan 6, Easter Mon 2027 (Mar 29), Tijelovo 2027 (May 27)
    expect(isCroatianPublicHoliday(2027, 1, 1)).toBe(true);
    expect(isCroatianPublicHoliday(2027, 1, 6)).toBe(true);
    expect(isCroatianPublicHoliday(2027, 3, 29)).toBe(true);
    expect(isCroatianPublicHoliday(2027, 5, 27)).toBe(true);
    expect(isCroatianPublicHoliday(2027, 1, 4)).toBe(false);

    // (b) Inside Jan 1 daily digest:
    // - "U dane 04., 05., 07., i 08.01.2027. ... 5201" must NOT apply on Jan 1 AND links to 2027-01-04
    // - "od ponedjeljka do petka, osim blagdana ... 3604" must NOT apply on Nova godina (Jan 1)
    // - "415 Zurich 20:40 – Zagreb 10:30" overnight sleeper IS finished (Prošlo) by 14:45!
    const bullet415 =
      'Prema obavijesti OBB, vlak 415 Zurich 20:40 – Zagreb 10:30 kasnit će u dolasku u kolodvor Jesenice oko 25 minuta.';
    const bullet5201Jan =
      'U dane 04., 05., 07., i 08.01.2027. putnici vlaka 5201 Sunja 15:15 – Novska 16:05 bit će prevezeni zamjenskim autobusom.';
    const bullet3604 =
      'Zamjenski autobus: između kolodvora Koprivnica i Varaždin umjesto vlaka 3604 od ponedjeljka do petka, osim blagdana.';
    const jan1Daily: ServiceAlert = {
      ...alert5201,
      id: 'hzpp-daily-jan1',
      title: 'Dnevne obavijesti za 1. siječnja 2027.',
      summary: bullet415,
      changes: [bullet415, bullet5201Jan, bullet3604],
      trainNumbers: ['415', '5201', '3604'],
      lastSeenAt: '2027-01-01T13:30:00Z',
    };
    const miniJan1: ScheduleBundle = {
      ...mini5201,
      trips: [
        ...mini5201.trips,
        { n: '3604', r: 0, b: 0, w: 0, s: [0, 1], a: [399, 456], d: [399, 456], c: [[20261201, 20270131, 127]], km: 47 },
        { n: '415', r: 0, b: 0, w: 0, s: [0, 1], a: [540, 630], d: [540, 630], c: [[20261201, 20270131, 127]], km: 100 },
      ],
    };
    expect(matchAlertsForTripOnDate(miniJan1, miniJan1.trips[0], [0, 1], [jan1Daily], '2027-01-01')).toHaveLength(0);
    expect(matchAlertsForTripOnDate(miniJan1, miniJan1.trips[1], [0, 1], [jan1Daily], '2027-01-01')).toHaveLength(0);
    expect(matchAlertsForTripOnDate(miniJan1, miniJan1.trips[2], [0, 1], [jan1Daily], '2027-01-01')).toHaveLength(1);
    expect(resolveDailyBulletDateStr(bullet5201Jan, jan1Daily.title, '2027-01-01')).toBe('2027-01-04');
    expect(isDailyBulletFinished(bullet415, 14 * 60 + 45, 30, '2027-01-01', jan1Daily.title)).toBe(true);
    expect(isDailyBulletFinished(bullet415, 9 * 60 + 30, 30, '2027-01-01', jan1Daily.title)).toBe(false);

    // (c) Permanent single-source-of-truth invariant:
    //     When resolveAlertLinkDateStr is given { trainNumber, expectBus: true, schedule },
    //     it verifies the target date directly against TrainPage's exact matcher + GTFS operating calendar —
    //     handling weekends, public holidays (Jan 1, Jan 6), explicit exclusions ("osim 6. siječnja"),
    //     multi-range closures ("od 11. do 15. te od 18. do 22."), and weekday-only vs Sunday-only trains!
    expect(resolveDailyBulletDateStr(bullet3604, jan1Daily.title, '2027-01-02')).toBe('2027-01-04');
    expect(resolveDailyBulletDateStr(bullet3604, jan1Daily.title, '2027-01-01')).toBe('2027-01-04');
    expect(matchAlertsForTripOnDate(miniJan1, miniJan1.trips[1], [0, 1], [jan1Daily], '2027-01-04')).toHaveLength(1);

    // Works notice with explicit holiday exclusion ("osim 6. siječnja") + multi-range dates + Sunday-only train:
    const trickySchedule: ScheduleBundle = {
      ...miniJan1,
      trips: [
        // 5004 runs Mon-Fri only (bitmask 31)
        { n: '5004', r: 0, b: 0, w: 0, s: [0, 1], a: [660, 711], d: [660, 711], c: [[20261201, 20270131, 31]], km: 40 },
        // 5099 runs Sundays only (bitmask 64)
        { n: '5099', r: 0, b: 0, w: 0, s: [0, 1], a: [660, 711], d: [660, 711], c: [[20261201, 20270131, 64]], km: 40 },
      ],
    };
    const jan6ExcludedWorks: ServiceAlert = {
      ...novskaAlert,
      id: 'hzpp-works-jan6-excl',
      title: 'Sunja - Novska (4. - 29.1.)',
      summary:
        'Zbog radova pruga je zatvorena od 4. do 29. siječnja 2027., osim 6. siječnja te subotom i nedjeljom, od 09:00 do 16:00 sati. Putnike prevoze autobusi umjesto vlakova: 5004 Sunja 11:00 – Novska 11:51.',
      changes: [],
      trainNumbers: ['5004'],
      validFrom: '4.',
      validTo: '29.1.',
    };
    // Clicked ON Jan 6 (explicitly excluded by "osim 6. siječnja") -> skips Jan 6 and lands on Thu Jan 7!
    const dateOnJan6 = resolveAlertLinkDateStr(jan6ExcludedWorks, jan6ExcludedWorks.summary, '2027-01-06', {
      trainNumber: '5004',
      expectBus: true,
      schedule: trickySchedule,
    });
    expect(dateOnJan6).toBe('2027-01-07');
    expect(
      matchAlertsForTripOnDate(trickySchedule, trickySchedule.trips[0], [0, 1], [jan6ExcludedWorks], dateOnJan6),
    ).toHaveLength(1);

    // Works notice starting Monday Jan 11 for a Sunday-only train (5099) -> skips Mon-Sat to Sun Jan 17!
    const sundayWorks: ServiceAlert = {
      ...novskaAlert,
      id: 'hzpp-works-sun',
      title: 'Sunja - Novska (11. - 29.1.)',
      summary:
        'Zbog radova pruga je zatvorena od 11. do 29. siječnja 2027. Putnike prevoze autobusi umjesto vlaka 5099 Sunja 11:00 – Novska 11:51.',
      changes: [],
      trainNumbers: ['5099'],
      validFrom: '11.',
      validTo: '29.1.',
      timeWindow: undefined,
    };
    const dateForSundayTrain = resolveAlertLinkDateStr(sundayWorks, sundayWorks.summary, '2027-01-02', {
      trainNumber: '5099',
      expectBus: true,
      schedule: trickySchedule,
    });
    expect(dateForSundayTrain).toBe('2027-01-17');
  });
});
