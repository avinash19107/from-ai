import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

const isVercel = Boolean(process.env.VERCEL);

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: isVercel ? path.resolve(__dirname, 'dist') : path.resolve(__dirname, '../static'),
    emptyOutDir: true,
    target: 'es2020',
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('react-dom') || id.includes('/react/') || id.includes('scheduler')) {
            return 'react-vendor';
          }
          if (id.includes('pdfjs-dist')) return 'pdfjs';
          if (id.includes('/xlsx/') || id.includes('\\xlsx\\')) return 'sheetjs';
          if (id.includes('jspdf')) return 'jspdf';
          if (id.includes('docx-preview') || id.includes('jszip')) return 'ooxml';
          if (id.includes('firebase/firestore') || id.includes('@firebase/firestore')) {
            return 'firebase-firestore';
          }
          if (id.includes('firebase') || id.includes('@firebase')) {
            return 'firebase-core';
          }
          if (id.includes('motion') || id.includes('framer-motion')) {
            return 'motion';
          }
          if (
            id.includes('highlight.js') ||
            id.includes('lowlight') ||
            id.includes('react-markdown') ||
            id.includes('rehype') ||
            id.includes('remark') ||
            id.includes('micromark') ||
            id.includes('mdast') ||
            id.includes('hast') ||
            id.includes('unist')
          ) {
            return 'markdown';
          }
          if (id.includes('@hugeicons')) {
            return 'icons';
          }
          return undefined;
        },
      },
    },
  },
});
