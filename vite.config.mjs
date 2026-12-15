import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  resolve: { preserveSymlinks: true },
  plugins: [svelte()],
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true
  },
  build: {
    outDir: 'dist-ui',
    emptyOutDir: true,
    sourcemap: false
  }
});
