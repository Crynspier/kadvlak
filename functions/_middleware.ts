import { resolveSpaRouteMeta, rewriteSpaHtmlMeta } from '../src/worker/seoMeta';

interface PagesMiddlewareContext {
  request: Request;
  next: () => Promise<Response>;
  passThroughOnException: () => void;
}

/**
 * Cloudflare Pages middleware that injects per-route canonical, OpenGraph, and title/description
 * tags into the SPA HTML shell (and removes homepage-only WebSite JSON-LD from inner routes).
 * Static assets, `/api/*`, and `/` pass straight through without buffering the response body.
 */
export async function onRequest(context: PagesMiddlewareContext): Promise<Response> {
  context.passThroughOnException();

  if (context.request.method !== 'GET') {
    return context.next();
  }

  const reqUrl = new URL(context.request.url);

  // Never let Cloudflare Pages SPA fallback answer missing hashed JS/CSS/data/font assets with
  // HTTP 200 text/html (which poisons Workbox CacheFirst caches with index.html!).
  if (
    reqUrl.pathname.startsWith('/assets/') ||
    reqUrl.pathname.startsWith('/data/') ||
    reqUrl.pathname.startsWith('/fonts/')
  ) {
    const assetRes = await context.next();
    const assetCt = assetRes.headers.get('content-type') || '';
    if (assetRes.ok && assetCt.includes('text/html')) {
      return new Response('Asset not found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }
    return assetRes;
  }

  if (
    reqUrl.pathname === '/' ||
    reqUrl.pathname.startsWith('/api/') ||
    reqUrl.pathname === '/api' ||
    !resolveSpaRouteMeta(reqUrl)
  ) {
    return context.next();
  }

  const res = await context.next();
  const ct = res.headers.get('content-type') || '';
  if (!res.ok || !ct.includes('text/html')) {
    return res;
  }

  const html = await res.text();
  const rewritten = rewriteSpaHtmlMeta(html, reqUrl);
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  return new Response(rewritten, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
