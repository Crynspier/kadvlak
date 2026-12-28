import { decodeHzppComposition } from './composition';
import type { LiveStopTimeUpdate, LiveTrainTelemetry, ScheduleBundle } from '../transit/types';
import { isTripActiveOnDate, parseDateStr } from '../transit/calendar';

export const BAGUETTE_HZPP_TRIP_UPDATES_URL =
  'https://rt.gtfs.baguette.pirnet.si/gtfs-rt/HZPP/trip_updates.pb';

const UTF8 = new TextDecoder();

class ProtoReader {
  private readonly view: DataView;
  pos = 0;
  readonly end: number;

  constructor(
    private readonly buf: Uint8Array,
    start = 0,
    end = buf.length,
  ) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = start;
    this.end = end;
  }

  readVarint(): number {
    let result = 0;
    let shift = 0;
    while (this.pos < this.end) {
      const b = this.buf[this.pos++];
      if (shift < 32) {
        result |= (b & 0x7f) << shift;
      } else {
        // Safely accumulate >32-bit unsigned timestamps (up to 53 bits)
        result += (b & 0x7f) * 2 ** shift;
      }
      if ((b & 0x80) === 0) {
        return shift < 32 ? result >>> 0 : result;
      }
      shift += 7;
      if (shift > 63) break;
    }
    return result;
  }

  /** Decodes a protobuf signed int32 (stored as 64-bit two's complement varint when negative) */
  readInt32(): number {
    let low = 0;
    let shift = 0;
    while (this.pos < this.end) {
      const b = this.buf[this.pos++];
      if (shift < 32) {
        low |= (b & 0x7f) << shift;
      }
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 63) break;
    }
    return low | 0; // signed 32-bit integer
  }

  readFloat32(): number {
    if (this.pos + 4 > this.end) {
      this.pos = this.end;
      return 0;
    }
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readString(len: number): string {
    const end = Math.min(this.end, this.pos + len);
    const str = UTF8.decode(this.buf.subarray(this.pos, end));
    this.pos = end;
    return str;
  }

  subReader(len: number): ProtoReader {
    const start = this.pos;
    const end = Math.min(this.end, start + len);
    this.pos = end;
    return new ProtoReader(this.buf, start, end);
  }

  skip(wireType: number): void {
    if (wireType === 0) {
      this.readVarint();
    } else if (wireType === 1) {
      this.pos = Math.min(this.end, this.pos + 8);
    } else if (wireType === 2) {
      const len = this.readVarint();
      this.pos = Math.min(this.end, this.pos + len);
    } else if (wireType === 5) {
      this.pos = Math.min(this.end, this.pos + 4);
    } else {
      this.pos = this.end;
    }
  }
}

export interface DecodedGtfsRtEntity {
  id: string;
  tripId: string | null;
  startDate: string | null;
  delaySec: number | null;
  stopUpdates: Array<{
    stopSequence: number | null;
    stopId: string | null;
    arrivalDelaySec: number | null;
    arrivalTimeUnix: number | null;
    departureDelaySec: number | null;
    departureTimeUnix: number | null;
  }>;
  vehicleId: string | null;
  vehicleLabel: string | null;
  lat: number | null;
  lon: number | null;
  vehicleStopId: string | null;
}

function readStopTimeEvent(r: ProtoReader): { delay: number | null; time: number | null } {
  let delay: number | null = null;
  let time: number | null = null;
  while (r.pos < r.end) {
    const tag = r.readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) delay = r.readInt32();
    else if (field === 2 && wire === 0) time = r.readVarint();
    else r.skip(wire);
  }
  return { delay, time };
}

function readTripDescriptor(r: ProtoReader): { tripId: string | null; startDate: string | null } {
  let tripId: string | null = null;
  let startDate: string | null = null;
  while (r.pos < r.end) {
    const tag = r.readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) tripId = r.readString(r.readVarint());
    else if (field === 3 && wire === 2) startDate = r.readString(r.readVarint());
    else r.skip(wire);
  }
  return { tripId, startDate };
}

function readVehicleDescriptor(r: ProtoReader): { id: string | null; label: string | null } {
  let id: string | null = null;
  let label: string | null = null;
  while (r.pos < r.end) {
    const tag = r.readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) id = r.readString(r.readVarint());
    else if (field === 2 && wire === 2) label = r.readString(r.readVarint());
    else r.skip(wire);
  }
  return { id, label };
}

