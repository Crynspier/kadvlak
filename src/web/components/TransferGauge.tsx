import { AlertTriangle, CheckCircle2, Clock, XCircle } from 'lucide-react';
import type { TransferInfo, TransferRiskLevel } from '../../lib/transit/types';
import { useApp } from '../context/AppContext';

const RISK_STYLE: Record<
  TransferRiskLevel,
  { color: string; bg: string; icon: typeof CheckCircle2 }
> = {
  safe: {
    color: 'var(--status-ok)',
    bg: 'var(--status-ok-soft)',
    icon: CheckCircle2,
  },
  tight: {
    color: 'var(--status-warn)',
    bg: 'var(--status-warn-soft)',
    icon: Clock,
  },
  risky: {
    color: 'var(--status-danger)',
    bg: 'var(--status-danger-soft)',
    icon: AlertTriangle,
  },
  missed: {
    color: 'var(--status-danger)',
    bg: 'var(--status-danger-soft)',
    icon: XCircle,
  },
};

export function TransferGauge({
  transfer,
  compact = false,
}: {
  transfer: TransferInfo;
  compact?: boolean;
}) {
  const { t, lang } = useApp();
  const cfg = RISK_STYLE[transfer.risk];
  const Icon = cfg.icon;

  const riskLabel =
    transfer.risk === 'safe'
      ? t.riskSafe
      : transfer.risk === 'tight'
        ? t.riskTight
        : transfer.risk === 'risky'
          ? t.riskRisky
          : t.riskMissed;

  // Proportional bar width: 0 min -> 6%, 30+ min -> 100%
  const ratio = Math.min(100, Math.max(6, Math.round((Math.max(0, transfer.effectiveWaitMin) / 30) * 100)));

  if (compact) {
    return (
      <span
        className="inline-flex items-center gap-1.5 text-xs"
        style={{ color: cfg.color }}
        title={`${transfer.stationName}: ${transfer.effectiveWaitMin} min (${riskLabel})`}
      >
        <Icon size={13} strokeWidth={2} aria-hidden="true" />
        <span className="mono font-semibold">{transfer.effectiveWaitMin}m</span>
        <span
          className="inline-block w-10 h-1.5 rounded-full overflow-hidden bg-[var(--border)]"
          aria-hidden="true"
        >
          <span
            className="block h-full rounded-full"
            style={{ width: `${ratio}%`, backgroundColor: cfg.color }}
          />
        </span>
      </span>
    );
  }

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-[var(--radius-sm)] text-xs"
      style={{ backgroundColor: cfg.bg, color: cfg.color }}
    >
      <div className="flex items-center gap-2 min-w-0">
        <Icon size={14} strokeWidth={2} className="shrink-0" aria-hidden="true" />
        <span className="font-semibold">{riskLabel}</span>
        <span className="text-[var(--fg)] truncate">· {transfer.stationName}</span>
        {transfer.isTimedConnection && (
          <span
            className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-[var(--bg)]/60 text-[var(--fg-muted)] shrink-0"
            title={
              lang === 'hr'
                ? 'Vlak u polasku po voznom redu stoji u ovom čvorištu za dolazak priključnog vlaka'
                : 'Outgoing train dwells at this junction across the arriving train’s scheduled arrival'
            }
          >
            {lang === 'hr' ? 'čvorišna veza' : 'timed junction'}
          </span>
        )}
      </div>

      <div className="flex items-center gap-2.5 shrink-0">
        <span className="mono font-semibold">
          {transfer.incomingDelayMin > 0
            ? `${transfer.effectiveWaitMin} min (${transfer.scheduledWaitMin} − ${transfer.incomingDelayMin})`
            : `${transfer.scheduledWaitMin} min`}
        </span>
        <span
          className="inline-block w-16 h-1.5 rounded-full overflow-hidden bg-[var(--border)]"
          aria-hidden="true"
        >
          <span
            className="block h-full rounded-full"
            style={{ width: `${ratio}%`, backgroundColor: cfg.color }}
          />
        </span>
      </div>
    </div>
  );
}
