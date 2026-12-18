import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';

// Lab pages (lab/<name>/index.html) are dev-only harnesses for single modules.
// They are served by `vite dev` and deliberately left out of production builds.
const labs = existsSync('lab')
  ? readdirSync('lab', { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  : [];

export default defineConfig(({ command }) => ({
  base: './',
  server: { port: Number(process.env.PORT ?? 5180), strictPort: false, hmr: process.env.NO_HMR ? false : undefined },
  build: {
    target: 'es2023',
    chunkSizeWarningLimit: 4000,
    rollupOptions: { input: { main: resolve('index.html') } },
  },
  define: { __LABS__: JSON.stringify(command === 'serve' ? labs : []) },
}));
