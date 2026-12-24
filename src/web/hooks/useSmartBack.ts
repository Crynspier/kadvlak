import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';

/**
 * Returns a smart back-navigation handler that uses in-app browser history (`navigate(-1)`)
 * whenever the user arrived from another page inside Kadvlak, and cleanly falls back to
 * `fallbackUrl` (e.g. `/`) when the page was opened directly via external link/bookmark.
 */
export function useSmartBack(fallbackUrl = '/'): {
  canGoBack: boolean;
  goBack: () => void;
} {
  const navigate = useNavigate();
  const canGoBack =
    typeof window !== 'undefined' &&
    typeof window.history.state === 'object' &&
    window.history.state !== null &&
    typeof (window.history.state as { idx?: unknown }).idx === 'number' &&
    (window.history.state as { idx: number }).idx > 0;

  const goBack = useCallback(() => {
    if (canGoBack) {
      navigate(-1);
    } else {
      navigate(fallbackUrl);
    }
  }, [canGoBack, navigate, fallbackUrl]);

  return { canGoBack, goBack };
}
