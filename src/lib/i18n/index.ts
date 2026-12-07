export type Lang = 'hr' | 'en';

const MONTHS_HR_GEN = [
  'siječnja',
  'veljače',
  'ožujka',
  'travnja',
  'svibnja',
  'lipnja',
  'srpnja',
  'kolovoza',
  'rujna',
  'listopada',
  'studenoga',
  'prosinca',
];

const DAYS_HR = ['Nedjelja', 'Ponedjeljak', 'Utorak', 'Srijeda', 'Četvrtak', 'Petak', 'Subota'];
const DAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatHumanDate(dateStr: string, lang: Lang): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const wd = dt.getUTCDay();
  if (lang === 'hr') {
    return `${DAYS_HR[wd]}, ${d}. ${MONTHS_HR_GEN[m - 1]}`;
  }
  return `${DAYS_EN[wd]}, ${MONTHS_EN[m - 1]} ${d}`;
}

export function formatShortHumanDate(dateStr: string, lang: Lang): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  if (lang === 'hr') {
    return `${d}. ${MONTHS_HR_GEN[m - 1]}`;
  }
  return `${MONTHS_EN[m - 1]} ${d}`;
}

export function formatTransfersCount(n: number, lang: Lang): string {
  if (n === 0) return lang === 'hr' ? 'Izravno' : 'Direct';
  if (lang === 'en') return n === 1 ? '1 transfer' : `${n} transfers`;
  if (n === 1) return '1 presjedanje';
  if (n >= 2 && n <= 4) return `${n} presjedanja`;
  return `${n} presjedanja`;
}

export function formatRelativeMinutes(iso: string | null, lang: Lang): string {
  if (!iso) return lang === 'hr' ? 'Nije osvježeno' : 'Not refreshed';
  const diffMin = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (diffMin < 1) return lang === 'hr' ? 'Upravo sada' : 'Just now';
  if (diffMin >= 60) {
    const h = Math.floor(diffMin / 60);
    return lang === 'hr' ? `Prije ${h} h` : `${h}h ago`;
  }
  return lang === 'hr' ? `Prije ${diffMin} min` : `${diffMin} min ago`;
}

