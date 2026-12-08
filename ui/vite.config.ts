import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: rootDir,
  plugins: [preact()],
  build: {
    outDir: resolve(rootDir, '../public/ui'),
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    lib: {
      entry: resolve(rootDir, 'src/index.tsx'),
      formats: ['es'],
      fileName: () => 'poly-ui.js',
      cssFileName: 'poly-ui',
    },
    rollupOptions: {
      output: {
        assetFileNames: assetInfo => {
          if (assetInfo.names?.some(name => name.endsWith('.css'))) return 'poly-ui.css';
          return 'assets/[name]-[hash][extname]';
        },
      },
    },
  },
});
