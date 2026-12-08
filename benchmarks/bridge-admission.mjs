import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import '../scripts/node-sockets.mjs';
import { ENV, HELLO, ORIGIN, VECTOR } from '../tests/fixtures.js';
import { flag, reference } from './reference.mjs';

const baseline = reference(undefined, new URL('../release/telegram_webproxy.js', import.meta.url));
const candidatePath = flag('candidate') ?? new URL('../dist/release/telegram_webproxy.js', import.meta.url);

async function bridgeScript(source) {
  const url = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const { default: worker } = await import(url);
  const response = await worker.fetch(new Request(ORIGIN + '/?bridge=' + VECTOR), ENV);
  assert.equal(response.status, 200);
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(await response.text())?.[1];
  assert.ok(script);
  return script;
}

const scripts = { baseline: await bridgeScript(baseline.source), candidate: await bridgeScript(readFileSync(candidatePath, 'utf8')) };
const events = 10_240;

function frame(type, lane, size = 0) {
  const bytes = new ArrayBuffer(8 + size);
  const view = new DataView(bytes);
  view.setUint32(0, type * 0x1000000 + lane);
  view.setUint32(4, size);
  return bytes;
}

function run(script, lanes) {
  const sockets = [], listeners = new Map();
  const injected = { postMessage() {} };
  let reads = 0, written = 0;
  class Socket {
    static OPEN = 1;
    readyState = 0;
    constructor(_, protocol) {
      this.protocol = protocol;
      sockets.push(this);
    }
    get bufferedAmount() { reads++; return 0; }
    send(value) { written += value.byteLength; }
    close() { this.readyState = 3; }
  }
  runInNewContext(script, {
    ArrayBuffer, Uint8Array, DataView, URL, AbortController, parent: {}, WebSocket: Socket,
    TelegramWebProxy: injected, location: { hash: '#android=' + 'A'.repeat(43), pathname: '/' },
    history: { replaceState() {} }, performance: { now: () => 0 }, setTimeout() { return 1; }, clearTimeout() {},
    addEventListener(name, callback) { listeners.set(name, callback); }, fetch: async () => new Response(null, { status: 204 }),
  });
  const send = data => injected.onmessage({ data });
  send(HELLO.buffer);
  const packets = Array.from({ length: lanes }, (_, i) => {
    send(frame(1, i + 1));
    const socket = sockets[i];
    socket.readyState = 1;
    socket.onopen();
    return frame(2, i + 1, 32);
  });
  reads = written = 0;
  try {
    const start = performance.now();
    for (let i = 0; i < events; i++) send(packets[i % lanes]);
    const ms = performance.now() - start;
    assert.equal(written, events * packets[0].byteLength);
    return { ms, reads };
  } finally {
    listeners.get('pagehide')();
  }
}

for (const lanes of [1, 32, 128]) {
  const results = { baseline: [], candidate: [] };
  for (const script of Object.values(scripts)) run(script, lanes);
  for (let i = 0; i < 7; i++) {
    const order = i % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
    for (const key of order) results[key].push(run(scripts[key], lanes));
  }
  const summary = Object.fromEntries(Object.entries(results).map(([key, rows]) => [key, {
    medianMs: rows.map(row => row.ms).sort((a, b) => a - b)[3], readsPerEvent: rows[0].reads / events,
  }]));
  console.log(JSON.stringify({ lanes, events, ...summary }));
}
