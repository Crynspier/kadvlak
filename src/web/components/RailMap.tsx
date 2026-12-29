import { useEffect, useMemo, useRef, useState } from 'react';
import { Map as MapIcon, X } from 'lucide-react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';

function isWebGlAvailable(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    const gl =
      canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) ||
      canvas.getContext('webgl', { failIfMajorPerformanceCaveat: false });
    if (!gl) return false;
    const ext = (gl as WebGLRenderingContext).getExtension?.('WEBGL_lose_context');
    ext?.loseContext();
    return true;
  } catch {
    return false;
  }
}
import type { ActiveMapTrain } from '../../lib/transit/position';
import {
  classifyPunctuality,
  formatPunctualityText,
  getPunctualityPalette,
} from '../../lib/transit/punctuality';
import type {
  BusBoardingPoint,
  RailNetworkGeoJSON,
  TransferRiskLevel,
} from '../../lib/transit/types';
import type { Theme } from '../context/AppContext';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function approxDistMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * 111_320;
  const dLon = (lon2 - lon1) * 111_320 * Math.cos(((lat1 + lat2) * Math.PI) / 360);
  return Math.hypot(dLat, dLon);
}

export interface MapRouteStop {
  id: string;
  name: string;
  lat: number;
  lon: number;
  timeLabel?: string;
  status?: 'passed' | 'current' | 'upcoming';
  /** True when this stop was officially confirmed on today's run */
  confirmed?: boolean;
  /** Signed delay in minutes observed/estimated at this stop */
  delayMin?: number | null;
  isEndpoint?: boolean;
  outOfScope?: boolean;
}

export interface MapTransferStop {
  lat: number;
  lon: number;
  name: string;
  label: string;
  risk: TransferRiskLevel;
}

type GeoJsonCollection = {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    properties: Record<string, unknown>;
    geometry:
      | { type: 'Point'; coordinates: [number, number] }
      | { type: 'LineString'; coordinates: [number, number][] };
  }>;
};

export interface MapNetworkStop {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

export interface RailMapProps {
  theme: Theme;
  railNetwork: RailNetworkGeoJSON | null;
  trains: ActiveMapTrain[];
  stops?: MapRouteStop[];
  /** Optional full station catalog rendered ONLY when zoomed in (minzoom 10.5) so whole-country view stays uncluttered */
  networkStops?: MapNetworkStop[];
  /** Primary highlighted route segments (animated directional flow in Railway Cobalt Blue) */
  highlightLines?: [number, number][][];
  /** Secondary out-of-interest or suspended rail segments (muted dashed slate) */
  contextLines?: [number, number][][];
  /** Live remaining approach track of a connecting train heading toward the transfer station (teal, shrinks as train approaches) */
  approachLines?: [number, number][][];
  /** Temporary replacement bus road routes (animated Amber side-by-side with muted rail) */
  busLines?: [number, number][][];
  /** Exact per-stop replacement bus boarding points (forecourt vs main-road highway pickup) */
  busBoardingPoints?: BusBoardingPoint[];
  /** Convenience single-line alias for highlightLines */
  highlightCoords?: [number, number][];
  /** Change this key only when bounds should refit (prevents jitter during 1s live motion!) */
  fitKey?: string;
  transferStops?: MapTransferStop[];
  /** Last passed/current stop estimated from schedule + cumulative delay (grey ring) */
  lastStopCoord?: { lon: number; lat: number; name: string; confirmed?: boolean; delayMin?: number | null } | null;
  /** Last stop officially confirmed by a live feed (colored ring matching its punctuality; may match or precede lastStopCoord) */
  confirmedStopCoord?: {
    lon: number;
    lat: number;
    name: string;
    delayMin?: number | null;
    /** True when the train passed through this kolodvor without stopping (renders its own dot + label!) */
    isPassing?: boolean;
  } | null;
  userLocation?: { lat: number; lon: number } | null;
  center?: [number, number];
  zoom?: number;
  heightClass?: string;
  onSelectTrain?: (train: ActiveMapTrain) => void;
  onSelectStop?: (stopId: string) => void;
  onOpenStation?: (stopId: string) => void;
  onClearSelection?: () => void;
  selectedTrainNumber?: string | null;
  showLegend?: boolean;
  hasContextLegend?: boolean;
  hasBusRouteLegend?: boolean;
  hasApproachLegend?: boolean;
  approachLegendLabel?: string;
  lang?: 'hr' | 'en';
}

const STYLE_URLS: Record<Theme, string> = {
  dark: 'https://tiles.openfreemap.org/styles/dark',
  light: 'https://tiles.openfreemap.org/styles/positron',
};

const EMPTY_LINES: [number, number][][] = [];
const EMPTY_STOPS: MapRouteStop[] = [];
const EMPTY_NETWORK_STOPS: MapNetworkStop[] = [];
const EMPTY_BOARDING: BusBoardingPoint[] = [];
const EMPTY_TRANSFERS: MapTransferStop[] = [];

// Forward directional dash animation frames (moves along coordinate order origin -> destination)
const DASH_FRAMES: number[][] = [
  [0, 3, 2.5],
  [0.5, 3, 2],
  [1, 3, 1.5],
  [1.5, 3, 1],
  [2, 3, 0.5],
  [2.5, 3, 0],
  [0, 0.5, 2.5, 2.5],
  [0, 1, 2.5, 2],
  [0, 1.5, 2.5, 1.5],
  [0, 2, 2.5, 1],
  [0, 2.5, 2.5, 0.5],
];

function buildRailNetworkData(net: RailNetworkGeoJSON | null): GeoJsonCollection {
  return net
    ? {
        type: 'FeatureCollection',
        features: net.features.map((f) => ({
          type: 'Feature',
          properties: f.properties,
          geometry: f.geometry,
        })),
      }
    : { type: 'FeatureCollection', features: [] };
}

function buildLinesData(lines: [number, number][][]): GeoJsonCollection {
  return {
    type: 'FeatureCollection',
    features: lines
      .filter((line) => line.length >= 2)
      .map((coordinates) => ({
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates },
      })),
  };
}

function buildStopsAndBoardingData(
  curStops: MapRouteStop[],
  curBoardingPoints: BusBoardingPoint[],
  curTransferStops: MapTransferStop[] = [],
): {
  stopsData: GeoJsonCollection;
  busConnectorData: GeoJsonCollection;
  busBoardingData: GeoJsonCollection;
} {
  const boardingByStopId = new Map<string, BusBoardingPoint>();
  for (const bp of curBoardingPoints) {
    boardingByStopId.set(bp.stopId, bp);
  }

  const stopsData: GeoJsonCollection = {
    type: 'FeatureCollection',
    features: curStops.map((s) => {
      const bp = boardingByStopId.get(s.id);
      const status = s.outOfScope ? 'out' : s.status ?? 'upcoming';
      const isConfirmedReached = Boolean(
        s.confirmed && (status === 'passed' || status === 'current'),
      );
      const visualTone =
        status === 'out'
          ? 'out'
          : isConfirmedReached
            ? classifyPunctuality(s.delayMin, true, false)
            : status;
      const overlapsTransferHub = curTransferStops.some(
        (tr) =>
          tr.name === s.name || approxDistMeters(tr.lat, tr.lon, s.lat, s.lon) < 180,
      );
      return {
        type: 'Feature',
        properties: {
          id: s.id,
          name: s.name,
          timeLabel: s.timeLabel ?? '',
          busNote: bp?.note ?? '',
          busMode: bp?.mode ?? '',
          status,
          visualTone,
          confirmed: isConfirmedReached ? 1 : 0,
          delayMin: typeof s.delayMin === 'number' ? s.delayMin : '',
          isEndpoint: s.isEndpoint ? 1 : 0,
          hideLabel: overlapsTransferHub ? 1 : 0,
        },
        geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      };
    }),
  };

  const railStopById = new Map(curStops.map((s) => [s.id, s]));
  const displacedBoarding = curBoardingPoints.filter((bp) => {
    const rs = railStopById.get(bp.stopId);
    if (!rs) return bp.mode === 'main_road';
    return approxDistMeters(rs.lat, rs.lon, bp.lat, bp.lon) > 65;
  });

  const busConnectorData: GeoJsonCollection = {
    type: 'FeatureCollection',
    features: displacedBoarding
      .map((bp) => {
        const rs = railStopById.get(bp.stopId);
        if (!rs) return null;
        return {
          type: 'Feature' as const,
          properties: { name: bp.stopName },
          geometry: {
            type: 'LineString' as const,
            coordinates: [
              [rs.lon, rs.lat],
              [bp.lon, bp.lat],
            ] as [number, number][],
          },
        };
      })
      .filter((f): f is NonNullable<typeof f> => f !== null),
  };

  const busBoardingData: GeoJsonCollection = {
    type: 'FeatureCollection',
    features: displacedBoarding.map((bp) => ({
      type: 'Feature',
      properties: {
        stopId: bp.stopId,
        name: bp.stopName,
        label: `Bus · ${bp.stopName}`,
        note: bp.note ?? '',
        mode: bp.mode,
      },
      geometry: { type: 'Point', coordinates: [bp.lon, bp.lat] },
    })),
  };

  return { stopsData, busConnectorData, busBoardingData };
}

