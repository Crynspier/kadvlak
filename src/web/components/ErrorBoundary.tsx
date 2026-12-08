import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Kadvlak UI error:', error, info.componentStack);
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
            onClick={() => window.location.reload()}
            className="btn-primary !min-h-[40px] text-xs"
          >
            <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
            <span>{isHr ? 'Osvježi stranicu' : 'Reload page'}</span>
          </button>
          <a href="/" className="btn-ghost !min-h-[40px] text-xs">
            {isHr ? 'Početna pretraga' : 'Back to search'}
          </a>
        </div>
      </main>
    );
  }
}
