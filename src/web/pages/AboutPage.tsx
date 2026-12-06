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

export function AboutPage() {
  const { lang, schedule } = useApp();
  const isHr = lang === 'hr';

  return (
    <main className="container-shell py-5 sm:py-6 flex flex-col gap-6 max-w-3xl">
      <div>
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
        >
          <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{isHr ? 'Natrag na pretragu' : 'Back to search'}</span>
        </Link>
      </div>

      <header className="pb-4 border-b border-[var(--border)] flex flex-col gap-1.5">
        <h1 className="text-2xl font-bold text-[var(--fg)]">
          {isHr ? 'O aplikaciji Kadvlak i pravna napomena' : 'About Kadvlak & Legal Disclaimer'}
        </h1>
        <p className="text-sm text-[var(--fg-muted)] leading-relaxed m-0">
          {isHr
            ? 'Kadvlak je nezavisna, neprofitna web-aplikacija otvorenog koda za brz pregled voznog reda, presjedanja, karte pruga i obavijesti za željeznički promet u Republici Hrvatskoj.'
            : 'Kadvlak is an independent, non-profit, open-source web application for fast timetable lookup, multi-hop transfers, rail map visualization, and traffic notices in Croatia.'}
        </p>
      </header>

      {/* Primary Legal Disclaimer */}
      <section className="p-4 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--status-warn-soft)] flex items-start gap-3">
        <ShieldAlert
          size={18}
          strokeWidth={2}
          className="text-[var(--status-warn)] shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <div className="flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg)] leading-relaxed">
          <h2 className="text-sm sm:text-base font-bold text-[var(--status-warn)] m-0">
            {isHr
              ? 'Važna napomena i odricanje od odgovornosti'
              : 'Important Notice & Disclaimer of Liability'}
          </h2>
          {isHr ? (
            <>
              <p className="m-0">
                <strong>Kadvlak nije službena aplikacija</strong> niti je na bilo koji način
                povezan, financiran ili odobren od strane društava{' '}
                <strong>HŽ Putnički prijevoz d.o.o. (HŽPP)</strong> ili{' '}
                <strong>HŽ Infrastruktura d.o.o.</strong>
              </p>
              <p className="m-0 text-[var(--fg-muted)]">
                Isključivo je <strong>HŽ Putnički prijevoz d.o.o.</strong> nadležni prijevoznik
                koji upravlja voznim redom, prometovanjem vlakova, organizacijom zamjenskih
                autobusa, kašnjenjima, otkazivanjima, prodajom karata i pravima putnika. Sve
                službene upite, reklamacije i prigovore zbog kašnjenja ili zamjenskog prijevoza
                potrebno je uputiti izravno HŽPP-u.
              </p>
              <p className="m-0 text-[var(--fg-muted)]">
                Svi podaci u ovoj aplikaciji prikazuju se <strong>isključivo informativno („kakvi jesu”)</strong>,
                bez ikakvog jamstva točnosti, potpunosti ili pravovremenosti. Autor aplikacije ne
                snosi nikakvu odgovornost za eventualne netočnosti, propuštene vlakove, propuštena
                presjedanja, izmjene ruta zamjenskih autobusa, kašnjenja ili bilo kakvu izravnu ili
                neizravnu štetu nastalu korištenjem aplikacije. Prije polaska uvijek provjeri
                službene obavijesti na <strong>hzpp.hr</strong> i informacije na kolodvoru.
              </p>
            </>
          ) : (
            <>
              <p className="m-0">
                <strong>Kadvlak is not an official application</strong> and is not affiliated with,
                endorsed by, or operated by <strong>HŽ Putnički prijevoz d.o.o. (HŽPP)</strong> or{' '}
                <strong>HŽ Infrastruktura d.o.o.</strong>
              </p>
              <p className="m-0 text-[var(--fg-muted)]">
                <strong>HŽ Putnički prijevoz d.o.o.</strong> is solely responsible for train
                operations, timetables, replacement bus services, delays, cancellations, ticketing,
                and passenger rights. All official complaints or delay claims must be directed to
                HŽPP.
              </p>
              <p className="m-0 text-[var(--fg-muted)]">
                All information in Kadvlak is provided strictly for informational purposes{' '}
                <strong>(&ldquo;as is&rdquo;)</strong> without warranty of any kind. The author
                accepts no liability for missed trains, missed transfers, inaccurate schedules, bus
                detours, delays, or any direct or indirect damages arising from use of this tool.
                Always verify critical travel details at <strong>hzpp.hr</strong> and station boards.
              </p>
            </>
          )}

          <div className="pt-1 flex flex-wrap items-center gap-3 text-xs">
            <a
              href="https://www.hzpp.hr"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-[var(--accent-text)] hover:underline"
            >
              <span>hzpp.hr</span>
              <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            </a>
            <a
              href="https://www.hzpp.hr/hr/informacije?type=info"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-[var(--accent-text)] hover:underline"
            >
              <span>{isHr ? 'Službeno stanje u prometu (HŽPP)' : 'Official HŽPP traffic status'}</span>
              <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            </a>
            <a
              href="mailto:informacije@hzpp.hr"
              className="text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
            >
              informacije@hzpp.hr
            </a>
          </div>
        </div>
      </section>

      {/* How Data & Estimates Work */}
      <section className="flex flex-col gap-3 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <TrainFront size={16} strokeWidth={1.75} className="text-[var(--accent-text)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? 'Kako funkcioniraju podaci i procjene' : 'How data & estimates work'}
          </h2>
        </div>

        <ul className="m-0 pl-5 flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          {isHr ? (
            <>
              <li>
                <strong className="text-[var(--fg)]">Vozni red (GTFS):</strong> automatski se
                preuzima iz službenog javnog HŽPP GTFS paketa (
                {schedule?.version ? `zadnja verzija: ${formatShortHumanDate(schedule.version, 'hr')}` : 'dnevno osvježavanje'}
                ). Oznake niskopodnog vlaka i prijevoza bicikala dolaze izravno iz GTFS polja.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Stanje u prometu i zamjenski autobusi:</strong>{' '}
                automatski se čitaju sa službene stranice HŽPP obavijesti svakih 15 minuta. Cestovne
                rute zamjenskih autobusa automatski se računaju po javnim cestama (OSRM /
                OpenStreetMap) i služe za orijentaciju, a stvarno kretanje autobusa i stajališta
                uvijek ovise o uputi vozača i HŽPP obavijesti.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Pozicija vlaka na karti:</strong> budući da
                HŽPP trenutačno nema javno dostupan GPS feed, točka na karti prikazuje{' '}
                <em>predviđenu poziciju po voznom redu</em> (i ažurira se službenim zabilježenim
                kašnjenjem kad je dostupno), što je na svakom ekranu jasno označeno.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Wi-Fi i utičnice:</strong> prikazane su
                isključivo informativne napomene temeljene na tipu garniture (niskopodni / brzi
                vlak) i nisu zajamčene na svakoj pojedinoj garnituri.
              </li>
            </>
          ) : (
            <>
              <li>
                <strong className="text-[var(--fg)]">Timetable (GTFS):</strong> automatically built
                daily from HŽPP&apos;s official public GTFS feed (
                {schedule?.version ? `latest build: ${formatShortHumanDate(schedule.version, 'en')}` : 'daily sync'}
                ). Low-floor and bicycle flags come directly from GTFS fields.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Disruptions &amp; replacement buses:</strong>{' '}
                automatically synced from HŽPP&apos;s official info page every 15 minutes. Bus road
                paths are routed along paved streets via OSRM / OpenStreetMap for visual reference;
                actual boarding points always follow official HŽPP notices and driver guidance.
              </li>
              <li>
                <strong className="text-[var(--fg)]">Train position on map:</strong> because HŽPP
                does not publish a public real-time GPS API, the moving marker represents a{' '}
                <em>schedule-estimated position</em> (adjusted by reported delays when available)
                and is always labeled transparently.
              </li>
            </>
          )}
        </ul>
      </section>

      {/* Privacy */}
      <section className="flex flex-col gap-2 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <ShieldCheck size={16} strokeWidth={1.75} className="text-[var(--status-ok)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? 'Privatnost' : 'Privacy'}
          </h2>
        </div>
        <p className="text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed m-0">
          {isHr
            ? 'Aplikacija ne koristi korisničke račune, kolačiće za praćenje ni vanjsku analitiku. Nedavne pretrage, odabir teme i jezika spremaju se isključivo lokalno u tvom pregledniku (localStorage). Ako klikneš „Najbliži kolodvor”, tvoja GPS lokacija koristi se samo lokalno na uređaju za izračun udaljenosti i nikada se ne šalje na poslužitelj.'
            : 'This app has no user accounts, tracking cookies, or third-party analytics. Recent searches, theme, and language preferences stay strictly in your browser (localStorage). If you tap "Nearest station", your GPS coordinates stay on-device and are never sent to any server.'}
        </p>
      </section>

      {/* Author & Open Source Repository */}
      <section className="flex flex-col gap-2.5 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <Code2 size={16} strokeWidth={1.75} className="text-[var(--accent-text)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? 'Autor i izvorni kod' : 'Author & source code'}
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
                Crynspier
              </a>{' '}
              kao nezavisni projekt otvorenog koda pod MIT licencom. Prijedlozi, prijave grešaka i
              doprinosi dobrodošli su na GitHubu.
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
                Crynspier
              </a>{' '}
              as an independent open-source project under the MIT License. Bug reports, suggestions,
              and pull requests are welcome on GitHub.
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
            href="https://github.com/Crynspier/kadvlak/issues"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            <span>{isHr ? 'Prijavi grešku ili prijedlog' : 'Report an issue'}</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
        </div>
      </section>

      {/* Sources & Open Source License */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <Scale size={16} strokeWidth={1.75} className="text-[var(--fg-muted)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? 'Izvori podataka i licenca' : 'Data sources & license'}
          </h2>
        </div>
        <ul className="m-0 pl-5 flex flex-col gap-1.5 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          <li>
            {isHr ? 'Vozni red i prometne obavijesti:' : 'Timetable & service notices:'}{' '}
            <a href="https://www.hzpp.hr" target="_blank" rel="noreferrer" className="text-[var(--accent-text)] hover:underline">
              HŽ Putnički prijevoz (hzpp.hr)
            </a>
          </li>
          <li>
            {isHr ? 'Podloga karte i geometrija pruga:' : 'Map tiles & rail geometry:'}{' '}
            <a href="https://openfreemap.org" target="_blank" rel="noreferrer" className="text-[var(--accent-text)] hover:underline">
              OpenFreeMap
            </a>{' '}
            &amp;{' '}
            <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer" className="text-[var(--accent-text)] hover:underline">
              © OpenStreetMap contributors (ODbL)
            </a>
          </li>
          <li>
            {isHr ? 'Cestovne rute zamjenskih autobusa:' : 'Replacement bus road routing:'}{' '}
            <a href="https://project-osrm.org" target="_blank" rel="noreferrer" className="text-[var(--accent-text)] hover:underline">
              Project OSRM
            </a>
          </li>
          <li>
            {isHr
              ? 'Izvorni kod aplikacije Kadvlak objavljen je pod MIT licencom (besplatno i otvoreno).'
              : 'Kadvlak source code is released under the MIT License (free and open source).'}
          </li>
        </ul>
      </section>
    </main>
  );
}
