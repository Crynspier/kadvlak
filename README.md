# Kadvlak

[![On GitHub's Eye View](https://img.shields.io/badge/on-GitHub's_Eye_View-39d0ff)](https://johnnythetank.github.io/githubs-eye-view/#layers=croatia-train-stations)

Nezavisna Web + PWA aplikacija otvorenog koda (MIT) za brzi pregled voznog reda, pametnih presjedanja, karte vlakova i obavijesti o stanju u prometu za hrvatske željeznice (HŽPP).

**Aplikacija uživo:** [kadvlak.pages.dev](https://kadvlak.pages.dev)

> **Pravna napomena:** Kadvlak je nezavisni, neprofitni open-source projekt i **nije službena aplikacija HŽ Putničkog prijevoza d.o.o. (HŽPP)** niti HŽ Infrastrukture. Za prometovanje vlakova, zamjenskih autobusa, kašnjenja, prodaju karata i prigovore isključivo je nadležan HŽPP ([hzpp.hr](https://www.hzpp.hr)). Svi podaci prikazuju se isključivo informativno („kakvi jesu”).

## Mogućnosti

- **Pretraga po relaciji (`Od → Do`) i broju vlaka:** Cjelodnevni višekoračni RAPTOR algoritam (0–3 presjedanja) nad službenim HŽPP GTFS voznim redom pronalazi brže kombinacije presjedanja i procjenjuje rizik presjedanja uz simulaciju kašnjenja.
- **Karta pruga i zamjenskih autobusa:** Prikaz aktivnih vlakova na zakrivljenim prugama (MapLibre GL + OpenFreeMap), fokusirane dionice putovanja i cestovnih ruta zamjenskih autobusa (OSRM) uz prigušenu zatvorenu prugu.
- **Stanje u prometu:** Automatsko osvježavanje službenih HŽPP obavijesti, radova na pruzi, stajališta zamjenskih autobusa i 30-dnevne statistike kašnjenja.
- **Ploča kolodvora i najbliži kolodvor:** Polasci i dolasci za svih 460 kolodvora i stajališta u Hrvatskoj (lokacija i nedavne pretrage ostaju isključivo u pregledniku).
- **Offline PWA + HR/EN + Dark/Light:** Kompaktni vozni red kešira se lokalno za brz rad i pri slabom signalu u vlaku.

## Izvori podataka

- **Vozni red:** Službeni HŽPP GTFS ([`hzpp.hr/GTFS_files.zip`](https://www.hzpp.hr/GTFS_files.zip)), osvježava se dnevno.
- **Stanje u prometu i zamjenski autobusi:** Službene HŽPP obavijesti ([`hzpp.hr/hr/informacije?type=info`](https://www.hzpp.hr/hr/informacije?type=info)), osvježavaju se automatski.
- **Pozicije vlakova:** HŽPP trenutno nema javni GPS/GTFS-RT API; točka na karti jasno je označena kao procijenjena pozicija prema voznom redu (uz podršku za buduće spajanje na Nacionalnu pristupnu točku [`promet-info.hr`](https://www.promet-info.hr)).

## Licenca

[MIT](LICENSE)
