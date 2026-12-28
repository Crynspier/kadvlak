import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  Code2,
  ExternalLink,
  Scale,
  ShieldAlert,
  ShieldCheck,
  TrainFront,
} from 'lucide-react';
import { formatShortHumanDate } from '../../lib/i18n';
import { useApp } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useSmartBack } from '../hooks/useSmartBack';

export function AboutPage() {
  const { lang, schedule } = useApp();
  const isHr = lang === 'hr';
  const { canGoBack, goBack } = useSmartBack('/');
  useDocumentTitle(isHr ? 'O aplikaciji' : 'About');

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
          <span className="px-2.5 py-1 rounded-[var(--radius-sm)] bg-[var(--surface)] border border-[var(--border-strong)] font-semibold text-[var(--fg)]">
            {isHr ? 'O aplikaciji' : 'About'}
          </span>
          <Link
            to="/pravna-napomena"
            replace
            className="px-2.5 py-1 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface)]"
          >
            {isHr ? 'Pravna napomena' : 'Legal notice'}
          </Link>
          <Link
            to="/privatnost"
            replace
            className="px-2.5 py-1 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface)]"
          >
            {isHr ? 'Privatnost' : 'Privacy'}
          </Link>
        </nav>
      </div>

      <header className="pb-4 border-b border-[var(--border)] flex flex-col gap-1.5">
        <h1 className="text-2xl font-bold text-[var(--fg)]">
          {isHr ? 'O aplikaciji Kadvlak' : 'About Kadvlak'}
        </h1>
        <p className="text-sm text-[var(--fg-muted)] leading-relaxed m-0">
          {isHr
            ? 'Kadvlak je nezavisna, neprofitna web i PWA aplikacija otvorenog koda za brzu provjeru kad vlak dolazi, HŽPP voznog reda, pametnih presjedanja, karte vlakova i obavijesti u Republici Hrvatskoj.'
            : 'Kadvlak is an independent, non-profit, open-source web & PWA application for fast timetable lookup, multi-hop transfers, live rail maps, and disruption notices in Croatia.'}
        </p>
      </header>

      {/* Compact Non-Affiliation Summary pointing to full Legal Notice */}
      <section className="p-3.5 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--status-warn-soft)] flex items-start gap-3">
        <ShieldAlert
          size={17}
          strokeWidth={2}
          className="text-[var(--status-warn)] shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <div className="flex flex-col gap-1.5 text-xs sm:text-sm text-[var(--fg)] leading-relaxed">
          <p className="m-0">
            {isHr ? (
              <>
                <strong>Kadvlak nije službena aplikacija HŽ Putničkog prijevoza d.o.o.</strong>{' '}
                Svi podaci prikazuju se isključivo informativno; za prodaju karata, prometovanje i
                službene obavijesti nadležan je isključivo HŽPP.
              </>
            ) : (
              <>
                <strong>Kadvlak is not affiliated with HŽ Putnički prijevoz d.o.o.</strong> All data
                is informational only; HŽPP is solely responsible for tickets, operations, and
                official notices.
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <Link
              to="/pravna-napomena"
              replace
              className="font-semibold text-[var(--status-warn)] hover:underline"
            >
              {isHr ? 'Pročitaj cijelu pravnu napomenu →' : 'Read full legal notice →'}
            </Link>
            <Link
              to="/privatnost"
              replace
              className="text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
            >
              {isHr ? 'Politika privatnosti' : 'Privacy policy'}
            </Link>
          </div>
        </div>
      </section>

      {/* How Data & Estimates Work */}
      <section className="flex flex-col gap-3 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <TrainFront size={16} strokeWidth={1.75} className="text-[var(--accent-text)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? 'Kako funkcioniraju podaci, karta i procjene' : 'How data, maps & estimates work'}
          </h2>
        </div>

        <ul className="m-0 pl-5 flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          {isHr ? (
            <>
              <li>
                <strong className="text-[var(--fg)]">Vozni red i offline pretraga (GTFS):</strong>{' '}
                automatski se gradi svake noći iz službenog javnog HŽPP GTFS paketa (
                {schedule?.version ? `zadnja verzija: ${formatShortHumanDate(schedule.version, 'hr')}` : 'dnevno osvježavanje'}
                ). Rutiranje s 0–3 presjedanja (RAPTOR) i ploče svih{' '}
                {schedule?.stops.length ?? 460} kolodvora rade izravno na
                uređaju, uključujući i bez internetskog signala.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Statusi uživo i pozicija na karti:</strong>{' '}
                kašnjenja i zadnji potvrđeni kolodvor dolaze izravno iz javnog HŽPP sustava
                (osvježavano svakih 45 s). Između potvrđenih kolodvora točka se glatko interpolira
                po stvarnim OpenStreetMap tračnicama, a zadnja potvrđena stanica i procijenjena
                pozicija jasno su vizualno razdvojene. Kad bude dostupan javni GPS feed, sustav je
                spreman odmah prikazati <em>GPS uživo</em> poravnat na prugu.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Sastav garnitura uživo i povijest:</strong>{' '}
                sekundarni javni GTFS-RT izvor obogaćuje prikaz stvarnom oznakom garniture
                (npr. Končar 6112, Macosa 7121, lokomotiva + vagoni) bez prepisivanja primarnih
                HŽPP kašnjenja.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Višetjedno učenje dionica:</strong>{' '}
                iz stvarnih prijelaza između kolodvora sustav uči tipično odstupanje i stvarnu
                prosječnu brzinu po dionici (odvojeno za radne dane i vikende). Službeni vozni red
                nikad se ne prepisuje; naučeni prosjek prikazuje se tek nakon dovoljno dana kao
                sekundarna napomena (<em>obično ~HH:MM</em> i <em>~km/h</em>).
              </li>
              <li>
                <strong className="text-[var(--fg)]">Stanje u prometu i zamjenski autobusi:</strong>{' '}
                službene HŽPP radove i dnevne obavijesti sustav automatski raščlanjuje na izostale
                i zamjenske vlakove, presjedanja te cestovne rute zamjenskih autobusa (OSRM /
                OpenStreetMap) uz izdvojena mjesta ukrcaja.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Pristupačnost i lokalne postavke:</strong>{' '}
                u izborniku Postavki dostupne su teme boja, prilagođena paleta za daltonizam
                (Okabe-Ito), visoki kontrast, veći tekst te isključivanje animacija, blur efekta i
                vibracije — sve spremljeno isključivo lokalno bez korisničkog računa.
              </li>
            </>
          ) : (
            <>
              <li>
                <strong className="text-[var(--fg)]">Timetable &amp; offline routing (GTFS):</strong>{' '}
                rebuilt nightly from HŽPP&apos;s official public GTFS feed (
                {schedule?.version ? `latest build: ${formatShortHumanDate(schedule.version, 'en')}` : 'daily sync'}
                ). 0–3 transfer RAPTOR routing and all {schedule?.stops.length ?? 460} station boards
                run locally on your device,
                even offline.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Live statuses &amp; map positions:</strong>{' '}
                delays and last confirmed stations are pulled directly from HŽPP&apos;s public feed
                (45s edge cache). Between confirmed stations, markers glide along OSM rail tracks
                with clear separation between confirmed and estimated stops.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Rolling-stock consists:</strong> a secondary
                public GTFS-RT feed enriches active trains with real consist info (e.g. Končar 6112,
                Macosa 7121, locomotive + coaches) without overriding primary HŽPP delays.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Multi-day segment learning:</strong> tracks
                real station-to-station travel drift and learned segment speeds separately for
                weekdays and weekends. Official timetable times are never overwritten; learned
                averages appear strictly as secondary hints once enough samples accumulate.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Disruptions &amp; replacement buses:</strong>{' '}
                official HŽPP works and daily notices are automatically parsed into cancelled and
                replacement trains, bus transfers, OSRM road routes, and extracted pickup points.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Accessibility &amp; local preferences:</strong>{' '}
                Settings includes theme palettes, an Okabe-Ito colorblind-safe mode, high contrast,
                larger text, and toggles for animations, glass blur, and haptics — all stored
                locally with no account required.
              </li>
            </>
          )}
        </ul>
      </section>

      {/* Author, Open API & Source */}
      <section className="flex flex-col gap-2.5 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <Code2 size={16} strokeWidth={1.75} className="text-[var(--accent-text)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? 'Autor, izvorni kod i otvoreni API' : 'Author, source code & open API'}
          </h2>
        </div>
        <p className="text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed m-0">
          {isHr ? (
            <>
              Aplikaciju je izradio{' '}
              <a
                href="https://github.com/Crynspier"
                target="_blank"
                rel="noreferrer"
                className="font-semibold text-[var(--fg)] hover:underline"
              >
                Leon Zjakić (Crynspier)
              </a>{' '}
              kao nezavisni projekt otvorenog koda pod MIT licencom. Read-only JSON podaci dostupni
              su bez registracije za otvorene i zajedničke projekte.
            </>
          ) : (
            <>
              Built by{' '}
              <a
                href="https://github.com/Crynspier"
                target="_blank"
                rel="noreferrer"
                className="font-semibold text-[var(--fg)] hover:underline"
              >
                Leon Zjakić (Crynspier)
              </a>{' '}
              as an independent open-source project under the MIT License. Read-only JSON endpoints
              are open for community reuse without registration.
            </>
          )}
        </p>
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <a
            href="https://github.com/Crynspier/kadvlak"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-semibold text-[var(--accent-text)] hover:underline"
          >
            <span>github.com/Crynspier/kadvlak</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
          <a
            href="/api"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline mono"
          >
            <span>/api</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
          <a
            href="/llms.txt"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline mono"
          >
            <span>/llms.txt</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
          <a
            href="https://github.com/Crynspier/kadvlak/issues"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            <span>{isHr ? 'Prijavi grešku' : 'Report an issue'}</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
        </div>
      </section>

      {/* Quick cards to Legal & Privacy sub-routes */}
      <section className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Link
          to="/pravna-napomena"
          replace
          className="p-3.5 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-strong)] flex items-start gap-2.5 transition-colors"
        >
          <Scale size={16} strokeWidth={1.75} className="text-[var(--accent-text)] shrink-0 mt-0.5" aria-hidden="true" />
          <div className="flex flex-col gap-0.5">
            <span className="text-xs sm:text-sm font-bold text-[var(--fg)]">
              {isHr ? 'Pravna napomena' : 'Legal notice'}
            </span>
            <span className="text-xs text-[var(--fg-muted)]">
              {isHr
                ? 'Odricanje odgovornosti, zaštitni znakovi, prava putnika i atribucije.'
                : 'Liability disclaimer, trademarks, passenger rights & attributions.'}
            </span>
          </div>
        </Link>

        <Link
          to="/privatnost"
          replace
          className="p-3.5 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-strong)] flex items-start gap-2.5 transition-colors"
        >
          <ShieldCheck size={16} strokeWidth={1.75} className="text-[var(--status-ok)] shrink-0 mt-0.5" aria-hidden="true" />
          <div className="flex flex-col gap-0.5">
            <span className="text-xs sm:text-sm font-bold text-[var(--fg)]">
              {isHr ? 'Politika privatnosti' : 'Privacy policy'}
            </span>
            <span className="text-xs text-[var(--fg-muted)]">
              {isHr
                ? 'Bez kolačića i analitike, lokalna pohrana, GPS, skener karata i brisanje podataka.'
                : 'No cookies/analytics, local storage details, GPS, ticket reader & data erasure.'}
            </span>
          </div>
        </Link>
      </section>
    </main>
  );
}
