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

export type CvdMode = 'off' | 'deuteranopia' | 'protanopia' | 'tritanopia' | 'achromatopsia';

export const CVD_MODES: readonly CvdMode[] = [
  'off',
  'deuteranopia',
  'protanopia',
  'tritanopia',
  'achromatopsia',
] as const;

export function normalizeCvdMode(raw: string | null | undefined): CvdMode {
  if (raw === 'safe' || raw === 'deuteranopia') return 'deuteranopia';
  if (raw === 'protanopia' || raw === 'tritanopia' || raw === 'achromatopsia') return raw;
  return 'off';
}

export function getActiveCvdMode(): CvdMode {
  const doc = (
    globalThis as {
      document?: { documentElement?: { getAttribute?: (name: string) => string | null } };
    }
  ).document;
  return normalizeCvdMode(doc?.documentElement?.getAttribute?.('data-cvd'));
}

export function isColorblindModeActive(): boolean {
  return getActiveCvdMode() !== 'off';
}

/**
 * Returns semantic punctuality colors tailored to the active color vision profile:
 * - off: standard emerald / amber / orange / red scale
 * - deuteranopia (green-blind): Okabe-Ito sky-blue / gold / vermilion / magenta
 * - protanopia (red-blind): high-luminance cyan / bright yellow / violet so reds never turn black
 * - tritanopia (blue-yellow blind): teal-cyan vs coral-crimson (avoids blue-green & yellow-violet confusion)
 * - achromatopsia (monochrome): stepped luminance grayscale with high contrast
 */
export function getPunctualityPalette(
  isDark: boolean,
  cvd?: CvdMode | boolean,
): PunctualityPalette {
  const mode: CvdMode =
    cvd === undefined
      ? getActiveCvdMode()
      : typeof cvd === 'boolean'
        ? cvd
          ? 'deuteranopia'
          : 'off'
        : cvd;

  if (mode === 'deuteranopia') {
    return isDark
      ? {
          bus: '#F0C929',
          early: '#7DD3FC',
          on_time: '#38BDF8',
          minor_delay: '#E69F00',
          moderate_delay: '#D55E00',
          severe_delay: '#F472B6',
          estimated: '#60A5FA',
          unconfirmedPassed: '#64748B',
        }
      : {
          bus: '#B45309',
          early: '#0284C7',
          on_time: '#0072B2',
          minor_delay: '#C27803',
          moderate_delay: '#C84B00',
          severe_delay: '#9B2C78',
          estimated: '#1D4ED8',
          unconfirmedPassed: '#94A3B8',
        };
  }

  if (mode === 'protanopia') {
    return isDark
      ? {
          bus: '#FDE047',
          early: '#93C5FD',
          on_time: '#56B4E9',
          minor_delay: '#FDBA74',
          moderate_delay: '#E879F9',
          severe_delay: '#F0ABFC',
          estimated: '#60A5FA',
          unconfirmedPassed: '#64748B',
        }
      : {
          bus: '#A16207',
          early: '#0284C7',
          on_time: '#0369A1',
          minor_delay: '#C2410C',
          moderate_delay: '#86198F',
          severe_delay: '#701A75',
          estimated: '#1D4ED8',
          unconfirmedPassed: '#94A3B8',
        };
  }

  if (mode === 'tritanopia') {
    return isDark
      ? {
          bus: '#FB923C',
          early: '#5EEAD4',
          on_time: '#2DD4BF',
          minor_delay: '#F97316',
          moderate_delay: '#F43F5E',
          severe_delay: '#FB7185',
          estimated: '#38BDF8',
          unconfirmedPassed: '#64748B',
        }
      : {
          bus: '#C2410C',
          early: '#0D9488',
          on_time: '#0F766E',
          minor_delay: '#EA580C',
          moderate_delay: '#BE123C',
          severe_delay: '#9F1239',
          estimated: '#0F766E',
          unconfirmedPassed: '#94A3B8',
        };
  }

  if (mode === 'achromatopsia') {
    return isDark
      ? {
          bus: '#CBD5E1',
          early: '#E2E8F0',
          on_time: '#D4D4D8',
          minor_delay: '#A1A1AA',
          moderate_delay: '#F4F4F5',
          severe_delay: '#FFFFFF',
          estimated: '#94A3B8',
          unconfirmedPassed: '#52525B',
        }
      : {
          bus: '#3F3F46',
          early: '#52525B',
          on_time: '#52525B',
          minor_delay: '#3F3F46',
          moderate_delay: '#18181B',
          severe_delay: '#09090B',
          estimated: '#71717A',
          unconfirmedPassed: '#A1A1AA',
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
  cvd?: CvdMode | boolean,
): string {
  return getPunctualityPalette(isDark, cvd)[tone];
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
