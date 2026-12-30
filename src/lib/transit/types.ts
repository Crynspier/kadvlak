export interface StopRecord {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

export interface RouteRecord {
  id: string;
  name: string;
}

/**
 * Compact calendar validity window:
 * [startYYYYMMDD, endYYYYMMDD, weekdayMask]
 * weekdayMask bits: 0=Mon, 1=Tue, 2=Wed, 3=Thu, 4=Fri, 5=Sat, 6=Sun
 */
export type CalendarWindow = [number, number, number];

/**
 * GTFS three-state availability flag:
 * 0 = no information / unknown, 1 = confirmed allowed / accessible, 2 = explicitly NOT allowed / inaccessible
 */
export type GtfsTriState = 0 | 1 | 2;

export interface CompactTrip {
  /** Train number (GTFS trip_short_name), e.g. "4061" */
  n: string;
  /** Canonical GTFS trip_id stem (without weekly _N suffix), e.g. "i-tr1052", for GTFS-RT matching */
  id?: string;
  /** Index into ScheduleBundle.routes */
  r: number;
  /** Bikes allowed in HŽPP GTFS (0 = unknown, 1 = allowed, 2 = not allowed) */
  b: GtfsTriState;
  /** Wheelchair accessible / low-floor indicator in HŽPP GTFS (0 = unknown, 1 = accessible, 2 = not accessible) */
  w: GtfsTriState;
  /** Ordered stop indices into ScheduleBundle.stops */
  s: number[];
  /** Arrival minutes since 00:00 (can exceed 1440 for overnight trips) */
  a: number[];
  /** Departure minutes since 00:00 */
  d: number[];
  /** Validity windows */
  c: CalendarWindow[];
  /** Approximate track distance in km (computed from stop-to-stop geometry) */
  km: number;
}

export interface ScheduleBundle {
  version: string;
  generatedAt: string;
  sourceLastModified: string | null;
  stops: StopRecord[];
  routes: RouteRecord[];
  trips: CompactTrip[];
}

export interface RailNetworkGeoJSON {
  type: 'FeatureCollection';
  generatedAt: string;
  source: 'osm' | 'gtfs-fallback';
  features: Array<{
    type: 'Feature';
    properties: {
      name?: string;
      ref?: string;
      usage?: string;
    };
    geometry: {
      type: 'LineString';
      coordinates: [number, number][];
    };
  }>;
}

export type TrainCategory = 'ICN' | 'IC' | 'B' | 'U' | 'P' | 'IR';

export type DataProvenance =
  | 'live_gps'
  | 'live_hzpp'
  | 'live_gtfs_rt'
  | 'live_npt'
  | 'hzpp_notice'
  | 'schedule_estimate'
  | 'no_live_data';

export type TrainRunState = 'running' | 'upcoming' | 'finished' | 'not_running_today';

export type TransferRiskLevel = 'safe' | 'tight' | 'risky' | 'missed';

export interface BusBoardingPoint {
  stopId: string;
  stopName: string;
  lat: number;
  lon: number;
  /** 'forecourt' = bus enters station street/building; 'main_road' = bus stops on nearby highway/bus bay */
  mode: 'forecourt' | 'main_road';
  /** Vertex index on ServiceAlert.busRouteCoords for exact route slicing & live bus motion */
  routeIdx: number;
  /** HŽPP published bus pickup note when available */
  note?: string;
}

export type DailyNoticeScope = 'breaking' | 'today' | 'recurring' | 'station_info';

export interface DailyNoticeItemMeta {
  /** UTC ISO timestamp when this notice item was first observed on the current service date */
  firstSeenAt: string;
  /** Semantic scope for grouping daily notice items */
  scope: DailyNoticeScope;
  /** True ONLY when this item appeared after the initial morning sync (not a silent HŽPP copy-edit) */
  isNewToday?: boolean;
}

export interface ServiceAlert {
  id: string;
  category: 'daily' | 'works' | 'disruption';
  title: string;
  summary: string;
  /** Structured key change items extracted from HŽPP notice text */
  changes?: string[];
  /** Per-item backend freshness & scope metadata keyed by `computeDailyItemKey(bullet)` */
  itemMeta?: Record<string, DailyNoticeItemMeta>;
  /** Operational time window if stated, e.g. "09:15 – 15:55" */
  timeWindow?: string | null;
  /** Closure/impact type */
  impactType?: 'bus_replacement' | 'single_track' | 'closure' | 'schedule_change';
  corridor: string | null;
  isReplacementBus: boolean;
  trainNumbers: string[];
  stopNames: string[];
  /** Full ordered GTFS stop IDs & names along the affected corridor (including intermediate stops) */
  corridorStopIds?: string[];
  corridorStopNames?: string[];
  /** Extracted HŽPP "Mjesta zaustavljanja autobusa" pickup notes when published */
  busStopLocations?: string[];
  /** Real road route for replacement bus (OSRM driving geometry), side-by-side with muted rail */
  busRouteCoords?: [number, number][];
  /** Exact per-stop bus boarding locations & indices along busRouteCoords */
  busStopPoints?: BusBoardingPoint[];
  /** Driving distance (km) & duration (min) for replacement bus route */
  busDistanceKm?: number | null;
  busDurationMin?: number | null;
  /** Per-corridor OSRM road routes for multi-corridor daily digests (`category === 'daily'`) */
  dailyBusRoutes?: DailyBusSubRoute[];
  delayMinutes: number | null;
  validFrom: string | null;
  validTo: string | null;
  sourceUrl: string;
  lastSeenAt: string;
}

export interface DailyBusSubRoute {
  trainNumbers: string[];
  corridorStopIds: string[];
  corridorStopNames?: string[];
  busRouteCoords: [number, number][];
  busStopPoints?: BusBoardingPoint[];
  busDistanceKm?: number;
  busDurationMin?: number;
}

export interface CorridorStat {
  corridor: string;
  alertDays: number;
  busReplacementCount: number;
  observations: number;
  maxDelayMinutes: number;
  avgDelayMinutes: number;
  lastIncidentAt: string;
}

export interface TrainDelayDistributionStats {
  sampleCount: number;
  avgDelayMin: number;
  medianDelayMin: number;
  p90DelayMin: number;
  latePercent: number;
  buckets: {
    onTime: number;
    d1_5: number;
    d6_15: number;
    d16_30: number;
    d30Plus: number;
  };
}

export interface TrainDelayHistory {
  trainNumber: string;
  daysWindow: number;
  observations: number;
  busReplacementDays: number;
  avgDelayMinutes: number;
  maxDelayMinutes: number;
  stats7d?: TrainDelayDistributionStats | null;
  stats30d?: TrainDelayDistributionStats | null;
  recent: Array<{
    serviceDate: string;
    delayMinutes: number;
    isReplacementBus: boolean;
    source: string;
    note: string | null;
  }>;
  typicalComposition?: {
    family: TrainComposition['family'];
    labelHr: string;
    labelEn: string;
    rawLabel?: string | null;
    isLowFloor: boolean | null;
    count: number;
    totalDays: number;
  } | null;
  recentCompositions?: Array<{
    serviceDate: string;
    unitCode: string | null;
    family: TrainComposition['family'];
    labelHr: string;
    labelEn: string;
    isLowFloor: boolean | null;
  }>;
}

export interface LiveStopTimeUpdate {
  /** GTFS stop_id when published */
  stopId?: string;
  /** 0-based stop sequence fallback when stopId is omitted */
  stopSequence?: number;
  /** Arrival delay in minutes (positive = late, negative = early) */
  arrivalDelayMin?: number | null;
  /** Departure delay in minutes (positive = late, negative = early) */
  departureDelayMin?: number | null;
  /** Confirmed/actual arrival time in minutes since 00:00 */
  actualArrivalMin?: number | null;
  /** Confirmed/actual departure time in minutes since 00:00 */
  actualDepartureMin?: number | null;
}

export interface ConfirmedStopRecord {
  /** Signed delay in minutes observed when the train was confirmed at this stop */
  delayMin: number;
  /** Local Europe/Zagreb minutes from midnight when first confirmed at this stop (optional) */
  observedMin?: number | null;
}

export interface TrainCompositionUnit {
  /** 1-based position in the consist */
  index: number;
  /** Short unit/coach code, e.g. "2044-017", "6112-109", "Bee", "Beelmt", "WLee" */
  code: string;
  /** Formatted 12-digit UIC EVN when published by GTFS-RT, e.g. "9278 2044 017-4" */
  uicCode?: string | null;
  roleHr: string;
  roleEn: string;
  tagHr: string;
  tagEn: string;
}

export interface TrainComposition {
  /** Raw vehicle label from GTFS-RT, e.g. "6112-109" or "2044-028, Bee, WLee, Bee, Bee" */
  rawLabel: string;
  /** Primary locomotive or EMU/DMU unit code, e.g. "6112-109" or "1142-013" */
  unitCode: string | null;
  /** Rolling stock family key */
  family:
    | 'koncar_emu'
    | 'koncar_dmu'
    | 'koncar_bemu'
    | 'icn_tilting'
    | 'macosa_dmu'
    | 'macosa_emu'
    | 'loco_coaches'
    | 'unknown';
  /** Human-readable rolling stock title in Croatian / English */
  labelHr: string;
  labelEn: string;
  /** True when the live unit is a confirmed modern low-floor train (e.g. Končar 6112/7023/6012) */
  isLowFloor: boolean | null;
  /** True when a sleeping car (WLee/WL) is confirmed in today's consist */
  hasSleeper: boolean;
  /** True when a couchette car (Bcee/Bc) is confirmed in today's consist */
  hasCouchette: boolean;
  /** Count of passenger coaches attached behind a locomotive (0 for EMU/DMU) */
  coachCount: number;
  /** Ordered unit-by-unit breakdown with UIC EVN codes when available */
  units?: TrainCompositionUnit[];
}

export interface PassengerGpsTelemetry {
  /** Rail-snapped latitude (never raw off-rail user coordinates) */
  lat: number;
  /** Rail-snapped longitude (never raw off-rail user coordinates) */
  lon: number;
  /** Fractional progress [0..1] along the train's rail track */
  alongFrac: number;
  /** Live speed in km/h (0 when stopped between stations), or null if unavailable */
  speedKmh: number | null;
  /** UTC ISO timestamp of the freshest contributing ping */
  updatedAt: string;
  /** Number of independent anonymous sessions currently sharing from this train */
  contributorCount: number;
}

export interface LiveTrainTelemetry {
  trainNumber: string;
  /** Signed delay in minutes: positive = late, 0 = on time, negative = early */
  delayMinutes: number | null;
  lat: number | null;
  lon: number | null;
  /** True ONLY when `lat`/`lon` came from a real live GPS receiver / VehiclePositions feed */
  isGpsLive?: boolean;
  /** Optional anonymous rail-snapped live GPS shared by passengers aboard this train (TTL 4 min) */
  passengerGps?: PassengerGpsTelemetry | null;
  /** Last confirmed passed/arrived GTFS stop_id when published by official live feed */
  confirmedStopId?: string | null;
  /** Last confirmed station name from HŽPP public status (e.g. "Nova Gradiška") */
  confirmedStopName?: string | null;
  /** Official HŽPP 5-digit station code when published */
  confirmedStationCode?: number | null;
  /** Official HŽPP status flag (e.g. "DEPARTURE_NOT_CONFIRMED") */
  liveStatus?: string | null;
  /** Official finished timestamp if HŽPP already marked the train arrived at destination */
  finishedAt?: string | null;
  /** Real-time rolling stock / train composition observed today (e.g. Končar 6112-109, 2044 + WLee) */
  composition?: TrainComposition | null;
  /** Accumulated confirmed stops for today's run, keyed by GTFS stopId */
  confirmedStops?: Record<string, ConfirmedStopRecord>;
  /** Ordered per-stop live arrival/departure updates (GTFS-RT TripUpdate style) */
  stopTimeUpdates?: LiveStopTimeUpdate[];
  provenance: DataProvenance;
  updatedAt: string;
  note?: string;
}

export type DayTypeBucket = 'weekday' | 'weekend';

export interface LearnedSegmentProfile {
  /** EWMA excess delay drift on (fromStopId -> toStopId) in minutes (+ slower, - faster) */
  deltaMin: number;
  /** Number of confirmed real transitions folded into this profile */
  samples: number;
}

export interface LearnedTrainProfile {
  /** EWMA typical running delay in minutes for this train number & day type */
  delayMin: number;
  /** Number of confirmed real runs folded into this profile */
  samples: number;
}

export interface LearnedProfilesBundle {
  dayType: DayTypeBucket;
  updatedAt: string | null;
  /** Keyed by "<fromStopId>|<toStopId>|<category>" (and optional "<fromStopId>|<toStopId>|*" fallback) */
  segments: Record<string, LearnedSegmentProfile>;
  /** Keyed by "<trainNumber>" */
  trains: Record<string, LearnedTrainProfile>;
}

export interface JourneyLeg {
  tripIndex: number;
  trainNumber: string;
  category: TrainCategory;
  routeName: string;
  fromStopIdx: number;
  toStopIdx: number;
  fromStopName: string;
  toStopName: string;
  depMin: number;
  arrMin: number;
  durationMin: number;
  stopCount: number;
  distanceKm: number;
  avgSpeedKmh: number;
  bikesAllowed: boolean;
  lowFloor: boolean;
  bikesStatus?: GtfsTriState;
  lowFloorStatus?: GtfsTriState;
  stopSliceIndices: number[];
  matchedAlerts: ServiceAlert[];
  hasReplacementBus: boolean;
  estimatedDelayMin: number;
}

export interface TransferInfo {
  stationIdx: number;
  stationName: string;
  scheduledWaitMin: number;
  effectiveWaitMin: number;
  risk: TransferRiskLevel;
  incomingDelayMin: number;
  affectedByBus: boolean;
  /** True when the outgoing train dwells >=3m at a branch junction specifically across the incoming train's arrival */
  isTimedConnection?: boolean;
}

export interface JourneyOption {
  id: string;
  legs: JourneyLeg[];
  transfers: TransferInfo[];
  depMin: number;
  arrMin: number;
  totalDurationMin: number;
  totalDistanceKm: number;
  avgSpeedKmh: number;
  worstTransferRisk: TransferRiskLevel | null;
  hasReplacementBus: boolean;
  hasDisruption: boolean;
}
