import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const target = `http://127.0.0.1:${process.env.PORT ?? 4317}`;
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': target,
      '/snapshots': target,
      '/ws': { target: target.replace('http', 'ws'), ws: true },
    },
  },
  build: { chunkSizeWarningLimit: 2000, sourcemap: true },
});
