import type { TrainComposition } from '../../lib/transit/types';

interface Props {
  family: TrainComposition['family'];
  coachCount?: number;
  isLowFloor?: boolean | null;
  hasSleeper?: boolean;
  hasCouchette?: boolean;
}

/**
 * Flat, high-contrast transit silhouette of HŽPP rolling stock.
 * Gives passengers instant visual orientation on train length, low-floor profile, or locomotive+coaches.
 */
export function TrainConsistVisual({
  family,
  coachCount = 0,
  isLowFloor = null,
  hasSleeper = false,
  hasCouchette = false,
}: Props) {
  // Articulated modern low-floor Končar EMU/DMU/BEMU (6112 / 7023 / 6012)
  if (family === 'koncar_emu' || family === 'koncar_dmu' || family === 'koncar_bemu') {
    const sections = family === 'koncar_emu' ? 4 : 3;
    const width = sections === 4 ? 116 : 90;
    return (
      <svg
        width={width}
        height={22}
        viewBox={`0 0 ${width} 22`}
        fill="none"
        aria-hidden="true"
        style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}
      >
        {/* Rail line */}
        <line x1="2" y1="20" x2={width - 2} y2="20" stroke="var(--border-strong)" strokeWidth="1.2" />
        {/* Pantograph for electric/battery-electric */}
        {family !== 'koncar_dmu' && (
          <path d="M24 5 L28 1.5 L34 1.5 M29 1.5 L29 5" stroke="var(--accent)" strokeWidth="1.2" strokeLinecap="round" />
        )}
        {/* Low-floor articulated body */}
        <path
          d={`M4 17 L4 11 C4 7.8 6.8 6 10.5 6 L${width - 10.5} 6 C${width - 6.8} 6 ${width - 4} 7.8 ${width - 4} 11 L${width - 4} 17 Z`}
          fill="var(--surface-2)"
          stroke="var(--accent)"
          strokeWidth="1.3"
        />
        {/* Accent belt stripe */}
        <line x1="6" y1="14.5" x2={width - 6} y2="14.5" stroke="var(--accent)" strokeWidth="1.4" />
        {/* Windows & articulation joints */}
        {Array.from({ length: sections }).map((_, i) => {
          const x = 10 + i * 25;
          return (
            <g key={i}>
              <rect x={x} y="8.5" width="16" height="4" rx="1" fill="var(--fg-muted)" opacity="0.55" />
              {i > 0 && (
                <line x1={x - 4.5} y1="6.5" x2={x - 4.5} y2="17" stroke="var(--border-strong)" strokeWidth="1" />
              )}
            </g>
          );
        })}
        {/* Bogies */}
        <circle cx="14" cy="18.2" r="1.4" fill="var(--fg-muted)" />
        <circle cx={width - 14} cy="18.2" r="1.4" fill="var(--fg-muted)" />
        {sections === 4 && <circle cx={width / 2} cy="18.2" r="1.4" fill="var(--fg-muted)" />}
      </svg>
    );
  }

  // Tilting ICN 7123 (2-car aerodynamic)
  if (family === 'icn_tilting') {
    return (
      <svg
        width={76}
        height={22}
        viewBox="0 0 76 22"
        fill="none"
        aria-hidden="true"
        style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}
      >
        <line x1="2" y1="20" x2="74" y2="20" stroke="var(--border-strong)" strokeWidth="1.2" />
        <path
          d="M4 17 L9 7.5 C10.2 6.2 12 6 14 6 L62 6 C64 6 65.8 6.2 67 7.5 L72 17 Z"
          fill="var(--surface-2)"
          stroke="var(--accent)"
          strokeWidth="1.3"
        />
        <line x1="8" y1="14" x2="68" y2="14" stroke="var(--accent)" strokeWidth="1.4" />
        <rect x="14" y="8.5" width="20" height="3.8" rx="1" fill="var(--fg-muted)" opacity="0.55" />
        <line x1="38" y1="6.5" x2="38" y2="17" stroke="var(--border-strong)" strokeWidth="1" />
        <rect x="42" y="8.5" width="20" height="3.8" rx="1" fill="var(--fg-muted)" opacity="0.55" />
        <circle cx="16" cy="18.2" r="1.4" fill="var(--fg-muted)" />
        <circle cx="60" cy="18.2" r="1.4" fill="var(--fg-muted)" />
      </svg>
    );
  }

  // Classic Macosa EMU (6111, 3-car) or DMU (7121, 2-car)
  if (family === 'macosa_emu' || family === 'macosa_dmu') {
    const cars = family === 'macosa_emu' ? 3 : 2;
    const carW = 28;
    const gap = 2;
    const totalW = cars * carW + (cars - 1) * gap + 8;
    return (
      <svg
        width={totalW}
        height={22}
        viewBox={`0 0 ${totalW} 22`}
        fill="none"
        aria-hidden="true"
        style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}
      >
        <line x1="2" y1="20" x2={totalW - 2} y2="20" stroke="var(--border-strong)" strokeWidth="1.2" />
        {family === 'macosa_emu' && (
          <path d="M40 5 L44 1.5 L50 1.5 M45 1.5 L45 5" stroke="var(--fg-muted)" strokeWidth="1.2" strokeLinecap="round" />
        )}
        {Array.from({ length: cars }).map((_, i) => {
          const x = 4 + i * (carW + gap);
          return (
            <g key={i}>
              <rect
                x={x}
                y="6"
                width={carW}
                height="11"
                rx="2"
                fill="var(--surface-2)"
                stroke="var(--fg-muted)"
                strokeWidth="1.2"
              />
              <rect x={x + 4} y="8.5" width={carW - 8} height="3.6" rx="0.8" fill="var(--fg-muted)" opacity="0.5" />
              <circle cx={x + 6} cy="18.2" r="1.3" fill="var(--fg-muted)" />
              <circle cx={x + carW - 6} cy="18.2" r="1.3" fill="var(--fg-muted)" />
            </g>
          );
        })}
      </svg>
    );
  }

  // Locomotive + passenger coaches (1141/1142/2044 + Bee/WLee/Bcee)
  if (family === 'loco_coaches') {
    const visibleCoaches = Math.max(1, Math.min(coachCount || 2, 5));
    const locoW = 22;
    const coachW = 22;
    const gap = 2;
    const totalW = 6 + locoW + visibleCoaches * (coachW + gap) + 4;
    return (
      <svg
        width={totalW}
        height={22}
        viewBox={`0 0 ${totalW} 22`}
        fill="none"
        aria-hidden="true"
        style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}
      >
        <line x1="2" y1="20" x2={totalW - 2} y2="20" stroke="var(--border-strong)" strokeWidth="1.2" />
        {/* Locomotive */}
        <path
          d="M4 17 L6 7.5 C6.5 6.4 7.5 6 8.8 6 L24 6 C25.2 6 26 6.8 26 8 L26 17 Z"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.3"
        />
        <rect x="8.5" y="8.2" width="5" height="3.5" rx="0.6" fill="var(--accent)" opacity="0.8" />
        <circle cx="10" cy="18.2" r="1.4" fill="var(--fg-muted)" />
        <circle cx="22" cy="18.2" r="1.4" fill="var(--fg-muted)" />
        {/* Passenger / sleeper coaches */}
        {Array.from({ length: visibleCoaches }).map((_, i) => {
          const x = 28 + i * (coachW + gap);
          const isNightCar = (hasSleeper || hasCouchette) && i === visibleCoaches - 1;
          return (
            <g key={i}>
              <rect
                x={x}
                y="6.5"
                width={coachW}
                height="10.5"
                rx="1.6"
                fill="var(--surface-2)"
                stroke={isNightCar ? 'var(--accent)' : 'var(--fg-muted)'}
                strokeWidth="1.2"
              />
              <rect x={x + 3.5} y="8.8" width={coachW - 7} height="3.2" rx="0.6" fill="var(--fg-muted)" opacity="0.5" />
              <circle cx={x + 5} cy="18.2" r="1.3" fill="var(--fg-muted)" />
              <circle cx={x + coachW - 5} cy="18.2" r="1.3" fill="var(--fg-muted)" />
            </g>
          );
        })}
      </svg>
    );
  }

  // Generic minimal 2-unit consist fallback
  return (
    <svg
      width={62}
      height={22}
      viewBox="0 0 62 22"
      fill="none"
      aria-hidden="true"
      style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 }}
    >
      <line x1="2" y1="20" x2="60" y2="20" stroke="var(--border-strong)" strokeWidth="1.2" />
      <rect
        x="4"
        y="6.5"
        width="54"
        height="10.5"
        rx={isLowFloor ? '3' : '2'}
        fill="var(--surface-2)"
        stroke={isLowFloor ? 'var(--accent)' : 'var(--fg-muted)'}
        strokeWidth="1.2"
      />
      <rect x="10" y="9" width="18" height="3.4" rx="0.8" fill="var(--fg-muted)" opacity="0.5" />
      <rect x="34" y="9" width="18" height="3.4" rx="0.8" fill="var(--fg-muted)" opacity="0.5" />
      <circle cx="14" cy="18.2" r="1.3" fill="var(--fg-muted)" />
      <circle cx="48" cy="18.2" r="1.3" fill="var(--fg-muted)" />
    </svg>
  );
}
