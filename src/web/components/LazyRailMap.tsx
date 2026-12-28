import { Component, Suspense, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { Map as MapIcon, RefreshCw } from 'lucide-react';
import {
  forceFreshChunkReload,
  isChunkLoadError,
  lazyWithRetry,
  tryChunkRecoveryReload,
} from '../utils/lazyWithRetry';
import type { MapRouteStop, MapTransferStop, RailMapProps } from './RailMap';

export type { MapRouteStop, MapTransferStop, RailMapProps };

const RailMapInner = lazyWithRetry(() => import('./RailMap'));

interface MapBoundaryProps {
  heightClass: string;
  lang?: 'hr' | 'en';
  children: ReactNode;
}

interface MapBoundaryState {
  hasError: boolean;
  detail: string | null;
}

class MapErrorBoundary extends Component<MapBoundaryProps, MapBoundaryState> {
  state: MapBoundaryState = { hasError: false, detail: null };

  static getDerivedStateFromError(error: unknown): MapBoundaryState {
    const detail =
      error instanceof Error ? `${error.name}: ${error.message}` : error ? String(error) : null;
    return { hasError: true, detail };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Kadvlak RailMap error:', error, info.componentStack);
    if (isChunkLoadError(error)) {
      tryChunkRecoveryReload();
    }
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    const isHr = this.props.lang !== 'en';
    return (
      <div
        className={`w-full ${this.props.heightClass} rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-subtle)] flex flex-col items-center justify-center gap-2.5 p-4 text-center`}
      >
        <MapIcon size={22} strokeWidth={1.6} className="text-[var(--fg-muted)]" aria-hidden="true" />
        <span className="text-xs font-semibold text-[var(--fg)]">
          {isHr ? 'Karta se nije mogla učitati.' : 'Map could not be loaded.'}
        </span>
        <button
          type="button"
          onClick={() => forceFreshChunkReload()}
          className="btn-ghost !min-h-[34px] !px-3 text-xs"
        >
          <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
          <span>{isHr ? 'Osvježi kartu' : 'Reload map'}</span>
        </button>
        {this.state.detail && (
          <details className="text-[11px] text-[var(--fg-subtle)] max-w-full">
            <summary className="cursor-pointer select-none">
              {isHr ? 'Detalji' : 'Details'}
            </summary>
            <pre className="mt-1 p-2 rounded bg-[var(--bg)] border border-[var(--border)] mono text-[10px] whitespace-pre-wrap break-all m-0 text-left">
              {this.state.detail}
            </pre>
          </details>
        )}
      </div>
    );
  }
}

export interface LazyRailMapProps extends RailMapProps {
  /**
   * When true, defers downloading and initializing MapLibre WebGL (~285 KiB gzip)
   * until the map container is scrolled well into the viewport or explicitly activated.
   * Keeps initial mobile Total Blocking Time near zero on search-first pages.
   */
  deferUntilVisible?: boolean;
  /**
   * When true, defers initializing MapLibre WebGL until the user's first interaction
   * (pointer move/down, wheel, touch, or key press) or explicit click — keeping desktop
   * first paint and search input instant while still auto-loading seamlessly without requiring a click.
   */
  deferUntilInteraction?: boolean;
}

export function RailMap({
  deferUntilVisible = false,
  deferUntilInteraction = false,
  ...props
}: LazyRailMapProps) {
  const heightClass = props.heightClass ?? 'h-[320px]';
  const shouldDefer = deferUntilVisible || deferUntilInteraction;
  const [activated, setActivated] = useState(!shouldDefer);
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!shouldDefer || activated) return;

    const activate = () => setActivated(true);
    let observer: IntersectionObserver | null = null;

    if (deferUntilVisible) {
      const el = hostRef.current;
      if (!el || typeof IntersectionObserver === 'undefined') {
        activate();
        return;
      }
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting && entry.intersectionRatio >= 0.5)) {
            activate();
            observer?.disconnect();
          }
        },
        { threshold: [0.5] },
      );
      observer.observe(el);
    }

    if (deferUntilInteraction && typeof window !== 'undefined') {
      const events: (keyof WindowEventMap)[] = [
        'pointermove',
        'pointerdown',
        'wheel',
        'scroll',
        'keydown',
        'touchstart',
      ];
      for (const ev of events) {
        window.addEventListener(ev, activate, { once: true, passive: true });
      }
      return () => {
        observer?.disconnect();
        for (const ev of events) {
          window.removeEventListener(ev, activate);
        }
      };
    }

    return () => {
      observer?.disconnect();
    };
  }, [shouldDefer, deferUntilVisible, deferUntilInteraction, activated]);

  if (!activated) {
    const trainCount = props.trains.length;
    return (
      <div
        ref={hostRef}
        className={`w-full ${heightClass} rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-subtle)] flex flex-col items-center justify-center gap-3 p-4 text-center`}
      >
        <MapIcon size={24} strokeWidth={1.6} className="text-[var(--accent-text)]" aria-hidden="true" />
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-semibold text-[var(--fg)]">
            {props.lang === 'en' ? 'Interactive rail map' : 'Interaktivna karta pruga'}
          </span>
          <span className="text-xs text-[var(--fg-muted)]">
            {trainCount > 0
              ? props.lang === 'en'
                ? `${trainCount} active trains right now`
                : `${trainCount} aktivnih vlakova upravo sada`
              : props.lang === 'en'
                ? 'Tap or scroll down to load live map'
                : 'Dodirni ili pomakni dolje za učitavanje karte'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setActivated(true)}
          className="btn-ghost !min-h-[38px] !px-3.5 text-xs"
        >
          <MapIcon size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{props.lang === 'en' ? 'Load live map' : 'Učitaj kartu uživo'}</span>
        </button>
      </div>
    );
  }

  return (
    <MapErrorBoundary heightClass={heightClass} lang={props.lang}>
      <Suspense
        fallback={
          <div
            className={`w-full ${heightClass} rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-subtle)] flex items-center justify-center text-xs text-[var(--fg-subtle)]`}
          >
            {props.lang === 'en' ? 'Loading map…' : 'Učitavanje karte…'}
          </div>
        }
      >
        <RailMapInner {...props} />
      </Suspense>
    </MapErrorBoundary>
  );
}
