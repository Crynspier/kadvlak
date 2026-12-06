import { decodeHzppComposition } from './composition';
import {
  decodeGtfsRtFeedMessage,
  resolveGtfsRtEntitiesToTelemetry,
} from './gtfsRtProtobuf';
import type {
  LiveStopTimeUpdate,
  LiveTrainTelemetry,
  ScheduleBundle,
} from '../transit/types';

interface GtfsRtStopTimeEvent {
  delay?: number;
  time?: number | string;
}

interface GtfsRtStopTimeUpdate {
  stop_id?: string;
  stop_sequence?: number;
  arrival?: GtfsRtStopTimeEvent;
  departure?: GtfsRtStopTimeEvent;
}

interface GtfsRtEntity {
  trip_update?: {
    trip?: { trip_id?: string; route_id?: string };
    vehicle?: { id?: string; label?: string };
    delay?: number;
    stop_time_update?: GtfsRtStopTimeUpdate[];
  };
  vehicle?: {
    trip?: { trip_id?: string };
    vehicle?: { id?: string; label?: string };
    stop_id?: string;
    position?: { latitude?: number; longitude?: number };
  };
}

/**
 * Converts a GTFS-RT Unix epoch timestamp (seconds) into local Europe/Zagreb minutes since 00:00.
 */
function unixSecondsToZagrebMin(rawTime: number | string | undefined): number | null {
  if (rawTime === undefined || rawTime === null) return null;
  const sec = typeof rawTime === 'string' ? Number.parseInt(rawTime, 10) : rawTime;
  if (!Number.isFinite(sec) || sec <= 0) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Zagreb',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(sec * 1000));
    const hh = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10);
    const mm = Number.parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10);
    return (hh === 24 ? 0 : hh) * 60 + mm;
  } catch {
    return null;
  }
}

/**
 * Pure parser for GTFS-RT JSON payloads (supporting signed delays, early arrivals,
 * per-stop `stop_time_update` arrays, and `vehicle.stop_id` confirmations).
 */
export function parseGtfsRtJsonPayload(
  payload: { entity?: GtfsRtEntity[] },
  nowIso = new Date().toISOString(),
): Record<string, LiveTrainTelemetry> {
  const out: Record<string, LiveTrainTelemetry> = {};
  for (const ent of payload.entity ?? []) {
    const rawId = ent.trip_update?.trip?.trip_id || ent.vehicle?.trip?.trip_id;
    if (!rawId) continue;
    const trainNumber = rawId.replace(/\D/g, '') || rawId;
    const prev = out[trainNumber];

    const delaySec = ent.trip_update?.delay;
    let delayMinutes =
      typeof delaySec === 'number' ? Math.round(delaySec / 60) : prev?.delayMinutes ?? null;

    let stopTimeUpdates = prev?.stopTimeUpdates;
    const rawUpdates = ent.trip_update?.stop_time_update;
    if (Array.isArray(rawUpdates) && rawUpdates.length > 0) {
      const parsed: LiveStopTimeUpdate[] = [];
      for (const stu of rawUpdates) {
        const arrDelay =
          typeof stu.arrival?.delay === 'number' ? Math.round(stu.arrival.delay / 60) : null;
        const depDelay =
          typeof stu.departure?.delay === 'number' ? Math.round(stu.departure.delay / 60) : null;
        const actualArr = unixSecondsToZagrebMin(stu.arrival?.time);
        const actualDep = unixSecondsToZagrebMin(stu.departure?.time);
        if (
          arrDelay === null &&
          depDelay === null &&
          actualArr === null &&
          actualDep === null
        ) {
          continue;
        }
        parsed.push({
          ...(stu.stop_id ? { stopId: String(stu.stop_id) } : {}),
          ...(typeof stu.stop_sequence === 'number' ? { stopSequence: stu.stop_sequence } : {}),
          arrivalDelayMin: arrDelay,
          departureDelayMin: depDelay,
          actualArrivalMin: actualArr,
          actualDepartureMin: actualDep,
        });
      }
      if (parsed.length > 0) {
        stopTimeUpdates = parsed;
        if (delayMinutes === null) {
          const last = parsed[parsed.length - 1];
          delayMinutes = last.departureDelayMin ?? last.arrivalDelayMin ?? null;
        }
      }
    }

    const lat = ent.vehicle?.position?.latitude ?? prev?.lat ?? null;
    const lon = ent.vehicle?.position?.longitude ?? prev?.lon ?? null;
    const hasGps =
      typeof lat === 'number' &&
      typeof lon === 'number' &&
      Number.isFinite(lat) &&
      Number.isFinite(lon) &&
      lat >= 42 &&
      lat <= 47 &&
      lon >= 13 &&
      lon <= 20;
    const confirmedStopId = ent.vehicle?.stop_id ?? prev?.confirmedStopId ?? null;
    const rawVehicle =
      ent.trip_update?.vehicle?.label ||
      ent.trip_update?.vehicle?.id ||
      ent.vehicle?.vehicle?.label ||
      ent.vehicle?.vehicle?.id ||
      null;
    const composition = decodeHzppComposition(rawVehicle) ?? prev?.composition ?? null;

    out[trainNumber] = {
      trainNumber,
      delayMinutes,
      lat: hasGps ? lat : null,
      lon: hasGps ? lon : null,
      ...(hasGps ? { isGpsLive: true } : {}),
      ...(confirmedStopId ? { confirmedStopId } : {}),
      ...(composition ? { composition } : {}),
      ...(stopTimeUpdates ? { stopTimeUpdates } : {}),
      provenance: hasGps ? 'live_gps' : 'live_npt',
      updatedAt: nowIso,
    };
  }
  return out;
}

