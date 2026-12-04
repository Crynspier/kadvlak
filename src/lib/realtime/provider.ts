import type { LiveTrainTelemetry } from '../transit/types';

export interface RealtimeProvider {
  readonly name: string;
  readonly enabled: boolean;
  fetchAll(): Promise<Record<string, LiveTrainTelemetry>>;
  fetchTrain(trainNumber: string): Promise<LiveTrainTelemetry | null>;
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

  async fetchAll(): Promise<Record<string, LiveTrainTelemetry>> {
    if (!this.enabled) return {};
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': 'Kadvlak-NPT-Client/1.0',
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const res = await fetch(this.feedUrl, { headers });
      if (!res.ok) return {};
      const payload = (await res.json()) as {
        entity?: Array<{
          trip_update?: {
            trip?: { trip_id?: string; route_id?: string };
            delay?: number;
          };
          vehicle?: {
            trip?: { trip_id?: string };
            position?: { latitude?: number; longitude?: number };
          };
        }>;
      };

      const nowIso = new Date().toISOString();
      const out: Record<string, LiveTrainTelemetry> = {};
      for (const ent of payload.entity ?? []) {
        const rawId = ent.trip_update?.trip?.trip_id || ent.vehicle?.trip?.trip_id;
        if (!rawId) continue;
        const trainNumber = rawId.replace(/\D/g, '') || rawId;
        const prev = out[trainNumber];
        const delaySec = ent.trip_update?.delay;
        const delayMinutes =
          typeof delaySec === 'number' ? Math.round(delaySec / 60) : prev?.delayMinutes ?? null;
        const lat = ent.vehicle?.position?.latitude ?? prev?.lat ?? null;
        const lon = ent.vehicle?.position?.longitude ?? prev?.lon ?? null;

        out[trainNumber] = {
          trainNumber,
          delayMinutes,
          lat,
          lon,
          provenance: 'live_npt',
          updatedAt: nowIso,
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  async fetchTrain(trainNumber: string): Promise<LiveTrainTelemetry | null> {
    if (!this.enabled) return null;
    const all = await this.fetchAll();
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
