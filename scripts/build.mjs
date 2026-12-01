// Builds main, preload and renderer bundles into dist/.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'dist');
fs.rmSync(out, { recursive: true, force: true });
const common = { bundle: true, sourcemap: true, logLevel: 'info', absWorkingDir: root };

await build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'dist/main/main.js', platform: 'node', format: 'cjs', target: 'node20', packages: 'external', supported: { 'dynamic-import': true } });
await build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'dist/main/preload.js', platform: 'node', format: 'cjs', target: 'node20', external: ['electron'] });
await build({ ...common, entryPoints: ['src/renderer/app.ts'], outfile: 'dist/renderer/app.js', platform: 'browser', format: 'iife', target: 'chrome120' });
for (const f of ['index.html', 'styles.css']) fs.copyFileSync(path.join(root, 'src/renderer', f), path.join(out, 'renderer', f));
// electron-builder bundles build/ms-playwright (filled by `npm run browsers:bundle`); keep the folder present.
fs.mkdirSync(path.join(root, 'build', 'ms-playwright'), { recursive: true });
console.log('Build complete →', out);
