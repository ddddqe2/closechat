import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

function byPackage(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined;
  const match = /node_modules[\\/](?:.pnpm[\\/])?([^\\/]+)/.exec(id);
  if (!match) return 'vendor';
  const name = match[1]!.replace(/^@/, '').replace(/[\\/]/g, '-');
  return name.startsWith('fluentui') ? 'fluentui' : 'vendor';
}

const root = fileURLToPath(new URL('../..', import.meta.url));

/** Separate build for the administration console: its own output directory and entry. */
export default defineConfig({
  envDir: root,
  plugins: [react()],
  build: {
    outDir: 'dist-admin',
    sourcemap: false,
    target: 'es2022',
    rollupOptions: { input: { admin: 'admin.html' }, output: { manualChunks: byPackage } },
  },
});
