import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    // el server Fastify sirve este build estático desde packages/server/public
    outDir: '../server/public',
    emptyOutDir: true,
  },
  server: {
    proxy: { '/api': 'http://localhost:7331', '/healthz': 'http://localhost:7331' },
  },
});
