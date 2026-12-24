import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  ExternalLink,
  FileWarning,
  Scale,
  ShieldAlert,
  Ticket,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useSmartBack } from '../hooks/useSmartBack';

export function LegalPage() {
  const { lang } = useApp();
  const isHr = lang === 'hr';
  const { canGoBack, goBack } = useSmartBack('/');
  useDocumentTitle(isHr ? 'Pravna napomena' : 'Legal notice');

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
          <span className="px-2.5 py-1 rounded-[var(--radius-sm)] bg-[var(--surface)] border border-[var(--border-strong)] font-semibold text-[var(--fg)]">
            {isHr ? 'Pravna napomena' : 'Legal notice'}
          </span>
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
          {isHr
            ? 'Pravna napomena i uvjeti korištenja'
            : 'Legal Notice, Disclaimer & Terms of Use'}
        </h1>
        <p className="text-xs text-[var(--fg-subtle)] m-0">
          {isHr
            ? 'Zadnje ažuriranje: prosinac 2026. · Neprofitni projekt otvorenog koda (MIT)'
            : 'Last updated: December 2026 · Non-profit open-source project (MIT)'}
        </p>
      </header>

      {/* 1. Independence & Non-Affiliation */}
      <section className="p-4 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--status-warn-soft)] flex items-start gap-3">
        <ShieldAlert
          size={18}
          strokeWidth={2}
          className="text-[var(--status-warn)] shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <div className="flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg)] leading-relaxed">
          <h2 className="text-sm sm:text-base font-bold text-[var(--status-warn)] m-0">
            {isHr ? '1. Neovisnost i nepostojanje povezanosti s HŽPP-om' : '1. Independence & Non-Affiliation'}
          </h2>
          {isHr ? (
            <>
              <p className="m-0">
                <strong>Kadvlak nije službena aplikacija</strong> niti je na bilo koji način
                povezan, financiran, sponzoriran ili odobren od strane društava{' '}
                <strong>HŽ Putnički prijevoz d.o.o. (HŽPP)</strong> ili{' '}
                <strong>HŽ Infrastruktura d.o.o.</strong>
              </p>
              <p className="m-0 text-[var(--fg-muted)]">
                Nazivi „HŽ”, „HŽPP”, „HŽ Putnički prijevoz”, „HŽ Infrastruktura” te oznake serija
                vlakova i kolodvora vlasništvo su njihovih nositelja prava i u ovoj se aplikaciji
                koriste isključivo opisno radi pružanja javno dostupnih informacija o željezničkom
                prometu u Republici Hrvatskoj.
              </p>
            </>
          ) : (
            <>
              <p className="m-0">
                <strong>Kadvlak is not an official application</strong> and is not affiliated with,
                funded, endorsed, or operated by <strong>HŽ Putnički prijevoz d.o.o. (HŽPP)</strong>{' '}
                or <strong>HŽ Infrastruktura d.o.o.</strong>
              </p>
              <p className="m-0 text-[var(--fg-muted)]">
                The names &ldquo;HŽ&rdquo;, &ldquo;HŽPP&rdquo;, &ldquo;HŽ Putnički prijevoz&rdquo;,
                and &ldquo;HŽ Infrastruktura&rdquo; remain the property of their respective holders
                and are used strictly descriptively to identify Croatian public rail services.
              </p>
            </>
          )}
        </div>
      </section>

      {/* 2. Disclaimer of Liability */}
      <section className="flex flex-col gap-2.5 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <FileWarning size={16} strokeWidth={1.75} className="text-[var(--accent-text)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? '2. Odricanje od odgovornosti („kakvo jest”)' : '2. Disclaimer of Warranty & Liability'}
          </h2>
        </div>
        <div className="flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          {isHr ? (
            <>
              <p className="m-0">
                Svi podaci prikazani u aplikaciji Kadvlak — uključujući vozne redove, prijedloge
                presjedanja, ocjene rizika veze, izračunate i potvrđene položaje vlakova na karti,
                kašnjenja, rute zamjenskih autobusa, sastave garnitura te povijesne trendove i
                naučene brzine — dostupni su{' '}
                <strong className="text-[var(--fg)]">isključivo u informativne svrhe („kakvi jesu” i „kako su dostupni”)</strong>,
                bez ikakvog izričitog ili prešutnog jamstva točnosti, potpunosti, ažurnosti ili
                neprekidne dostupnosti.
              </p>
              <p className="m-0">
                Autor i suradnici ne snose nikakvu odgovornost za eventualne pogreške u podacima,
                kašnjenja u sinkronizaciji, privremenu nedostupnost vanjskih izvora, propuštene
                vlakove ili presjedanja, promjene perona ili stajališta zamjenskih autobusa, niti za
                bilo kakvu izravnu, neizravnu ili posljedičnu štetu nastalu oslanjanjem na prikazane
                informacije.
              </p>
              <p className="m-0">
                Prije polaska i prilikom presjedanja putnik je dužan provjeriti službene obavijesti
                prijevoznika na <strong className="text-[var(--fg)]">hzpp.hr</strong>, oglasne
                ploče na kolodvoru i upute željezničkog osoblja.
              </p>
            </>
          ) : (
            <>
              <p className="m-0">
                All information displayed in Kadvlak — including timetables, transfer options,
                connection-risk ratings, estimated or confirmed map positions, delays, replacement
                bus routes, rolling-stock consists, and historical trends — is provided{' '}
                <strong className="text-[var(--fg)]">strictly for informational purposes (&ldquo;as is&rdquo; and &ldquo;as available&rdquo;)</strong>,
                without express or implied warranty of accuracy, completeness, timeliness, or
                uninterrupted availability.
              </p>
              <p className="m-0">
                The author and contributors accept no liability for data discrepancies, upstream
                outages, sync delays, missed trains or connections, platform or replacement-bus
                changes, or any direct, indirect, or consequential damages resulting from use of
                this application.
              </p>
              <p className="m-0">
                Always verify critical travel decisions against official operator notices on{' '}
                <strong className="text-[var(--fg)]">hzpp.hr</strong>, station departure boards,
                and staff announcements.
              </p>
            </>
          )}
        </div>
      </section>

      {/* 3. Ticketing, Passenger Rights & Ticket Scanner */}
      <section className="flex flex-col gap-2.5 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <Ticket size={16} strokeWidth={1.75} className="text-[var(--accent-text)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr
              ? '3. Prodaja karata, prava putnika i alat „Očitaj kartu”'
              : '3. Ticketing, Passenger Rights & Local Ticket Reader'}
          </h2>
        </div>
        <div className="flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          {isHr ? (
            <>
              <p className="m-0">
                Kadvlak <strong className="text-[var(--fg)]">ne prodaje, ne izdaje i ne validira vozne karte</strong>.
                Ugrađena funkcija <em>„Očitaj kartu”</em> služi isključivo za praktično lokalno
                prepoznavanje broja vlaka, relacije i datuma radi bržeg otvaranja pregleda vlaka u
                aplikaciji; ona ne provjerava valjanost karte niti zamjenjuje službenu kartu pri
                kontroli.
              </p>
              <p className="m-0">
                Za kupnju karata, povrate sredstava, naknade za kašnjenja i sva prava putnika u
                željezničkom prometu (sukladno Uredbi (EU) 2021/782) isključivo je nadležan{' '}
                <strong className="text-[var(--fg)]">HŽ Putnički prijevoz d.o.o.</strong>
              </p>
            </>
          ) : (
            <>
              <p className="m-0">
                Kadvlak <strong className="text-[var(--fg)]">does not sell, issue, or validate rail tickets</strong>.
                The built-in <em>&ldquo;Scan ticket&rdquo;</em> tool is strictly a local convenience
                parser to locate your train and segment quickly; it does not verify ticket validity
                or replace an official ticket during inspection.
              </p>
              <p className="m-0">
                Ticket purchases, refunds, delay compensation, and passenger rights under Regulation
                (EU) 2021/782 are handled solely by{' '}
                <strong className="text-[var(--fg)]">HŽ Putnički prijevoz d.o.o.</strong>
              </p>
            </>
          )}

          <div className="pt-1 flex flex-wrap items-center gap-4 text-xs">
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
              href="https://prodaja.hzpp.hr"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-[var(--accent-text)] hover:underline"
            >
              <span>{isHr ? 'Službena prodaja karata (prodaja.hzpp.hr)' : 'Official ticket shop (prodaja.hzpp.hr)'}</span>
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

      {/* 4. Data Sources, Open API & License */}
      <section className="flex flex-col gap-2.5 pb-5 border-b border-[var(--border)]">
        <div className="flex items-center gap-2">
          <Scale size={16} strokeWidth={1.75} className="text-[var(--fg-muted)]" aria-hidden="true" />
          <h2 className="text-base font-bold text-[var(--fg)] m-0">
            {isHr ? '4. Izvori podataka, atribucije i otvoreni API' : '4. Data Sources, Attributions & Open API'}
          </h2>
        </div>
        <ul className="m-0 pl-5 flex flex-col gap-1.5 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
          <li>
            <strong className="text-[var(--fg)]">HŽ Putnički prijevoz:</strong>{' '}
            {isHr
              ? 'javni GTFS vozni red, službene obavijesti o stanju u prometu i javni statusi kašnjenja vlakova.'
              : 'public GTFS timetable feed, official traffic disruption notices, and public train delay statuses.'}
          </li>
          <li>
            <strong className="text-[var(--fg)]">OpenStreetMap &amp; OpenFreeMap:</strong>{' '}
            {isHr ? 'podloga karte i geometrija željezničkih pruga — ' : 'map tiles and rail geometry — '}
            <a
              href="https://www.openstreetmap.org/copyright"
              target="_blank"
              rel="noreferrer"
              className="text-[var(--accent-text)] hover:underline"
            >
              © OpenStreetMap contributors (ODbL)
            </a>
            .
          </li>
          <li>
            <strong className="text-[var(--fg)]">Project OSRM:</strong>{' '}
            {isHr
              ? 'informativno rutiranje cestovnih dionica zamjenskih autobusa.'
              : 'informational road routing for replacement bus corridors.'}
          </li>
          <li>
            <strong className="text-[var(--fg)]">Baguette GTFS-RT (pirnet.si):</strong>{' '}
            {isHr
              ? 'sekundarni javni GTFS-RT izvor za obogaćivanje sastava garnitura i pričuvni izvor kad primarni HŽPP upit nije dostupan.'
              : 'secondary public GTFS-RT feed used for rolling-stock consist enrichment and graceful fallback.'}
          </li>
          <li>
            <strong className="text-[var(--fg)]">{isHr ? 'Otvoreni kod i API:' : 'Open source & API:'}</strong>{' '}
            {isHr
              ? 'izvorni kod aplikacije Kadvlak licenciran je pod MIT licencom. Read-only JSON sučelje (/api) dostupno je za fer nekomercijalnu i zajedničku uporabu uz poštivanje HTTP Cache-Control zaglavlja i bez prekomjernog učestalog upitovanja.'
              : 'Kadvlak source code is licensed under the MIT License. The read-only JSON API (/api) is open for fair community reuse; please respect HTTP Cache-Control headers and avoid aggressive polling.'}
          </li>
        </ul>
      </section>

      {/* 5. Contact & Takedown */}
      <section className="flex flex-col gap-2 text-xs sm:text-sm text-[var(--fg-muted)] leading-relaxed">
        <h2 className="text-base font-bold text-[var(--fg)] m-0">
          {isHr ? '5. Prijava netočnosti i kontakt' : '5. Reporting Issues & Contact'}
        </h2>
        <p className="m-0">
          {isHr
            ? 'Ako uočiš tehničku pogrešku, netočnu interpretaciju obavijesti ili imaš pravni upit vezan uz rad ove aplikacije, otvori prijavu na GitHub repozitoriju projekta.'
            : 'If you spot a technical bug, misparsed notice, or have a legal inquiry regarding this application, please open an issue on the project GitHub repository.'}
        </p>
        <div className="flex flex-wrap items-center gap-4 text-xs pt-1">
          <a
            href="https://github.com/Crynspier/kadvlak/issues"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-semibold text-[var(--accent-text)] hover:underline"
          >
            <span>github.com/Crynspier/kadvlak/issues</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
          <a
            href="https://github.com/Crynspier/kadvlak/blob/main/LICENSE"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg)] hover:underline"
          >
            <span>MIT License</span>
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
        </div>
      </section>
    </main>
  );
}
