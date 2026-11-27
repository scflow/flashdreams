import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';
import driveExportPlugin from './export-api.mjs';

function tailscaleHostname(): string | undefined {
  try {
    const status = execFileSync('tailscale', ['status', '--json', '--peers=false'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    const host = JSON.parse(status).Self?.DNSName?.toLowerCase().replace(/\.$/, '');
    if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(host)) return host;
  } catch {
    // Local development also works without Tailscale.
  }
}

export default defineConfig(({ command }) => {
  const httpsHost = command === 'serve' ? tailscaleHostname() : undefined;
  return {
    plugins: [driveExportPlugin({ httpsHost })],
    build: { rollupOptions: { input: { home: 'index.html', cockpit: 'cockpit.html', comparison: 'comparison.html' } } },
    preview: { host: '127.0.0.1' },
    server: {
      host: '0.0.0.0',
      allowedHosts: httpsHost ? [httpsHost] : [],
      port: 5173,
      strictPort: true,
      watch: { usePolling: true, interval: 500 },
      proxy: {
        '/api/webrtc': {
          target: process.env.VITE_BACKEND_URL || 'http://127.0.0.1:8089',
          changeOrigin: true,
        },
      },
    },
  };
});
