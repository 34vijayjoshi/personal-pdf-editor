import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './' so the built app works on GitHub Pages project sites and any
// static host sub-path without rebuild. See README deployment notes.
export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    target: 'es2022', // pdf.js 4.x uses top-level await
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        manualChunks: {
          pdfjs: ['pdfjs-dist'],
          pdflib: ['@cantoo/pdf-lib'],
        },
      },
    },
  },
});
