import { useEffect, useMemo, useRef, useState } from 'react';
import { AlarmClock, Trash2, Volume2, X } from 'lucide-react';
import type { Lang } from '../../lib/i18n';
import { formatMinutesHHMM } from '../../lib/transit/calendar';
import { triggerHaptic } from '../utils/haptics';
import { haversineKm } from '../../lib/transit/raptor';

export interface AlightAlarmConfig {
  stopId: string;
  stopName: string;
  mode: 'minutes' | 'km';
  /** Trigger threshold: minutes before estimated arrival OR km remaining by GPS */
  value: number;
}

export interface AlarmCandidateStop {
  stopId: string;
  stopName: string;
  lat: number;
  lon: number;
  estimatedArrMin: number;
  status: 'passed' | 'current' | 'upcoming';
}

interface Props {
  open: boolean;
  lang: Lang;
  stops: AlarmCandidateStop[];
  defaultStopId: string;
  effectiveNowMin: number;
  onboardActive: boolean;
  onboardCoords: { lat: number; lon: number } | null;
  onboardError: string | null;
  onEnableGps: () => void;
  currentConfig: AlightAlarmConfig | null;
  onSave: (config: AlightAlarmConfig) => void;
  onDelete: () => void;
  onTestSound: () => void;
  onClose: () => void;
}

const MINUTE_PRESETS = [3, 5, 10, 15, 20, 30] as const;
const KM_PRESETS = [1, 2, 3, 5, 10] as const;

