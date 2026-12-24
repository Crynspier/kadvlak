import { useEffect } from 'react';

const DEFAULT_TITLE = 'Kadvlak (Kad vlak) | HŽPP vozni red i stanje vlakova';

/**
 * Sets a clear, scannable browser tab title for the current view and restores
 * the default title when navigating away.
 */
export function useDocumentTitle(title: string | null | undefined) {
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.title = title ? `${title} · Kadvlak` : DEFAULT_TITLE;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [title]);
}