function buildTransferData(curTransfers: MapTransferStop[]): GeoJsonCollection {
  return {
    type: 'FeatureCollection',
    features: curTransfers.map((tr) => ({
      type: 'Feature',
      properties: {
        name: tr.name,
        label: tr.label,
        risk: tr.risk,
      },
      geometry: { type: 'Point', coordinates: [tr.lon, tr.lat] },
    })),
  };
}

function buildNetworkStopsData(curStops: MapNetworkStop[]): GeoJsonCollection {
  return {
    type: 'FeatureCollection',
    features: curStops.map((st) => ({
      type: 'Feature',
      properties: {
        id: st.id,
        name: st.name,
        lat: st.lat,
        lon: st.lon,
      },
      geometry: { type: 'Point', coordinates: [st.lon, st.lat] },
    })),
  };
}

function buildLastStopData(
  curLastStop?: { lon: number; lat: number; name: string; confirmed?: boolean; delayMin?: number | null } | null,
  curConfirmedStop?: {
    lon: number;
    lat: number;
    name: string;
    delayMin?: number | null;
    isPassing?: boolean;
  } | null,
): GeoJsonCollection {
  const features: GeoJsonCollection['features'] = [];
  const sameAsConfirmed = Boolean(
    curLastStop &&
      curConfirmedStop &&
      (curLastStop.name === curConfirmedStop.name ||
        approxDistMeters(
          curLastStop.lat,
          curLastStop.lon,
          curConfirmedStop.lat,
          curConfirmedStop.lon,
        ) < 25),
  );

  if (curLastStop && !sameAsConfirmed) {
    const tone = curLastStop.confirmed
      ? classifyPunctuality(curLastStop.delayMin, true, false)
      : 'estimated';
    features.push({
      type: 'Feature',
      properties: {
        name: curLastStop.name,
        confirmed: curLastStop.confirmed ? 1 : 0,
        isPassing: 0,
        delayMin: typeof curLastStop.delayMin === 'number' ? curLastStop.delayMin : '',
        tone,
      },
      geometry: { type: 'Point', coordinates: [curLastStop.lon, curLastStop.lat] },
    });
  }

  if (curConfirmedStop) {
    features.push({
      type: 'Feature',
      properties: {
        name: curConfirmedStop.name,
        confirmed: 1,
        isPassing: curConfirmedStop.isPassing ? 1 : 0,
        delayMin: typeof curConfirmedStop.delayMin === 'number' ? curConfirmedStop.delayMin : '',
        tone: classifyPunctuality(curConfirmedStop.delayMin, true, false),
      },
      geometry: { type: 'Point', coordinates: [curConfirmedStop.lon, curConfirmedStop.lat] },
    });
  }

  return { type: 'FeatureCollection', features };
}

function buildUserData(curUser?: { lat: number; lon: number } | null): GeoJsonCollection {
  return curUser
    ? {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: { type: 'Point', coordinates: [curUser.lon, curUser.lat] },
          },
        ],
      }
    : { type: 'FeatureCollection', features: [] };
}

function registerTrainHeadingIcons(map: maplibregl.Map, isDark: boolean) {
  if (typeof document === 'undefined') return;
  const pal = getPunctualityPalette(isDark);
  const outerOutline = isDark ? '#0B0D11' : '#FFFFFF';
  const innerOutline = isDark ? '#F8FAFC' : '#0F172A';
  const size = 72; // 2x Retina canvas -> 36x36 CSS px, centered on train dot at (36, 36)

  for (const [tone, fillColor] of Object.entries(pal)) {
    const iconId = `train-nose-${tone}`;
    if (map.hasImage(iconId)) continue;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;

    // Mathematically symmetric rounded chevron floating right ahead of the train circle dot.
    // Train circle sits at (36, 36) with ~11px radius on 2x canvas; chevron sits ahead at y = 4..20.
    // Vertices (exact mirror around x = 36): Apex (36, 4), Right (49, 20), Notch (36, 15), Left (23, 20)
    const traceChevron = () => {
      ctx.beginPath();
      ctx.moveTo(29.5, 12);
      ctx.arcTo(36, 4, 49, 20, 2.6);
      ctx.arcTo(49, 20, 36, 15, 2.6);
      ctx.arcTo(36, 15, 23, 20, 3.4);
      ctx.arcTo(23, 20, 36, 4, 2.6);
      ctx.closePath();
    };

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // 1. Outer contrast halo separating the chevron cleanly from blue/amber/teal route lines
    traceChevron();
    ctx.lineWidth = 6.4;
    ctx.strokeStyle = outerOutline;
    ctx.stroke();

    // 2. Crisp high-contrast inner rim
    traceChevron();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = innerOutline;
    ctx.stroke();

    // 3. Punctuality status fill matching the train dot
    traceChevron();
    ctx.fillStyle = fillColor;
    ctx.fill();

    const imgData = ctx.getImageData(0, 0, size, size);
    map.addImage(iconId, imgData, { pixelRatio: 2 });
  }
}

function buildTrainsData(
  curTrains: ActiveMapTrain[],
  curSelected?: string | null,
): GeoJsonCollection {
  return {
    type: 'FeatureCollection',
    features: curTrains.map((tr) => {
      const status = classifyPunctuality(
        tr.delayMinutes,
        tr.isLiveConfirmed,
        Boolean(tr.isCurrentlyBus ?? tr.hasReplacementBus),
      );
      return {
        type: 'Feature',
        properties: {
          trainNumber: tr.trainNumber,
          label: tr.trainNumber,
          isSelected: tr.trainNumber === curSelected ? 1 : 0,
          status,
          noseIcon: `train-nose-${status}`,
          hasBearing: typeof tr.bearingDeg === 'number' && Number.isFinite(tr.bearingDeg) ? 1 : 0,
          bearing: typeof tr.bearingDeg === 'number' && Number.isFinite(tr.bearingDeg) ? tr.bearingDeg : 0,
        },
        geometry: { type: 'Point', coordinates: [tr.lon, tr.lat] },
      };
    }),
  };
}

function updateGeoJsonSource(map: maplibregl.Map, id: string, data: GeoJsonCollection) {
  const src = map.getSource(id) as maplibregl.GeoJSONSource | undefined;
  if (src) src.setData(data);
}

