import type { TrainComposition } from '../transit/types';

/**
 * Decodes real Croatian railway (HŽPP) vehicle/rolling-stock labels from GTFS-RT
 * (e.g. "6112-109", "7121-017, 4121-017", "1142-013, Bee, Bee", "2044-028, Bee, WLee, Bee, Bee")
 * into structured rolling-stock info, low-floor confirmation, and sleeper/couchette detection.
 */
export function decodeHzppComposition(raw: string | null | undefined): TrainComposition | null {
  if (!raw || !raw.trim()) return null;
  const cleaned = raw.trim();

  // Handle semicolon UIC form ("947861121095,6112-109;...") or comma label form ("6112-109, Bee")
  const tokens = cleaned
    .split(/[;,]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^\d{12}$/.test(t)); // drop 12-digit raw UIC codes

  if (tokens.length === 0) return null;

  const primaryUnit = tokens.find((t) => /^\d{4}-\d{3}$/.test(t)) ?? tokens[0];
  const seriesMatch = primaryUnit.match(/^(\d{4})-/);
  const series = seriesMatch ? seriesMatch[1] : null;

  const hasSleeper = tokens.some((t) => /^wl/i.test(t));
  const hasCouchette = tokens.some((t) => /^bc/i.test(t));
  const coachTokens = tokens.filter(
    (t) =>
      !/^\d{4}-\d{3}$/.test(t) &&
      /^(a|b|ab|ar|wr|wl|bc|d|bd)/i.test(t),
  );
  const coachCount = coachTokens.length;

  // Modern Končar low-floor EMU (6112)
  if (series === '6112') {
    const unitCount = tokens.filter((t) => /^6112-\d{3}$/.test(t)).length;
    const multi = unitCount > 1 ? ` (${unitCount}× garnitura)` : '';
    const multiEn = unitCount > 1 ? ` (${unitCount}× coupled)` : '';
    return {
      rawLabel: cleaned,
      unitCode: primaryUnit,
      family: 'koncar_emu',
      labelHr: `Končar HŽ ${primaryUnit}${multi} · niskopodni elektromotorni`,
      labelEn: `Končar HŽ ${primaryUnit}${multiEn} · low-floor EMU`,
      isLowFloor: true,
      hasSleeper: false,
      hasCouchette: false,
      coachCount: 0,
    };
  }

  // Končar battery / electro-battery low-floor EMU (6012 / 6113)
  if (series === '6012' || series === '6113') {
    return {
      rawLabel: cleaned,
      unitCode: primaryUnit,
      family: 'koncar_bemu',
      labelHr: `Končar HŽ ${primaryUnit} · niskopodni baterijski`,
      labelEn: `Končar HŽ ${primaryUnit} · low-floor battery EMU`,
      isLowFloor: true,
      hasSleeper: false,
      hasCouchette: false,
      coachCount: 0,
    };
  }

  // Modern Končar low-floor DMU (7023)
  if (series === '7023') {
    return {
      rawLabel: cleaned,
      unitCode: primaryUnit,
      family: 'koncar_dmu',
      labelHr: `Končar HŽ ${primaryUnit} · niskopodni dizelmotorni`,
      labelEn: `Končar HŽ ${primaryUnit} · low-floor DMU`,
      isLowFloor: true,
      hasSleeper: false,
      hasCouchette: false,
      coachCount: 0,
    };
  }

  // ICN tilting train (7123 RegioSwinger)
  if (series === '7123') {
    return {
      rawLabel: cleaned,
      unitCode: primaryUnit,
      family: 'icn_tilting',
      labelHr: `ICN HŽ ${primaryUnit} · nagibni vlak`,
      labelEn: `ICN HŽ ${primaryUnit} · tilting train`,
      isLowFloor: false,
      hasSleeper: false,
      hasCouchette: false,
      coachCount: 0,
    };
  }

  // Classic Macosa DMU (7121 / 4121) or Šveđanin (7122)
  if (series === '7121' || series === '4121' || series === '7122') {
    const nicknameHr = series === '7122' ? 'Šveđanin' : 'Macosa';
    return {
      rawLabel: cleaned,
      unitCode: primaryUnit,
      family: 'macosa_dmu',
      labelHr: `HŽ ${primaryUnit} (${nicknameHr}) · dizelmotorni`,
      labelEn: `HŽ ${primaryUnit} · classic DMU`,
      isLowFloor: false,
      hasSleeper: false,
      hasCouchette: false,
      coachCount: 0,
    };
  }

  // Classic Mađar EMU (6111 / 4111)
  if (series === '6111' || series === '4111') {
    return {
      rawLabel: cleaned,
      unitCode: primaryUnit,
      family: 'macosa_emu',
      labelHr: `HŽ ${primaryUnit} (Mađar) · elektromotorni`,
      labelEn: `HŽ ${primaryUnit} · classic EMU`,
      isLowFloor: false,
      hasSleeper: false,
      hasCouchette: false,
      coachCount: 0,
    };
  }

  // Locomotive + passenger coaches (1141, 1142, 2044, 2062, 1144, etc.)
  if (
    series === '1141' ||
    series === '1142' ||
    series === '1144' ||
    series === '2044' ||
    series === '2062' ||
    coachCount > 0
  ) {
    const locoTypeHr = series?.startsWith('2') ? 'dizel lok.' : 'elektro lok.';
    const locoTypeEn = series?.startsWith('2') ? 'diesel loco' : 'electric loco';
    const extrasHr: string[] = [];
    const extrasEn: string[] = [];
    if (coachCount > 0) {
      extrasHr.push(`${coachCount} ${coachCount === 1 ? 'vagon' : coachCount < 5 ? 'vagona' : 'vagona'}`);
      extrasEn.push(`${coachCount} ${coachCount === 1 ? 'coach' : 'coaches'}`);
    }
    if (hasSleeper) {
      extrasHr.push('spavaći vagon');
      extrasEn.push('sleeper car');
    }
    if (hasCouchette) {
      extrasHr.push('kušet');
      extrasEn.push('couchette');
    }
    const suffixHr = extrasHr.length ? ` + ${extrasHr.join(', ')}` : '';
    const suffixEn = extrasEn.length ? ` + ${extrasEn.join(', ')}` : '';
    return {
      rawLabel: cleaned,
      unitCode: primaryUnit,
      family: 'loco_coaches',
      labelHr: `HŽ ${primaryUnit} (${locoTypeHr})${suffixHr}`,
      labelEn: `HŽ ${primaryUnit} (${locoTypeEn})${suffixEn}`,
      isLowFloor: false,
      hasSleeper,
      hasCouchette,
      coachCount,
    };
  }

  return {
    rawLabel: cleaned,
    unitCode: primaryUnit,
    family: 'unknown',
    labelHr: `Garnitura ${cleaned}`,
    labelEn: `Unit ${cleaned}`,
    isLowFloor: null,
    hasSleeper,
    hasCouchette,
    coachCount,
  };
}
