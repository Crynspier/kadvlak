import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import './styles/tokens.css';
import { App } from './App';
import { tryChunkRecoveryReload } from './utils/lazyWithRetry';

registerSW({ immediate: true });

// Seamlessly recover if a new Cloudflare Pages deploy replaces an old lazy chunk hash while a tab is open
window.addEventListener('vite:preloadError', (event) => {
  if (tryChunkRecoveryReload()) {
    event.preventDefault();
  }
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