export function AlightAlarmModal({
  open,
  lang,
  stops,
  defaultStopId,
  effectiveNowMin,
  onboardActive,
  onboardCoords,
  onboardError,
  onEnableGps,
  currentConfig,
  onSave,
  onDelete,
  onTestSound,
  onClose,
}: Props) {
  const isHr = lang === 'hr';

  // Candidate target stops: upcoming/current stops, or at least the final stop
  const selectableStops = useMemo(() => {
    const ahead = stops.filter((s) => s.status !== 'passed');
    return ahead.length > 0 ? ahead : stops.slice(-1);
  }, [stops]);

  const [selectedStopId, setSelectedStopId] = useState<string>(
    currentConfig?.stopId || defaultStopId,
  );
  const [mode, setMode] = useState<'minutes' | 'km'>(currentConfig?.mode ?? 'minutes');
  const [value, setValue] = useState<number>(currentConfig?.value ?? 10);

  const gpsReady = Boolean(onboardActive && onboardCoords !== null);
  const wasOpenRef = useRef(false);

  // Sync draft state ONLY when modal transitions from closed -> open (never reset on 1s ticker or GPS lock!)
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const initialStopId =
      currentConfig?.stopId && selectableStops.some((s) => s.stopId === currentConfig.stopId)
        ? currentConfig.stopId
        : selectableStops.some((s) => s.stopId === defaultStopId)
          ? defaultStopId
          : selectableStops[selectableStops.length - 1]?.stopId ?? '';
    setSelectedStopId(initialStopId);
    setMode(currentConfig?.mode === 'km' && gpsReady ? 'km' : 'minutes');
    setValue(currentConfig?.value ?? 10);
  }, [open, currentConfig, defaultStopId, selectableStops, gpsReady]);

  // If GPS is disabled or loses fix while modal is open, force back to minutes mode
  useEffect(() => {
    if (open && !gpsReady && mode === 'km') {
      setMode('minutes');
    }
  }, [open, gpsReady, mode]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const targetStop =
    selectableStops.find((s) => s.stopId === selectedStopId) ??
    selectableStops[selectableStops.length - 1] ??
    null;

  const remainingMin = targetStop
    ? Math.max(0, Math.round(targetStop.estimatedArrMin - effectiveNowMin))
    : 0;

  const currentGpsDistKm =
    onboardCoords && targetStop
      ? Number(
          haversineKm(
            onboardCoords.lat,
            onboardCoords.lon,
            targetStop.lat,
            targetStop.lon,
          ).toFixed(1),
        )
      : null;

  // Hard upper bounds so user can NEVER set e.g. 10 min before arrival when only 3 min remain
  const maxAllowedMinutes = Math.min(60, Math.max(0, remainingMin - 1));
  const minAllowedMinutes = 2;
  const canSetMinutes = maxAllowedMinutes >= minAllowedMinutes;

  const maxAllowedKm =
    gpsReady && currentGpsDistKm !== null
      ? Math.min(30, Math.max(0, Math.floor(currentGpsDistKm - 0.5)))
      : 0;
  const minAllowedKm = 1;
  const canSetKm = gpsReady && maxAllowedKm >= minAllowedKm;

  const canSetActiveMode = mode === 'minutes' ? canSetMinutes : canSetKm;
  const activeMin = mode === 'minutes' ? minAllowedMinutes : minAllowedKm;
  const activeMax = mode === 'minutes' ? maxAllowedMinutes : maxAllowedKm;

  // Clamp slider value automatically when user switches mode or target station
  useEffect(() => {
    if (!open) return;
    if (mode === 'minutes' && canSetMinutes) {
      setValue((prev) => Math.max(minAllowedMinutes, Math.min(maxAllowedMinutes, prev)));
    } else if (mode === 'km' && canSetKm) {
      setValue((prev) => Math.max(minAllowedKm, Math.min(maxAllowedKm, prev)));
    }
  }, [open, mode, selectedStopId, canSetMinutes, maxAllowedMinutes, canSetKm, maxAllowedKm]);

  if (!open || !targetStop) return null;

  const safeValue = canSetActiveMode
    ? Math.max(activeMin, Math.min(activeMax, Math.round(value)))
    : activeMin;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSetActiveMode) return;
    onSave({
      stopId: targetStop.stopId,
      stopName: targetStop.stopName,
      mode,
      value: safeValue,
    });
    triggerHaptic(10);
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="alight-alarm-title"
      className="sheet-backdrop fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-xs p-0 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={handleSubmit}
        className="sheet-panel glass-sheet w-full sm:max-w-md rounded-t-[var(--radius-lg)] sm:rounded-[var(--radius-lg)] border border-[var(--border-strong)] text-[var(--fg)] overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <AlarmClock size={16} strokeWidth={2} className="text-[var(--accent-text)] shrink-0" aria-hidden="true" />
            <h2 id="alight-alarm-title" className="text-sm font-bold m-0 truncate">
              {currentConfig
                ? isHr
                  ? 'Uredi alarm za silazak'
                  : 'Edit alighting alert'
                : isHr
                  ? 'Postavi alarm za silazak'
                  : 'Set alighting alert'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isHr ? 'Zatvori' : 'Close'}
            className="btn-ghost !min-h-[32px] !px-2"
          >
            <X size={15} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-4">
          {/* 1. Target Station Picker */}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="alarm-stop-select" className="text-xs font-semibold text-[var(--fg-muted)]">
              {isHr ? 'Kolodvor silaska' : 'Alighting station'}
            </label>
            <select
              id="alarm-stop-select"
              value={targetStop.stopId}
              onChange={(e) => setSelectedStopId(e.target.value)}
              className="field-input !min-h-[38px] text-sm cursor-pointer"
            >
              {selectableStops.map((s) => {
                const rem = Math.max(0, Math.round(s.estimatedArrMin - effectiveNowMin));
                return (
                  <option key={s.stopId} value={s.stopId}>
                    {s.stopName} ({formatMinutesHHMM(s.estimatedArrMin)} ·{' '}
                    {rem > 0 ? `za ~${rem} min` : isHr ? 'uskoro' : 'now'})
                  </option>
                );
              })}
            </select>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--fg-subtle)] mono">
              <span>
                {isHr ? 'Procijenjeni dolazak:' : 'Est. arrival:'}{' '}
                <strong className="text-[var(--fg)]">{formatMinutesHHMM(targetStop.estimatedArrMin)}</strong>
              </span>
              <span>
                {isHr ? 'Preostalo:' : 'Remaining:'}{' '}
                <strong className="text-[var(--fg)]">~{remainingMin} min</strong>
              </span>
              {currentGpsDistKm !== null && (
                <span>
                  GPS: <strong className="text-[var(--fg)]">{currentGpsDistKm} km</strong>
                </span>
              )}
            </div>
          </div>

          {/* 2. Mode Switch: Minutes before arrival vs. Distance (km) */}
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-[var(--fg-muted)]">
              {isHr ? 'Kada aktivirati alarm' : 'Trigger condition'}
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setMode('minutes');
                  setValue((v) => (v <= 3 ? 10 : v));
                }}
                aria-pressed={mode === 'minutes'}
                className={`min-h-[36px] px-3 rounded-[var(--radius-sm)] text-xs font-semibold border cursor-pointer transition-colors ${
                  mode === 'minutes'
                    ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                    : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)]'
                }`}
              >
                {isHr ? 'Minute prije dolaska' : 'Minutes before arrival'}
              </button>
              <button
                type="button"
                disabled={!gpsReady}
                onClick={() => {
                  if (!gpsReady) return;
                  setMode('km');
                  setValue((v) => (v > 10 ? 3 : v));
                }}
                aria-pressed={mode === 'km'}
                title={
                  !gpsReady
                    ? isHr
                      ? 'Dostupno tek nakon što uključiš GPS lokaciju na stranici'
                      : 'Available once GPS location is enabled on this page'
                    : undefined
                }
                className={`min-h-[36px] px-3 rounded-[var(--radius-sm)] text-xs font-semibold border transition-colors ${
                  !gpsReady
                    ? 'border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--fg-subtle)] opacity-55 cursor-not-allowed'
                    : mode === 'km'
                      ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)] cursor-pointer'
                      : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer'
                }`}
              >
                {isHr ? 'Udaljenost (GPS km)' : 'Distance (GPS km)'}
              </button>
            </div>

            {!gpsReady && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--fg-muted)] pt-0.5">
                <span className={onboardError ? 'text-[var(--status-warn)]' : undefined}>
                  {onboardError
                    ? onboardError
                    : onboardActive
                      ? isHr
                        ? 'Tražim GPS signal… opcija km otključat će se čim stigne lokacija.'
                        : 'Waiting for GPS fix… km option unlocks once location arrives.'
                      : isHr
                        ? 'Za alarm po kilometrima najprije omogući GPS na stranici.'
                        : 'Enable GPS on this page first to use distance alerts.'}
                </span>
                {!onboardActive && (
                  <button
                    type="button"
                    onClick={onEnableGps}
                    className="font-semibold text-[var(--accent-text)] hover:underline cursor-pointer shrink-0"
                  >
                    {isHr ? 'Uključi GPS' : 'Enable GPS'}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 3. Presets + Slider with strict remaining-time / remaining-distance limits */}
          {canSetActiveMode ? (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor="alarm-threshold-range" className="text-xs text-[var(--fg-muted)]">
                  {mode === 'minutes'
                    ? isHr
                      ? 'Aktiviraj prije dolaska:'
                      : 'Trigger before arrival:'
                    : isHr
                      ? 'Aktiviraj prije kolodvora:'
                      : 'Trigger before station:'}
                </label>
                <span className="mono text-base font-bold text-[var(--accent-text)]">
                  {mode === 'minutes' ? `${safeValue} min` : `${safeValue} km`}
                </span>
              </div>

              <input
                id="alarm-threshold-range"
                type="range"
                min={activeMin}
                max={activeMax}
                step={1}
                value={safeValue}
                onChange={(e) => setValue(Number(e.target.value))}
                className="w-full accent-[var(--accent)] cursor-pointer"
              />

              <div className="flex justify-between text-[11px] mono text-[var(--fg-subtle)] -mt-1">
                <span>
                  {activeMin} {mode === 'minutes' ? 'min' : 'km'}
                </span>
                <span>
                  {isHr ? 'maks.' : 'max'} {activeMax} {mode === 'minutes' ? 'min' : 'km'}
                </span>
              </div>

              {/* Quick preset chips — automatically disable options exceeding remaining time/distance */}
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {(mode === 'minutes' ? MINUTE_PRESETS : KM_PRESETS).map((preset) => {
                  const unavailable = preset > activeMax;
                  const selected = !unavailable && safeValue === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={unavailable}
                      onClick={() => setValue(preset)}
                      title={
                        unavailable
                          ? mode === 'minutes'
                            ? isHr
                              ? `Nedostupno: do dolaska ostalo je samo ~${remainingMin} min`
                              : `Unavailable: only ~${remainingMin} min remaining`
                            : isHr
                              ? `Nedostupno: do kolodvora je manje od ${preset} km`
                              : `Unavailable: under ${preset} km remaining`
                          : undefined
                      }
                      className={`mono min-h-[30px] px-2.5 rounded-[var(--radius-sm)] text-xs font-semibold border transition-colors ${
                        unavailable
                          ? 'border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--fg-subtle)] opacity-45 cursor-not-allowed line-through'
                          : selected
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)] cursor-pointer'
                            : 'border-[var(--border)] bg-[var(--bg)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer'
                      }`}
                    >
                      {preset} {mode === 'minutes' ? 'min' : 'km'}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="px-3 py-2.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--status-warn-soft)] text-xs text-[var(--status-warn)] leading-relaxed">
              {mode === 'minutes'
                ? isHr
                  ? `Do kolodvora ${targetStop.stopName} ostalo je samo ~${remainingMin} min. Vremenski alarm nije moguće postaviti jer si već pred dolaskom.`
                  : `Only ~${remainingMin} min remain to ${targetStop.stopName}. Cannot set a time alert because arrival is imminent.`
                : isHr
                  ? `Trenutno si samo ${currentGpsDistKm ?? '< 1'} km od kolodvora ${targetStop.stopName}. Alarm po udaljenosti više nije moguće postaviti.`
                  : `You are already ${currentGpsDistKm ?? '< 1'} km from ${targetStop.stopName}. Cannot set a distance alert.`}
            </div>
          )}

          {/* Browser limitation honesty + sound test */}
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--border)] text-[11px] text-[var(--fg-subtle)]">
            <span>
              {isHr
                ? 'Ostavi karticu otvorenom (zaslon ostaje budan).'
                : 'Keep this tab open (screen stays awake).'}
            </span>
            <button
              type="button"
              onClick={onTestSound}
              className="inline-flex items-center gap-1 font-semibold text-[var(--accent-text)] hover:underline cursor-pointer shrink-0"
            >
              <Volume2 size={12} strokeWidth={2} aria-hidden="true" />
              <span>{isHr ? 'Test zvuka' : 'Test sound'}</span>
            </button>
          </div>
        </div>

        {/* Footer actions */}
        <div className="px-4 py-3 border-t border-[var(--border)] bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-2">
          {currentConfig ? (
            <button
              type="button"
              onClick={() => {
                onDelete();
                onClose();
              }}
              className="btn-ghost !min-h-[36px] !px-2.5 text-xs !text-[var(--status-danger)]"
            >
              <Trash2 size={13} strokeWidth={1.85} aria-hidden="true" />
              <span>{isHr ? 'Obriši alarm' : 'Delete alert'}</span>
            </button>
          ) : (
            <span />
          )}

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="btn-ghost !min-h-[36px] !px-3 text-xs"
            >
              {isHr ? 'Odustani' : 'Cancel'}
            </button>
            <button
              type="submit"
              disabled={!canSetActiveMode}
              className="btn-primary !min-h-[36px] !px-3.5 text-xs disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <AlarmClock size={14} strokeWidth={2} aria-hidden="true" />
              <span>
                {currentConfig
                  ? isHr
                    ? 'Spremi izmjenu'
                    : 'Update alert'
                  : isHr
                    ? 'Postavi alarm'
                    : 'Set alert'}
              </span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
