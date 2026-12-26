const CANONICAL_ORIGIN = 'https://kadvlak.pages.dev';

interface RouteMeta {
  canonical: string;
  title?: string;
  description?: string;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
}

export function resolveSpaRouteMeta(requestUrl: URL): RouteMeta | null {
  const pathname = requestUrl.pathname;

  // Never rewrite static verification files or non-SPA files with extensions
  if (/^\/google[a-z0-9]+\.html$/i.test(pathname) || /\.[a-z0-9]{1,8}$/i.test(pathname)) {
    return null;
  }

  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/';

  if (cleanPath === '/') {
    return { canonical: `${CANONICAL_ORIGIN}/` };
  }

  if (cleanPath === '/planer') {
    return {
      canonical: `${CANONICAL_ORIGIN}/planer`,
      title: 'Planer po karti · Kadvlak',
      description:
        'Ručno složi rutu vlakom i presjedanja po interaktivnoj karti HŽPP pruga u Hrvatskoj.',
    };
  }

  if (cleanPath === '/karta') {
    return {
      canonical: `${CANONICAL_ORIGIN}/karta`,
      title: 'Karta vlakova uživo · Kadvlak',
      description:
        'Interaktivna karta aktivnih HŽPP vlakova uživo, pruga i zamjenskih autobusa u Hrvatskoj.',
    };
  }

  if (cleanPath === '/stanje') {
    return {
      canonical: `${CANONICAL_ORIGIN}/stanje`,
      title: 'Stanje u prometu i zamjenski autobusi · Kadvlak',
      description:
        'Službene HŽPP obavijesti o radovima, zatvorima pruga, kašnjenjima i rutama zamjenskih autobusa.',
    };
  }

  if (cleanPath === '/o-aplikaciji') {
    return {
      canonical: `${CANONICAL_ORIGIN}/o-aplikaciji`,
      title: 'O aplikaciji · Kadvlak',
      description:
        'O projektu Kadvlak: otvoreni kod, izvori HŽPP podataka, metodologija procjene položaja i javni API.',
    };
  }

  if (cleanPath === '/pravna-napomena') {
    return {
      canonical: `${CANONICAL_ORIGIN}/pravna-napomena`,
      title: 'Pravna napomena · Kadvlak',
      description: 'Pravna napomena i uvjeti korištenja nezavisne aplikacije Kadvlak.',
    };
  }

  if (cleanPath === '/privatnost') {
    return {
      canonical: `${CANONICAL_ORIGIN}/privatnost`,
      title: 'Privatnost · Kadvlak',
      description: 'Politika privatnosti aplikacije Kadvlak: bez računa, bez kolačića za praćenje i bez oglasa.',
    };
  }

  if (cleanPath === '/putovanje') {
    return {
      canonical: `${CANONICAL_ORIGIN}/putovanje`,
      title: 'Praćenje putovanja · Kadvlak',
      description: 'Praćenje presjedanja uživo i status vlakova na odabranom putovanju.',
    };
  }

  if (cleanPath === '/relacija') {
    const from = requestUrl.searchParams.get('from')?.trim();
    const to = requestUrl.searchParams.get('to')?.trim();
    if (from && to) {
      const qs = new URLSearchParams({ from, to }).toString();
      return {
        canonical: `${CANONICAL_ORIGIN}/relacija?${qs}`,
        title: 'Vozni red relacije · Kadvlak',
        description:
          'Cjelodnevni HŽPP vozni red, izravni vlakovi, pametna presjedanja i kašnjenja uživo.',
      };
    }
    return {
      canonical: `${CANONICAL_ORIGIN}/relacija`,
      title: 'Pretraga relacija · Kadvlak',
      description:
        'Pretraži HŽPP vozni red za cijeli dan s pametnim presjedanjima i kašnjenjima uživo.',
    };
  }

  const trainMatch = /^\/vlak\/([^/]+)$/.exec(cleanPath);
  if (trainMatch) {
    const trainId = safeDecodeSegment(trainMatch[1]);
    if (trainId) {
      return {
        canonical: `${CANONICAL_ORIGIN}/vlak/${encodeURIComponent(trainId)}`,
        title: `Vlak ${trainId} · Kadvlak`,
        description: `Vozni red, položaj na karti, kašnjenje uživo i stanice za vlak ${trainId} (HŽPP).`,
      };
    }
  }

  const stationMatch = /^\/kolodvor\/([^/]+)$/.exec(cleanPath);
  if (stationMatch) {
    const stopId = safeDecodeSegment(stationMatch[1]);
    if (stopId) {
      return {
        canonical: `${CANONICAL_ORIGIN}/kolodvor/${encodeURIComponent(stopId)}`,
        title: 'Ploča polazaka i dolazaka · Kadvlak',
        description: 'Polasci, dolasci i kašnjenja uživo na HŽPP kolodvoru ili stajalištu.',
      };
    }
  }

  return null;
}

/**
 * Rewrites canonical, OpenGraph, Twitter, and title/description tags in the SPA HTML shell
 * so each route advertises its own canonical URL instead of pointing Google to `/`.
 */
export function rewriteSpaHtmlMeta(html: string, requestUrl: URL): string {
  const meta = resolveSpaRouteMeta(requestUrl);
  if (!meta) return html;

  let out = html;
  const safeCanonical = escapeHtmlAttr(meta.canonical);

  out = out.replace(
    /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
    () => `<link rel="canonical" href="${safeCanonical}" />`,
  );
  out = out.replace(
    /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta property="og:url" content="${safeCanonical}" />`,
  );

  if (meta.title) {
    const safeTitle = escapeHtmlAttr(meta.title);
    out = out.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${safeTitle}</title>`);
    out = out.replace(
      /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
      () => `<meta property="og:title" content="${safeTitle}" />`,
    );
    out = out.replace(
      /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i,
      () => `<meta name="twitter:title" content="${safeTitle}" />`,
    );
  }

  if (meta.description) {
    const safeDesc = escapeHtmlAttr(meta.description);
    out = out.replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
      () => `<meta name="description" content="${safeDesc}" />`,
    );
    out = out.replace(
      /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
      () => `<meta property="og:description" content="${safeDesc}" />`,
    );
    out = out.replace(
      /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i,
      () => `<meta name="twitter:description" content="${safeDesc}" />`,
    );
  }

  // Per Google Site Names guidance, WebSite JSON-LD belongs strictly on the homepage (`/`).
  if (meta.canonical !== `${CANONICAL_ORIGIN}/`) {
    out = out.replace(/\s*<script\s+id="ld-website"[^>]*>[\s\S]*?<\/script>/i, '');
  }

  return out;
}
