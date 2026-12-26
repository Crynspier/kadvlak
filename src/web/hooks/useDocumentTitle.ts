import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

const DEFAULT_TITLE = 'Kadvlak | HŽPP vozni red i stanje vlakova';
const CANONICAL_ORIGIN = 'https://kadvlak.pages.dev';

function buildClientCanonical(pathname: string, search: string): string {
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/';
  if (cleanPath === '/relacija') {
    const params = new URLSearchParams(search);
    const from = params.get('from')?.trim();
    const to = params.get('to')?.trim();
    if (from && to) {
      return `${CANONICAL_ORIGIN}/relacija?${new URLSearchParams({ from, to }).toString()}`;
    }
    return `${CANONICAL_ORIGIN}/relacija`;
  }
  return `${CANONICAL_ORIGIN}${cleanPath}`;
}

/**
 * Sets a clear, scannable browser tab title and keeps <link rel="canonical">
 * aligned with the active SPA route.
 */
export function useDocumentTitle(title: string | null | undefined) {
  const { pathname, search } = useLocation();

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.title = title ? `${title} · Kadvlak` : DEFAULT_TITLE;
    const link = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (link) {
      link.href = buildClientCanonical(pathname, search);
    }
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [title, pathname, search]);
}
