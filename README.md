# Kadvlak

Nezavisna open-source Web + PWA aplikacija (MIT) za vozni red, pametna presjedanja, praćenje kašnjenja uživo, kartu pruga i obavijesti o stanju u prometu za hrvatske željeznice (HŽPP).

**Aplikacija uživo:** [kadvlak.pages.dev](https://kadvlak.pages.dev) · **Javni API:** [`/api`](https://kadvlak.pages.dev/api)

> **Pravna napomena:** Kadvlak je nezavisni, neprofitni open-source projekt i **nije službena aplikacija HŽ Putničkog prijevoza d.o.o. (HŽPP)** niti HŽ Infrastrukture. Za prometovanje vlakova, zamjenskih autobusa, kašnjenja, prodaju karata i prigovore isključivo je nadležan HŽPP ([hzpp.hr](https://www.hzpp.hr)). Svi podaci prikazuju se isključivo informativno („kakvi jesu”).

## Mogućnosti

- **Pretraga relacija (`Od → Do`) i praćenje cijelog putovanja (`/putovanje`):** Cjelodnevni višekoračni RAPTOR algoritam (0–3 presjedanja) pronalazi najbrže veze, ocjenjuje sigurnost presjedanja uz live kašnjenja oba vlaka, prikazuje odbrojavanje do dolaska vlaka za presjedanje i prati prilaznu rutu na karti.
- **Ručni slagač rute po karti (`/planer`):** Interaktivno slaganje prilagođenih ruta s više presjedanja korak po korak izravno na karti, uz izvoz u praćenje uživo (`/putovanje`) i kalendar (`.ics`).
- **Kašnjenja uživo, potvrđeni kolodvori i sastav vlaka:** Prikaz službenih HŽPP potvrda prolaska i kašnjenja po kolodvorima, prepoznavanje zakazanih i dinamičkih ukrižanja na jednokolosiječnim prugama, detekcija spajanja veza u čvorištima te sastav garniture uživo kad je dostupan.
- **Karta pruga i zamjenskih autobusa (`/karta`):** Prikaz svih aktivnih vlakova na zakrivljenim OSM geometrijama pruga (MapLibre GL + OpenFreeMap), fokusirane dionice putovanja i cestovnih ruta zamjenskih autobusa (OSRM) uz prigušenu zatvorenu prugu.
- **Stanje u prometu i 30-dnevna statistika (`/stanje`):** Automatsko praćenje službenih HŽPP obavijesti o radovima i zamjenskim autobusima te 30-dnevne statistike kašnjenja po vlaku i koridoru.
- **Ploča kolodvora i najbliži kolodvor (`/kolodvor/:id`):** Polasci i dolasci za svih 460 kolodvora i stajališta u Hrvatskoj (lokacija i nedavne pretrage ostaju isključivo u pregledniku, bez računa i kolačića).
- **Offline PWA + HR/EN + Dark/Light:** Kompaktni vozni red kešira se lokalno za brz rad i pri slabom signalu u vlaku.

## Izvori podataka i podaci uživo

- **Vozni red:** Službeni HŽPP GTFS ([`hzpp.hr/GTFS_files.zip`](https://www.hzpp.hr/GTFS_files.zip)), automatska noćna sinkronizacija putem GitHub Actions (`.github/workflows/sync-gtfs.yml`).
- **Kašnjenja i potvrđeni kolodvori (uživo):** Izravno sa službenog javnog HŽPP endpointa (`prodaja.hzpp.hr/hzpp-sales-middleware-web/train/delay/refresh`) putem Cloudflare Pages Workera (`45 s` cache) i samostalnog `kadvlak-cron` Workera (`*/2 * * * *`), koji bilježi potvrđene prolaske i uči stvarna odstupanja dionica (EWMA) u Cloudflare D1 bazi.
- **Sastav garniture i GTFS-RT pričuva:** `rt.gtfs.baguette.pirnet.si/gtfs-rt/HZPP/trip_updates.pb`, dekodiran vlastitim zero-dependency Protobuf dekoderom (`src/lib/realtime/gtfsRtProtobuf.ts`); služi za obogaćivanje sastavom vlaka uživo i kao fallback kad je HŽPP endpoint nedostupan.
- **Stanje u prometu i zamjenski autobusi:** Službene HŽPP obavijesti ([`hzpp.hr/hr/informacije?type=info`](https://www.hzpp.hr/hr/informacije?type=info)), osvježava `kadvlak-cron` svakih 15 minuta uz cestovno rutiranje zamjenskih autobusa (OSRM).
- **Pozicije vlakova na karti (ograničenje izvora):** HŽPP trenutno **ne objavljuje javni GPS (`VehiclePositions`) feed** (ni putem Nacionalne pristupne točke [`promet-info.hr`](https://www.promet-info.hr)). Pozicije na karti su uživo korigirana procjena temeljena na zadnjem HŽPP potvrđenom kolodvoru, stvarnom kašnjenju i naučenim brzinama dionica — a podrška za pravi `live_gps` već je ugrađena čim javni GPS/GTFS-RT feed postane dostupan.

## Javni read-only JSON API

Svi `GET /api/*` endpointi imaju otvoren CORS (`Access-Control-Allow-Origin: *`) za slobodnu ponovnu upotrebu u zajednici (strojno čitljiv katalog dostupan je na [`/api`](https://kadvlak.pages.dev/api) i [`/llms.txt`](https://kadvlak.pages.dev/llms.txt)):

| Endpoint | Cache | Opis |
| --- | --- | --- |
| `GET /api` | — | Katalog dostupnih endpointa i statičkih skupova podataka |
| `GET /api/live` | 45 s | Aktivni vlakovi uživo: kašnjenja, potvrđeni kolodvori, današnji trag i sastav garniture |
| `GET /api/train/:trainNumber/live` | 30 s | Telemetrija uživo za pojedini broj vlaka |
| `GET /api/alerts` | 60 s | Aktivne HŽPP obavijesti, radovi i rute zamjenskih autobusa |
| `GET /api/learned?date=YYYY-MM-DD` | 30 min | Naučeni EWMA profili dionica i tipična kašnjenja (radni dan / vikend) |
| `GET /api/stats/corridors` | 2 min | 30-dnevna statistika poremećaja i zamjenskih autobusa po koridorima |
| `GET /api/stats/train/:trainNumber` | 2 min | 30-dnevna povijest kašnjenja i uočenih garnitura za vlak |
| `GET /api/status` | 30 s | Status servisa i broj aktivnih obavijesti |

Statički podaci: [`/data/schedule.json`](https://kadvlak.pages.dev/data/schedule.json) (kompaktni GTFS vozni red) i [`/data/rail-segments.json`](https://kadvlak.pages.dev/data/rail-segments.json) (OSM geometrija pruga).

[![On GitHub's Eye View](https://img.shields.io/badge/on-GitHub%27s_Eye_View-39d0ff)](https://johnnythetank.github.io/githubs-eye-view/#layers=croatia-train-stations)

## Lokalno pokretanje

Zahtijeva Node.js 20+ i npm.

```bash
npm install
npm run dev          # Vite frontend dev server
npm run dev:worker   # Lokalni Cloudflare Worker API (Wrangler)
npm test             # Jedinični i mrežni testovi (Vitest)
npm run build        # TypeScript provjera + produkcijski build
```

Ručno osvježavanje statičkih skupova podataka (GTFS, OSM pruge i obavijesti):

```bash
npm run data:all     # ili pojedinačno: data:gtfs, data:rail, data:alerts
```

## Tehnologije

- **Frontend:** React 19, TypeScript, Tailwind CSS v4, React Router v7, MapLibre GL, Vite PWA
- **Backend i podaci:** Cloudflare Pages Functions, Hono, Cloudflare D1, samostalni `kadvlak-cron` Worker (`workers/cron/`)

## Licenca

[MIT](LICENSE)
