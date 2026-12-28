import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [
        'favicon.ico',
        'favicon-48.png',
        'favicon-96.png',
        'favicon-192.png',
        'favicon.svg',
        'apple-touch-icon.png',
        'icon-192.png',
        'icon-512.png',
        'icon-512-maskable.png',
        'fonts/*.woff2',
      ],
      manifest: {
        name: 'Kadvlak - HŽPP vozni red i stanje vlakova',
        short_name: 'Kadvlak',
        description:
          'Nezavisni pregled voznog reda, pametnih presjedanja, karte i obavijesti za vlakove u Hrvatskoj.',
        theme_color: '#111214',
        background_color: '#111214',
        display: 'standalone',
        start_url: '/',
        lang: 'hr',
        icons: [
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icon-512-maskable.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
          {
            src: '/favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any',
          },
        ],
        shortcuts: [
          {
            name: 'Pretraga relacije',
            short_name: 'Pretraga',
            url: '/',
            icons: [{ src: '/icon-192.png', sizes: '192x192' }],
          },
          {
            name: 'Složi rutu po karti',
            short_name: 'Planer',
            url: '/planer',
            icons: [{ src: '/icon-192.png', sizes: '192x192' }],
          },
          {
            name: 'Karta vlakova uživo',
            short_name: 'Karta',
            url: '/karta',
            icons: [{ src: '/icon-192.png', sizes: '192x192' }],
          },
          {
            name: 'Stanje u prometu',
            short_name: 'Stanje',
            url: '/stanje',
            icons: [{ src: '/icon-192.png', sizes: '192x192' }],
          },
        ],
      },
      workbox: {
        cleanupOutdatedCaches: true,
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        // ~1.05 MB MapLibre WebGL vendor chunk (stable hash across app deploys): cache on first use.
        // Keep RailMap-*.js (~9.5 kB gzip) IN precache so an old SW can never mismatch its hash against index.html!
        globIgnores: ['**/maplibre-*.js'],
        navigateFallbackDenylist: [
          /^\/api(?:\/|$)/,
          /^\/assets\//,
          /^\/data\//,
          /^\/fonts\//,
          /^\/\.well-known\//,
          /^\/llms\.txt$/,
          /^\/robots\.txt$/,
          /^\/sitemap\.xml$/,
          /^\/google[a-z0-9]+\.html$/,
        ],
        runtimeCaching: [
          {
            urlPattern: /\/assets\/(maplibre|RailMap)-/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'kadvlak-map-code-v2',
              cacheableResponse: { statuses: [200] },
              plugins: [
                {
                  cacheWillUpdate: async ({ response }) => {
                    const ct = response.headers.get('content-type') || '';
                    return /javascript|ecmascript|css/i.test(ct) ? response : null;
                  },
                },
              ],
              expiration: { maxEntries: 6 },
            },
          },
          {
            urlPattern: /\/data\/(schedule|rail-segments|alerts-snapshot)\.json$/,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'kadvlak-schedule-cache',
              // Tell open tabs when a newer timetable has landed (see AppContext)
              broadcastUpdate: { channelName: 'kadvlak-data', options: {} },
              expiration: {
                maxEntries: 6,
                maxAgeSeconds: 60 * 60 * 24 * 7,
              },
            },
          },
          {
            urlPattern: /\/api\/(alerts|status|stats)/,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'kadvlak-api-cache',
              networkTimeoutSeconds: 4,
              expiration: {
                maxEntries: 30,
                maxAgeSeconds: 60 * 60 * 6,
              },
            },
          },
        ],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
  preview: {
    proxy: {},
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/maplibre-gl/')) return 'maplibre';
          if (id.includes('node_modules/react-router')) return 'router';
          if (
            id.includes('node_modules/react/') ||
            id.includes('node_modules/react-dom/') ||
            id.includes('node_modules/scheduler/')
          ) {
            return 'react-vendor';
          }
          return undefined;
        },
      },
    },
  },
});
