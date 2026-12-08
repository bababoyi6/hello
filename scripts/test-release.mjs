import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const artifact = process.argv.find(arg => arg.startsWith('--artifact='))?.slice(11);
const js = readFileSync(artifact ?? new URL('dist/release/telegram_webproxy.js', root));
assert.ok(js.length && !/[\r\n\u2028\u2029]/.test(js.toString()));

mkdirSync(new URL('dist/', root), { recursive: true });
const dist = realpathSync(new URL('dist/', root));
const staging = mkdtempSync(join(dist, 'test-release-'));
const require = createRequire(import.meta.url);
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
try {
  for (const entry of ['package.json', 'src', 'tests', 'vitest.config.js', 'vitest.workers.config.js', 'wrangler.test.jsonc']) {
    cpSync(fileURLToPath(new URL(entry, root)), join(staging, entry), { recursive: true });
  }
  mkdirSync(join(staging, 'scripts'));
  cpSync(new URL('scripts/node-sockets.mjs', root), join(staging, 'scripts', 'node-sockets.mjs'));
  writeFileSync(join(staging, 'telegram_webproxy.js'), js);
  // Load the same release under the paths expected by the runtime suite.
  mkdirSync(join(staging, 'dist', 'workers', 'verified'), { recursive: true });
  mkdirSync(join(staging, 'dist', 'verified'), { recursive: true });
  writeFileSync(join(staging, 'dist', 'workers', 'verified', 'telegram_webproxy.js'), js);
  writeFileSync(join(staging, 'dist', 'verified', '_worker.js'), js);
  for (const config of ['vitest.config.js', 'vitest.workers.config.js']) {
    execFileSync(process.execPath, [vitest, 'run', '--config', config], { cwd: staging, stdio: 'inherit' });
  }
} finally {
  const target = realpathSync(staging);
  const child = relative(dist, target);
  assert.ok(child.startsWith('test-release-') && !child.includes(sep) && !isAbsolute(child));
  rmSync(target, { recursive: true, force: true });
}
