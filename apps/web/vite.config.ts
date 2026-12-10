import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 3722,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3721',
        changeOrigin: false,
      },
    },
  },
});
