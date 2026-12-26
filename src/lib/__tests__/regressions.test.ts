import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAlertUpcomingOnDate } from '../alerts/alertMatcher';
import { mergeLiveState } from '../realtime/liveMerge';
import { addDaysToDateStr, parseDateStr } from '../transit/calendar';
import { findJourneys } from '../transit/raptor';
import type { CompactTrip, LiveTrainTelemetry, ScheduleBundle, ServiceAlert } from '../transit/types';
import { resolveSpaRouteMeta, rewriteSpaHtmlMeta } from '../../worker/seoMeta';

const DATE = '2026-12-28';
const ALWAYS: CompactTrip['c'] = [[20260101, 20271231, 127]];
const trip = (n: string, s: number[], a: number[], d: number[]) =>
  ({ n, id: `t${n}`, r: 0, b: 0, w: 0, s, a, d, c: ALWAYS, km: 10 }) as unknown as CompactTrip;
const bundle = (trips: CompactTrip[]) =>
  ({
    version: 10,
    generatedAt: 'x',
    stops: [0, 1, 2].map((i) => ({ id: `s${i}`, name: `S${i}`, lat: 45 + i / 10, lon: 16 })),
    routes: [{ name: 'r' }],
    trips,
  }) as unknown as ScheduleBundle;

describe('regressions', () => {
  it('returns every departure of a busy day, not only the first 40', () => {
    const trips = Array.from({ length: 68 }, (_, i) =>
      trip(String(100 + i), [0, 1], [300 + i * 15, 320 + i * 15], [300 + i * 15, 320 + i * 15]),
    );
    const res = findJourneys(bundle(trips), {
      fromStopIdx: 0,
      toStopIdx: 1,
      dateStr: DATE,
      departureMin: 0,
    });
    expect(res).toHaveLength(68);
  });

  it('does not let a 0-minute transfer hide the next catchable train', () => {
    const b = bundle([
      trip('1', [0, 1], [600, 660], [600, 660]),
      trip('2', [1, 2], [660, 700], [660, 700]),
      trip('3', [1, 2], [672, 715], [672, 715]),
    ]);
    const res = findJourneys(b, { fromStopIdx: 0, toStopIdx: 2, dateStr: DATE, departureMin: 0 });
    expect(res.map((j) => j.id)).toEqual(['1@600_2@660', '1@600_3@672']);
  });

  it('keeps last good delays and their age when the feed comes back empty', () => {
    const at = '2026-12-26T16:00:00.000Z';
    const prev = { live: { '520': { delayMinutes: 4 } as LiveTrainTelemetry }, updatedAt: at };
    const soon = Date.parse(at) + 60_000;
    expect(mergeLiveState(prev, { live: {}, updatedAt: '2026-12-26T16:01:00.000Z' }, soon)).toBe(prev);
    expect(mergeLiveState(prev, { live: {} }, Date.parse(at) + 11 * 60_000)).toEqual({
      live: {},
      updatedAt: at,
    });
  });

  it('separates works in force from works announced for later', () => {
    const base = {
      category: 'works',
      title: '',
      summary: '',
      lastSeenAt: '2026-12-26T16:00:00.000Z',
    } as unknown as ServiceAlert;
    expect(isAlertUpcomingOnDate({ ...base, validFrom: '11.', validTo: '29.1.' }, '2026-12-26')).toBe(
      true,
    );
    expect(isAlertUpcomingOnDate({ ...base, validFrom: '14.', validTo: '30.12.' }, '2026-12-26')).toBe(
      false,
    );
    expect(
      isAlertUpcomingOnDate({ ...base, validFrom: '13.12.2026.', validTo: '31.5.2027.' }, '2026-12-26'),
    ).toBe(false);
  });

  it('ships a timetable in which Zagreb → Dugo Selo runs into the evening', () => {
    const real = JSON.parse(
      fs.readFileSync(path.resolve('public/data/schedule.json'), 'utf8'),
    ) as ScheduleBundle;
    // First Monday covered by whatever timetable is checked in (this file is refreshed nightly)
    let monday = real.generatedAt.slice(0, 10);
    while (parseDateStr(monday).weekdayBit !== 0) monday = addDaysToDateStr(monday, 1);
    const at = (name: string) => real.stops.findIndex((s) => s.name === name);
    const res = findJourneys(real, {
      fromStopIdx: at('Zagreb Glavni kolodvor'),
      toStopIdx: at('Dugo Selo'),
      dateStr: monday,
      departureMin: 0,
    });
    expect(res[res.length - 1].depMin).toBeGreaterThan(22 * 60);
  });

  it('rewrites canonical, og:url and title per SPA route without touching verification files', () => {
    const shell = fs.readFileSync(path.resolve('index.html'), 'utf8');

    const mapHtml = rewriteSpaHtmlMeta(shell, new URL('https://kadvlak.pages.dev/karta'));
    expect(mapHtml).toContain('<link rel="canonical" href="https://kadvlak.pages.dev/karta" />');
    expect(mapHtml).toContain('<meta property="og:url" content="https://kadvlak.pages.dev/karta" />');
    expect(mapHtml).toContain('<title>Karta vlakova uživo · Kadvlak</title>');
    expect(mapHtml).not.toContain('id="ld-website"');
    expect(shell).toContain('id="ld-website"');
    expect(shell).not.toContain('"kadvlak.pages.dev"');

    const routeHtml = rewriteSpaHtmlMeta(
      shell,
      new URL('https://kadvlak.pages.dev/relacija?from=72480&to=74601&date=2026-12-28'),
    );
    expect(routeHtml).toContain(
      '<link rel="canonical" href="https://kadvlak.pages.dev/relacija?from=72480&amp;to=74601" />',
    );

    const trainHtml = rewriteSpaHtmlMeta(shell, new URL('https://kadvlak.pages.dev/vlak/794'));
    expect(trainHtml).toContain('<link rel="canonical" href="https://kadvlak.pages.dev/vlak/794" />');
    expect(trainHtml).toContain('<title>Vlak 794 · Kadvlak</title>');

    // Verification HTML files and unknown paths stay untouched
    expect(resolveSpaRouteMeta(new URL('https://kadvlak.pages.dev/google1234abcd.html'))).toBeNull();
    expect(resolveSpaRouteMeta(new URL('https://kadvlak.pages.dev/nepostoji'))).toBeNull();
  });

  it('rejects backtrack loops where a later train stops back at the origin station', () => {
    // Origin S1 -> S0 at 21:53-23:07, then next-day train S0 -> S1 -> S2 at 01:32-02:36-05:07
    const b = bundle([
      trip('6017', [1, 0], [21 * 60 + 53, 23 * 60 + 7], [21 * 60 + 53, 23 * 60 + 7]),
      trip('786', [0, 1, 2], [92, 156, 307], [92, 156, 307]),
    ]);
    const res = findJourneys(b, { fromStopIdx: 1, toStopIdx: 2, dateStr: DATE, departureMin: 0 });
    expect(res.map((j) => j.id)).toEqual(['786@156']);
  });

  it('eliminates Našice → Varaždin origin backtrack and Vrbovec transfer overshoot on the 10:23 safe fallback', () => {
    const real = JSON.parse(
      fs.readFileSync(path.resolve('public/data/schedule.json'), 'utf8'),
    ) as ScheduleBundle;
    const fromIdx = real.stops.findIndex((s) => s.id === 'i-o680');
    const toIdx = real.stops.findIndex((s) => s.id === 'i-o741');
    const res = findJourneys(real, {
      fromStopIdx: fromIdx,
      toStopIdx: toIdx,
      dateStr: '2026-12-30',
      departureMin: 0,
    });
    expect(res.length).toBeGreaterThan(0);
    for (const j of res) {
      for (let i = 1; i < j.legs.length; i++) {
        expect(j.legs[i].stopSliceIndices).not.toContain(fromIdx);
      }
    }
    const dep1023 = res.filter((j) => j.depMin === 10 * 60 + 23);
    expect(dep1023.map((j) => j.arrMin)).toEqual([15 * 60 + 43, 17 * 60 + 47]);
    // Slower fallback must transfer cleanly at Gradec (19m safe), never overshoot to Vrbovec (4m risky)
    const safeBackup = dep1023[1];
    expect(safeBackup.transfers.every((t) => t.scheduledWaitMin >= 6)).toBe(true);
    expect(safeBackup.transfers.some((t) => t.stationName === 'Gradec')).toBe(true);
    expect(safeBackup.transfers.some((t) => t.stationName === 'Vrbovec')).toBe(false);
  });
});
