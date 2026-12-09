export interface CronWorkerEnv {
  KADVLAK_BASE_URL?: string;
}

const DEFAULT_BASE_URL = 'https://kadvlak.pages.dev';

async function pingEndpoint(url: string, method: 'GET' | 'POST'): Promise<void> {
  const res = await fetch(url, {
    method,
    headers: {
      'User-Agent': 'Kadvlak-Cron/1.0 (+https://github.com/Crynspier/kadvlak)',
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    throw new Error(`${method} ${url} failed with HTTP ${res.status}`);
  }
  // Drain response body cleanly so Cloudflare closes the subrequest promptly
  await res.text();
}

export default {
  async scheduled(
    controller: { cron: string },
    env: CronWorkerEnv,
    ctx: { waitUntil: (p: Promise<unknown>) => void },
  ): Promise<void> {
    const base = (env.KADVLAK_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');

    if (controller.cron === '*/15 * * * *') {
      ctx.waitUntil(
        Promise.allSettled([
          pingEndpoint(`${base}/api/refresh`, 'POST'),
          pingEndpoint(`${base}/api/live`, 'GET'),
        ]),
      );
      return;
    }

    // Default 2-minute live train sampling (records confirmed stations & segment learning into D1)
    ctx.waitUntil(pingEndpoint(`${base}/api/live`, 'GET'));
  },

  async fetch(): Promise<Response> {
    return new Response(
      JSON.stringify({
        service: 'kadvlak-cron',
        ok: true,
        schedules: ['*/2 * * * * (/api/live)', '*/15 * * * * (/api/refresh)'],
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      },
    );
  },
};
