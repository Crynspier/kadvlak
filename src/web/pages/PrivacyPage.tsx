import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  Check,
  Database,
  HardDrive,
  Lock,
  MapPin,
  ScanLine,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useSmartBack } from '../hooks/useSmartBack';

export function PrivacyPage() {
  const { lang } = useApp();
  const isHr = lang === 'hr';
  const { canGoBack, goBack } = useSmartBack('/');
  useDocumentTitle(isHr ? 'Politika privatnosti' : 'Privacy Policy');
  const [cleared, setCleared] = useState(false);

  const handleClearLocalData = () => {
    try {
      const keys = [
        'kadvlak-recent-v1',
        'kadvlak-favorites-v1',
        'kadvlak-triplog-v1',
        'kadvlak-theme',
        'kadvlak-theme-mode',
        'kadvlak-palette',
        'kadvlak-glass',
        'kadvlak-motion',
        'kadvlak-cvd',
        'kadvlak-contrast',
        'kadvlak-text-size',
        'kadvlak-lang',
      ];
      for (const k of keys) localStorage.removeItem(k);
      setCleared(true);
      window.setTimeout(() => {
        window.location.reload();
      }, 900);
    } catch {
      setCleared(true);
    }
  };

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-6 max-w-3xl">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={goBack}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
        >
          <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>
            {canGoBack
              ? isHr
                ? 'Natrag'
                : 'Back'
              : isHr
                ? 'Natrag na pretragu'
                : 'Back to search'}
          </span>
        </button>

        <nav aria-label={isHr ? 'Informacije i pravni dokumenti' : 'Info & legal pages'} className="flex items-center gap-1 text-xs">
          <Link
            to="/o-aplikaciji"
            replace
            className="px-2.5 py-1 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface)]"
          >
            {isHr ? 'O aplikaciji' : 'About'}
          </Link>
          <Link
            to="/pravna-napomena"
            replace
            className="px-2.5 py-1 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface)]"
          >
            {isHr ? 'Pravna napomena' : 'Legal notice'}
          </Link>
          <span className="px-2.5 py-1 rounded-[var(--radius-sm)] bg-[var(--surface)] border border-[var(--border-strong)] font-semibold text-[var(--fg)]">
            {isHr ? 'Privatnost' : 'Privacy'}
          </span>
        </nav>
      </div>

      <header className="pb-4 border-b border-[var(--border)] flex flex-col gap-1.5">
        <h1 className="text-2xl font-bold text-[var(--fg)]">
          {isHr ? 'Politika privatnosti' : 'Privacy Policy'}
        </h1>
        <p className="text-sm text-[var(--fg-muted)] leading-relaxed m-0">
          {isHr
            ? 'Kadvlak je izrađen po načelu minimalnog prikupljanja podataka: bez korisničkih računa, bez kolačića za praćenje, bez oglasa i bez vanjske analitike.'
            : 'Kadvlak is built with privacy by design: no user accounts, no tracking cookies, no ads, and no third-party analytics.'}
        </p>
      </header>

      {/* Summary Banner */}
      <section className="p-4 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] flex items-start gap-3">
        <ShieldCheck
          size={18}
          strokeWidth={2}
          className="text-[var(--status-ok)] shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <div className="flex flex-col gap-1 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          <strong className="text-[var(--fg)]">
            {isHr
              ? 'Ukratko: ne pratimo te i ne prikupljamo tvoje osobne podatke.'
              : 'In short: we do not track you or collect personal profiles.'}
          </strong>
          <span>
            {isHr
              ? 'Sve postavke, spremljene relacije, GPS provjera najbližeg kolodvora i očitanje HŽPP karte odvijaju se isključivo lokalno u tvom pregledniku.'
              : 'Your preferences, saved routes, nearest-station GPS lookup, and HŽPP ticket parsing all run strictly locally in your browser.'}
          </span>
        </div>
      </section>

      {/* 1. Local browser storage */}
      <section className="flex flex-col gap-2.5 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <HardDrive size={16} strokeWidth={1.75} className="text-[var(--accent-text)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? '1. Lokalna pohrana na tvom uređaju (localStorage i PWA)' : '1. On-Device Browser Storage (localStorage & PWA)'}
          </h2>
        </div>
        <p className="text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed m-0">
          {isHr
            ? 'Aplikacija ne postavlja marketinške ni analitičke kolačiće. Sljedeći tehnički podaci spremaju se isključivo u lokalnu pohranu tvog preglednika i nikada se ne šalju na poslužitelj:'
            : 'The app sets no marketing or analytics cookies. Only the following functional preferences are stored locally in your browser and never leave your device:'}
        </p>
        <ul className="m-0 pl-5 flex flex-col gap-1.5 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          <li>
            <code className="mono text-[var(--fg)]">kadvlak-theme-mode</code>,{' '}
            <code className="mono text-[var(--fg)]">kadvlak-palette</code>:{' '}
            {isHr
              ? 'odabir tamnog/svijetlog/sustavskog prikaza i varijacije teme boja.'
              : 'dark/light/system mode and color theme palette preference.'}
          </li>
          <li>
            <code className="mono text-[var(--fg)]">kadvlak-cvd</code>,{' '}
            <code className="mono text-[var(--fg)]">kadvlak-contrast</code>,{' '}
            <code className="mono text-[var(--fg)]">kadvlak-text-size</code>,{' '}
            <code className="mono text-[var(--fg)]">kadvlak-motion</code>,{' '}
            <code className="mono text-[var(--fg)]">kadvlak-glass</code>:{' '}
            {isHr
              ? 'lokalne postavke pristupačnosti (daltonizam, visoki kontrast, veći tekst, smanjene animacije) i staklenog efekta.'
              : 'local accessibility preferences (colorblind palette, high contrast, larger text, reduced motion) and glass blur.'}
          </li>
          <li>
            <code className="mono text-[var(--fg)]">kadvlak-lang</code>:{' '}
            {isHr ? 'odabrani jezik sučelja (HR / EN).' : 'selected UI language (HR / EN).'}
          </li>
          <li>
            <code className="mono text-[var(--fg)]">kadvlak-favorites-v1</code>:{' '}
            {isHr ? 'tvoje spremljene relacije, vlakovi i kolodvori.' : 'your starred routes, trains, and stations.'}
          </li>
          <li>
            <code className="mono text-[var(--fg)]">kadvlak-recent-v1</code>:{' '}
            {isHr ? 'zadnjih 6 nedavnih pretraga radi bržeg pristupa.' : 'your last 6 recent searches for quick access.'}
          </li>
          <li>
            <code className="mono text-[var(--fg)]">kadvlak-triplog-v1</code>:{' '}
            {isHr ? 'tvoj osobni dnevnik spremljenih vožnji i kilometraže (ako koristiš način „U vlaku sam”).' : 'your personal saved rides and mileage log (if you use Onboard mode).'}
          </li>
          <li>
            <strong className="text-[var(--fg)]">PWA Cache (Service Worker):</strong>{' '}
            {isHr
              ? 'statični vozni red i geometrija pruga keširaju se lokalno kako bi aplikacija radila i bez internetske veze.'
              : 'static timetable and rail geometry are cached locally for offline support.'}
          </li>
        </ul>

        <div className="pt-1">
          <button
            type="button"
            onClick={handleClearLocalData}
            className="btn-ghost !min-h-[34px] !px-3 text-xs"
          >
            {cleared ? (
              <>
                <Check size={14} strokeWidth={2} className="text-[var(--status-ok)]" aria-hidden="true" />
                <span>{isHr ? 'Lokalni podaci obrisani' : 'Local data cleared'}</span>
              </>
            ) : (
              <>
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>
                  {isHr
                    ? 'Obriši spremljene lokalne podatke na ovom uređaju'
                    : 'Clear locally stored data on this device'}
                </span>
              </>
            )}
          </button>
        </div>
      </section>

      {/* 2. GPS & Ticket Scanner & Watch */}
      <section className="flex flex-col gap-3 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <Lock size={16} strokeWidth={1.75} className="text-[var(--status-ok)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? '2. Lokacija, kamera i očitanje karte' : '2. Location, Camera & Ticket Reading'}
          </h2>
        </div>
        <div className="flex flex-col gap-2.5 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          <div className="flex items-start gap-2">
            <MapPin size={15} strokeWidth={1.75} className="text-[var(--fg-subtle)] shrink-0 mt-0.5" aria-hidden="true" />
            <p className="m-0">
              <strong className="text-[var(--fg)]">{isHr ? 'GPS lokacija:' : 'GPS location:'}</strong>{' '}
              {isHr
                ? 'zatraži se samo kad izričito klikneš „Najbliži kolodvor”, gumb GPS na karti ili uključiš način „U vlaku sam”. Za pretragu kolodvora i prepoznavanje vlaka lokacija ostaje isključivo u pregledniku. Ako u načinu „U vlaku sam” ostaviš uključeno anonimno dijeljenje, na server se šalje samo jednokratni nasumični ključ sesije i koordinata projicirana na prugu (unutar 250 m od tračnica, bez identiteta korisnika), koja se automatski briše nakon 3 minute, čim se udaljiš od pruge ili klikom na „Završi”.'
                : 'requested only when you tap "Nearest station", the map GPS button, or enable "Onboard" mode. Nearest-station lookup and train detection stay strictly in your browser. If you leave anonymous sharing enabled in Onboard mode, only an ephemeral random session key and rail-snapped track coordinate (within 250 m of the train’s rail corridor, with zero user identity) are stored temporarily and automatically purged after 3 minutes, as soon as you move off-track, or when you tap Stop.'}
            </p>
          </div>
          <div className="flex items-start gap-2">
            <ScanLine size={15} strokeWidth={1.75} className="text-[var(--fg-subtle)] shrink-0 mt-0.5" aria-hidden="true" />
            <p className="m-0">
              <strong className="text-[var(--fg)]">{isHr ? 'Očitaj HŽPP kartu:' : 'HŽPP ticket reader:'}</strong>{' '}
              {isHr
                ? 'kamera, učitana PDF datoteka, slika ili zalijepljeni tekst obrađuju se 100 % lokalno na uređaju. Nikakav sadržaj tvoje karte, ime ni barkod ne napušta preglednik.'
                : 'camera frames, uploaded PDF/image files, or pasted text are parsed 100% client-side. No ticket contents, personal names, or barcodes ever leave your device.'}
            </p>
          </div>
          <p className="m-0">
            <strong className="text-[var(--fg)]">{isHr ? 'Lokalno praćenje vlaka („Prati”):' : 'Local train watch:'}</strong>{' '}
            {isHr
              ? 'koristi isključivo ugrađene obavijesti preglednika dok je kartica otvorena. Ne registrira nikakav push token niti sprema tvoje pretplate na serveru.'
              : 'uses only the browser Notification API while the tab is open. No push token or subscription is ever sent to a server.'}
          </p>
        </div>
      </section>

      {/* 3. Server Infrastructure & Rate Limiting */}
      <section className="flex flex-col gap-2.5 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <Database size={16} strokeWidth={1.75} className="text-[var(--fg-muted)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? '3. Infrastruktura i tehnička zaštita (Cloudflare)' : '3. Server Infrastructure & Rate Limiting'}
          </h2>
        </div>
        <div className="flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          {isHr ? (
            <>
              <p className="m-0">
                Web-stranica i API poslužuju se putem rubne mreže <strong className="text-[var(--fg)]">Cloudflare Pages / Workers</strong>.
                Prilikom standardnog mrežnog zahtjeva Cloudflare obrađuje tehničke mrežne podatke
                (poput IP adrese i HTTP zaglavlja) nužne za isporuku stranice i zaštitu od DDoS napada.
              </p>
              <p className="m-0">
                Kod ručnog klika na osvježavanje (<code className="mono">/api/refresh</code>) privremeno
                se koristi tehnički brojač ograničenja učestalosti (60-sekundni prozor) u bazi
                podataka radi sprječavanja preopterećenja vanjskih HŽPP izvora. Ti zapisi služe
                isključivo zaštiti servisa i ne koriste se za praćenje ni identifikaciju korisnika.
              </p>
              <p className="m-0">
                Karta učitava vektorske podloge s javnog servisa{' '}
                <strong className="text-[var(--fg)]">OpenFreeMap</strong> (bez API ključeva i bez
                kolačića za praćenje).
              </p>
            </>
          ) : (
            <>
              <p className="m-0">
                The site and API are served over <strong className="text-[var(--fg)]">Cloudflare Pages / Workers</strong>.
                As with any standard web request, Cloudflare processes transient network metadata
                (such as IP address and HTTP headers) required to deliver responses and mitigate DDoS attacks.
              </p>
              <p className="m-0">
                Manual refresh requests (<code className="mono">/api/refresh</code>) enforce a
                short 60-second rate-limit window to protect upstream HŽPP endpoints from abuse.
                No user profiling or behavioral tracking is performed.
              </p>
              <p className="m-0">
                Interactive maps load public vector tiles from{' '}
                <strong className="text-[var(--fg)]">OpenFreeMap</strong> (no API keys or tracking cookies).
              </p>
            </>
          )}
        </div>
      </section>

      {/* 4. GDPR Rights */}
      <section className="flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
        <h2 className="text-base font-bold text-[var(--fg)] m-0">
          {isHr ? '4. Tvoja prava (GDPR)' : '4. Your Rights (GDPR)'}
        </h2>
        <p className="m-0">
          {isHr
            ? 'Budući da Kadvlak ne pohranjuje korisničke profile ni osobne podatke na poslužitelju, sve podatke pohranjene u pregledniku možeš u bilo kojem trenutku samostalno obrisati gumbom iznad ili u postavkama preglednika. Za sva pitanja o privatnosti slobodno otvori upit na GitHub repozitoriju projekta.'
            : 'Because Kadvlak stores no user profiles or personal data on its servers, you can erase all browser-stored preferences at any time using the button above or your browser settings. For privacy questions, please open an issue on the project GitHub repository.'}
        </p>
      </section>
    </main>
  );
}
