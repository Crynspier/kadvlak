import fs from 'node:fs/promises';
import path from 'node:path';
import { enrichAlertsWithCorridorsAndRoads } from '../src/lib/alerts/enrichAlerts.ts';
import { parseHzppInfoHtml } from '../src/lib/alerts/hzppParser.ts';
import type { ScheduleBundle, ServiceAlert } from '../src/lib/transit/types.ts';

const ALERTS_URL = process.env.HZPP_ALERTS_URL || 'https://www.hzpp.hr/hr/informacije?type=info';
const SCHEDULE_PATH = path.resolve(process.cwd(), 'public/data/schedule.json');
const OUT_PATH = path.resolve(process.cwd(), 'public/data/alerts-snapshot.json');

async function main() {
  console.log(`[alerts] Fetching ${ALERTS_URL}...`);
  const res = await fetch(ALERTS_URL, {
    headers: { 'User-Agent': 'Kadvlak-Alerts-Builder/1.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const updatedAt = new Date().toISOString();
  const alerts: ServiceAlert[] = parseHzppInfoHtml(html, ALERTS_URL, updatedAt);

  const schedRaw = await fs.readFile(SCHEDULE_PATH, 'utf8');
  const bundle = JSON.parse(schedRaw) as ScheduleBundle;

  const { busRoutesResolved } = await enrichAlertsWithCorridorsAndRoads(alerts, bundle);

  const payload = { updatedAt, alerts };
  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  const json = JSON.stringify(payload);
  await fs.writeFile(OUT_PATH, json, 'utf8');
  console.log(
    `[alerts] Wrote ${OUT_PATH}: ${alerts.length} alerts (${busRoutesResolved} with paved-road OSRM bus routes, ${(json.length / 1024).toFixed(1)} KB).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