export interface RealtimeProvider {
  readonly name: string;
  readonly enabled: boolean;
  fetchAll(bundle?: ScheduleBundle | null): Promise<Record<string, LiveTrainTelemetry>>;
  fetchTrain(trainNumber: string, bundle?: ScheduleBundle | null): Promise<LiveTrainTelemetry | null>;
}

export class NullRealtimeProvider implements RealtimeProvider {
  readonly name = 'none';
  readonly enabled = false;

  async fetchAll(): Promise<Record<string, LiveTrainTelemetry>> {
    return {};
  }

  async fetchTrain(): Promise<LiveTrainTelemetry | null> {
    return null;
  }
}

export interface NptProviderConfig {
  feedUrl?: string;
  apiKey?: string;
  enabled?: boolean;
}

/**
 * Modular adapter for Croatia's National Access Point (NPT / promet-info.hr)
 * SIRI / GTFS-RT JSON bridge. Activates cleanly when NPT_FEED_URL + NPT_API_KEY
 * are configured via Cloudflare Worker secrets, with zero UI rewrite required.
 */
export class NptRealtimeProvider implements RealtimeProvider {
  readonly name = 'npt';
  readonly enabled: boolean;
  private readonly feedUrl: string;
  private readonly apiKey: string;

  constructor(config: NptProviderConfig) {
    this.feedUrl = (config.feedUrl || '').trim();
    this.apiKey = (config.apiKey || '').trim();
    this.enabled = Boolean(config.enabled && this.feedUrl);
  }

  async fetchAll(bundle?: ScheduleBundle | null): Promise<Record<string, LiveTrainTelemetry>> {
    if (!this.enabled) return {};
    try {
      const isProtobufUrl = /\.pb(\?|$)/i.test(this.feedUrl);
      const headers: Record<string, string> = {
        Accept: isProtobufUrl
          ? 'application/x-protobuf, application/octet-stream, application/json'
          : 'application/json, application/x-protobuf',
        'User-Agent': 'Kadvlak-NPT-Client/1.0',
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const res = await fetch(this.feedUrl, { headers });
      if (!res.ok) return {};
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (
        (isProtobufUrl || ct.includes('protobuf') || ct.includes('octet-stream')) &&
        !ct.includes('json')
      ) {
        if (!bundle) return {};
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length < 4) return {};
        const decoded = decodeGtfsRtFeedMessage(bytes);
        return resolveGtfsRtEntitiesToTelemetry(decoded.entities, bundle, new Date().toISOString());
      }
      const payload = (await res.json()) as { entity?: GtfsRtEntity[] };
      return parseGtfsRtJsonPayload(payload, new Date().toISOString());
    } catch {
      return {};
    }
  }

  async fetchTrain(
    trainNumber: string,
    bundle?: ScheduleBundle | null,
  ): Promise<LiveTrainTelemetry | null> {
    if (!this.enabled) return null;
    const all = await this.fetchAll(bundle);
    return all[trainNumber.trim()] ?? null;
  }
}

export function createRealtimeProvider(env: {
  NPT_PROVIDER_ENABLED?: string;
  NPT_FEED_URL?: string;
  NPT_API_KEY?: string;
}): RealtimeProvider {
  if (env.NPT_PROVIDER_ENABLED === 'true' && env.NPT_FEED_URL) {
    return new NptRealtimeProvider({
      enabled: true,
      feedUrl: env.NPT_FEED_URL,
      apiKey: env.NPT_API_KEY,
    });
  }
  return new NullRealtimeProvider();
}
