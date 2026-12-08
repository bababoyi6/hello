import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { bridgeBoot, ENV, HELLO, ORIGIN } from '../tests/fixtures.js';

const contents = readFileSync(new URL('../release/telegram_webproxy.js', import.meta.url), 'utf8');
const bindings = Object.fromEntries(Object.entries(ENV).map(([name, value]) => [name, { type: 'text', value }]));
const workers = ['issuer', 'receiver'].map(name => ({
  config: {
    name, compatibilityDate: '2026-11-18', env: bindings,
    manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents } } },
  },
}));
const runtime = new Miniflare({ workers, telemetry: { enabled: false } });
try {
  const issuer = await runtime.getWorker('issuer');
  const receiver = await runtime.getWorker('receiver');
  const boot = await bridgeBoot({ async fetch(request) {
    const response = await issuer.fetch(request.url);
    assert.equal(response.status, 200);
    return response;
  } });
  const createSession = service => service.fetch(ORIGIN + '/api/v1/session', {
    method: 'POST', body: HELLO,
    headers: { Authorization: 'Bearer ' + boot, 'Content-Type': 'application/octet-stream' },
  });
  const first = await createSession(issuer);
  const second = await createSession(receiver);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  for (const header of ['X-Session-Token', 'X-Session-Renewal']) {
    assert.match(first.headers.get(header) ?? '', /^[A-Za-z0-9_-]{43}$/);
    assert.equal(second.headers.get(header), first.headers.get(header));
  }
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), new Uint8Array(await second.arrayBuffer()));
  console.log('Independent workerd services agreed on authenticated session creation.');
} finally {
  await runtime.dispose();
}
