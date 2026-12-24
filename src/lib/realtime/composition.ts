import type { TrainComposition, TrainCompositionUnit } from '../transit/types';

function formatUicEvn(digits12: string): string {
  return `${digits12.slice(0, 4)} ${digits12.slice(4, 8)} ${digits12.slice(8, 11)}-${digits12.slice(11)}`;
}

function describeSingleUnit(
  code: string,
  index: number,
  uicCode?: string | null,
): TrainCompositionUnit {
  const seriesMatch = code.match(/^(\d{4})-/);
  const series = seriesMatch ? seriesMatch[1] : null;

  if (series === '6112') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Končar niskopodni elektromotorni vlak',
      roleEn: 'Končar low-floor EMU',
      tagHr: 'Niskopodni EMV',
      tagEn: 'Low-floor EMU',
    };
  }
  if (series === '6012' || series === '6113') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Končar niskopodni baterijski vlak',
      roleEn: 'Končar low-floor battery EMU',
      tagHr: 'Baterijski EMV',
      tagEn: 'Battery EMU',
    };
  }
  if (series === '7023') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Končar niskopodni dizelmotorni vlak',
      roleEn: 'Končar low-floor DMU',
      tagHr: 'Niskopodni DMV',
      tagEn: 'Low-floor DMU',
    };
  }
  if (series === '7123') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'ICN nagibni vlak (RegioSwinger)',
      roleEn: 'ICN tilting train (RegioSwinger)',
      tagHr: 'Nagibni',
      tagEn: 'Tilting',
    };
  }
  if (series === '7121' || series === '4121') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: series === '4121' ? 'Macosa prikolica' : 'Macosa dizelmotorni vlak',
      roleEn: series === '4121' ? 'Macosa trailer car' : 'Classic Macosa DMU',
      tagHr: 'DMV',
      tagEn: 'DMU',
    };
  }
  if (series === '7122') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Šveđanin dizelmotorni vlak',
      roleEn: 'Classic DMU (series 7122)',
      tagHr: 'DMV',
      tagEn: 'DMU',
    };
  }
  if (series === '6111' || series === '4111' || series === '5111') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: series === '6111' ? 'Mađar elektromotorni vlak' : 'Mađar prikolica',
      roleEn: series === '6111' ? 'Classic EMU (series 6111)' : 'Classic EMU trailer',
      tagHr: 'EMV',
      tagEn: 'EMU',
    };
  }
  if (series === '1141' || series === '1142' || series === '1144') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Elektro lokomotiva',
      roleEn: 'Electric locomotive',
      tagHr: 'Lokomotiva',
      tagEn: 'Locomotive',
    };
  }
  if (series === '2044' || series === '2062') {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Dizel lokomotiva',
      roleEn: 'Diesel locomotive',
      tagHr: 'Lokomotiva',
      tagEn: 'Locomotive',
    };
  }
  if (/^wl/i.test(code)) {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Spavaći vagon',
      roleEn: 'Sleeping car',
      tagHr: 'Spavaći',
      tagEn: 'Sleeper',
    };
  }
  if (/^bc/i.test(code)) {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Kušet vagon (ležajevi)',
      roleEn: 'Couchette car',
      tagHr: 'Kušet',
      tagEn: 'Couchette',
    };
  }
  if (/^(?:wr|ar)/i.test(code)) {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Vagon restoran / bife',
      roleEn: 'Dining / buffet car',
      tagHr: 'Restoran',
      tagEn: 'Dining',
    };
  }
  if (/^ab/i.test(code)) {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Putnički vagon 1. i 2. razreda',
      roleEn: '1st & 2nd class passenger coach',
      tagHr: '1./2. razred',
      tagEn: '1st/2nd cl.',
    };
  }
  if (/^a/i.test(code) && !/^autobus/i.test(code)) {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Putnički vagon 1. razreda',
      roleEn: '1st class passenger coach',
      tagHr: '1. razred',
      tagEn: '1st class',
    };
  }
  if (/^(?:bd|beelmt)/i.test(code)) {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Putnički vagon 2. razreda + bicikli',
      roleEn: '2nd class coach + bike space',
      tagHr: '2. raz. · Bicikli',
      tagEn: '2nd cl. · Bikes',
    };
  }
  if (/^b/i.test(code) && !/^bus/i.test(code)) {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Putnički vagon 2. razreda',
      roleEn: '2nd class passenger coach',
      tagHr: '2. razred',
      tagEn: '2nd class',
    };
  }
  if (/^d/i.test(code)) {
    return {
      index,
      code,
      ...(uicCode ? { uicCode } : {}),
      roleHr: 'Službeni / prtljažni vagon',
      roleEn: 'Luggage / service van',
      tagHr: 'Prtljaga',
      tagEn: 'Luggage',
    };
  }

  return {
    index,
    code,
    ...(uicCode ? { uicCode } : {}),
    roleHr: 'Željeznička jedinica',
    roleEn: 'Rolling stock unit',
    tagHr: 'Jedinica',
    tagEn: 'Unit',
  };
}

