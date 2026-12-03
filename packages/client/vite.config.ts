import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // pdf.js 5+ uses top-level await and Promise.withResolvers.
  build: { target: 'es2022' },
  server: {
    host: true,
    // The API runs on :3000; same-origin to the browser, so cookies and the Origin check just work.
    proxy: { '/api': { target: 'http://127.0.0.1:3000', changeOrigin: false, ws: true } },
  },
});
