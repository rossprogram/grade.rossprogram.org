import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // pdf.js 5 uses top-level await and Promise.withResolvers.
  build: { target: 'es2022' },
  server: { host: true },
});