export function formatRelativeAge(iso: string | null, lang: Lang, nowMs = Date.now()): string {
  if (!iso) return lang === 'hr' ? 'Nije osvježeno' : 'Not refreshed';
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (diffSec < 5) return lang === 'hr' ? 'Upravo sada' : 'Just now';
  if (diffSec < 60) return lang === 'hr' ? `Prije ${diffSec} s` : `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin >= 60) {
    const h = Math.floor(diffMin / 60);
    return lang === 'hr' ? `Prije ${h} h` : `${h}h ago`;
  }
  return lang === 'hr' ? `Prije ${diffMin} min` : `${diffMin} min ago`;
}

export const COPY = {
  hr: {
    navSearch: 'Pretraga',
    navMap: 'Karta',
    navStatus: 'Stanje',
    searchModeRoute: 'Relacija Od → Do',
    searchModeTrain: 'Broj vlaka',
    fromPlaceholder: 'Polazni kolodvor (npr. Varaždin)',
    toPlaceholder: 'Odredišni kolodvor (npr. Osijek)',
    trainPlaceholder: 'Unesi broj vlaka (npr. 4061)',
    swapStations: 'Zamijeni smjer',
    nearestStation: 'Najbliži kolodvor',
    locating: 'Tražim GPS…',
    locationDenied: 'GPS lokacija nije dopuštena u pregledniku.',
    searchAction: 'Traži',
    today: 'Danas',
    tomorrow: 'Sutra',
    nowLabel: 'Sada',
    minTransfer: 'Min. presjedanje',
    recentSearches: 'Nedavne pretrage',
    activeAlertsBanner: 'aktivnih obavijesti u prometu',
    openStatus: 'Pregled stanja',
    nearbyMapTitle: 'Vlakovi u blizini',
    openFullMap: 'Puna karta Hrvatske',
    activeTrainsNow: 'aktivnih vlakova sada',
    nearestLabel: 'Najbliži kolodvor',
    refresh: 'Osvježi',
    refreshing: 'Osvježavam…',
    rateLimited: 'Pričekaj trenutak prije novog osvježavanja.',
    share: 'Podijeli',
    copiedLink: 'Link kopiran',
    offlineBanner: 'Offline način: vozni red i rutiranje rade iz lokalne predmemorije.',
    provenanceEstimate: 'Podaci su procijenjeni prema voznom redu',
    provenanceNoLive: 'Nema potvrđenih podataka uživo',
    provenanceNotice: 'Službena HŽPP obavijest',
    provenanceLiveHzpp: 'Potvrđeno po kolodvoru (HŽPP)',
    provenanceLiveGtfsRt: 'Podaci uživo (GTFS-RT)',
    provenanceLiveGps: 'GPS uživo (HŽPP)',
    provenanceLive: 'Podaci uživo (NPT)',
    liveCompositionLabel: 'Garnitura uživo',
    stateRunning: 'U vožnji',
    stateUpcoming: 'Još nije krenuo',
    stateFinished: 'Vožnja završena',
    stateNotToday: 'Ne prometuje taj dan',
    nextRunsOn: 'Sljedeće vožnje',
    currentPosition: 'Trenutna pozicija',
    lastStop: 'Zadnja stanica',
    nextStop: 'Sljedeća stanica',
    delayLabel: 'Kašnjenje',
    avgSpeed: 'Prosječna brzina',
    distance: 'Udaljenost',
    stopsTab: 'Stanice',
    mapTab: 'Karta vlaka',
    historyTab: 'Povijest (30 dana)',
    departures: 'Odlasci',
    arrivals: 'Dolasci',
    scheduled: 'Redovno',
    estimated: 'Procjena',
    noResultsRoute: 'Nema pronađenih veza za odabranu relaciju i vrijeme.',
    tryEarlierOrNextDay: 'Pokušaj s ranijim vremenom polaska ili sljedećim danom.',
    trainNotFound: 'Vlak s tim brojem nije pronađen u aktivnom HŽPP voznom redu.',
    riskSafe: 'Sigurno presjedanje',
    riskTight: 'Tijesno presjedanje',
    riskRisky: 'Rizično presjedanje',
    riskMissed: 'Veza ugrožena',
    simulateDelay: 'Provjeri što ako prvi vlak kasni',
    busWarning: 'Zamjenski autobus na dijelu rute',
    worksWarning: 'Radovi na pruzi',
    amenitiesTitle: 'Oprema vlaka',
    lowFloorYes: 'Niskopodni vlak',
    bikesYes: 'Prijevoz bicikala',
    wifiLowFloor: 'Wi-Fi i utičnice uobičajeni za niskopodne vlakove (nije zajamčeno po garnituri)',
    outletsFast: 'Utičnice u dijelu sjedala/kupea; Wi-Fi ovisno o garnituri',
    amenitiesUnknown: 'Nema potvrđenih podataka o Wi-Fi/utičnicama za ovu liniju',
    historyEmpty: 'Još nema zabilježenih poremećaja u zadnjih 30 dana za ovaj vlak.',
    historyCorridorsTitle: 'Najpogođeniji koridori (30 dana)',
    historyNoticeOnlyNote: 'Statistika se puni automatski iz službenih HŽPP obavijesti i podataka uživo.',
    filterAll: 'Sve',
    filterWorks: 'Radovi i autobusi',
    filterDaily: 'Dnevne obavijesti',
    disclaimer: 'Nezavisni open-source alat, nije službena HŽPP aplikacija.',
    officialLink: 'Službeni hzpp.hr',
    lightMode: 'Svijetli prikaz',
    darkMode: 'Tamni prikaz',
    stopsCount: 'stanica',
    stationBoardLink: 'Ploča kolodvora',
    loadingSchedule: 'Učitavam vozni red…',
    noActiveTrains: 'Trenutno nema aktivnih vlakova u prometu.',
  },
  en: {
    navSearch: 'Search',
    navMap: 'Map',
    navStatus: 'Status',
    searchModeRoute: 'Route From → To',
    searchModeTrain: 'Train number',
    fromPlaceholder: 'Departure station (e.g. Varaždin)',
    toPlaceholder: 'Arrival station (e.g. Osijek)',
    trainPlaceholder: 'Enter train number (e.g. 4061)',
    swapStations: 'Swap direction',
    nearestStation: 'Nearest station',
    locating: 'Locating GPS…',
    locationDenied: 'Location permission was denied in your browser.',
    searchAction: 'Search',
    today: 'Today',
    tomorrow: 'Tomorrow',
    nowLabel: 'Now',
    minTransfer: 'Min. transfer',
    recentSearches: 'Recent searches',
    activeAlertsBanner: 'active traffic notices',
    openStatus: 'View status',
    nearbyMapTitle: 'Nearby trains',
    openFullMap: 'Full Croatia map',
    activeTrainsNow: 'active trains now',
    nearestLabel: 'Nearest station',
    refresh: 'Refresh',
    refreshing: 'Refreshing…',
    rateLimited: 'Please wait a moment before refreshing again.',
    share: 'Share',
    copiedLink: 'Link copied',
    offlineBanner: 'Offline mode: timetable and routing work from local cache.',
    provenanceEstimate: 'Estimated from official timetable',
    provenanceNoLive: 'No live telemetry available',
    provenanceNotice: 'Official HŽPP notice',
    provenanceLiveHzpp: 'Station-confirmed status (HŽPP)',
    provenanceLiveGtfsRt: 'Live status (GTFS-RT)',
    provenanceLiveGps: 'Live GPS (HŽPP)',
    provenanceLive: 'Live signal (NPT)',
    liveCompositionLabel: 'Live consist',
    stateRunning: 'Running',
    stateUpcoming: 'Not departed yet',
    stateFinished: 'Journey finished',
    stateNotToday: 'Does not run on this date',
    nextRunsOn: 'Next scheduled runs',
    currentPosition: 'Current position',
    lastStop: 'Last stop',
    nextStop: 'Next stop',
    delayLabel: 'Delay',
    avgSpeed: 'Average speed',
    distance: 'Distance',
    stopsTab: 'Stops',
    mapTab: 'Train map',
    historyTab: 'History (30d)',
    departures: 'Departures',
    arrivals: 'Arrivals',
    scheduled: 'Scheduled',
    estimated: 'Estimated',
    noResultsRoute: 'No connections found for the selected route and time.',
    tryEarlierOrNextDay: 'Try an earlier departure time or the next day.',
    trainNotFound: 'No train with this number was found in the active HŽPP timetable.',
    riskSafe: 'Safe transfer',
    riskTight: 'Tight transfer',
    riskRisky: 'Risky transfer',
    riskMissed: 'Connection at risk',
    simulateDelay: 'Test if first train is delayed',
    busWarning: 'Replacement bus on part of route',
    worksWarning: 'Track works',
    amenitiesTitle: 'Train amenities',
    lowFloorYes: 'Low-floor train',
    bikesYes: 'Bicycles allowed',
    wifiLowFloor: 'Wi-Fi & power outlets typical on low-floor trains (not guaranteed per consist)',
    outletsFast: 'Power outlets in select seats/compartments; Wi-Fi varies by consist',
    amenitiesUnknown: 'No confirmed Wi-Fi/outlet data for this service',
    historyEmpty: 'No recorded disruptions in the last 30 days for this train.',
    historyCorridorsTitle: 'Most affected corridors (30 days)',
    historyNoticeOnlyNote: 'Statistics are recorded automatically from official HŽPP notices (and NPT live feed when enabled).',
    filterAll: 'All',
    filterWorks: 'Works & buses',
    filterDaily: 'Daily notices',
    disclaimer: 'Independent open-source tool, not affiliated with HŽPP.',
    officialLink: 'Official hzpp.hr',
    lightMode: 'Light mode',
    darkMode: 'Dark mode',
    stopsCount: 'stops',
    stationBoardLink: 'Station board',
    loadingSchedule: 'Loading timetable…',
    noActiveTrains: 'No trains are currently running.',
  },
} as const;
