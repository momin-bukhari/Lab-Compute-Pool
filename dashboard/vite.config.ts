import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * Vite configuration for the student dashboard.
 *
 * The dev server proxies `/api` to the NestJS API on port 3000, so the browser
 * sees a single origin in development exactly as it does in production behind
 * Caddy. Without this the dev server would need CORS, and the SSE stream would
 * have to survive a cross-origin hop it does not need.
 *
 * The proxy strips the `/api` prefix, because the API is mounted at the root:
 * `/api/jobs` reaches the API as `/jobs`. The same rewrite happens in nginx
 * and in Caddy, so the path a component uses is identical in all three
 * environments.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['src/**/*.test.ts'],
  },
});