function readPosition(r: ProtoReader): { lat: number | null; lon: number | null } {
  let lat: number | null = null;
  let lon: number | null = null;
  while (r.pos < r.end) {
    const tag = r.readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 5) lat = r.readFloat32();
    else if (field === 2 && wire === 5) lon = r.readFloat32();
    else r.skip(wire);
  }
  return { lat, lon };
}

/**
 * Zero-dependency binary GTFS-RT 2.0 Protobuf decoder supporting both `TripUpdate`
 * (delays, per-stop updates, vehicle rolling-stock composition) and `VehiclePosition`
 * (live GPS lat/lon — ready immediately once HŽPP / NPT exposes a VehiclePositions feed).
 */
export function decodeGtfsRtFeedMessage(bytes: Uint8Array): {
  timestampUnix: number | null;
  entities: DecodedGtfsRtEntity[];
} {
  const root = new ProtoReader(bytes);
  let timestampUnix: number | null = null;
  const entities: DecodedGtfsRtEntity[] = [];

  while (root.pos < root.end) {
    const tag = root.readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;

    if (field === 1 && wire === 2) {
      // FeedHeader
      const hdr = root.subReader(root.readVarint());
      while (hdr.pos < hdr.end) {
        const ht = hdr.readVarint();
        const hf = ht >>> 3;
        const hw = ht & 7;
        if (hf === 3 && hw === 0) timestampUnix = hdr.readVarint();
        else hdr.skip(hw);
      }
    } else if (field === 2 && wire === 2) {
      // FeedEntity
      const entReader = root.subReader(root.readVarint());
      const ent: DecodedGtfsRtEntity = {
        id: '',
        tripId: null,
        startDate: null,
        delaySec: null,
        stopUpdates: [],
        vehicleId: null,
        vehicleLabel: null,
        lat: null,
        lon: null,
        vehicleStopId: null,
      };
      while (entReader.pos < entReader.end) {
        const et = entReader.readVarint();
        const ef = et >>> 3;
        const ew = et & 7;
        if (ef === 1 && ew === 2) {
          ent.id = entReader.readString(entReader.readVarint());
        } else if (ef === 3 && ew === 2) {
          // TripUpdate
          const tu = entReader.subReader(entReader.readVarint());
          while (tu.pos < tu.end) {
            const tt = tu.readVarint();
            const tf = tt >>> 3;
            const tw = tt & 7;
            if (tf === 1 && tw === 2) {
              const td = readTripDescriptor(tu.subReader(tu.readVarint()));
              if (td.tripId) ent.tripId = td.tripId;
              if (td.startDate) ent.startDate = td.startDate;
            } else if (tf === 2 && tw === 2) {
              // StopTimeUpdate
              const stu = tu.subReader(tu.readVarint());
              let stopSequence: number | null = null;
              let stopId: string | null = null;
              let arrivalDelaySec: number | null = null;
              let arrivalTimeUnix: number | null = null;
              let departureDelaySec: number | null = null;
              let departureTimeUnix: number | null = null;
              while (stu.pos < stu.end) {
                const st = stu.readVarint();
                const sf = st >>> 3;
                const sw = st & 7;
                if (sf === 1 && sw === 0) stopSequence = stu.readVarint();
                else if (sf === 2 && sw === 2) {
                  const ev = readStopTimeEvent(stu.subReader(stu.readVarint()));
                  arrivalDelaySec = ev.delay;
                  arrivalTimeUnix = ev.time;
                } else if (sf === 3 && sw === 2) {
                  const ev = readStopTimeEvent(stu.subReader(stu.readVarint()));
                  departureDelaySec = ev.delay;
                  departureTimeUnix = ev.time;
                } else if (sf === 4 && sw === 2) {
                  stopId = stu.readString(stu.readVarint());
                } else {
                  stu.skip(sw);
                }
              }
              ent.stopUpdates.push({
                stopSequence,
                stopId,
                arrivalDelaySec,
                arrivalTimeUnix,
                departureDelaySec,
                departureTimeUnix,
              });
            } else if (tf === 3 && tw === 2) {
              const vd = readVehicleDescriptor(tu.subReader(tu.readVarint()));
              if (vd.id) ent.vehicleId = vd.id;
              if (vd.label) ent.vehicleLabel = vd.label;
            } else if (tf === 5 && tw === 0) {
              ent.delaySec = tu.readInt32();
            } else {
              tu.skip(tw);
            }
          }
        } else if (ef === 4 && ew === 2) {
          // VehiclePosition
          const vp = entReader.subReader(entReader.readVarint());
          while (vp.pos < vp.end) {
            const vt = vp.readVarint();
            const vf = vt >>> 3;
            const vw = vt & 7;
            if (vf === 1 && vw === 2) {
              const td = readTripDescriptor(vp.subReader(vp.readVarint()));
              if (td.tripId && !ent.tripId) ent.tripId = td.tripId;
              if (td.startDate && !ent.startDate) ent.startDate = td.startDate;
            } else if (vf === 2 && vw === 2) {
              const pos = readPosition(vp.subReader(vp.readVarint()));
              if (pos.lat !== null && pos.lon !== null) {
                ent.lat = pos.lat;
                ent.lon = pos.lon;
              }
            } else if (vf === 7 && vw === 2) {
              ent.vehicleStopId = vp.readString(vp.readVarint());
            } else if (vf === 8 && vw === 2) {
              const vd = readVehicleDescriptor(vp.subReader(vp.readVarint()));
              if (vd.id && !ent.vehicleId) ent.vehicleId = vd.id;
              if (vd.label && !ent.vehicleLabel) ent.vehicleLabel = vd.label;
            } else {
              vp.skip(vw);
            }
          }
        } else {
          entReader.skip(ew);
        }
      }
      entities.push(ent);
    } else {
      root.skip(wire);
    }
  }

  return { timestampUnix, entities };
}

