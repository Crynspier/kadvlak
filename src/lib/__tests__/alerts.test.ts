import { describe, expect, it } from 'vitest';
import { isAlertActiveOnDateAndTime } from '../alerts/alertMatcher';
import {
  extractCorridorAndStops,
  extractDelayMinutes,
  extractTrainNumbers,
  parseHzppInfoHtml,
} from '../alerts/hzppParser';
import type { ServiceAlert } from '../transit/types';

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
});
