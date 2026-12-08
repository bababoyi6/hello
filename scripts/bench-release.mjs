import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const cwd = fileURLToPath(root);
const output = new URL('dist/release-benchmarks/', root);
mkdirSync(output, { recursive: true });

const baseline = process.argv.find(arg => arg.startsWith('--against-file='))?.slice(15) ??
  'release/telegram_webproxy.js';
const release = 'dist/release/telegram_webproxy.js';
const comparison = ['--against-file=' + baseline, '--candidate=' + release];
const stability = ['benchmarks/stability.mjs', '--seconds=120', '--lanes=32', '--fragmented-media'];
const jobs = [
  ['startup', ['benchmarks/startup.mjs', '--tcp', ...comparison]],
  ['transport', ['--expose-gc', 'benchmarks/transport.mjs', '--sizes', '--concurrent', '--verify', '--tcp',
    '--tcp-baseline', ...comparison]],
  ['stability-baseline', [...stability, '--against-file=' + baseline]],
  ['stability-release', [...stability, '--against-file=' + release]],
];
for (const [name, args] of jobs) {
  const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => {
      if (status === 0) resolve();
      else reject(new Error(`${name} failed (${status ?? signal})`));
    });
  });
  const tee = new Transform({
    transform(chunk, _, callback) {
      process.stdout.write(chunk);
      callback(null, chunk);
    },
  });
  await Promise.all([pipeline(child.stdout, tee, createWriteStream(new URL(name + '.log', output))), completed]);
}
