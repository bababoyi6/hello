import { afterEach, expect, it, vi } from 'vitest';
import { connectKWS, createUpstreamDial, encodeFrame, Lane, UpstreamRouter } from '../telegram_webproxy.js';
import { RouteHistory, RoutePreference } from '../src/route-history.js';
import { FakeSocket, independentCTR, packet, syntheticGroup, transportFixture } from './fixtures.js';

it('uses an early cold backup only if ordinary TCP is still opening', async () => {
  vi.useFakeTimers();
  const healthy = new FakeSocket(), late = new FakeSocket(), standby = new FakeSocket();
  const tcp = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(healthy), 50)))
    .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(late), 750)));
  const kws = vi.fn(() => new Promise(resolve => setTimeout(() => resolve(standby), 200)));
  const dial = createUpstreamDial(tcp, kws, { coldHedgeMs: 400 });
  const signal = new AbortController().signal;
  const fast = dial(control, signal);
  await vi.advanceTimersByTimeAsync(50);
  expect(await fast).toBe(healthy);
  await vi.advanceTimersByTimeAsync(400);
  expect(kws).not.toHaveBeenCalled();
  const slow = dial(control, signal);
  await vi.advanceTimersByTimeAsync(399);
  expect(kws).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(201);
  expect(await slow).toBe(standby);
  await vi.advanceTimersByTimeAsync(150);
  expect(late.readyState).toBe(3);
  expect(late.sent).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('bounds a sequential KWS fallback to one shared deadline', async () => {
  vi.useFakeTimers();
  const replies = [];
  const late = new FakeSocket();
  const fetcher = vi.fn((_, options) => new Promise(resolve => replies.push({ resolve, signal: options.signal })));
  const dial = connectKWS(control, new AbortController().signal, fetcher, 2800, 650, null, () => false, 4200);
  const outcome = expect(dial).rejects.toThrow('kws-connect');
  await vi.advanceTimersByTimeAsync(2799);
  expect(replies).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(replies).toHaveLength(2);
  expect(replies[0].signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1399);
  expect(replies[1].signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await outcome;
  expect(replies[1].signal.aborted).toBe(true);
  replies[1].resolve({ ...good(), webSocket: late });
  await vi.advanceTimersByTimeAsync(0);
  expect(late.readyState).toBe(3);
  expect(vi.getTimerCount()).toBe(0);
});

afterEach(() => vi.useRealTimers());

const control = { dc: 2, media: false };
const good = () => ({
  status: 101, webSocket: new FakeSocket(), headers: new Headers({ 'Sec-WebSocket-Protocol': 'binary' }),
});

it('skips a repeatedly failing primary per DC and traffic class, then probes it again', async () => {
  vi.useFakeTimers();
  const router = new UpstreamRouter();
  let failed = true;
  const fetcher = vi.fn(url => new Promise(resolve => {
    const reject = failed && new URL(url).hostname === 'kws2.web.telegram.org';
    setTimeout(() => resolve(reject ? new Response(null, { status: 502 }) : good()), reject ? 500 : 50);
  }));
  async function dial() {
    const time = Date.now();
    const attempts = fetcher.mock.calls.length;
    const pending = connectKWS(control, new AbortController().signal, fetcher, 3000, 900, router);
    let sample;
    void pending.then(socket => {
      socket.close();
      sample = [Date.now() - time, fetcher.mock.calls.length - attempts];
    });
    await vi.advanceTimersByTimeAsync(600);
    return sample;
  }
  expect(await dial()).toEqual([550, 2]);
  expect(await dial()).toEqual([550, 2]);
  expect(await dial()).toEqual([50, 1]);
  expect(router.plan({ dc: 2, media: true })).toEqual([0, 1]);
  expect(router.plan({ dc: 1, media: false })).toEqual([0, 1]);
  await vi.advanceTimersByTimeAsync(15000);
  failed = false;
  expect(await dial()).toEqual([50, 1]);
  expect(new URL(fetcher.mock.lastCall[0]).hostname).toBe('kws2.web.telegram.org');
});

it('learns only from outcomes and rejects a stale failure after a newer success', () => {
  let clock = 50;
  const router = new UpstreamRouter(() => clock);
  const old = router.start(control, 0);
  const cancelled = router.start(control, 0);
  expect(cancelled).toBeTypeOf('function');
  router.start(control, 0)(true);
  old(false);
  router.start(control, 0)(false);
  expect(router.plan(control)).toEqual([0, 1]);
  router.start(control, 0)(false);
  expect(router.plan(control)).toEqual([1, 0]);
  expect(router.canHedge(control, 0)).toBe(false);
  clock += 15001;
  expect(router.plan(control)).toEqual([0, 1]);
  const probe = router.start(control, 0);
  expect(router.plan(control)).toEqual([1, 0]);
  probe(true);
  expect(router.plan(control)).toEqual([0, 1]);
});

function history() {
  return { dial: new RouteHistory(), response: new RouteHistory() };
}

function seed(route, dialing, response) {
  for (let i = 0; i < 4; i++) {
    route.dial.record('success', dialing, Date.now());
    route.response.record('success', response, Date.now());
  }
}

it('uses recent bounded samples, confidence and hysteresis before changing preference', () => {
  vi.useFakeTimers();
  const slow = history(), fast = history();
  const preference = new RoutePreference();
  seed(slow, 100, 500);
  expect(preference.choose(slow, fast, Date.now())).toBe(0);
  seed(fast, 100, 50);
  expect(preference.choose(slow, fast, Date.now())).toBe(0);
  expect(preference.choose(slow, fast, Date.now())).toBe(1);
  for (let i = 0; i < 6; i++) expect(preference.choose(slow, fast, Date.now())).toBe(i === 5 ? 0 : 1);
  for (let i = 1; i <= 40; i++) fast.response.record('success', i, Date.now());
  fast.response.record('timeout', null, Date.now());
  expect(fast.response.summary(Date.now())).toMatchObject({ count: 32, successful: 31, timeouts: 1, p50: 25, p95: 39 });
  expect(fast.response.successEWMA).toBeCloseTo(0.8);
  vi.advanceTimersByTime(300001);
  expect(fast.response.summary(Date.now())).toBeNull();
  expect(preference.choose(slow, fast, Date.now())).toBe(0);
});

function learnedRoutes() {
  const tcpRoutes = Array.from({ length: 5 }, history);
  const kwsRoutes = new UpstreamRouter();
  seed(tcpRoutes[1], 100, 50);
  seed(kwsRoutes.path(control, 0), 170, 100);
  return { tcpRoutes, kwsRoutes };
}

it('dispatches the header and user packet only to the cross-transport winner', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const options = learnedRoutes();
  const lateTCP = new FakeSocket(), kws = new FakeSocket();
  let settle, cancelled;
  const tcp = vi.fn((_, signal) => {
    cancelled = signal;
    return new Promise(resolve => { settle = resolve; });
  });
  const dialKWS = vi.fn(async () => kws);
  const dial = createUpstreamDial(tcp, dialKWS, options);
  const client = new FakeSocket();
  const fixture = transportFixture(0xdd, 2);
  const group = syntheticGroup();
  const lane = new Lane(client, 1, fixture.secret, group, dial);
  const waitUntil = async predicate => {
    const start = performance.now();
    while (!predicate()) {
      if (performance.now() - start > 1500) throw Error('lane did not advance');
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  lane.attach();
  try {
    const business = packet(Buffer.alloc(16, 91));
    const upload = Buffer.concat([fixture.wire, fixture.toWorker.update(business)]);
    client.receive(encodeFrame(1, 1));
    client.receive(encodeFrame(2, 1, upload));
    await waitUntil(() => tcp.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(179);
    expect(dialKWS).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waitUntil(() => kws.sent.length === 2);
    expect(cancelled.aborted).toBe(true);
    settle(lateTCP);
    await waitUntil(() => lateTCP.readyState === 3);
    expect(lateTCP.sent).toHaveLength(0);
    const forward = independentCTR(kws.sent[0]);
    expect(forward.update(kws.sent[0]).readInt16LE(60)).toBe(2);
    expect(forward.update(kws.sent[1])).toEqual(business);
    expect(kws.sent[0].subarray(8, 56)).not.toEqual(fixture.wire.subarray(8, 56));
  } finally {
    client.close();
  }
  expect(group.active).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels both transport attempts and closes late TCP and KWS sockets', async () => {
  vi.useFakeTimers();
  const tcp = new FakeSocket(), kws = new FakeSocket();
  const pending = [];
  const wait = (_, signal) => new Promise(resolve => pending.push({ signal, resolve }));
  const controller = new AbortController();
  const dial = createUpstreamDial(wait, wait, learnedRoutes());
  const result = expect(dial(control, controller.signal)).rejects.toThrow('cancelled');
  await vi.advanceTimersByTimeAsync(180);
  expect(pending).toHaveLength(2);
  controller.abort();
  await result;
  expect(pending.every(({ signal }) => signal.aborted)).toBe(true);
  pending[0].resolve(tcp);
  pending[1].resolve(kws);
  await vi.advanceTimersByTimeAsync(0);
  expect([tcp.readyState, kws.readyState]).toEqual([3, 3]);
  expect(vi.getTimerCount()).toBe(0);
});
