// Bundles the main and preload scripts (the app's and the overlay's) for Electron (CommonJS). The server URL baked into a build comes from
// CREWBOT_SERVER_URL (for example your Railway URL); people can still change it from the tray menu.
import { build } from 'esbuild';

const serverUrl = process.env.CREWBOT_SERVER_URL ?? 'http://localhost:8787';
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'bufferutil', 'utf-8-validate'], sourcemap: true, logLevel: 'info' };
await build({ ...common, entryPoints: ['src/main.ts'], outfile: 'dist/main.js', define: { __DEFAULT_SERVER_URL__: JSON.stringify(serverUrl) } });
await build({ ...common, entryPoints: ['src/preload.ts'], outfile: 'dist/preload.js' });
await build({ ...common, entryPoints: ['src/overlay-preload.ts'], outfile: 'dist/overlay-preload.js' });
