import { defineConfig } from 'vite';
import { resolve } from 'node:path';

const devRoutes = {
  name: 'dev-routes',
  configureServer(server: any) {
    server.middlewares.use((req: any, _res: any, next: any) => {
      const u = req.url ?? '';
      if (/^\/display(\/|$|\?)/.test(u)) req.url = '/display.html';
      else if (/^\/controller(\?|$)/.test(u)) req.url = '/controller.html';
      next();
    });
  },
};

export default defineConfig({
  plugins: [devRoutes],
  server: {
    port: 5173,
    proxy: { '/socket.io': { target: 'http://localhost:3001', ws: true } },
  },
  appType: 'mpa',
  build: {
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        controller: resolve(__dirname, 'controller.html'),
        display: resolve(__dirname, 'display.html'),
      },
    },
  },
  test: { environment: 'node' },
} as any);
