import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import {
  forceFreshChunkReload,
  isChunkLoadError,
  tryChunkRecoveryReload,
} from '../utils/lazyWithRetry';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  errorDetail: string | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, errorDetail: null };

  static getDerivedStateFromError(error: unknown): State {
    const detail =
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : error
          ? String(error)
          : null;
    return { hasError: true, errorDetail: detail };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Kadvlak UI error:', error, info.componentStack);
    if (isChunkLoadError(error)) {
      tryChunkRecoveryReload();
    }
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const isHr =
      typeof document === 'undefined' ||
      document.documentElement.lang !== 'en';

    return (
      <main className="container-shell py-12 max-w-xl flex flex-col gap-4">
        <div className="inline-flex items-center gap-2 text-[var(--status-danger)] font-semibold text-sm">
          <AlertTriangle size={18} strokeWidth={2} aria-hidden="true" />
          <span>
            {isHr ? 'Došlo je do neočekivane greške pri prikazu.' : 'Something went wrong while rendering this view.'}
          </span>
        </div>
        <p className="text-sm text-[var(--fg-muted)] leading-relaxed m-0">
          {isHr
            ? 'Tvoji lokalni podaci i vozni red nisu izgubljeni. Osvježi stranicu ili se vrati na početnu pretragu.'
            : 'Your local saved items and timetable remain intact. Reload the page or return to search.'}
        </p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => forceFreshChunkReload()}
            className="btn-primary !min-h-[40px] text-xs"
          >
            <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
            <span>{isHr ? 'Osvježi stranicu' : 'Reload page'}</span>
          </button>
          <a href="/" className="btn-ghost !min-h-[40px] text-xs">
            {isHr ? 'Početna pretraga' : 'Back to search'}
          </a>
        </div>
        {this.state.errorDetail && (
          <details className="pt-2 text-xs text-[var(--fg-subtle)]">
            <summary className="cursor-pointer select-none hover:text-[var(--fg-muted)]">
              {isHr ? 'Tehnički detalji' : 'Technical details'}
            </summary>
            <pre className="mt-1.5 p-2.5 rounded bg-[var(--surface)] border border-[var(--border)] mono text-[11px] whitespace-pre-wrap break-all m-0">
              {this.state.errorDetail}
            </pre>
          </details>
        )}
      </main>
    );
  }
}
