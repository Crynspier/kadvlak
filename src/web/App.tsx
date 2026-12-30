import { Suspense, useEffect, useRef, type ReactNode } from 'react';
import { BrowserRouter, Link, Route, Routes, useLocation, useNavigationType } from 'react-router-dom';
import { Navigation, X } from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Footer } from './components/Footer';
import { MobileBottomNav } from './components/MobileBottomNav';
import { PageSkeleton } from './components/PageSkeleton';
import { TopBar } from './components/TopBar';
import { AppProvider, useApp } from './context/AppContext';
import { HomePage } from './pages/HomePage';
import { lazyWithRetry } from './utils/lazyWithRetry';

const RoutePage = lazyWithRetry(() =>
  import('./pages/RoutePage').then((m) => ({ default: m.RoutePage })),
);
const CustomRoutePage = lazyWithRetry(() =>
  import('./pages/CustomRoutePage').then((m) => ({ default: m.CustomRoutePage })),
);
const JourneyPage = lazyWithRetry(() =>
  import('./pages/JourneyPage').then((m) => ({ default: m.JourneyPage })),
);
const TrainPage = lazyWithRetry(() =>
  import('./pages/TrainPage').then((m) => ({ default: m.TrainPage })),
);
const StationPage = lazyWithRetry(() =>
  import('./pages/StationPage').then((m) => ({ default: m.StationPage })),
);
const MapPage = lazyWithRetry(() =>
  import('./pages/MapPage').then((m) => ({ default: m.MapPage })),
);
const StatusPage = lazyWithRetry(() =>
  import('./pages/StatusPage').then((m) => ({ default: m.StatusPage })),
);
const AboutPage = lazyWithRetry(() =>
  import('./pages/AboutPage').then((m) => ({ default: m.AboutPage })),
);
const LegalPage = lazyWithRetry(() =>
  import('./pages/LegalPage').then((m) => ({ default: m.LegalPage })),
);
const PrivacyPage = lazyWithRetry(() =>
  import('./pages/PrivacyPage').then((m) => ({ default: m.PrivacyPage })),
);
const NotFoundPage = lazyWithRetry(() =>
  import('./pages/NotFoundPage').then((m) => ({ default: m.NotFoundPage })),
);

const scrollPositionsByKey = new Map<string, number>();

function PageTransition({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <div key={pathname} className="page-enter">
      {children}
    </div>
  );
}

function AnimatedRoutes() {
  const location = useLocation();
  const navigationType = useNavigationType();
  const activeKeyRef = useRef(location.key);

  // Let React manage scroll restoration cleanly instead of browser POP fighting lazy mounts
  useEffect(() => {
    if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
      const prev = window.history.scrollRestoration;
      window.history.scrollRestoration = 'manual';
      return () => {
        window.history.scrollRestoration = prev;
      };
    }
  }, []);

  // Continuously record the current route's scroll position keyed by history entry key
  useEffect(() => {
    activeKeyRef.current = location.key;
    const saveScroll = () => {
      scrollPositionsByKey.set(activeKeyRef.current, window.scrollY);
    };
    window.addEventListener('scroll', saveScroll, { passive: true });
    return () => {
      saveScroll();
      window.removeEventListener('scroll', saveScroll);
    };
  }, [location.key]);

  useEffect(() => {
    if (navigationType === 'POP') {
      const savedY = scrollPositionsByKey.get(location.key);
      if (savedY !== undefined) {
        let raf2 = 0;
        const raf1 = window.requestAnimationFrame(() => {
          window.scrollTo({ top: savedY, left: 0, behavior: 'auto' });
          raf2 = window.requestAnimationFrame(() => {
            window.scrollTo({ top: savedY, left: 0, behavior: 'auto' });
          });
        });
        return () => {
          window.cancelAnimationFrame(raf1);
          if (raf2) window.cancelAnimationFrame(raf2);
        };
      }
      return;
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [location.key, location.pathname, navigationType]);

  return (
    <Suspense fallback={<PageSkeleton />}>
      <Routes>
        <Route path="/" element={<PageTransition><HomePage /></PageTransition>} />
        <Route path="/relacija" element={<PageTransition><RoutePage /></PageTransition>} />
        <Route path="/planer" element={<PageTransition><CustomRoutePage /></PageTransition>} />
        <Route path="/putovanje" element={<PageTransition><JourneyPage /></PageTransition>} />
        <Route path="/vlak/:trainId" element={<PageTransition><TrainPage /></PageTransition>} />
        <Route path="/kolodvor/:stopId" element={<PageTransition><StationPage /></PageTransition>} />
        <Route path="/karta" element={<PageTransition><MapPage /></PageTransition>} />
        <Route path="/stanje" element={<PageTransition><StatusPage /></PageTransition>} />
        <Route path="/o-aplikaciji" element={<PageTransition><AboutPage /></PageTransition>} />
        <Route path="/pravna-napomena" element={<PageTransition><LegalPage /></PageTransition>} />
        <Route path="/privatnost" element={<PageTransition><PrivacyPage /></PageTransition>} />
        <Route path="*" element={<PageTransition><NotFoundPage /></PageTransition>} />
      </Routes>
    </Suspense>
  );
}

function PersistentOnboardBar() {
  const { lang, onboard, stopOnboard } = useApp();
  const { pathname } = useLocation();
  if (!onboard.trainNumber) return null;
  // Already shown inline in full detail on this train's page
  if (pathname === `/vlak/${encodeURIComponent(onboard.trainNumber)}`) return null;

  return (
    <div className="border-b border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-xs">
      <div className="container-shell py-1.5 flex items-center justify-between gap-2">
        <Link
          to={`/vlak/${encodeURIComponent(onboard.trainNumber)}`}
          className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[var(--fg)] hover:underline min-w-0"
        >
          <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--status-ok)] shrink-0">
            <Navigation size={12} strokeWidth={2.2} aria-hidden="true" />
            <span>
              {lang === 'hr'
                ? `U vlaku ${onboard.trainNumber}`
                : `Onboard ${onboard.trainNumber}`}
            </span>
          </span>
          <span className="text-[var(--fg-muted)] mono truncate">
            {onboard.shareState === 'sharing'
              ? lang === 'hr'
                ? `Dijeli GPS · ${onboard.contributors} ${onboard.contributors === 1 ? 'putnik' : 'putnika'}`
                : `Sharing GPS · ${onboard.contributors} ${onboard.contributors === 1 ? 'rider' : 'riders'}`
              : lang === 'hr'
                ? 'GPS aktivan'
                : 'GPS active'}
            {onboard.speedKmh !== null ? ` · ${onboard.speedKmh} km/h` : ''}
          </span>
        </Link>
        <button
          type="button"
          onClick={stopOnboard}
          aria-label={lang === 'hr' ? 'Zaustavi praćenje u vlaku' : 'Stop onboard tracking'}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer shrink-0"
        >
          <X size={12} strokeWidth={2} aria-hidden="true" />
          <span>{lang === 'hr' ? 'Završi' : 'Stop'}</span>
        </button>
      </div>
    </div>
  );
}

export function App() {
  return (
    <ErrorBoundary>
      <AppProvider>
        <BrowserRouter>
          <div className="min-h-svh flex flex-col bg-[var(--bg)] text-[var(--fg)] pb-14 sm:pb-0">
            <TopBar />
            <PersistentOnboardBar />
            <div className="flex-1">
              <AnimatedRoutes />
            </div>
            <Footer />
            <MobileBottomNav />
          </div>
        </BrowserRouter>
      </AppProvider>
    </ErrorBoundary>
  );
}
