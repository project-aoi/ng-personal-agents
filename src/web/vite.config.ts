import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = dirname(fileURLToPath(import.meta.url));
const apiPort = process.env['NGPA_PORT'] || '3090';
const apiHost =
  process.env['NGPA_HOST'] && process.env['NGPA_HOST'] !== '0.0.0.0'
    ? process.env['NGPA_HOST']
    : '127.0.0.1';
const target = `http://${apiHost.includes(':') ? `[${apiHost}]` : apiHost}:${apiPort}`;

export default defineConfig({
  root,
  base: '/',
  plugins: [react()],
  build: {
    outDir: resolve(root, '../../dist/web'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom'],
          markdown: ['marked', 'dompurify', 'highlight.js/lib/core'],
          icons: ['lucide-react'],
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: Number(process.env['NGPA_WEB_PORT'] || 5173),
    strictPort: false,
    proxy: {
      // Anchored so client modules under `/api/...` inside src/web aren't proxied
      '^/api/': { target, changeOrigin: true },
    },
  },
  preview: {
    host: '127.0.0.1',
  },
});
