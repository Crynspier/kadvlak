import type { BusBoardingPoint, DailyBusSubRoute } from './types';

/**
 * Encodes an array of [lon, lat] coordinates into a compact Google Polyline5 string (~1.1 m precision).
 * Zero dependencies; compatible with both Node scripts and Cloudflare Workers.
 */
export function encodePolyline5(coords: [number, number][]): string {
  let prevLat = 0;
  let prevLon = 0;
  let out = '';

  const encodeVal = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };

  for (const [lon, lat] of coords) {
    const iLat = Math.round(lat * 1e5);
    const iLon = Math.round(lon * 1e5);
    encodeVal(iLat - prevLat);
    encodeVal(iLon - prevLon);
    prevLat = iLat;
    prevLon = iLon;
  }

  return out;
}

/**
 * Decodes a Google Polyline5 string back into [lon, lat][] coordinates.
 */
export function decodePolyline5(encoded: string): [number, number][] {
  const coords: [number, number][] = [];
  let idx = 0;
  let lat = 0;
  let lon = 0;

  while (idx < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(idx++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && idx < encoded.length);
    const dLat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(idx++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && idx < encoded.length);
    const dLon = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lon += dLon;

    coords.push([Math.round(lon) / 1e5, Math.round(lat) / 1e5]);
  }

  return coords;
}

interface StoredDailySubRouteV2 {
  t: string[];
  ids: string[];
  n?: string[];
  pl: string;
  pts?: BusBoardingPoint[];
  km?: number;
  min?: number;
}

interface StoredBusRouteV2 {
  v: 2;
  pl?: string;
  pts?: BusBoardingPoint[];
  subs?: StoredDailySubRouteV2[];
}

/**
 * Serializes high-resolution bus geometry + boarding anchors (and optional daily-digest sub-routes)
 * for compact storage in D1 TEXT columns.
 */
export function serializeBusRouteForStorage(
  coords?: [number, number][],
  stopPoints?: BusBoardingPoint[],
  subRoutes?: DailyBusSubRoute[],
): string {
  const payload: StoredBusRouteV2 = {
    v: 2,
    ...(coords && coords.length >= 2 ? { pl: encodePolyline5(coords) } : {}),
    ...(stopPoints && stopPoints.length > 0 ? { pts: stopPoints } : {}),
    ...(subRoutes && subRoutes.length > 0
      ? {
          subs: subRoutes
            .filter((s) => s.busRouteCoords.length >= 2 && s.corridorStopIds.length >= 2)
            .map((s) => ({
              t: s.trainNumbers,
              ids: s.corridorStopIds,
              ...(s.corridorStopNames && s.corridorStopNames.length > 0
                ? { n: s.corridorStopNames }
                : {}),
              pl: encodePolyline5(s.busRouteCoords),
              ...(s.busStopPoints && s.busStopPoints.length > 0 ? { pts: s.busStopPoints } : {}),
              ...(s.busDistanceKm !== undefined ? { km: s.busDistanceKm } : {}),
              ...(s.busDurationMin !== undefined ? { min: s.busDurationMin } : {}),
            })),
        }
      : {}),
  };
  return JSON.stringify(payload);
}

/**
 * Deserializes bus route storage from D1 — supports both compact v2 polyline payloads
 * (including multi-corridor daily sub-routes) and legacy v1 raw `[lon, lat][]` JSON arrays
 * without requiring a DB migration.
 */
export function deserializeBusRouteFromStorage(raw: unknown): {
  coords?: [number, number][];
  stopPoints?: BusBoardingPoint[];
  subRoutes?: DailyBusSubRoute[];
  version: number;
} {
  if (!raw) return { version: 0 };
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed)) {
      return parsed.length >= 2
        ? { coords: parsed as [number, number][], version: 1 }
        : { version: 1 };
    }
    if (parsed && typeof parsed === 'object' && parsed.v === 2) {
      const coords =
        typeof parsed.pl === 'string' && parsed.pl.length > 0
          ? decodePolyline5(parsed.pl)
          : undefined;
      const stopPoints = Array.isArray(parsed.pts)
        ? (parsed.pts as BusBoardingPoint[])
        : undefined;
      let subRoutes: DailyBusSubRoute[] | undefined;
      if (Array.isArray(parsed.subs)) {
        const decoded: DailyBusSubRoute[] = [];
        for (const item of parsed.subs as StoredDailySubRouteV2[]) {
          if (!item || typeof item.pl !== 'string' || !Array.isArray(item.ids)) continue;
          const sc = decodePolyline5(item.pl);
          if (sc.length < 2 || item.ids.length < 2) continue;
          decoded.push({
            trainNumbers: Array.isArray(item.t) ? item.t.map(String) : [],
            corridorStopIds: item.ids.map(String),
            ...(Array.isArray(item.n) ? { corridorStopNames: item.n.map(String) } : {}),
            busRouteCoords: sc,
            ...(Array.isArray(item.pts) && item.pts.length > 0 ? { busStopPoints: item.pts } : {}),
            ...(typeof item.km === 'number' ? { busDistanceKm: item.km } : {}),
            ...(typeof item.min === 'number' ? { busDurationMin: item.min } : {}),
          });
        }
        if (decoded.length > 0) subRoutes = decoded;
      }
      return {
        ...(coords && coords.length >= 2 ? { coords } : {}),
        ...(stopPoints && stopPoints.length > 0 ? { stopPoints } : {}),
        ...(subRoutes ? { subRoutes } : {}),
        version: 2,
      };
    }
  } catch {
    // Ignore malformed JSON
  }
  return { version: 0 };
}