function unixSecToZagrebMin(sec: number | null): number | null {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return null;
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
 * Resolves decoded GTFS-RT entities against our `ScheduleBundle` (using exact GTFS `trip_id` stem first,
 * then `(startDate, originDepHH:MM, stopId)` fallback) into `Record<trainNumber, LiveTrainTelemetry>`.
 */
export function resolveGtfsRtEntitiesToTelemetry(
  entities: DecodedGtfsRtEntity[],
  bundle: ScheduleBundle,
  nowIso = new Date().toISOString(),
): Record<string, LiveTrainTelemetry> {
  const out: Record<string, LiveTrainTelemetry> = {};
  if (!entities.length) return out;

  // Index trips by canonical GTFS trip_id stem (`i-tr1052`) for O(1) lookup
  const trainNumByStem = new Map<string, string>();
  const stopIdxById = new Map<string, number>();
  for (let i = 0; i < bundle.stops.length; i++) {
    stopIdxById.set(bundle.stops[i].id, i);
  }
  for (const trip of bundle.trips) {
    if (trip.id) {
      trainNumByStem.set(trip.id, trip.n);
    }
  }

  for (const ent of entities) {
    let trainNumber: string | null = null;
    if (ent.tripId) {
      const stem = ent.tripId.replace(/_\d+$/, '');
      trainNumber = trainNumByStem.get(stem) ?? trainNumByStem.get(ent.tripId) ?? null;
    }

    // Fallback: match by Baguette entity id prefix `YYYYMMDD_HH:MM_...` + stop_id
    if (!trainNumber && ent.id) {
      const m = ent.id.match(/^(\d{4})(\d{2})(\d{2})_(\d{2}):(\d{2})_/);
      const firstStopId = ent.stopUpdates[0]?.stopId ?? ent.vehicleStopId;
      if (m && firstStopId) {
        const dateStr = `${m[1]}-${m[2]}-${m[3]}`;
        const depMin = Number.parseInt(m[4], 10) * 60 + Number.parseInt(m[5], 10);
        const stopIdx = stopIdxById.get(firstStopId);
        if (stopIdx !== undefined) {
          const { dateNum, weekdayBit } = parseDateStr(dateStr);
          const matched = bundle.trips.find(
            (t) =>
              t.d[0] === depMin &&
              t.s.includes(stopIdx) &&
              isTripActiveOnDate(t, dateNum, weekdayBit),
          );
          if (matched) trainNumber = matched.n;
        }
      }
    }

    if (!trainNumber) continue;

    const lastStu = ent.stopUpdates[ent.stopUpdates.length - 1];
    const delaySec =
      ent.delaySec ??
      lastStu?.departureDelaySec ??
      lastStu?.arrivalDelaySec ??
      null;
    const delayMinutes = delaySec !== null ? Math.round(delaySec / 60) : null;
    const confirmedStopId = ent.vehicleStopId ?? lastStu?.stopId ?? null;
    const confirmedStopIdx = confirmedStopId ? stopIdxById.get(confirmedStopId) : undefined;
    const confirmedStopName =
      confirmedStopIdx !== undefined ? bundle.stops[confirmedStopIdx]?.name ?? null : null;

    const stopTimeUpdates: LiveStopTimeUpdate[] = [];
    for (const s of ent.stopUpdates) {
      const arrD = s.arrivalDelaySec !== null ? Math.round(s.arrivalDelaySec / 60) : null;
      const depD = s.departureDelaySec !== null ? Math.round(s.departureDelaySec / 60) : null;
      const arrT = unixSecToZagrebMin(s.arrivalTimeUnix);
      const depT = unixSecToZagrebMin(s.departureTimeUnix);
      if (arrD === null && depD === null && arrT === null && depT === null) continue;
      stopTimeUpdates.push({
        ...(s.stopId ? { stopId: s.stopId } : {}),
        ...(s.stopSequence !== null ? { stopSequence: s.stopSequence } : {}),
        arrivalDelayMin: arrD,
        departureDelayMin: depD,
        actualArrivalMin: arrT,
        actualDepartureMin: depT,
      });
    }

    // Prefer `vehicleId` when it carries full 12-digit UIC EVN codes alongside coach labels
    // (e.g. "917811420095,1142-009;617939900040,ABeelmt;..."), falling back to `vehicleLabel`.
    const rawCompLabel =
      ent.vehicleId && /\b\d{12}\b/.test(ent.vehicleId)
        ? ent.vehicleId
        : ent.vehicleLabel || ent.vehicleId;
    const composition = decodeHzppComposition(rawCompLabel);
    const hasGps =
      typeof ent.lat === 'number' &&
      typeof ent.lon === 'number' &&
      Number.isFinite(ent.lat) &&
      Number.isFinite(ent.lon) &&
      ent.lat >= 42 &&
      ent.lat <= 47 &&
      ent.lon >= 13 &&
      ent.lon <= 20;

    const prev = out[trainNumber];
    const mergedDelay = delayMinutes ?? prev?.delayMinutes ?? null;
    const mergedLat = hasGps ? ent.lat : prev?.lat ?? null;
    const mergedLon = hasGps ? ent.lon : prev?.lon ?? null;
    const mergedHasGps = Boolean(hasGps || prev?.isGpsLive);
    const mergedStopId = confirmedStopId ?? prev?.confirmedStopId ?? null;
    const mergedStopName = confirmedStopName ?? prev?.confirmedStopName ?? null;
    const mergedComposition = composition ?? prev?.composition ?? null;
    const mergedStopUpdates =
      stopTimeUpdates.length > 0 ? stopTimeUpdates : prev?.stopTimeUpdates ?? [];

    out[trainNumber] = {
      trainNumber,
      delayMinutes: mergedDelay,
      lat: mergedLat,
      lon: mergedLon,
      ...(mergedHasGps ? { isGpsLive: true } : {}),
      ...(mergedStopId ? { confirmedStopId: mergedStopId } : {}),
      ...(mergedStopName ? { confirmedStopName: mergedStopName } : {}),
      ...(mergedComposition ? { composition: mergedComposition } : {}),
      ...(mergedStopUpdates.length > 0 ? { stopTimeUpdates: mergedStopUpdates } : {}),
      provenance: mergedHasGps ? 'live_gps' : 'live_gtfs_rt',
      updatedAt: nowIso,
    };
  }

  return out;
}

/**
 * Fetches Baguette's public GTFS-RT `trip_updates.pb` (used strictly as optional rolling-stock
 * enrichment + graceful backup when HŽPP's primary endpoint is unreachable).
 */
export async function fetchBaguetteHzppTripUpdates(
  bundle: ScheduleBundle,
  url = BAGUETTE_HZPP_TRIP_UPDATES_URL,
  timeoutMs = 3000,
): Promise<Record<string, LiveTrainTelemetry>> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/x-protobuf',
          'User-Agent': 'Kadvlak/1.0 (+https://kadvlak.pages.dev)',
        },
        signal: controller.signal,
      });
      if (!res.ok) return {};
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length < 4) return {};
      const decoded = decodeGtfsRtFeedMessage(bytes);
      return resolveGtfsRtEntitiesToTelemetry(decoded.entities, bundle, new Date().toISOString());
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return {};
  }
}
