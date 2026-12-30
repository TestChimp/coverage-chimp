import { defineConfig } from 'tsup';

const common = { outDir: 'dist', platform: 'node', splitting: false, sourcemap: false, clean: false } as const;

export default defineConfig([
  { ...common, entry: { cli: 'src/cli.ts' }, format: 'esm', target: 'node20' },
  // Loaded into every Node process of the measured run, including the user's servers.
  // It must not fail on an older Node than the CLI itself supports.
  { ...common, entry: { preload: 'src/preload/index.cts' }, format: 'cjs', target: 'node18' },
  { ...common, entry: { reporter: 'src/preload/reporter.cts' }, format: 'cjs', target: 'node18' },
  { ...common, entry: { listReporter: 'src/preload/listReporter.cts' }, format: 'cjs', target: 'node18' },
  { ...common, entry: { 'esm-hooks': 'src/preload/esm-hooks.mts' }, format: 'esm', outExtension: () => ({ js: '.mjs' }), target: 'node18' },
]);
