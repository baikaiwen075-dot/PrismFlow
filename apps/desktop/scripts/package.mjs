import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build, Platform } from 'electron-builder';

const require = createRequire(import.meta.url);
await build({
  projectDir: fileURLToPath(new URL('../', import.meta.url)),
  targets: Platform.WINDOWS.createTarget(),
  config: { electronVersion: require('electron/package.json').version },
  publish: 'never',
});
