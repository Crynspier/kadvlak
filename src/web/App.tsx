import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Footer } from './components/Footer';
import { TopBar } from './components/TopBar';
import { AppProvider } from './context/AppContext';
import { AboutPage } from './pages/AboutPage';
import { HomePage } from './pages/HomePage';
import { LegalPage } from './pages/LegalPage';
import { MapPage } from './pages/MapPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { RoutePage } from './pages/RoutePage';
import { StationPage } from './pages/StationPage';
import { StatusPage } from './pages/StatusPage';
import { TrainPage } from './pages/TrainPage';

export function App() {
  return (
    <AppProvider>
      <BrowserRouter>
        <div className="min-h-svh flex flex-col bg-[var(--bg)] text-[var(--fg)]">
          <TopBar />
          <div className="flex-1">
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/relacija" element={<RoutePage />} />
              <Route path="/vlak/:trainId" element={<TrainPage />} />
              <Route path="/kolodvor/:stopId" element={<StationPage />} />
              <Route path="/karta" element={<MapPage />} />
              <Route path="/stanje" element={<StatusPage />} />
              <Route path="/o-aplikaciji" element={<AboutPage />} />
              <Route path="/pravna-napomena" element={<LegalPage />} />
              <Route path="/privatnost" element={<PrivacyPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </div>
          <Footer />
        </div>
      </BrowserRouter>
    </AppProvider>
  );
}