function parseCompositionUnits(cleaned: string): TrainCompositionUnit[] {
  const units: TrainCompositionUnit[] = [];
  if (cleaned.includes(';')) {
    const groups = cleaned
      .split(';')
      .map((g) => g.trim())
      .filter(Boolean);
    for (const group of groups) {
      const sub = group
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      const uicRaw = sub.find((x) => /^\d{12}$/.test(x)) ?? null;
      let code = sub.find((x) => !/^\d{12}$/.test(x)) ?? null;
      if (!code && uicRaw) {
        const m = /^9\d78(\d{4})(\d{3})\d$/.exec(uicRaw);
        code = m ? `${m[1]}-${m[2]}` : uicRaw;
      }
      if (!code || /^(?:auto)?bus\b/i.test(code)) continue;
      units.push(describeSingleUnit(code, units.length + 1, uicRaw ? formatUicEvn(uicRaw) : null));
    }
    return units;
  }

  const parts = cleaned
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const tok = parts[i];
    if (/^\d{12}$/.test(tok)) {
      const nextTok = parts[i + 1];
      if (nextTok && !/^\d{12}$/.test(nextTok) && !/^(?:auto)?bus\b/i.test(nextTok)) {
        units.push(describeSingleUnit(nextTok, units.length + 1, formatUicEvn(tok)));
        i++;
      } else {
        const m = /^9\d78(\d{4})(\d{3})\d$/.exec(tok);
        const code = m ? `${m[1]}-${m[2]}` : tok;
        units.push(describeSingleUnit(code, units.length + 1, formatUicEvn(tok)));
      }
      continue;
    }
    if (/^(?:auto)?bus\b/i.test(tok)) continue;
    units.push(describeSingleUnit(tok, units.length + 1, null));
  }
  return units;
}

/**
 * Decodes real Croatian railway (HŽPP) vehicle/rolling-stock labels from GTFS-RT
 * (e.g. "6112-109", "7121-017, 4121-017", "1142-013, Bee, Bee", "2044-028, Bee, WLee, Bee, Bee")
 * into structured rolling-stock info, low-floor confirmation, and sleeper/couchette detection.
 */
export function decodeHzppComposition(raw: string | null | undefined): TrainComposition | null {
  if (!raw || !raw.trim()) return null;
  const cleaned = raw.trim();

  // Handle semicolon UIC form ("947861121095,6112-109;...") or comma label form ("6112-109, Bee")
  const rawParts = cleaned
    .split(/[;,]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const tokens: string[] = [];
  const evnUnits: string[] = [];
  for (const part of rawParts) {
    if (/^\d{12}$/.test(part)) {
      // Standard 12-digit Croatian HŽPP UIC EVN encodes series+unit in digits 4..10 (e.g. 947861121095 -> 6112-109)
      const evnMatch = /^9\d78(\d{4})(\d{3})\d$/.exec(part);
      if (evnMatch) evnUnits.push(`${evnMatch[1]}-${evnMatch[2]}`);
      continue;
    }
    tokens.push(part);
  }
  if (tokens.length === 0 && evnUnits.length > 0) {
    tokens.push(...evnUnits);
  }

  if (tokens.length === 0) return null;

  const unitTokens = tokens.filter((t) => /^\d{4}-\d{3}$/.test(t));
  // Prefer motor-car / loco series (1xxx, 2xxx, 6xxx, 7xxx) over trailer cars (4xxx, 5xxx)
  const primaryUnit =
    unitTokens.find((t) => /^[1267]\d{3}-/.test(t)) ?? unitTokens[0] ?? tokens[0];
  const seriesMatch = primaryUnit.match(/^(\d{4})-/);
  const series = seriesMatch ? seriesMatch[1] : null;

  const hasSleeper = tokens.some((t) => /^wl(?:ee|ab|a|b|m)?\b/i.test(t));
  const hasCouchette = tokens.some((t) => /^bc(?:ee|m|l)?\b/i.test(t));
  const coachTokens = tokens.filter(
    (t) =>
      !/^\d{4}-\d{3}$/.test(t) &&
      !/^(?:auto)?bus\b/i.test(t) &&
      /^(?:A|B|AB|AR|WR|WL|Bc|BD|D)(?:ee|lmt|e|t|m|a|b|c|r|l|s|z|v|p|k|u|\d)*$/i.test(t),
  );
  const coachCount = coachTokens.length;
  const units = parseCompositionUnits(cleaned);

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
      ...(units.length > 0 ? { units } : {}),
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
      ...(units.length > 0 ? { units } : {}),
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
      ...(units.length > 0 ? { units } : {}),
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
      ...(units.length > 0 ? { units } : {}),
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
      ...(units.length > 0 ? { units } : {}),
    };
  }

  // Classic Mađar EMU (6111 / 4111 / 5111)
  if (series === '6111' || series === '4111' || series === '5111') {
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
      ...(units.length > 0 ? { units } : {}),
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
      ...(units.length > 0 ? { units } : {}),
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
    ...(units.length > 0 ? { units } : {}),
  };
}
