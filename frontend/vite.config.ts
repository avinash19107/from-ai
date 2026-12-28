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
  },
});
