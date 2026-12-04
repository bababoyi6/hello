import assert from 'node:assert/strict';
import { createHmac, hkdfSync, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { parseArgs } from 'node:util';
import '../scripts/node-sockets.mjs';
import { independentCTR, packet } from '../tests/fixtures.js';

const { encodeFrame, makeHead, visitFrames } = await import('../telegram_webproxy.js');

const { values, positionals: [passwordFile, ...targets] } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean' },
    dcs: { type: 'string', default: '1,2,3,4,5' },
    media: { type: 'boolean' },
    paired: { type: 'boolean' },
    rounds: { type: 'string', default: '3' },
    network: { type: 'string' },
  },
});
const { media: includeMedia, paired, network } = values;
const rounds = Number(values.rounds);
const dcs = [...new Set(values.dcs.split(',').map(Number))];
const usage = 'Usage: node experiments/probe-pages.mjs <test-password-file> [--dcs=1,2,3,4,5] [--media] [--paired] [--rounds=1..10] [--network=label] <https-origin> [...]';
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (!passwordFile || !targets.length || (paired && targets.length !== 2) ||
    !Number.isInteger(rounds) || rounds < 1 || rounds > 10 ||
    dcs.some(dc => !Number.isInteger(dc) || dc < 1 || dc > 5)) {
  throw new Error(usage);
}
const password = readFileSync(passwordFile, 'utf8').trimEnd();
assert.ok(password.length >= 16);

function proxySecret(host) {
  const seed = pbkdf2Sync(password, 'cf-tgproxy-dashboard-v1\0' + host, 16000, 32, 'sha256');
  return Buffer.from(hkdfSync('sha256', seed, 'cf-tgproxy-portal-v1', 'telegram-proxy\0' + host, 16));
}

async function checkAdmin(origin, secret) {
  const response = await fetch(origin + '/admin', {
    method: 'POST', headers: { Origin: origin }, redirect: 'manual',
    body: new URLSearchParams({ password }), signal: AbortSignal.timeout(12000),
  });
  if (response.status !== 303) {
    await response.body?.cancel();
    throw new Error('admin-login-' + response.status);
  }
  const cookie = response.headers.get('Set-Cookie')?.split(';')[0];
  if (!cookie) throw new Error('admin-cookie');
  const admin = await fetch(origin + '/admin', {
    headers: { Cookie: cookie }, redirect: 'error', signal: AbortSignal.timeout(12000),
  });
  if (admin.status !== 200) {
    await admin.body?.cancel();
    throw new Error('admin-page-' + admin.status);
  }
  if (!(await admin.text()).includes('&amp;secret=' + secret.toString('hex'))) throw new Error('password-only link mismatch');
}

function makeRequest() {
  const nonce = randomBytes(16);
  const request = Buffer.alloc(40);
  const messageId = (BigInt(Date.now()) * (1n << 32n) / 1000n) & ~3n;
  request.writeBigUInt64LE(messageId, 8);
  request.writeUInt32LE(20, 16);
  request.writeUInt32LE(0xbe7e8ef1, 20); // req_pq_multi
  nonce.copy(request, 24);
  return { nonce, request: packet(request, 0xee) };
}

async function probe({ origin, challenge, secret }, sample, started) {
  const { dc, media } = sample;
  const time = () => Math.round(performance.now() - started);
  const get = await fetch(origin + '/?bridge=' + challenge, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  sample.bridgeHeaders = time();
  const colo = /-([A-Z]{3})$/.exec(get.headers.get('cf-ray') ?? '')?.[1];
  if (colo) sample.colo = colo;
  if (get.status !== 200) {
    await get.body?.cancel();
    throw new Error('bridge-' + get.status);
  }
  const ticket = /"ticket":"([A-Za-z0-9_-]{43})"/.exec(await get.text())?.[1];
  if (!ticket) throw new Error('ticket');
  sample.bridge = time();
  const head = makeHead({ dc, mode: 0xee, media });
  const cipher = independentCTR(head, secret);
  const reverse = independentCTR(head, secret, true);
  const { nonce, request } = makeRequest();
  const wire = cipher.update(head);
  wire.set(head.subarray(0, 56));
  const frames = Buffer.concat([encodeFrame(1, 1), encodeFrame(2, 1, Buffer.concat([wire, cipher.update(request)]))]);
  const protocol = 'tproxy-lane-v1.' + ticket + '.1';
  const socket = new WebSocket(origin.replace('https:', 'wss:') + '/api/v1/ws', protocol);
  socket.binaryType = 'arraybuffer';
  let response = Buffer.alloc(0), timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('socket-timeout')), 12000);
      socket.addEventListener('open', () => {
        if (socket.protocol !== protocol) { reject(new Error('subprotocol')); return; }
        sample.upgrade = time();
        socket.send(frames);
        sample.uploaded = time();
      });
      socket.addEventListener('message', ({ data }) => {
        try {
          visitFrames(data, (type, sid, bytes, offset, end) => {
            if (sid !== 1 || type === 3) throw new Error('lane-closed');
            if (type !== 2) return;
            sample.first ??= time();
            response = Buffer.concat([response, reverse.update(bytes.subarray(offset, end))]);
            if (response.length > 4096) throw new Error('oversized-response');
          });
          if (response.length < 4) return;
          const size = response.readUInt32LE();
          if (size < 40 || size > 4092) throw new Error('transport-error');
          if (response.length < 4 + size) return;
          if (response.readBigUInt64LE(4) !== 0n || response.readUInt32LE(24) !== 0x05162463 ||
              !response.subarray(28, 44).equals(nonce)) throw new Error('invalid-resPQ');
          sample.resPQ = time();
          resolve();
        } catch (error) { reject(error); }
      });
      socket.addEventListener('error', () => reject(new Error('socket-error')), { once: true });
      socket.addEventListener('close', () => reject(new Error('socket-closed')), { once: true });
    });
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

