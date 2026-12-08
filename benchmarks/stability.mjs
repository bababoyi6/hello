import assert from 'node:assert/strict';
import '../scripts/node-sockets.mjs';
import { FakeSocket, independentCTR, packet, syntheticGroup, transportFixture, until, wait, windowFrame } from '../tests/fixtures.js';
import { flag, reference } from './reference.mjs';

const baseline = reference();
const source = baseline && 'data:text/javascript;base64,' + Buffer.from(baseline.source).toString('base64');
const { createTCPEngine, encodeFrame, Lane, visitFrames } = await import(source || '../telegram_webproxy.js');
const size = Number(flag('lanes') ?? 32);
const seconds = Number(flag('seconds') ?? 60);
const passOption = flag('passes');
const passes = passOption === undefined ? null : Number(passOption);
const sampleEvery = Number(flag('sample-seconds') ?? 0) * 1000;
const fragmentedMedia = process.argv.includes('--fragmented-media');
assert.ok(Number.isInteger(size) && size >= 2 && size <= 128);
assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 86400);
assert.ok(passes === null || Number.isInteger(passes) && passes >= 1 && passes <= 30000);
assert.ok(passes === null || flag('seconds') === undefined, 'Use either --passes or --seconds');
assert.ok(Number.isSafeInteger(sampleEvery) && (sampleEvery === 0 || sampleEvery >= 1000));

const groups = [syntheticGroup(), syntheticGroup()];
for (const group of groups) group.active = 0;
const jobs = [];
let transactions = 0, verifiedBytes = 0, recycled = 0, peakBuffered = 0, nextId = 0;
const initialMemory = process.memoryUsage();
let peakRSS = initialMemory.rss;
let peakArrayBuffers = initialMemory.arrayBuffers;
let peakHeap = initialMemory.heapUsed;
let peakExternal = initialMemory.external;
const cpuStart = process.cpuUsage();
const started = performance.now();

class RelaySocket extends FakeSocket {
  send(value) {
    assert.equal(this.readyState, 1);
    this.onSend(value);
  }
}

