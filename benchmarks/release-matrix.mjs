import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { flag } from './reference.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const phase = flag('phase') ?? 'memory';
const profiles = [...new Set((flag('profiles') ?? (phase === 'soak' ? 'v0' : 'v1,v2,v4,v5,full')).split(','))];
const candidates = profiles.filter(profile => profile !== 'v0');
const label = flag('label') ?? phase;
assert.ok(/^[a-z0-9-]+$/.test(label) && profiles.every(profile => /^[a-z0-9-]+$/.test(profile)));
assert.ok(['memory', 'startup', 'transport', 'load', 'soak'].includes(phase));
const output = new URL(`../dist/deep-audit/${label}/`, import.meta.url);
mkdirSync(output, { recursive: true });

const baseline = 'dist/deep-audit/V0.js';
const file = profile => profile === 'v0' ? baseline : `dist/release-candidates/${profile}.js`;
const reference = '--against-file=' + baseline;
const hashes = Object.fromEntries(['v0', ...candidates].map(profile => {
  const bytes = readFileSync(new URL('../' + file(profile), import.meta.url));
  return [profile, { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }];
}));
assert.equal(hashes.v0.sha256, '6b7f6a85b900cccc6aaef11e2b00f29113f89c90b7412af5ab8f8de2a250d416');
writeFileSync(new URL('manifest.json', output), JSON.stringify({
  phase, node: process.version, v8: process.versions.v8, platform: process.platform,
  cpu: cpus()[0]?.model, cores: cpus().length, args: process.argv.slice(2), artifacts: hashes,
}, null, 2) + '\n');

async function run(name, args) {
  console.log(name);
  const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`${name}: ${code ?? signal}`)));
  });
  await Promise.all([finished, pipeline(child.stdout, createWriteStream(new URL(name + '.jsonl', output)))]);
}

const stability = ['--expose-gc', 'benchmarks/stability.mjs', '--fragmented-media'];
const lanes = '--lanes=' + (flag('lanes') ?? '32');
if (phase === 'memory') {
  const count = '--passes=' + (flag('passes') ?? '120');
  for (const profile of ['v0', ...candidates]) {
    const order = ['v0', profile, profile, 'v0'];
    for (const [index, variant] of order.entries()) {
      await run(`${profile}-${index + 1}-${variant}`, [...stability, lanes, count, '--against-file=' + file(variant)]);
    }
  }
} else if (phase === 'load') {
  for (const profile of ['v0', ...candidates]) {
    for (const size of [8, 16, 32, 64, 128]) {
      await run(`${profile}-${size}`, [...stability, `--lanes=${size}`, '--passes=20', '--against-file=' + file(profile)]);
    }
  }
} else if (phase === 'soak') {
  for (const profile of profiles) {
    await run(profile, [...stability, lanes, '--seconds=' + (flag('seconds') ?? '3600'),
      '--sample-seconds=60', '--against-file=' + file(profile)]);
  }
} else {
  for (const profile of ['v0', ...candidates]) {
    const candidate = '--candidate=' + file(profile);
    if (phase === 'startup') {
      const workload = flag('recovery') === 'yes' ? '--recovery' : '--tcp';
      const rounds = flag('rounds');
      await run(profile, ['benchmarks/startup.mjs', workload, '--samples',
        ...(rounds ? ['--rounds=' + rounds] : []), reference, candidate]);
    } else {
      const only = flag('only');
      await run(profile, ['--expose-gc', 'benchmarks/transport.mjs', '--samples', '--verify', '--concurrent',
        '--sizes', '--tcp', '--tcp-baseline', '--rounds=' + (flag('rounds') ?? '7'),
        ...(only ? ['--only=' + only] : []), reference, candidate]);
    }
  }
}