const deployments = targets.map(target => {
  const url = URL.parse(target);
  assert.ok(url?.protocol === 'https:' && !isIP(url.hostname) && url.hostname.includes('.') &&
    !url.port && !url.username && !url.password && url.href === url.origin + '/', 'Expected an HTTPS origin with a DNS hostname');
  const secret = proxySecret(url.hostname);
  const challenge = createHmac('sha256', secret).update('tdesktop-web-proxy-bridge-v1\n' + url.hostname).digest('base64url');
  return { origin: url.origin, challenge, secret, samples: [] };
});
assert.equal(new Set(deployments.map(({ origin }) => origin)).size, deployments.length, 'Duplicate test origin');

function failureReason(error) {
  const code = error.cause?.code ?? error.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(code)) return code;
  const message = error.message;
  if (/^(?:(?:admin-login|admin-page|bridge)-\d{3}|admin-cookie|password-only link mismatch|ticket|socket-timeout|subprotocol|lane-closed|oversized-response|transport-error|invalid-resPQ|socket-error|socket-closed)$/.test(message)) {
    return message;
  }
  return error.name === 'TimeoutError' || error.name === 'AbortError' ? 'request-timeout' : 'network-or-runtime-error';
}

async function record(deployment, dc, media) {
  const sample = { dc, media, startedAt: new Date().toISOString() };
  const started = performance.now();
  try { await probe(deployment, sample, started); }
  catch (error) { sample.failure = failureReason(error); }
  sample.duration = Math.round(performance.now() - started);
  deployment.samples.push(sample);
}

function percentiles(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return { p50: values[Math.ceil(values.length * 0.5) - 1], p95: values[Math.ceil(values.length * 0.95) - 1] };
}

await Promise.all(deployments.map(async deployment => {
  try {
    await checkAdmin(deployment.origin, deployment.secret);
    deployment.adminCheck = 'ok';
  } catch (error) {
    deployment.adminCheck = failureReason(error);
  }
}));

for (let round = 0; round < rounds; round++) {
  const offset = round % deployments.length;
  const order = [...deployments.slice(offset), ...deployments.slice(0, offset)];
  for (const dc of dcs) {
    for (const media of includeMedia ? [false, true] : [false]) {
      if (paired) await Promise.all(order.map(deployment => record(deployment, dc, media)));
      else for (const deployment of order) await record(deployment, dc, media);
    }
  }
}

function summarize(samples) {
  const successful = samples.filter(sample => sample.resPQ !== undefined);
  const failures = samples.filter(sample => sample.failure).reduce((stats, sample) => {
    stats[sample.failure] = (stats[sample.failure] ?? 0) + 1;
    return stats;
  }, Object.create(null));
  return {
    successful: successful.length,
    failed: samples.length - successful.length,
    failures,
    bridgeMs: percentiles(successful.map(sample => sample.bridge)),
    bridgeToUpgradeMs: percentiles(successful.map(sample => sample.upgrade - sample.bridge)),
    upgradeToResPQMs: percentiles(successful.map(sample => sample.resPQ - sample.upgrade)),
    uploadToFirstBytesMs: percentiles(successful.map(sample => sample.first - sample.uploaded)),
    resPQMs: percentiles(successful.map(sample => sample.resPQ)),
  };
}

for (const { origin, adminCheck, samples } of deployments) {
  const byDC = dcs.flatMap(dc => (includeMedia ? [false, true] : [false]).map(media => ({
    dc, media, ...summarize(samples.filter(sample => sample.dc === dc && sample.media === media)),
  })));
  console.log(JSON.stringify({ origin, network, adminCheck, summary: summarize(samples), byDC, samples }));
}
