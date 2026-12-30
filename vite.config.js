import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// Workbox builds the service worker through a file in the temp folder. On some
// Windows setups the system temp folder rejects that write (EPERM), so use a
// local .tmp folder there instead.
function ensureWritableTemp() {
  if (process.platform !== 'win32') return;
  const local = path.resolve(import.meta.dirname, '.tmp');
  fs.mkdirSync(local, { recursive: true });
  process.env.TEMP = local;
  process.env.TMP = local;
  process.env.TMPDIR = local;
}

ensureWritableTemp();

// Relative base so the built game works from any folder, including the
// GitHub Pages project URL (https://<user>.github.io/DragonLand/).
export default defineConfig({
  base: './',
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'DragonLand',
        short_name: 'DragonLand',
        description:
          'A 3D dragon flight game. Soar over the Shattered Isle, gather ember crystals, and burn the shadow beacons.',
        theme_color: '#100b18',
        background_color: '#100b18',
        display: 'standalone',
        orientation: 'landscape',
        start_url: './',
        scope: './',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'icons/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        // The plugin adds the manifest and its icons to the precache list itself,
        // so the glob must not match them again (duplicate entries break install).
        globPatterns: ['**/*.{js,css,html}'],
      },
    }),
  ],
});