async function open(index) {
  const id = ++nextId;
  const tcp = Boolean(index % 2);
  const group = groups[index % groups.length];
  const fixture = transportFixture(0xdd, index % 5 + 1);
  const packetBytes = fragmentedMedia && index < 2 ? 768 * 1024 : 1024;
  const client = new RelaySocket(), peer = new RelaySocket();
  let decipher, reverse, deliver, expected, uploaded = false, readClosed = false, ingress;
  let downstream, downstreamBytes = 0;
  const write = wire => {
    if (!decipher) {
      assert.equal(wire.length, 64);
      decipher = independentCTR(wire);
      decipher.update(wire);
      reverse = independentCTR(wire, null, true);
      return;
    }
    const payload = decipher.update(wire);
    assert.deepEqual(payload, expected);
    uploaded = true;
    const reply = reverse.update(payload);
    if (tcp) ingress.enqueue(Uint8Array.from(reply));
    else peer.receive(reply);
  };
  peer.onSend = write;
  const socket = tcp ? {
    opened: Promise.resolve(), closed: Promise.resolve(),
    readable: new ReadableStream({ type: 'bytes', start(controller) { ingress = controller; } }),
    writable: new WritableStream({ write }),
    async close() {
      const pending = ingress.byobRequest;
      ingress.close();
      pending?.respond(0);
      readClosed = true;
    },
  } : null;
  const dial = tcp ? createTCPEngine(() => socket) : async () => peer;
  client.onSend = message => visitFrames(message, (type, sid, bytes, start, end) => {
    assert.equal(sid, id);
    if (type !== 2) return;
    const clear = fixture.fromWorker.update(bytes.subarray(start, end));
    assert.ok(downstreamBytes + clear.length <= downstream.length, 'received too many bytes');
    downstream.set(clear, downstreamBytes);
    downstreamBytes += clear.length;
    client.receive(encodeFrame(4, id, windowFrame(end - start)));
    if (downstreamBytes === downstream.length) deliver();
  });
  group.active++;
  const lane = new Lane(client, id, fixture.secret, group, dial);
  lane.attach();
  client.receive(encodeFrame(1, id));
  client.receive(encodeFrame(2, id, fixture.wire));
  await until(() => lane.phase === 'streaming');
  return {
    async transfer(iteration) {
      uploaded = false;
      expected = packet(Buffer.alloc(packetBytes - 4, iteration + index));
      // Retain each received byte once so the test fixture does not repeatedly copy completed fragments.
      downstream = Buffer.allocUnsafe(expected.length);
      downstreamBytes = 0;
      let timer;
      try {
        await new Promise((resolve, reject) => {
          deliver = resolve;
          timer = setTimeout(() => reject(Error('echo timeout on lane ' + id)), 3000);
          const encrypted = fixture.toWorker.update(expected);
          for (let offset = 0; offset < encrypted.length; offset += 48 * 1024) {
            client.receive(encodeFrame(2, id, encrypted.subarray(offset, offset + 48 * 1024)));
          }
        });
        assert.ok(uploaded);
        assert.deepEqual(downstream, expected);
        transactions++;
        verifiedBytes += expected.length * 2;
        peakBuffered = Math.max(peakBuffered, groups[0].bytes + groups[1].bytes);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      client.close();
      await until(() => !lane.upBusy && !lane.downBusy);
      assert.equal(lane.ended, true);
      if (tcp) {
        await until(() => readClosed);
        assert.equal(socket.readable.locked, false);
        assert.equal(socket.writable.locked, false);
      } else {
        assert.equal(peer.readyState, 3);
      }
    },
  };
}

try {
  for (let i = 0; i < size; i++) jobs.push(await open(i));
  const recycleEvery = passes === null ? 5000 : 80;
  let nextRecycle = passes === null ? started + recycleEvery : recycleEvery;
  let nextSample = sampleEvery;
  for (let pass = 0; passes === null ? performance.now() - started < seconds * 1000 : pass < passes; pass++) {
    await Promise.all(jobs.map(lane => lane.transfer(pass)));
    const memory = process.memoryUsage();
    peakRSS = Math.max(peakRSS, memory.rss);
    peakArrayBuffers = Math.max(peakArrayBuffers, memory.arrayBuffers);
    peakHeap = Math.max(peakHeap, memory.heapUsed);
    peakExternal = Math.max(peakExternal, memory.external);
    const elapsedMs = Math.round(performance.now() - started);
    if (sampleEvery && elapsedMs >= nextSample) {
      console.log(JSON.stringify({ elapsedMs, verifiedBytes, recycled, memory, peakBuffered }));
      nextSample += sampleEvery;
    }
    if ((passes === null ? performance.now() : pass + 1) >= nextRecycle) {
      const index = recycled % size;
      await jobs[index].close();
      jobs[index] = await open(index);
      recycled++;
      nextRecycle += recycleEvery;
    }
    await wait(50);
  }
} finally {
  await Promise.all(jobs.map(lane => lane.close()));
  jobs.length = 0;
}
assert.ok(groups.every(group => !group.bytes && !group.active));
if (passes !== null) assert.equal(transactions, passes * size);
const durationMs = Math.round(performance.now() - started);
const cpu = process.cpuUsage(cpuStart);
let memoryAfterGC;
if (globalThis.gc) {
  globalThis.gc();
  await wait(0);
  globalThis.gc();
  memoryAfterGC = process.memoryUsage();
}
console.log(JSON.stringify({
  reference: baseline?.id ?? 'working-copy', lanes: size, durationMs, passes,
  transactions, verifiedBytes, recycled, fragmentedMedia,
  peakBufferedBytes: peakBuffered, peakRSSBytes: peakRSS, peakArrayBufferBytes: peakArrayBuffers,
  peakHeapBytes: peakHeap, peakExternalBytes: peakExternal, initialMemory, memoryAfterGC,
  processMaxRSSBytes: process.resourceUsage().maxRSS * 1024,
  cpuMs: (cpu.user + cpu.system) / 1000,
  finalActiveLanes: 0, finalBufferedBytes: 0,
}));