export function RailMap({
  theme,
  railNetwork,
  trains,
  stops = EMPTY_STOPS,
  networkStops = EMPTY_NETWORK_STOPS,
  highlightLines,
  contextLines,
  approachLines,
  busLines,
  busBoardingPoints = EMPTY_BOARDING,
  highlightCoords,
  fitKey,
  transferStops = EMPTY_TRANSFERS,
  lastStopCoord,
  confirmedStopCoord,
  userLocation,
  center = [16.3, 45.65],
  zoom = 6.7,
  heightClass = 'h-[320px]',
  onSelectTrain,
  onSelectStop,
  onOpenStation,
  onClearSelection,
  selectedTrainNumber,
  showLegend = true,
  hasContextLegend = false,
  hasBusRouteLegend = false,
  hasApproachLegend = false,
  approachLegendLabel,
  lang = 'hr',
}: RailMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const popupRef = useRef<maplibregl.Popup | null>(null);
  const loadedRef = useRef(false);
  const inViewportRef = useRef(true);
  const renderedTrainPosRef = useRef<Map<string, [number, number]>>(new Map());
  const glideRafRef = useRef<number | null>(null);
  const lastFitKeyRef = useRef<string | undefined>(undefined);
  const onSelectRef = useRef(onSelectTrain);
  onSelectRef.current = onSelectTrain;
  const onSelectStopRef = useRef(onSelectStop);
  onSelectStopRef.current = onSelectStop;
  const onOpenStationRef = useRef(onOpenStation);
  onOpenStationRef.current = onOpenStation;

  const resolvedHighlightLines = useMemo(
    () =>
      highlightLines ??
      (highlightCoords && highlightCoords.length >= 2 ? [highlightCoords] : EMPTY_LINES),
    [highlightLines, highlightCoords],
  );
  const resolvedContextLines = contextLines ?? EMPTY_LINES;
  const resolvedApproachLines = approachLines ?? EMPTY_LINES;
  const resolvedBusLines = busLines ?? EMPTY_LINES;

  const latestProps = useRef({
    theme,
    lang,
    railNetwork,
    trains,
    stops,
    networkStops,
    highlightLines: resolvedHighlightLines,
    contextLines: resolvedContextLines,
    approachLines: resolvedApproachLines,
    busLines: resolvedBusLines,
    busBoardingPoints,
    transferStops,
    lastStopCoord,
    confirmedStopCoord,
    userLocation,
    selectedTrainNumber,
  });
  latestProps.current = {
    theme,
    lang,
    railNetwork,
    trains,
    stops,
    networkStops,
    highlightLines: resolvedHighlightLines,
    contextLines: resolvedContextLines,
    approachLines: resolvedApproachLines,
    busLines: resolvedBusLines,
    busBoardingPoints,
    transferStops,
    lastStopCoord,
    confirmedStopCoord,
    userLocation,
    selectedTrainNumber,
  };

  const fitToActiveLines = (map: maplibregl.Map) => {
    const allPts: [number, number][] = [];
    for (const line of latestProps.current.highlightLines) {
      for (const c of line) allPts.push(c);
    }
    for (const line of latestProps.current.busLines) {
      for (const c of line) allPts.push(c);
    }
    for (const line of latestProps.current.approachLines) {
      for (const c of line) allPts.push(c);
    }
    if (allPts.length < 2) {
      for (const line of latestProps.current.contextLines) {
        for (const c of line) allPts.push(c);
      }
    }
    if (allPts.length < 2) {
      map.flyTo({ center, zoom, duration: 400 });
      return;
    }
    const bounds = new maplibregl.LngLatBounds();
    for (const c of allPts) bounds.extend(c);
    map.fitBounds(bounds, { padding: 48, maxZoom: 11.5, duration: 450 });
  };

  // Creates all sources & layers once on map load in exact bottom-to-top z-order.
  // Subsequent prop updates ONLY call setData() on the specific source that changed!
  const initDataLayers = (map: maplibregl.Map) => {
    const cur = latestProps.current;
    const isDark = cur.theme === 'dark';

    // 1. Curved Croatian passenger rail network
    map.addSource('rail-network', { type: 'geojson', data: buildRailNetworkData(cur.railNetwork) });
    map.addLayer({
      id: 'rail-network-line',
      type: 'line',
      source: 'rail-network',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#4F596B' : '#8A877B',
        'line-width': 1.6,
        'line-opacity': 0.72,
      },
    });

    // 2. Context out-of-scope or suspended rail segments (muted dashed slate)
    map.addSource('context-route', { type: 'geojson', data: buildLinesData(cur.contextLines) });
    map.addLayer({
      id: 'context-route-line',
      type: 'line',
      source: 'context-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#94A3B8' : '#64748B',
        'line-width': 2.8,
        'line-opacity': 0.78,
        'line-dasharray': [2.2, 2.2],
      },
    });

    // 2a. Incoming connecting train approach track (Teal, shrinks as train nears transfer station)
    map.addSource('approach-route', { type: 'geojson', data: buildLinesData(cur.approachLines) });
    map.addLayer({
      id: 'approach-route-base',
      type: 'line',
      source: 'approach-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#14B8A6' : '#0D9488',
        'line-width': 3.8,
        'line-opacity': 0.42,
      },
    });
    map.addLayer({
      id: 'approach-route-flow',
      type: 'line',
      source: 'approach-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#5EEAD4' : '#0F766E',
        'line-width': 2.3,
        'line-opacity': 0.92,
        'line-dasharray': [0, 3, 2.5],
      },
    });

    // 2b. Temporary replacement bus road route (Amber side-by-side with muted rail)
    map.addSource('bus-route', { type: 'geojson', data: buildLinesData(cur.busLines) });
    map.addLayer({
      id: 'bus-route-base',
      type: 'line',
      source: 'bus-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#E5A00D' : '#B45309',
        'line-width': 4.4,
        'line-opacity': 0.62,
      },
    });
    map.addLayer({
      id: 'bus-route-flow',
      type: 'line',
      source: 'bus-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#FCD34D' : '#D97706',
        'line-width': 2.8,
        'line-opacity': 0.96,
        'line-dasharray': [0, 3, 2.5],
      },
    });

    // 3. Primary highlighted route(s) in Railway Cobalt Blue + directional flow dashes
    map.addSource('highlight-route', { type: 'geojson', data: buildLinesData(cur.highlightLines) });
    map.addLayer({
      id: 'highlight-route-base',
      type: 'line',
      source: 'highlight-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#2563EB' : '#1D4ED8',
        'line-width': 4.2,
        'line-opacity': 0.44,
      },
    });
    map.addLayer({
      id: 'highlight-route-flow',
      type: 'line',
      source: 'highlight-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDark ? '#93C5FD' : '#1D4ED8',
        'line-width': 2.6,
        'line-opacity': 0.95,
        'line-dasharray': [0, 3, 2.5],
      },
    });

    // 4. Route stops + displaced main-road bus boarding markers & connectors
    const { stopsData, busConnectorData, busBoardingData } = buildStopsAndBoardingData(
      cur.stops,
      cur.busBoardingPoints,
      cur.transferStops,
    );

    map.addSource('bus-boarding-connectors', { type: 'geojson', data: busConnectorData });
    map.addLayer({
      id: 'bus-boarding-connector-line',
      type: 'line',
      source: 'bus-boarding-connectors',
      minzoom: 11,
      layout: { 'line-cap': 'round' },
      paint: {
        'line-color': isDark ? '#F59E0B' : '#B45309',
        'line-width': 1.4,
        'line-opacity': 0.55,
        'line-dasharray': [1.5, 2],
      },
    });

    map.addSource('bus-boarding-stops', { type: 'geojson', data: busBoardingData });
    map.addLayer({
      id: 'bus-boarding-dots',
      type: 'circle',
      source: 'bus-boarding-stops',
      paint: {
        'circle-radius': 4.8,
        'circle-color': isDark ? '#F59E0B' : '#D97706',
        'circle-stroke-width': 2,
        'circle-stroke-color': isDark ? '#111214' : '#F6F5F0',
      },
    });
    map.addLayer({
      id: 'bus-boarding-labels',
      type: 'symbol',
      source: 'bus-boarding-stops',
      minzoom: 13.2,
      layout: {
        'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 10,
        'text-offset': [0, -1.15],
        'text-anchor': 'bottom',
        'text-allow-overlap': false,
        'text-optional': true,
      },
      paint: {
        'text-color': isDark ? '#FCD34D' : '#92400E',
        'text-halo-color': isDark ? '#111214' : '#F6F5F0',
        'text-halo-width': 1.5,
      },
    });

    // 3b. Zoom-progressive clickable railway stations (hidden at country zoom < 10.5 to avoid clutter!)
    map.addSource('network-stops', {
      type: 'geojson',
      data: buildNetworkStopsData(cur.networkStops),
    });
    map.addLayer({
      id: 'network-stops-dots',
      type: 'circle',
      source: 'network-stops',
      minzoom: 10.5,
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10.5, 3.0, 13, 5.2],
        'circle-color': isDark ? '#CBD5E1' : '#334155',
        'circle-opacity': 0.85,
        'circle-stroke-width': 1.5,
        'circle-stroke-color': isDark ? '#111214' : '#F6F5F0',
      },
    });
    map.addLayer({
      id: 'network-stops-labels',
      type: 'symbol',
      source: 'network-stops',
      minzoom: 11.2,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 10.5,
        'text-variable-anchor': ['top', 'bottom', 'right', 'left'],
        'text-radial-offset': 0.9,
        'text-padding': 4,
        'text-allow-overlap': false,
        'text-optional': true,
      },
      paint: {
        'text-color': isDark ? '#CBD5E1' : '#334155',
        'text-halo-color': isDark ? '#111214' : '#F6F5F0',
        'text-halo-width': 1.5,
      },
    });

    map.addSource('route-stops', { type: 'geojson', data: stopsData });
    map.addLayer({
      id: 'route-stops-dots',
      type: 'circle',
      source: 'route-stops',
      paint: {
        'circle-radius': [
          'case',
          ['==', ['get', 'status'], 'out'],
          2.8,
          ['==', ['get', 'isEndpoint'], 1],
          6.0,
          ['==', ['get', 'confirmed'], 1],
          5.2,
          ['==', ['get', 'status'], 'passed'],
          3.4,
          4.2,
        ],
        'circle-color': (() => {
          const pal = getPunctualityPalette(isDark);
          return [
            'match',
            ['get', 'visualTone'],
            'out',
            isDark ? '#64748B' : '#94A3B8',
            'early',
            pal.early,
            'on_time',
            pal.on_time,
            'minor_delay',
            pal.minor_delay,
            'moderate_delay',
            pal.moderate_delay,
            'severe_delay',
            pal.severe_delay,
            'passed',
            pal.unconfirmedPassed,
            'current',
            isDark ? '#60A5FA' : '#1D4ED8',
            isDark ? '#F3F2EE' : '#141518',
          ];
        })(),
        'circle-stroke-width': ['case', ['==', ['get', 'confirmed'], 1], 2.0, 1.7],
        'circle-stroke-color': isDark ? '#111214' : '#F6F5F0',
      },
    });
    map.addLayer({
      id: 'route-stops-labels',
      type: 'symbol',
      source: 'route-stops',
      filter: ['!=', ['get', 'hideLabel'], 1],
      layout: {
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-size': ['case', ['==', ['get', 'isEndpoint'], 1], 12, 10.5],
        'text-variable-anchor': ['top', 'bottom', 'right', 'left'],
        'text-radial-offset': 1.1,
        'text-padding': 4,
        'text-allow-overlap': false,
        'text-optional': true,
      },
      paint: {
        'text-color': [
          'match',
          ['get', 'status'],
          'out',
          isDark ? '#7C8596' : '#64748B',
          'passed',
          isDark ? '#94A3B8' : '#64748B',
          isDark ? '#F3F2EE' : '#141518',
        ],
        'text-halo-color': isDark ? '#111214' : '#F6F5F0',
        'text-halo-width': 1.6,
      },
    });

    // 5. Transfer hubs
    map.addSource('transfer-stops', { type: 'geojson', data: buildTransferData(cur.transferStops) });
    map.addLayer({
      id: 'transfer-stops-ring',
      type: 'circle',
      source: 'transfer-stops',
      paint: {
        'circle-radius': 8.5,
        'circle-color': isDark ? '#111214' : '#F6F5F0',
        'circle-stroke-width': 2.8,
        'circle-stroke-color': [
          'match',
          ['get', 'risk'],
          'safe',
          '#2FB36D',
          'tight',
          '#E5A00D',
          '#F05A48',
        ],
      },
    });
    map.addLayer({
      id: 'transfer-stops-labels',
      type: 'symbol',
      source: 'transfer-stops',
      layout: {
        'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 11,
        'text-variable-anchor': [
          'top',
          'bottom',
          'right',
          'left',
          'top-right',
          'top-left',
          'bottom-right',
          'bottom-left',
        ],
        'text-radial-offset': 1.45,
        'text-padding': 4,
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': isDark ? '#F3F2EE' : '#141518',
        'text-halo-color': isDark ? '#111214' : '#F6F5F0',
        'text-halo-width': 1.8,
      },
    });

    // 6. Last passed station rings: punctuality-colored ring for officially confirmed stop, muted slate for schedule-estimated stop
    map.addSource('last-stop-marker', {
      type: 'geojson',
      data: buildLastStopData(cur.lastStopCoord, cur.confirmedStopCoord),
    });
    const pal = getPunctualityPalette(isDark);
    map.addLayer({
      id: 'last-stop-ring',
      type: 'circle',
      source: 'last-stop-marker',
      paint: {
        'circle-radius': 9.5,
        'circle-color': 'transparent',
        'circle-stroke-width': ['case', ['==', ['get', 'confirmed'], 1], 2.6, 2.0],
        'circle-stroke-color': [
          'match',
          ['get', 'tone'],
          'early',
          pal.early,
          'on_time',
          pal.on_time,
          'minor_delay',
          pal.minor_delay,
          'moderate_delay',
          pal.moderate_delay,
          'severe_delay',
          pal.severe_delay,
          isDark ? '#94A3B8' : '#64748B',
        ],
        'circle-stroke-opacity': ['case', ['==', ['get', 'confirmed'], 1], 0.98, 0.72],
      },
    });
    // Render a filled dot + crisp station label for passing-through kolodvori (e.g. Draganići on ICN 522)
    // that are not in the express train's passenger stop list!
    map.addLayer({
      id: 'last-stop-passing-dot',
      type: 'circle',
      source: 'last-stop-marker',
      filter: ['==', ['get', 'isPassing'], 1],
      paint: {
        'circle-radius': 5.0,
        'circle-color': [
          'match',
          ['get', 'tone'],
          'early',
          pal.early,
          'on_time',
          pal.on_time,
          'minor_delay',
          pal.minor_delay,
          'moderate_delay',
          pal.moderate_delay,
          'severe_delay',
          pal.severe_delay,
          isDark ? '#94A3B8' : '#64748B',
        ],
        'circle-stroke-width': 1.8,
        'circle-stroke-color': isDark ? '#111214' : '#F6F5F0',
      },
    });
    map.addLayer({
      id: 'last-stop-passing-label',
      type: 'symbol',
      source: 'last-stop-marker',
      filter: ['==', ['get', 'isPassing'], 1],
      layout: {
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 11,
        'text-variable-anchor': ['top', 'bottom', 'right', 'left'],
        'text-radial-offset': 1.3,
        'text-padding': 4,
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': isDark ? '#F3F2EE' : '#141518',
        'text-halo-color': isDark ? '#111214' : '#F6F5F0',
        'text-halo-width': 1.8,
      },
    });

    // 7. User GPS dot
    map.addSource('user-location', { type: 'geojson', data: buildUserData(cur.userLocation) });
    map.addLayer({
      id: 'user-location-ring',
      type: 'circle',
      source: 'user-location',
      paint: { 'circle-radius': 11, 'circle-color': '#2FB36D', 'circle-opacity': 0.28 },
    });
    map.addLayer({
      id: 'user-location-dot',
      type: 'circle',
      source: 'user-location',
      paint: {
        'circle-radius': 5.5,
        'circle-color': '#2FB36D',
        'circle-stroke-width': 2,
        'circle-stroke-color': isDark ? '#111214' : '#FFFFFF',
      },
    });

    // 8. Active trains
    registerTrainHeadingIcons(map, isDark);
    map.addSource('active-trains', {
      type: 'geojson',
      data: buildTrainsData(cur.trains, cur.selectedTrainNumber),
    });
    map.addLayer({
      id: 'active-trains-halo',
      type: 'circle',
      source: 'active-trains',
      filter: ['==', ['get', 'isSelected'], 1],
      paint: {
        'circle-radius': 14.5,
        'circle-color': [
          'match',
          ['get', 'status'],
          'bus',
          pal.bus,
          'early',
          pal.early,
          'on_time',
          pal.on_time,
          'minor_delay',
          pal.minor_delay,
          'moderate_delay',
          pal.moderate_delay,
          'severe_delay',
          pal.severe_delay,
          pal.estimated,
        ],
        'circle-opacity': 0.28,
      },
    });
    map.addLayer({
      id: 'active-trains-heading',
      type: 'symbol',
      source: 'active-trains',
      filter: ['==', ['get', 'hasBearing'], 1],
      layout: {
        'icon-image': ['get', 'noseIcon'],
        'icon-size': ['case', ['==', ['get', 'isSelected'], 1], 1.18, 0.92],
        'icon-rotate': ['get', 'bearing'],
        'icon-rotation-alignment': 'map',
        'icon-pitch-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
    });
    map.addLayer({
      id: 'active-trains-dots',
      type: 'circle',
      source: 'active-trains',
      paint: {
        'circle-radius': ['case', ['==', ['get', 'isSelected'], 1], 8.2, 5.6],
        'circle-color': [
          'match',
          ['get', 'status'],
          'bus',
          pal.bus,
          'early',
          pal.early,
          'on_time',
          pal.on_time,
          'minor_delay',
          pal.minor_delay,
          'moderate_delay',
          pal.moderate_delay,
          'severe_delay',
          pal.severe_delay,
          pal.estimated,
        ],
        'circle-stroke-width': 2,
        'circle-stroke-color': isDark ? '#111214' : '#F6F5F0',
      },
    });
    map.addLayer({
      id: 'active-trains-labels',
      type: 'symbol',
      source: 'active-trains',
      minzoom: 8.2,
      layout: {
        'text-field': ['get', 'label'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 10.5,
        'text-variable-anchor': [
          'bottom',
          'top',
          'right',
          'left',
          'bottom-right',
          'bottom-left',
          'top-right',
          'top-left',
        ],
        'text-radial-offset': 1.25,
        'text-padding': 4,
        'text-allow-overlap': false,
      },
      paint: {
        'text-color': isDark ? '#E2E8F0' : '#0F172A',
        'text-halo-color': isDark ? '#111214' : '#F6F5F0',
        'text-halo-width': 1.5,
      },
    });
  };

  const [webglFailed, setWebglFailed] = useState(false);
  const [cvdSafe, setCvdSafe] = useState<boolean>(() =>
    typeof document !== 'undefined' && document.documentElement.getAttribute('data-cvd') === 'safe',
  );
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => {
      setCvdSafe(document.documentElement.getAttribute('data-cvd') === 'safe');
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-cvd'] });
    return () => obs.disconnect();
  }, []);

  // Track whether the map container is visible in the viewport so off-screen maps burn 0% GPU
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(
      (entries) => {
        inViewportRef.current = entries[0]?.isIntersecting ?? true;
      },
      { threshold: 0.01 },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;
    loadedRef.current = false;

    if (!isWebGlAvailable()) {
      setWebglFailed(true);
      return;
    }

    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container: containerRef.current,
        style: STYLE_URLS[theme],
        center,
        zoom,
        attributionControl: { compact: true },
      });
    } catch {
      setWebglFailed(true);
      return;
    }
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');

    // Keep MapLibre's compact (i) attribution button collapsed on initial load (still 1-tap expandable
    // for full OpenFreeMap / OpenStreetMap ODbL credit without covering small mobile maps).
    const collapseAttribution = () => {
      const attrib = containerRef.current?.querySelector('.maplibregl-ctrl-attrib');
      if (attrib) {
        attrib.classList.remove('maplibregl-compact-show');
        attrib.removeAttribute('open');
      }
    };
    collapseAttribution();

    map.on('styleimagemissing', (e) => {
      if (!map.hasImage(e.id)) {
        map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array(4) });
      }
    });

    let disposed = false;
    let dashTimer: number | null = null;
    let dashStep = 0;

    map.on('load', () => {
      if (disposed) return;
      loadedRef.current = true;
      initDataLayers(map);
      fitToActiveLines(map);
      lastFitKeyRef.current = fitKey;
      collapseAttribution();
      window.requestAnimationFrame(collapseAttribution);

      const prefersReduced =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!prefersReduced) {
        // Gentle 180 ms directional dash pulse; pauses completely when tab is hidden or map is off-screen
        dashTimer = window.setInterval(() => {
          if (document.hidden || !inViewportRef.current) return;
          const hasHl = latestProps.current.highlightLines.length > 0;
          const hasBus = latestProps.current.busLines.length > 0;
          const hasApproach = latestProps.current.approachLines.length > 0;
          if (!hasHl && !hasBus && !hasApproach) return;
          dashStep = (dashStep + 1) % DASH_FRAMES.length;
          if (hasHl && map.getLayer('highlight-route-flow')) {
            map.setPaintProperty('highlight-route-flow', 'line-dasharray', DASH_FRAMES[dashStep]);
          }
          if (hasBus && map.getLayer('bus-route-flow')) {
            map.setPaintProperty('bus-route-flow', 'line-dasharray', DASH_FRAMES[dashStep]);
          }
          if (hasApproach && map.getLayer('approach-route-flow')) {
            map.setPaintProperty('approach-route-flow', 'line-dasharray', DASH_FRAMES[dashStep]);
          }
        }, 180);
      }
    });

    // Deduplicate overlapping MapLibre layer clicks (e.g. active-trains-heading + active-trains-dots,
    // or route-stops-dots + route-stops-labels) so one tap NEVER double-fires selection or leg creation!
    let lastHandledClickEvent: Event | null = null;
    const claimClick = (e: maplibregl.MapLayerMouseEvent): boolean => {
      const orig = e.originalEvent as Event | undefined;
      if (orig && orig === lastHandledClickEvent) return false;
      if (orig) lastHandledClickEvent = orig;
      return true;
    };

    const handleTrainClick = (e: maplibregl.MapLayerMouseEvent) => {
      if (!claimClick(e)) return;
      const feat = e.features?.[0];
      const tn = feat?.properties?.trainNumber;
      if (tn && onSelectRef.current) {
        const found = latestProps.current.trains.find((x) => x.trainNumber === String(tn));
        if (found) onSelectRef.current(found);
      }
    };
    map.on('click', 'active-trains-heading', handleTrainClick);
    map.on('click', 'active-trains-dots', handleTrainClick);

    map.on('click', 'last-stop-passing-dot', (e) => {
      if (!claimClick(e)) return;
      const feat = e.features?.[0];
      if (!feat || feat.geometry.type !== 'Point') return;
      const coords = feat.geometry.coordinates as [number, number];
      const name = escapeHtml(String(feat.properties?.name ?? ''));
      const rawDelay = feat.properties?.delayMin;
      const delayVal =
        rawDelay !== '' && rawDelay !== null && rawDelay !== undefined && Number.isFinite(Number(rawDelay))
          ? Number(rawDelay)
          : null;
      const curLang = latestProps.current.lang;
      const popupPal = getPunctualityPalette(latestProps.current.theme === 'dark');
      const tone = classifyPunctuality(delayVal, true, false);
      if (popupRef.current) popupRef.current.remove();
      popupRef.current = new maplibregl.Popup({ closeButton: false, offset: 10, maxWidth: '280px' })
        .setLngLat(coords)
        .setHTML(
          `<div style="font-family:var(--font-sans);font-size:12px;color:var(--fg);padding:2px 4px;line-height:1.35;">` +
            `<div><strong>${name}</strong></div>` +
            `<div style="margin-top:3px;font-size:11px;font-weight:600;color:${popupPal[tone]};">` +
            `${curLang === 'hr' ? 'Prolaz potvrđen' : 'Pass-through confirmed'} · ${escapeHtml(
              formatPunctualityText(delayVal, true, curLang),
            )}</div>` +
            `<div style="margin-top:2px;font-size:11px;color:var(--fg-muted);">${
              curLang === 'hr'
                ? 'Brzi vlak prolazi bez zaustavljanja'
                : 'Express train passes without stopping'
            }</div>` +
            `</div>`,
        )
        .addTo(map);
    });

    const handleStopClick = (e: maplibregl.MapLayerMouseEvent) => {
      if (!claimClick(e)) return;
      const feat = e.features?.[0];
      if (!feat || feat.geometry.type !== 'Point') return;
      const stopId = String(feat.properties?.id ?? '');
      if (stopId && onSelectStopRef.current) {
        if (popupRef.current) popupRef.current.remove();
        onSelectStopRef.current(stopId);
        return;
      }
      const coords = feat.geometry.coordinates as [number, number];
      const name = escapeHtml(String(feat.properties?.name ?? ''));
      const timeLabel = escapeHtml(String(feat.properties?.timeLabel ?? ''));
      const busNote = escapeHtml(String(feat.properties?.busNote ?? ''));
      const busMode = String(feat.properties?.busMode ?? '');
      const isConfirmed = Number(feat.properties?.confirmed) === 1;
      const rawDelay = feat.properties?.delayMin;
      const delayVal =
        rawDelay !== '' && rawDelay !== null && rawDelay !== undefined && Number.isFinite(Number(rawDelay))
          ? Number(rawDelay)
          : null;
      const curLang = latestProps.current.lang;
      const popupPal = getPunctualityPalette(latestProps.current.theme === 'dark');
      const tone = isConfirmed ? classifyPunctuality(delayVal, true, false) : 'estimated';
      const statusHtml = isConfirmed
        ? `<div style="margin-top:3px;font-size:11px;font-weight:600;color:${popupPal[tone]};">` +
          `${curLang === 'hr' ? 'Potvrđeno' : 'Confirmed'} · ${escapeHtml(
            formatPunctualityText(delayVal, true, curLang),
          )}</div>`
        : '';
      const stationHref = stopId ? `/kolodvor/${encodeURIComponent(stopId)}` : '';
      const mapsHref = `https://www.google.com/maps/dir/?api=1&destination=${coords[1].toFixed(6)},${coords[0].toFixed(6)}`;
      const actionsHtml = stopId
        ? `<div style="margin-top:6px;padding-top:5px;border-top:1px solid var(--border);display:flex;align-items:center;gap:10px;font-size:11px;font-weight:600;">` +
          `<a href="${stationHref}" data-kadvlak-station-id="${escapeHtml(stopId)}" style="color:var(--accent-text);text-decoration:none;">${
            curLang === 'hr' ? 'Otvori kolodvor →' : 'Open station →'
          }</a>` +
          `<a href="${mapsHref}" target="_blank" rel="noopener noreferrer" style="color:var(--fg-muted);text-decoration:none;">${
            curLang === 'hr' ? 'Upute ↗' : 'Directions ↗'
          }</a>` +
          `</div>`
        : '';
      if (popupRef.current) popupRef.current.remove();
      popupRef.current = new maplibregl.Popup({ closeButton: false, offset: 10, maxWidth: '280px' })
        .setLngLat(coords)
        .setHTML(
          `<div style="font-family:var(--font-sans);font-size:12px;color:var(--fg);padding:2px 4px;line-height:1.35;">` +
            `<div><strong>${name}</strong>${
              timeLabel ? ` <span style="font-family:var(--font-mono);margin-left:6px;">${timeLabel}</span>` : ''
            }</div>` +
            statusHtml +
            (busNote
              ? `<div style="margin-top:4px;font-size:11px;color:var(--status-warn);"><strong>${
                  curLang === 'hr' ? 'Autobus (HŽPP):' : 'Bus (HŽPP):'
                }</strong> ${busNote}</div>`
              : busMode === 'forecourt'
                ? `<div style="margin-top:4px;font-size:11px;color:var(--status-warn);">${
                    curLang === 'hr'
                      ? 'Autobus: procijenjeno kod kolodvora (HŽPP nije objavio točnu lokaciju).'
                      : 'Bus: estimated at station forecourt (no exact HŽPP pickup note).'
                  }</div>`
                : '') +
            actionsHtml +
            `</div>`,
        )
        .addTo(map);
      if (stopId && onOpenStationRef.current) {
        const anchor = popupRef.current
          .getElement()
          ?.querySelector<HTMLAnchorElement>('a[data-kadvlak-station-id]');
        if (anchor) {
          anchor.addEventListener('click', (ev) => {
            ev.preventDefault();
            popupRef.current?.remove();
            onOpenStationRef.current?.(stopId);
          });
        }
      }
    };

    map.on('click', 'route-stops-dots', handleStopClick);
    map.on('click', 'route-stops-labels', handleStopClick);

    const handleNetworkStopClick = (e: maplibregl.MapLayerMouseEvent) => {
      if (!claimClick(e)) return;
      const feat = e.features?.[0];
      if (!feat || feat.geometry.type !== 'Point') return;
      const stopId = String(feat.properties?.id ?? '');
      const name = escapeHtml(String(feat.properties?.name ?? ''));
      const coords = feat.geometry.coordinates as [number, number];
      const curLang = latestProps.current.lang;
      const stationHref = `/kolodvor/${encodeURIComponent(stopId)}`;
      const mapsHref = `https://www.google.com/maps/dir/?api=1&destination=${coords[1].toFixed(6)},${coords[0].toFixed(6)}`;
      if (popupRef.current) popupRef.current.remove();
      popupRef.current = new maplibregl.Popup({ closeButton: false, offset: 10, maxWidth: '260px' })
        .setLngLat(coords)
        .setHTML(
          `<div style="font-family:var(--font-sans);font-size:12px;color:var(--fg);padding:2px 4px;line-height:1.35;">` +
            `<div style="font-weight:700;">${name}</div>` +
            `<div style="margin-top:6px;display:flex;align-items:center;gap:10px;font-size:11px;font-weight:600;">` +
            `<a href="${stationHref}" data-kadvlak-station-id="${escapeHtml(stopId)}" style="color:var(--accent-text);text-decoration:none;">${
              curLang === 'hr' ? 'Otvori kolodvor →' : 'Open station →'
            }</a>` +
            `<a href="${mapsHref}" target="_blank" rel="noopener noreferrer" style="color:var(--fg-muted);text-decoration:none;">${
              curLang === 'hr' ? 'Upute ↗' : 'Directions ↗'
            }</a>` +
            `</div>` +
            `</div>`,
        )
        .addTo(map);
      if (stopId && onOpenStationRef.current) {
        const anchor = popupRef.current
          .getElement()
          ?.querySelector<HTMLAnchorElement>('a[data-kadvlak-station-id]');
        if (anchor) {
          anchor.addEventListener('click', (ev) => {
            ev.preventDefault();
            popupRef.current?.remove();
            onOpenStationRef.current?.(stopId);
          });
        }
      }
    };
    map.on('click', 'network-stops-dots', handleNetworkStopClick);
    map.on('click', 'network-stops-labels', handleNetworkStopClick);

    map.on('click', 'bus-boarding-dots', (e) => {
      if (!claimClick(e)) return;
      const feat = e.features?.[0];
      if (!feat || feat.geometry.type !== 'Point') return;
      const coords = feat.geometry.coordinates as [number, number];
      const name = escapeHtml(String(feat.properties?.name ?? ''));
      const note = escapeHtml(String(feat.properties?.note ?? ''));
      const mode = String(feat.properties?.mode ?? '');
      const curLang = latestProps.current.lang;
      const hasOfficialNote = note.length > 0;
      const titleLabel = hasOfficialNote
        ? curLang === 'hr'
          ? 'Autobus · službena HŽPP lokacija'
          : 'Bus · official HŽPP location'
        : curLang === 'hr'
          ? 'Autobus · procijenjena najbliža cesta'
          : 'Bus · estimated nearest road';
      const fallbackNote =
        mode === 'forecourt'
          ? curLang === 'hr'
            ? 'Procijenjen prilaz kolodvoru (HŽPP nije objavio opis mjesta zaustavljanja).'
            : 'Estimated station access point (no published HŽPP pickup note).'
          : curLang === 'hr'
            ? 'Procijenjena točka na najbližoj glavnoj cesti (HŽPP nije objavio opis mjesta zaustavljanja).'
            : 'Estimated point on the nearest main road (no published HŽPP pickup note).';
      const mapsHref = `https://www.google.com/maps/dir/?api=1&destination=${coords[1].toFixed(6)},${coords[0].toFixed(6)}`;
      if (popupRef.current) popupRef.current.remove();
      popupRef.current = new maplibregl.Popup({ closeButton: false, offset: 10, maxWidth: '280px' })
        .setLngLat(coords)
        .setHTML(
          `<div style="font-family:var(--font-sans);font-size:12px;color:var(--fg);padding:2px 4px;line-height:1.35;">` +
            `<div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;color:${
              hasOfficialNote ? 'var(--status-warn)' : 'var(--fg-subtle)'
            };">${titleLabel}</div>` +
            `<div style="font-weight:700;margin-top:2px;">${name}</div>` +
            `<div style="margin-top:3px;font-size:11px;color:var(--fg-muted);">${note || fallbackNote}</div>` +
            `<div style="margin-top:6px;font-size:11px;font-weight:600;">` +
            `<a href="${mapsHref}" target="_blank" rel="noopener noreferrer" style="color:var(--accent-text);text-decoration:none;">${
              curLang === 'hr' ? 'Upute do stajališta busa ↗' : 'Directions to bus stop ↗'
            }</a>` +
            `</div>` +
            `</div>`,
        )
        .addTo(map);
    });

    for (const layer of [
      'active-trains-heading',
      'active-trains-dots',
      'route-stops-dots',
      'route-stops-labels',
      'network-stops-dots',
      'network-stops-labels',
      'bus-boarding-dots',
    ]) {
      map.on('mouseenter', layer, () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', layer, () => {
        map.getCanvas().style.cursor = '';
      });
    }

    mapRef.current = map;
    if (import.meta.env.DEV) {
      (window as unknown as { __kadvlakMap?: maplibregl.Map }).__kadvlakMap = map;
    }
    return () => {
      disposed = true;
      loadedRef.current = false;
      if (dashTimer !== null) window.clearInterval(dashTimer);
      if (glideRafRef.current !== null) {
        window.cancelAnimationFrame(glideRafRef.current);
        glideRafRef.current = null;
      }
      if (popupRef.current) popupRef.current.remove();
      if (import.meta.env.DEV) {
        const w = window as unknown as { __kadvlakMap?: maplibregl.Map };
        if (w.__kadvlakMap === map) delete w.__kadvlakMap;
      }
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme, cvdSafe]);

  // Granular per-source GeoJSON updates: 1-second train motion ONLY touches `active-trains`
  // instead of re-uploading and re-tiling the 22,000-vertex rail network every second!
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(map, 'rail-network', buildRailNetworkData(railNetwork));
  }, [railNetwork]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(map, 'context-route', buildLinesData(resolvedContextLines));
  }, [resolvedContextLines]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(map, 'approach-route', buildLinesData(resolvedApproachLines));
  }, [resolvedApproachLines]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(map, 'bus-route', buildLinesData(resolvedBusLines));
  }, [resolvedBusLines]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(map, 'highlight-route', buildLinesData(resolvedHighlightLines));
  }, [resolvedHighlightLines]);

  // Dismiss stale stop/passing popups whenever train focus or rendered stops change
  useEffect(() => {
    if (popupRef.current) {
      popupRef.current.remove();
      popupRef.current = null;
    }
  }, [selectedTrainNumber, stops]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(map, 'network-stops', buildNetworkStopsData(networkStops));
  }, [networkStops]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    const { stopsData, busConnectorData, busBoardingData } = buildStopsAndBoardingData(
      stops,
      busBoardingPoints,
      transferStops,
    );
    updateGeoJsonSource(map, 'bus-boarding-connectors', busConnectorData);
    updateGeoJsonSource(map, 'bus-boarding-stops', busBoardingData);
    updateGeoJsonSource(map, 'route-stops', stopsData);
  }, [stops, busBoardingPoints, transferStops]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(map, 'transfer-stops', buildTransferData(transferStops));
  }, [transferStops]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(
      map,
      'last-stop-marker',
      buildLastStopData(lastStopCoord, confirmedStopCoord),
    );
  }, [lastStopCoord, confirmedStopCoord]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    updateGeoJsonSource(map, 'user-location', buildUserData(userLocation));
  }, [userLocation]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;

    if (glideRafRef.current !== null) {
      window.cancelAnimationFrame(glideRafRef.current);
      glideRafRef.current = null;
    }

    const prevMap = renderedTrainPosRef.current;
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Detect if any train was re-anchored by a delay/early-arrival update (60 m .. 30 km jump)
    // and smoothly ease it over 1.2 s so the marker never teleports abruptly!
    const transitions = new Map<string, { from: [number, number]; to: [number, number] }>();
    if (!prefersReduced && !document.hidden && inViewportRef.current) {
      for (const tr of trains) {
        const prev = prevMap.get(tr.trainNumber);
        if (!prev) continue;
        const jumpM = approxDistMeters(prev[1], prev[0], tr.lat, tr.lon);
        if (jumpM > 60 && jumpM < 30_000) {
          transitions.set(tr.trainNumber, { from: prev, to: [tr.lon, tr.lat] });
        }
      }
    }

    if (transitions.size === 0) {
      const nextMap = new Map<string, [number, number]>();
      for (const tr of trains) nextMap.set(tr.trainNumber, [tr.lon, tr.lat]);
      renderedTrainPosRef.current = nextMap;
      updateGeoJsonSource(map, 'active-trains', buildTrainsData(trains, selectedTrainNumber));
      return;
    }

    const durationMs = 1200;
    const startTs = performance.now();
    const step = (nowTs: number) => {
      const rawT = Math.min(1, (nowTs - startTs) / durationMs);
      const eased = 1 - (1 - rawT) ** 3;
      const frameMap = new Map<string, [number, number]>();
      const interpolated = trains.map((tr) => {
        const anim = transitions.get(tr.trainNumber);
        if (!anim) {
          frameMap.set(tr.trainNumber, [tr.lon, tr.lat]);
          return tr;
        }
        const lon = anim.from[0] + (anim.to[0] - anim.from[0]) * eased;
        const lat = anim.from[1] + (anim.to[1] - anim.from[1]) * eased;
        frameMap.set(tr.trainNumber, [lon, lat]);
        return { ...tr, lon, lat };
      });
      renderedTrainPosRef.current = frameMap;
      updateGeoJsonSource(map, 'active-trains', buildTrainsData(interpolated, selectedTrainNumber));
      if (rawT < 1 && loadedRef.current) {
        glideRafRef.current = window.requestAnimationFrame(step);
      } else {
        glideRafRef.current = null;
      }
    };
    glideRafRef.current = window.requestAnimationFrame(step);

    return () => {
      if (glideRafRef.current !== null) {
        window.cancelAnimationFrame(glideRafRef.current);
        glideRafRef.current = null;
      }
    };
  }, [trains, selectedTrainNumber]);

  // Fit bounds ONLY when `fitKey` changes (so 1-second real-time train motion never hijacks zoom/pan!)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current) return;
    if (fitKey && fitKey !== lastFitKeyRef.current) {
      lastFitKeyRef.current = fitKey;
      fitToActiveLines(map);
    }
  }, [fitKey]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loadedRef.current || !userLocation || resolvedHighlightLines.length > 0) return;
    map.flyTo({ center: [userLocation.lon, userLocation.lat], zoom: 9.2, duration: 600 });
  }, [userLocation, resolvedHighlightLines.length]);

  if (webglFailed) {
    return (
      <div
        className={`w-full ${heightClass} rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-subtle)] flex flex-col items-center justify-center gap-2 p-5 text-center`}
      >
        <MapIcon size={22} strokeWidth={1.6} className="text-[var(--fg-subtle)]" aria-hidden="true" />
        <div className="text-sm font-semibold text-[var(--fg)]">
          {lang === 'hr'
            ? 'Interaktivna karta zahtijeva WebGL podršku'
            : 'Interactive map requires WebGL support'}
        </div>
        <p className="text-xs text-[var(--fg-muted)] max-w-sm m-0 leading-relaxed">
          {lang === 'hr'
            ? 'Tvoj preglednik ili uređaj trenutačno nema aktivan WebGL kontekst. Vozni red, pretraga relacija, statusi i kašnjenja vlakova rade potpuno normalno.'
            : 'Your browser or device currently has no active WebGL context. Timetables, route search, train statuses, and live delays work normally.'}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative">
        <div
          ref={containerRef}
          className={`w-full ${heightClass} rounded-[var(--radius-md)] overflow-hidden border border-[var(--border)] bg-[var(--surface-subtle)]`}
          aria-label="Karta željezničkih pruga i vlakova"
        />
        {selectedTrainNumber && onClearSelection && (
          <button
            type="button"
            onClick={onClearSelection}
            aria-label={lang === 'hr' ? 'Poništi fokus vlaka' : 'Clear train focus'}
            title={lang === 'hr' ? 'Poništi fokus i vrati pregled cijele karte' : 'Clear focus and reset map view'}
            className="glass-sheet card-reveal absolute top-2.5 left-2.5 z-10 inline-flex items-center gap-1.5 min-h-[34px] px-2.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] text-xs font-semibold text-[var(--fg)] hover:border-[var(--accent)] hover:text-[var(--accent-text)] cursor-pointer transition-colors"
          >
            <X size={14} strokeWidth={2.2} aria-hidden="true" />
            <span>
              {lang === 'hr' ? `Poništi fokus (${selectedTrainNumber})` : `Clear focus (${selectedTrainNumber})`}
            </span>
          </button>
        )}
      </div>
      {showLegend && (() => {
        const pal = getPunctualityPalette(theme === 'dark', cvdSafe);
        const focusedTrain = selectedTrainNumber
          ? trains.find((tr) => tr.trainNumber === selectedTrainNumber) ?? null
          : null;
        const focusedTone = focusedTrain
          ? classifyPunctuality(
              focusedTrain.delayMinutes,
              focusedTrain.isLiveConfirmed,
              Boolean(focusedTrain.isCurrentlyBus ?? focusedTrain.hasReplacementBus),
            )
          : null;
        const focusedStatusLabel = focusedTrain
          ? focusedTone === 'bus'
            ? lang === 'hr'
              ? 'zamjenski bus'
              : 'replacement bus'
            : focusedTone === 'estimated'
              ? lang === 'hr'
                ? 'procjena po voznom redu'
                : 'timetable estimate'
              : formatPunctualityText(focusedTrain.delayMinutes, focusedTrain.isLiveConfirmed, lang).toLowerCase()
          : '';
        const confirmedRingTone = confirmedStopCoord
          ? classifyPunctuality(confirmedStopCoord.delayMin, true, false)
          : null;
        const sameConfirmedAndEst = Boolean(
          lastStopCoord &&
            confirmedStopCoord &&
            (lastStopCoord.name === confirmedStopCoord.name ||
              approxDistMeters(
                lastStopCoord.lat,
                lastStopCoord.lon,
                confirmedStopCoord.lat,
                confirmedStopCoord.lon,
              ) < 25),
        );

        return (
          <div className="flex flex-col gap-1 text-xs text-[var(--fg-subtle)]">
            {focusedTrain && focusedTone ? (
              <>
                <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
                  <span className="inline-flex items-center gap-1.5 text-[var(--fg)] font-medium">
                    <span
                      className="w-2.5 h-2.5 rounded-full inline-block"
                      style={{ backgroundColor: pal[focusedTone] }}
                    />
                    {lang === 'hr'
                      ? `Vlak ${focusedTrain.trainNumber} (${focusedStatusLabel})`
                      : `Train ${focusedTrain.trainNumber} (${focusedStatusLabel})`}
                  </span>
                  {confirmedStopCoord && confirmedRingTone && (
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="w-2.5 h-2.5 rounded-full border-2 inline-block"
                        style={{ borderColor: pal[confirmedRingTone] }}
                      />
                      {lang === 'hr'
                        ? `Zadnja potvrđena (${confirmedStopCoord.name})`
                        : `Last confirmed (${confirmedStopCoord.name})`}
                    </span>
                  )}
                  {lastStopCoord && !sameConfirmedAndEst && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-2.5 h-2.5 rounded-full border-2 border-[#94A3B8] inline-block" />
                      {lang === 'hr'
                        ? `Zadnja procjena (${lastStopCoord.name})`
                        : `Last estimated (${lastStopCoord.name})`}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-0.5">
                      <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: pal.early }} />
                      <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: pal.on_time }} />
                      <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: pal.minor_delay }} />
                      <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: pal.moderate_delay }} />
                    </span>
                    {lang === 'hr'
                      ? 'Potvrđene stanice (ranije · na vrijeme · kasni)'
                      : 'Confirmed stops (early · on time · delayed)'}
                  </span>
                  {stops.length > 0 && (
                    <>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: pal.unconfirmedPassed }} />
                        {lang === 'hr' ? 'Prođena (nepotvrđena)' : 'Passed (unconfirmed)'}
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-[var(--fg)] border border-[var(--border-strong)] inline-block" />
                        {lang === 'hr' ? 'Nadolazeća stanica' : 'Upcoming stop'}
                      </span>
                    </>
                  )}
                  {hasBusRouteLegend && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-4 border-t-2 inline-block" style={{ borderColor: pal.bus }} />
                      {lang === 'hr' ? 'Ruta zamjenskog autobusa' : 'Replacement bus route'}
                    </span>
                  )}
                  {hasContextLegend && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-4 border-t-2 border-dashed border-[#94A3B8] inline-block" />
                      {hasBusRouteLegend
                        ? lang === 'hr'
                          ? 'Zatvorena pruga (radovi)'
                          : 'Closed rail track (works)'
                        : lang === 'hr'
                          ? 'Izvan tvoje dionice'
                          : 'Outside your segment'}
                    </span>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
                  <span className="font-medium text-[var(--fg-muted)]">
                    {lang === 'hr' ? 'Vlakovi i potvrđene stanice:' : 'Trains & confirmed stops:'}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ backgroundColor: pal.early }} />
                    {lang === 'hr' ? 'Ranije (<0)' : 'Early (<0)'}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ backgroundColor: pal.on_time }} />
                    {lang === 'hr' ? 'Na vrijeme (0)' : 'On time (0)'}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-0.5">
                      <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: pal.minor_delay }} />
                      <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: pal.moderate_delay }} />
                      <span className="w-2 h-2 rounded-full inline-block" style={{ backgroundColor: pal.severe_delay }} />
                    </span>
                    {lang === 'hr'
                      ? 'Kašnjenje (+1–5 / +6–15 / +15+)'
                      : 'Delay (+1–5 / +6–15 / +15+)'}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ backgroundColor: pal.estimated }} />
                    {lang === 'hr' ? 'Procjena (po voznom redu)' : 'Timetable estimate'}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ backgroundColor: pal.bus }} />
                    {lang === 'hr' ? 'Zamjenski bus' : 'Replacement bus'}
                  </span>
                </div>
                {(hasBusRouteLegend || hasContextLegend || hasApproachLegend) && (
                  <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
                    {hasApproachLegend && (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-4 border-t-2 border-[#14B8A6] inline-block" />
                        {approachLegendLabel ??
                          (lang === 'hr'
                            ? 'Dolazak vlaka za presjedanje'
                            : 'Connecting train approach')}
                      </span>
                    )}
                    {hasBusRouteLegend && (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-4 border-t-2 inline-block" style={{ borderColor: pal.bus }} />
                        {lang === 'hr' ? 'Ruta zamjenskog autobusa' : 'Replacement bus route'}
                      </span>
                    )}
                    {hasContextLegend && (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-4 border-t-2 border-dashed border-[#94A3B8] inline-block" />
                        {hasBusRouteLegend
                          ? lang === 'hr'
                            ? 'Zatvorena pruga (radovi)'
                            : 'Closed rail track (works)'
                          : lang === 'hr'
                            ? 'Izvan tvoje dionice'
                            : 'Outside your segment'}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        );
      })()}
    </div>
  );
}

export default RailMap;
