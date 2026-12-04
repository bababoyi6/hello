import { afterEach, expect, it, vi } from 'vitest';
import { connectKWS, createUpstreamDial, encodeFrame, Lane, UpstreamRouter } from '../telegram_webproxy.js';
import { FakeSocket, independentCTR, packet, syntheticGroup, transportFixture } from './fixtures.js';

afterEach(() => vi.useRealTimers());
const responseMs = 100;
const fakeClock = () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

async function until(predicate) {
  const start = performance.now();
  while (!predicate()) {
    if (performance.now() - start > 1500) throw new Error('lane did not reach expected state');
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function openLane(tcp, { sid = 1, backpressure, router, productionDeadline = false } = {}) {
  const fixture = transportFixture(0xdd, 2);
  const group = syntheticGroup();
  const client = new FakeSocket();
  const upstream = new FakeSocket();
  let reading;
  if (tcp) {
    upstream.accept();
    upstream.write = bytes => {
      upstream.send(bytes);
      if (upstream.sent.length === 2) return backpressure;
    };
    upstream.read = () => new Promise(resolve => { reading = resolve; });
    const close = upstream.close.bind(upstream);
    upstream.close = () => { reading?.({ done: true }); close(); };
  }
  const dial = vi.fn(async (info, signal) => tcp ? upstream : connectKWS(info, signal, async () => ({
    status: 101, webSocket: upstream, headers: new Headers({ 'Sec-WebSocket-Protocol': 'binary' }),
  }), 3000, 900, router));
  const lane = new Lane(client, sid, fixture.secret, group, dial, {
    directTCP: tcp, responseMs: productionDeadline ? undefined : responseMs,
  });
  lane.attach();
  client.receive(encodeFrame(1, sid));
  client.receive(encodeFrame(2, sid, fixture.wire));
  await until(() => lane.phase === 'streaming');
  return {
    client, lane, upstream, dial, group,
    send(bytes) { client.receive(encodeFrame(2, sid, fixture.toWorker.update(bytes))); },
    receive(clear) {
      const value = independentCTR(upstream.sent[0], null, true).update(clear);
      if (tcp) reading({ done: false, value });
      else upstream.receive(value);
    },
    payload() {
      return fixture.fromWorker.update(Buffer.concat(client.sent.filter(bytes => bytes[0] === 2)
        .map(bytes => Buffer.from(bytes.subarray(8)))));
    },
  };
}

it.each([false, true])('starts the deadline only after a complete business packet (TCP %s)', async tcp => {
  const test = await openLane(tcp);
  fakeClock();
  try {
    await vi.advanceTimersByTimeAsync(responseMs * 2);
    expect(test.lane.ended).toBe(false);
    const business = packet(Buffer.alloc(8, 0x45));
    test.send(business.subarray(0, 4));
    await until(() => test.lane.packets.pending);
    await vi.advanceTimersByTimeAsync(responseMs * 2);
    expect(test.lane.ended).toBe(false);
    expect(test.upstream.sent).toHaveLength(1);
    test.send(business.subarray(4));
    await until(() => test.lane.responseTimer !== null);
    await vi.advanceTimersByTimeAsync(responseMs - 1);
    expect(test.lane.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.lane.ended).toBe(true);
    expect(test.upstream.readyState).toBe(3);
    expect(test.payload()).toHaveLength(0);
    expect(test.upstream.sent).toHaveLength(2);
    expect(test.dial).toHaveBeenCalledOnce();
    await until(() => test.group.bytes === 0);
  } finally {
    test.client.close();
  }
});

it.each([[0, 5000], [4, 7500]])('uses a bounded first response deadline with %i reliable samples', async (samples, limit) => {
  const router = new UpstreamRouter(() => Date.now());
  const history = router.path({ dc: 2, media: false }, 0).response;
  for (let i = 0; i < samples; i++) history.record('success', 2250, Date.now());
  const test = await openLane(false, { router, productionDeadline: true });
  fakeClock();
  try {
    test.send(packet(Buffer.alloc(8)));
    await until(() => test.lane.responseTimer !== null);
    expect(test.lane.responseMs).toBe(limit);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(test.lane.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.lane.ended).toBe(true);
    expect(test.upstream.sent).toHaveLength(2);
  } finally {
    test.client.close();
  }
});

it.each([false, true])('forwards a timely response and permits idle time (TCP %s)', async tcp => {
  const test = await openLane(tcp);
  fakeClock();
  try {
    test.send(packet(Buffer.alloc(8)));
    await until(() => test.lane.responseTimer !== null);
    await vi.advanceTimersByTimeAsync(responseMs - 1);
    const reply = Buffer.from('upstream response');
    test.receive(reply);
    await until(() => test.lane.firstForwarded);
    expect(test.payload()).toEqual(reply);
    expect(test.lane.responseTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(test.lane.ended).toBe(false);
  } finally {
    test.client.close();
  }
});

it('waits for TCP write completion and accepts a response arriving while the write settles', async () => {
  let release;
  const backpressure = new Promise(resolve => { release = resolve; });
  const test = await openLane(true, { backpressure });
  fakeClock();
  try {
    test.send(packet(Buffer.alloc(8)));
    await until(() => test.upstream.sent.length === 2);
    await vi.advanceTimersByTimeAsync(responseMs * 2);
    expect(test.lane.firstSentAt).toBeNull();
    expect(test.lane.ended).toBe(false);
    const reply = Buffer.from('early response');
    test.receive(reply);
    await until(() => test.lane.firstForwarded);
    release();
    await until(() => test.lane.firstSentAt !== null);
    expect(test.payload()).toEqual(reply);
    expect(test.lane.responseTimer).toBeNull();
  } finally {
    release();
    test.client.close();
  }
});

it('releases upload state immediately when the client closes with a pending TCP write', async () => {
  let settle;
  const backpressure = new Promise(resolve => { settle = resolve; });
  const test = await openLane(true, { backpressure });
  try {
    test.send(packet(Buffer.alloc(64)));
    await until(() => test.upstream.sent.length === 2);
    expect(test.lane.writeTimer).not.toBeNull();
    test.client.close();
    await until(() => !test.lane.upBusy && test.group.bytes === 0);
    expect(test.lane.firstSentAt).toBeNull();
    expect(test.lane.writeTimer).toBeNull();
    expect(test.lane.cancelWrite).toBeNull();
    expect(test.upstream.readyState).toBe(3);
    settle();
    expect(test.dial).toHaveBeenCalledOnce();
  } finally {
    settle();
    test.client.close();
  }
});

it('expires only the waiting lane and never retries its dispatched upload', async () => {
  const quiet = await openLane(false);
  const healthy = await openLane(true, { sid: 2 });
  fakeClock();
  try {
    for (const test of [quiet, healthy]) test.send(packet(Buffer.alloc(8)));
    await until(() => quiet.lane.responseTimer !== null && healthy.lane.responseTimer !== null);
    const reply = Buffer.from('healthy lane');
    healthy.receive(reply);
    await until(() => healthy.lane.firstForwarded);
    await vi.advanceTimersByTimeAsync(responseMs);
    expect(quiet.lane.ended).toBe(true);
    expect(quiet.dial).toHaveBeenCalledOnce();
    expect(healthy.payload()).toEqual(reply);
    expect(healthy.lane.ended).toBe(false);
  } finally {
    quiet.client.close();
    healthy.client.close();
  }
});

it('cools down only the KWS endpoint that accepted a business packet and stayed silent', async () => {
  const router = new UpstreamRouter(() => Date.now());
  const test = await openLane(false, { router });
  fakeClock();
  try {
    test.send(packet(Buffer.alloc(8)));
    await until(() => test.lane.responseTimer !== null);
    await vi.advanceTimersByTimeAsync(responseMs);
    expect(test.lane.ended).toBe(true);
    const affected = { dc: 2, media: false };
    expect(router.plan(affected)).toEqual([1, 0]);
    expect(router.plan({ dc: 2, media: true })).toEqual([0, 1]);
    expect(router.plan({ dc: 3, media: false })).toEqual([0, 1]);
    await vi.advanceTimersByTimeAsync(15000);
    expect(router.plan(affected)).toEqual([0, 1]);
  } finally {
    test.client.close();
  }
});

it('cools down only the affected TCP DC after a silent business upload', async () => {
  const fixture = transportFixture(0xdd, 3);
  const peer = new FakeSocket();
  peer.accept();
  peer.write = bytes => peer.send(bytes);
  peer.read = () => new Promise(resolve => peer.addEventListener('close', () => resolve({ done: true }), { once: true }));
  const tcp = vi.fn(async () => peer);
  const kws = vi.fn(async () => new FakeSocket());
  const dial = createUpstreamDial(tcp, kws);
  const client = new FakeSocket();
  const lane = new Lane(client, 1, fixture.secret, syntheticGroup(), dial, { directTCP: true, responseMs });
  lane.attach();
  fakeClock();
  try {
    client.receive(encodeFrame(1, 1));
    client.receive(encodeFrame(2, 1, Buffer.concat([fixture.wire, fixture.toWorker.update(packet(Buffer.alloc(8)))])));
    await until(() => lane.responseTimer !== null);
    await vi.advanceTimersByTimeAsync(responseMs);
    expect(lane.ended).toBe(true);
    const signal = new AbortController().signal;
    (await dial({ dc: 3, media: false }, signal)).close();
    expect(kws).toHaveBeenCalledOnce();
    await dial({ dc: 4, media: false }, signal);
    expect(tcp).toHaveBeenCalledTimes(2);
  } finally {
    client.close();
  }
});
