import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import {
  Check,
  Contrast,
  Eye,
  Globe,
  Monitor,
  Moon,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Type,
  Wind,
  X,
} from 'lucide-react';
import {
  CVD_MODES,
  getPunctualityPalette,
  type CvdMode,
} from '../../lib/transit/punctuality';
import { useApp, type ThemeMode, type ThemePalette } from '../context/AppContext';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
}

const PALETTES: Array<{
  id: ThemePalette;
  hr: string;
  en: string;
  descHr: string;
  descEn: string;
  darkBg: string;
  lightBg: string;
  accent: string;
}> = [
  {
    id: 'default',
    hr: 'Kadvlak plava',
    en: 'Kadvlak Blue',
    descHr: 'Grafit i kobalt',
    descEn: 'Graphite & cobalt',
    darkBg: '#111214',
    lightBg: '#f6f5f0',
    accent: '#2563eb',
  },
  {
    id: 'oled',
    hr: 'AMOLED crna',
    en: 'AMOLED Black',
    descHr: 'Čista crna / bijela',
    descEn: 'Pure black / white',
    darkBg: '#000000',
    lightBg: '#ffffff',
    accent: '#2563eb',
  },
  {
    id: 'amber',
    hr: 'Kolodvorska ploča',
    en: 'Station Board',
    descHr: 'Topli jantar',
    descEn: 'Warm split-flap amber',
    darkBg: '#13110e',
    lightBg: '#f8f4ec',
    accent: '#d97706',
  },
  {
    id: 'emerald',
    hr: 'Smaragdna pruga',
    en: 'Emerald Rail',
    descHr: 'Mirni smaragd',
    descEn: 'Calm rail emerald',
    darkBg: '#0f1415',
    lightBg: '#f3f7f5',
    accent: '#059669',
  },
];

const CVD_OPTIONS: Array<{
  id: CvdMode;
  shortHr: string;
  shortEn: string;
  labelHr: string;
  labelEn: string;
  descHr: string;
  descEn: string;
}> = [
  {
    id: 'off',
    shortHr: 'Off',
    shortEn: 'Off',
    labelHr: 'Isključeno',
    labelEn: 'Off',
    descHr: 'Standardna skala (zelena · narančasta · crvena).',
    descEn: 'Standard scale (green · orange · red).',
  },
  {
    id: 'deuteranopia',
    shortHr: 'Deut.',
    shortEn: 'Deut.',
    labelHr: 'Deuteranopija',
    labelEn: 'Deuteranopia',
    descHr: 'Sljepoća na zelenu · plava, zlatna i magenta (Okabe-Ito).',
    descEn: 'Green-blind · blue, gold, and magenta (Okabe-Ito).',
  },
  {
    id: 'protanopia',
    shortHr: 'Prot.',
    shortEn: 'Prot.',
    labelHr: 'Protanopija',
    labelEn: 'Protanopia',
    descHr: 'Sljepoća na crvenu · svijetla cijan, žuta i ljubičasta.',
    descEn: 'Red-blind · high-luminance cyan, yellow, and violet.',
  },
  {
    id: 'tritanopia',
    shortHr: 'Trit.',
    shortEn: 'Trit.',
    labelHr: 'Tritanopija',
    labelEn: 'Tritanopia',
    descHr: 'Sljepoća na plavu i žutu · tirkizna i koraljno-crvena.',
    descEn: 'Blue-yellow blind · teal-cyan and coral-crimson.',
  },
  {
    id: 'achromatopsia',
    shortHr: 'Mono',
    shortEn: 'Mono',
    labelHr: 'Akromatopsija',
    labelEn: 'Achromatopsia',
    descHr: 'Potpuna sljepoća na boje · čisti monokromatski kontrast.',
    descEn: 'Full color blindness · stepped monochrome luminance.',
  },
];

