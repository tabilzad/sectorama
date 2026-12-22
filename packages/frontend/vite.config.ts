import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'path';
import { execSync } from 'child_process';

/**
 * Version shown in the footer. CI passes the release tag as APP_VERSION
 * ("v0.1.0"). The leading "v" is dropped exactly as appVersion() in the backend
 * drops it, so the footer starts from the version /api/v1/health reports
 * ("0.1.0"). A release version (major.minor...) then gets a "v": the footer
 * links it to that tag's GitHub release, and the "v" sets it apart from a
 * commit hash. Anything else, such as 'dev', shows as the backend reports it.
 * Without APP_VERSION the footer shows the short commit hash.
 */
function getVersion(): string {
  const appVersion = process.env['APP_VERSION'];
  if (appVersion) {
    const reported = /^v\d/.test(appVersion) ? appVersion.slice(1) : appVersion;
    return /^\d+\.\d/.test(reported) ? `v${reported}` : reported;
  }
  try {
    return execSync('git rev-parse --short HEAD', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return 'dev';
  }
}

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      manifest: {
        name: 'Sectorama — Disk Monitor',
        short_name: 'Sectorama',
        description: 'Self-hosted disk benchmark and health monitor',
        theme_color: '#0d1117',
        background_color: '#0d1117',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        icons: [
          { src: '/pwa-64x64.png',              sizes: '64x64',   type: 'image/png', purpose: 'any' },
          { src: '/pwa-192x192.png',             sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/pwa-512x512.png',             sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/maskable-icon-512x512.png',   sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8888',
        changeOrigin: true,
      },
      '/ws': {
        target:  'ws://localhost:8888',
        ws:      true,
        // Disable the proxy socket timeout so the dev proxy never drops an idle
        // WebSocket connection. The server-side heartbeat (ping every 30 s) keeps
        // the connection alive at the network layer; we don't want the proxy
        // adding an additional timeout on top of that.
        timeout: 0,
      },
      '/drive-images': {
        target: 'http://localhost:8888',
        changeOrigin: true,
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(getVersion()),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['react', 'react-dom', 'react-router-dom'],
          query: ['@tanstack/react-query', '@tanstack/react-table'],
          charts: ['recharts'],
        },
      },
    },
  },
});
