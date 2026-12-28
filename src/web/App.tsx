import { Suspense } from 'react';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Footer } from './components/Footer';
import { MobileBottomNav } from './components/MobileBottomNav';
import { PageSkeleton } from './components/PageSkeleton';
import { TopBar } from './components/TopBar';
import { AppProvider } from './context/AppContext';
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

function AnimatedRoutes() {
  const { pathname } = useLocation();
  return (
    <div key={pathname} className="page-enter">
      <Suspense fallback={<PageSkeleton />}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/relacija" element={<RoutePage />} />
          <Route path="/planer" element={<CustomRoutePage />} />
          <Route path="/putovanje" element={<JourneyPage />} />
          <Route path="/vlak/:trainId" element={<TrainPage />} />
          <Route path="/kolodvor/:stopId" element={<StationPage />} />
          <Route path="/karta" element={<MapPage />} />
          <Route path="/stanje" element={<StatusPage />} />
          <Route path="/o-aplikaciji" element={<AboutPage />} />
          <Route path="/pravna-napomena" element={<LegalPage />} />
          <Route path="/privatnost" element={<PrivacyPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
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