export function SettingsModal({ open, onClose }: SettingsModalProps) {
  const {
    lang,
    setLang,
    theme,
    themeMode,
    setThemeMode,
    palette,
    setPalette,
    reducedMotion,
    setReducedMotion,
    glassEnabled,
    setGlassEnabled,
    cvdMode,
    setCvdMode,
    highContrast,
    setHighContrast,
    largeText,
    setLargeText,
  } = useApp();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const isHr = lang === 'hr';

  const modeOptions: Array<{
    id: ThemeMode;
    label: string;
    icon: typeof Moon;
  }> = [
    { id: 'dark', label: isHr ? 'Tamna' : 'Dark', icon: Moon },
    { id: 'light', label: isHr ? 'Svijetla' : 'Light', icon: Sun },
    { id: 'system', label: isHr ? 'Sustav' : 'System', icon: Monitor },
  ];

  const renderToggleRow = ({
    id,
    icon: Icon,
    title,
    desc,
    checked,
    onToggle,
  }: {
    id: string;
    icon: typeof Sparkles;
    title: string;
    desc: string;
    checked: boolean;
    onToggle: () => void;
  }) => (
    <button
      key={id}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onToggle}
      className="w-full flex items-center justify-between gap-3 py-2.5 px-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--bg)]/60 hover:border-[var(--border-strong)] transition-colors text-left cursor-pointer"
    >
      <span className="flex items-start gap-2.5 min-w-0">
        <Icon
          size={15}
          strokeWidth={1.75}
          className="text-[var(--fg-muted)] shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <span className="flex flex-col min-w-0">
          <span className="text-xs sm:text-sm font-semibold text-[var(--fg)] leading-tight">
            {title}
          </span>
          <span className="text-[11px] text-[var(--fg-subtle)] leading-snug mt-0.5">
            {desc}
          </span>
        </span>
      </span>
      <span
        aria-hidden="true"
        className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border transition-colors ${
          checked
            ? 'bg-[var(--accent)] border-[var(--accent)]'
            : 'bg-[var(--surface-hover)] border-[var(--border-strong)]'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform my-auto ${
            checked ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </span>
    </button>
  );

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      className="sheet-backdrop fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-xs p-0 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="sheet-panel glass-sheet w-full sm:max-w-md rounded-t-[var(--radius-lg)] sm:rounded-[var(--radius-lg)] border border-[var(--border-strong)] text-[var(--fg)] max-h-[90svh] overflow-y-auto flex flex-col">
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-[var(--border)] flex items-center justify-between gap-2 sticky top-0 glass-bar z-10">
          <div className="flex items-center gap-2 min-w-0">
            <SlidersHorizontal
              size={16}
              strokeWidth={2}
              className="text-[var(--accent-text)] shrink-0"
              aria-hidden="true"
            />
            <h2 id="settings-modal-title" className="text-sm font-bold m-0 truncate">
              {isHr ? 'Postavke i izgled' : 'Settings & appearance'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isHr ? 'Zatvori postavke' : 'Close settings'}
            className="btn-ghost !min-h-[32px] !px-2"
          >
            <X size={15} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-5">
          {/* 1. Theme Mode: Dark / Light / System */}
          <section className="flex flex-col gap-2">
            <span className="text-xs font-semibold text-[var(--fg-muted)]">
              {isHr ? 'Način prikaza' : 'Color mode'}
            </span>
            <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label={isHr ? 'Način prikaza' : 'Color mode'}>
              {modeOptions.map(({ id, label, icon: Icon }) => {
                const active = themeMode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setThemeMode(id)}
                    className={`min-h-[38px] px-2.5 rounded-[var(--radius-md)] border text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-all active:scale-[0.97] ${
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                        : 'border-[var(--border)] bg-[var(--bg)]/60 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <Icon size={14} strokeWidth={1.85} aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 2. Theme Palette Variations */}
          <section className="flex flex-col gap-2">
            <span className="text-xs font-semibold text-[var(--fg-muted)]">
              {isHr ? 'Varijacija teme' : 'Theme palette'}
            </span>
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={isHr ? 'Varijacija teme' : 'Theme palette'}>
              {PALETTES.map((p) => {
                const active = palette === p.id;
                const bgPreview = theme === 'dark' ? p.darkBg : p.lightBg;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setPalette(p.id)}
                    className={`p-2.5 rounded-[var(--radius-md)] border text-left flex items-center gap-2.5 cursor-pointer transition-all active:scale-[0.98] ${
                      active
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border)] bg-[var(--bg)]/60 hover:border-[var(--border-strong)]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="w-7 h-7 rounded-full border border-[var(--border-strong)] shrink-0 relative overflow-hidden flex items-center justify-center"
                      style={{ backgroundColor: bgPreview }}
                    >
                      <span
                        className="w-3 h-3 rounded-full"
                        style={{ backgroundColor: p.accent }}
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-1">
                        <span className="text-xs font-semibold text-[var(--fg)] truncate">
                          {isHr ? p.hr : p.en}
                        </span>
                        {active && (
                          <Check
                            size={13}
                            strokeWidth={2.5}
                            className="text-[var(--accent-text)] shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </span>
                      <span className="block text-[11px] text-[var(--fg-subtle)] truncate">
                        {isHr ? p.descHr : p.descEn}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 3. Language */}
          <section className="flex flex-col gap-2">
            <span className="text-xs font-semibold text-[var(--fg-muted)] inline-flex items-center gap-1.5">
              <Globe size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{isHr ? 'Jezik sučelja' : 'Interface language'}</span>
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  ['hr', 'Hrvatski (HR)'],
                  ['en', 'English (EN)'],
                ] as const
              ).map(([code, label]) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => setLang(code)}
                  className={`min-h-[36px] px-3 rounded-[var(--radius-md)] border text-xs font-semibold cursor-pointer transition-all active:scale-[0.97] ${
                    lang === code
                      ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                      : 'border-[var(--border)] bg-[var(--bg)]/60 text-[var(--fg-muted)] hover:text-[var(--fg)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </section>

          {/* 4. Accessibility (Color Vision Slider, High Contrast, Large Text) */}
          <section className="flex flex-col gap-2">
            <span className="text-xs font-semibold text-[var(--fg-muted)]">
              {isHr ? 'Pristupačnost i čitljivost' : 'Accessibility & readability'}
            </span>
            <div className="flex flex-col gap-2">
              {(() => {
                const cvdIdx = Math.max(0, CVD_MODES.indexOf(cvdMode));
                const activeCvd = CVD_OPTIONS[cvdIdx] ?? CVD_OPTIONS[0];
                const previewPal = getPunctualityPalette(theme === 'dark', cvdMode);
                return (
                  <div className="p-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--bg)]/60 flex flex-col gap-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Eye
                          size={15}
                          strokeWidth={1.85}
                          className="text-[var(--fg-muted)] shrink-0"
                          aria-hidden="true"
                        />
                        <label
                          htmlFor="cvd-mode-slider"
                          className="text-xs font-semibold text-[var(--fg)] truncate"
                        >
                          {isHr ? 'Prilagodba boja' : 'Color vision'}
                        </label>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="inline-flex items-center gap-1" aria-hidden="true">
                          <span
                            className="w-2.5 h-2.5 rounded-full border border-[var(--border-strong)]"
                            style={{ backgroundColor: previewPal.on_time }}
                          />
                          <span
                            className="w-2.5 h-2.5 rounded-full border border-[var(--border-strong)]"
                            style={{ backgroundColor: previewPal.bus }}
                          />
                          <span
                            className="w-2.5 h-2.5 rounded-full border border-[var(--border-strong)]"
                            style={{ backgroundColor: previewPal.severe_delay }}
                          />
                        </span>
                        <span className="text-[11px] font-semibold text-[var(--accent-text)]">
                          {isHr ? activeCvd.labelHr : activeCvd.labelEn}
                        </span>
                      </div>
                    </div>

                    <input
                      id="cvd-mode-slider"
                      type="range"
                      min={0}
                      max={CVD_MODES.length - 1}
                      step={1}
                      value={cvdIdx}
                      aria-valuetext={isHr ? activeCvd.labelHr : activeCvd.labelEn}
                      onChange={(e) => {
                        const next = CVD_MODES[Number(e.target.value)] ?? 'off';
                        setCvdMode(next);
                      }}
                      className="cvd-slider"
                    />

                    <div className="grid grid-cols-5 gap-1">
                      {CVD_OPTIONS.map((opt, idx) => {
                        const selected = idx === cvdIdx;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setCvdMode(opt.id)}
                            className={`text-[10px] py-0.5 rounded cursor-pointer transition-colors ${
                              idx === 0
                                ? 'text-left'
                                : idx === CVD_OPTIONS.length - 1
                                  ? 'text-right'
                                  : 'text-center'
                            } ${
                              selected
                                ? 'font-bold text-[var(--fg)]'
                                : 'text-[var(--fg-subtle)] hover:text-[var(--fg-muted)]'
                            }`}
                          >
                            {isHr ? opt.shortHr : opt.shortEn}
                          </button>
                        );
                      })}
                    </div>

                    <p className="text-[11px] text-[var(--fg-subtle)] leading-snug m-0">
                      {isHr ? activeCvd.descHr : activeCvd.descEn}
                    </p>
                  </div>
                );
              })()}

              {renderToggleRow({
                id: 'high-contrast',
                icon: Contrast,
                title: isHr ? 'Visoki kontrast' : 'High contrast',
                desc: isHr
                  ? 'Jači rubovi i maksimalan kontrast za slabovidnost i čitanje na suncu.'
                  : 'Stronger borders and AAA contrast for low vision and bright sunlight.',
                checked: highContrast,
                onToggle: () => setHighContrast(!highContrast),
              })}

              {renderToggleRow({
                id: 'large-text',
                icon: Type,
                title: isHr ? 'Veći tekst' : 'Larger text',
                desc: isHr
                  ? 'Povećava osnovnu veličinu slova radi lakšeg čitanja u vožnji.'
                  : 'Increases base font scale for easier reading on the move.',
                checked: largeText,
                onToggle: () => setLargeText(!largeText),
              })}
            </div>
          </section>

          {/* 5. Visual Effects */}
          <section className="flex flex-col gap-2">
            <span className="text-xs font-semibold text-[var(--fg-muted)]">
              {isHr ? 'Efekti i animacije' : 'Visual effects & motion'}
            </span>
            <div className="flex flex-col gap-2">
              {renderToggleRow({
                id: 'glass',
                icon: Sparkles,
                title: isHr ? 'Stakleni efekt (blur)' : 'Frosted glass blur',
                desc: isHr
                  ? 'Prozirno zamućenje traka, navigacije i prozora.'
                  : 'Translucent blur on top bar, bottom nav, and overlays.',
                checked: glassEnabled,
                onToggle: () => setGlassEnabled(!glassEnabled),
              })}

              {renderToggleRow({
                id: 'motion',
                icon: Wind,
                title: isHr ? 'Smanji animacije' : 'Reduce motion',
                desc: isHr
                  ? 'Isključuje prijelaze, pulsiranje i klizeće efekte.'
                  : 'Disables page transitions, live pulses, and sliding effects.',
                checked: reducedMotion,
                onToggle: () => setReducedMotion(!reducedMotion),
              })}
            </div>
          </section>

          {/* Footer info */}
          <div className="pt-2 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--fg-subtle)]">
            <span>
              {isHr
                ? 'Spremljeno lokalno u pregledniku.'
                : 'Saved locally in your browser.'}
            </span>
            <div className="flex items-center gap-3">
              <Link
                to="/o-aplikaciji"
                onClick={onClose}
                className="text-[var(--accent-text)] hover:underline font-medium"
              >
                {isHr ? 'O aplikaciji' : 'About'}
              </Link>
              <Link
                to="/privatnost"
                onClick={onClose}
                className="text-[var(--accent-text)] hover:underline font-medium"
              >
                {isHr ? 'Privatnost' : 'Privacy'}
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
