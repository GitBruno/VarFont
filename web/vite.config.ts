import { defineConfig } from 'vite';

export default defineConfig({
  base: '/VarFont/',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    target: 'es2022',
    assetsInlineLimit: 0,
  },
  server: {
    port: 5173,
  },
  optimizeDeps: {
    exclude: ['harfbuzzjs'],
  },
});
