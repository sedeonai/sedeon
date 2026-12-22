import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// The OFL requires the license to travel with a redistributed font — the license documents of the fonts in the bundle are emitted together to dist/licenses.
const FONT_PACKAGES = ['@fontsource-variable/inter', '@fontsource-variable/jetbrains-mono'];
function fontLicenses(): Plugin {
  return {
    name: 'font-licenses',
    apply: 'build',
    generateBundle() {
      for (const pkg of FONT_PACKAGES) {
        const file = fileURLToPath(new URL(`./node_modules/${pkg}/LICENSE`, import.meta.url));
        this.emitFile({ type: 'asset', fileName: `licenses/${pkg.split('/')[1]}-OFL.txt`, source: readFileSync(file, 'utf8') });
      }
    },
  };
}

// The server serves the build output under /console/ — only the dev server runs at /.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/console/' : '/',
  plugins: [react(), fontLicenses()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8787', changeOrigin: true },
      '/ws':  { target: 'ws://localhost:8787',   ws: true },
    },
  },
}));
