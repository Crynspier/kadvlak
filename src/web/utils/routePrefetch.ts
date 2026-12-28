const prefetched = new Set<string>();

const ROUTE_LOADERS: Record<string, () => Promise<unknown>> = {
  '/relacija': () => import('../pages/RoutePage'),
  '/planer': () => import('../pages/CustomRoutePage'),
  '/putovanje': () => import('../pages/JourneyPage'),
  '/vlak': () => import('../pages/TrainPage'),
  '/kolodvor': () => import('../pages/StationPage'),
  '/karta': () => import('../pages/MapPage'),
  '/stanje': () => import('../pages/StatusPage'),
  '/o-aplikaciji': () => import('../pages/AboutPage'),
};

/**
 * Warms a lazy route chunk on pointer hover or touchstart so navigation feels instant.
 * Respects Save-Data / slow cellular connections and deduplicates per session.
 */
export function prefetchRoute(path: string): void {
  if (typeof window === 'undefined') return;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (conn?.saveData) return;

  const base = path.startsWith('/vlak/')
    ? '/vlak'
    : path.startsWith('/kolodvor/')
      ? '/kolodvor'
      : path.split('?')[0];

  if (prefetched.has(base)) return;
  const loader = ROUTE_LOADERS[base];
  if (!loader) return;

  prefetched.add(base);
  void loader().catch(() => {
    prefetched.delete(base);
  });
}
