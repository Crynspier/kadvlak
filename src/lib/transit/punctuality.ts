export type PunctualityTone =
  | 'bus'
  | 'early'
  | 'on_time'
  | 'minor_delay'
  | 'moderate_delay'
  | 'severe_delay'
  | 'estimated';

/**
 * Classifies a train or confirmed station into a unified punctuality tone:
 * - bus: currently running as replacement bus (amber)
 * - early: delay < 0 min (sky cyan)
 * - on_time: confirmed 0 min (emerald green)
 * - minor_delay: +1..+5 min (warm orange)
 * - moderate_delay: +6..+15 min (red)
 * - severe_delay: > +15 min (deep crimson)
 * - estimated: schedule estimate without live confirmation
 */
export function classifyPunctuality(
  delayMin: number | null | undefined,
  isConfirmed: boolean,
  isBus = false,
): PunctualityTone {
  if (isBus) return 'bus';
  const hasFiniteDelay = typeof delayMin === 'number' && Number.isFinite(delayMin);
  if (!isConfirmed && (!hasFiniteDelay || delayMin === 0)) {
    return 'estimated';
  }
  if (!hasFiniteDelay) {
    return isConfirmed ? 'on_time' : 'estimated';
  }
  if (delayMin < 0) return 'early';
  if (delayMin === 0) return isConfirmed ? 'on_time' : 'estimated';
  if (delayMin <= 5) return 'minor_delay';
  if (delayMin <= 15) return 'moderate_delay';
  return 'severe_delay';
}

export interface PunctualityPalette {
  bus: string;
  early: string;
  on_time: string;
  minor_delay: string;
  moderate_delay: string;
  severe_delay: string;
  estimated: string;
  unconfirmedPassed: string;
}

export function isColorblindModeActive(): boolean {
  const doc = (
    globalThis as {
      document?: { documentElement?: { getAttribute?: (name: string) => string | null } };
    }
  ).document;
  return doc?.documentElement?.getAttribute?.('data-cvd') === 'safe';
}

/**
 * Returns semantic punctuality colors.
 * When `colorblind` is active (or `<html data-cvd="safe">`), uses the scientifically validated
 * Okabe-Ito blue/gold/vermilion/magenta scale so on-time vs delayed vs bus remain clearly
 * distinguishable across deuteranopia, protanopia, and tritanopia.
 */
export function getPunctualityPalette(isDark: boolean, colorblind?: boolean): PunctualityPalette {
  const useCvd = colorblind ?? isColorblindModeActive();
  if (useCvd) {
    return isDark
      ? {
          bus: '#F0E442',
          early: '#56B4E9',
          on_time: '#009E73',
          minor_delay: '#E69F00',
          moderate_delay: '#D55E00',
          severe_delay: '#CC79A7',
          estimated: '#56B4E9',
          unconfirmedPassed: '#64748B',
        }
      : {
          bus: '#B45309',
          early: '#0072B2',
          on_time: '#0072B2',
          minor_delay: '#C27803',
          moderate_delay: '#C84B00',
          severe_delay: '#9B2C78',
          estimated: '#1D4ED8',
          unconfirmedPassed: '#94A3B8',
        };
  }

  return isDark
    ? {
        bus: '#E5A00D',
        early: '#38BDF8',
        on_time: '#2FB36D',
        minor_delay: '#F97316',
        moderate_delay: '#EF4444',
        severe_delay: '#F43F5E',
        estimated: '#3B82F6',
        unconfirmedPassed: '#64748B',
      }
    : {
        bus: '#D97706',
        early: '#0284C7',
        on_time: '#177B47',
        minor_delay: '#EA580C',
        moderate_delay: '#DC2626',
        severe_delay: '#BE123C',
        estimated: '#1D4ED8',
        unconfirmedPassed: '#94A3B8',
      };
}

export function getPunctualityHex(
  tone: PunctualityTone,
  isDark: boolean,
  colorblind?: boolean,
): string {
  return getPunctualityPalette(isDark, colorblind)[tone];
}

export function formatPunctualityText(
  delayMin: number | null | undefined,
  isConfirmed: boolean,
  lang: 'hr' | 'en',
): string {
  if (delayMin === null || delayMin === undefined || !Number.isFinite(delayMin)) {
    return isConfirmed
      ? lang === 'hr'
        ? 'Potvrđeno'
        : 'Confirmed'
      : lang === 'hr'
        ? 'Procjena'
        : 'Estimated';
  }
  if (delayMin < 0) {
    return lang === 'hr' ? `${delayMin} min (ranije)` : `${delayMin} min (early)`;
  }
  if (delayMin === 0) {
    if (!isConfirmed) {
      return lang === 'hr' ? 'Procjena' : 'Estimated';
    }
    return lang === 'hr' ? 'Na vrijeme' : 'On time';
  }
  return `+${delayMin} min`;
}
