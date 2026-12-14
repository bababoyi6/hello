export function runBridge(origin, fast, bootstrap) {
  'use strict';
  const WS = origin.replace(/^https:/, 'wss:') + '/api/v1/ws';
  const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
  const lanes = new Map(), used = new Set();
  const lifetime = new AbortController();
  const rejected = Symbol();
  const maxQueued = 32 * 1024 * 1024;
  const socketBufferLimit = 2 * 1024 * 1024;
  const startMs = 12000, firstUpgradeMs = 5500, firstUploadMs = 5500;
  // Include TCP fallback + KWS dialing + the maximum learned response window.
  // Worker-side failures still close ordinary silent upstreams after 5 seconds.
  const firstDataMs = 14000;
  const fragment = /^#android=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
  try { history.replaceState(null, '', location.pathname); } catch {}
  let port, started = false, ready = false, delivered = false, closed = false, failing = false, status;
  let startupDeadline = 0, startupTimer;
  let ticket = '', grant = '', until = 0, wallUntil = 0, renewal;
  let pendingBytes = 0, pendingItems = 0, bufferedUpperBound = 0;
  let trafficTimer = null, sentBytes = 0, receivedBytes = 0;

  function report(state) {
    if (state === status || closed) return;
    status = state;
    port.postMessage({ t: 'status', state });
  }

  function noteTraffic(up, down) {
    sentBytes += up;
    receivedBytes += down;
    if (trafficTimer !== null) return;
    trafficTimer = setTimeout(() => {
      trafficTimer = null;
      const report = { t: 'traffic', up: sentBytes, down: receivedBytes };
      sentBytes = receivedBytes = 0;
      if (closed) return;
      try { port.postMessage(report); } catch { fail(); }
    }, 100);
  }

  function eachFrame(buffer, fn) {
    if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength || buffer.byteLength > 2097152) throw Error();
    const data = new DataView(buffer);
    let n = 0;
    for (let offset = 0; offset < buffer.byteLength;) {
      if (buffer.byteLength - offset < 8 || ++n > 4096) throw Error();
      const id = data.getUint32(offset);
      const length = data.getUint32(offset + 4);
      const end = offset + 8 + length;
      if (length > 1048576 || end > buffer.byteLength) throw Error();
      fn(id >>> 24, id & 0xffffff, length, offset, end, data);
      offset = end;
    }
  }

  function finish(lane, notify) {
    if (lane.done) return;
    lane.done = true;
    lanes.delete(lane.id);
    clearTimeout(lane.timer);
    clearTimeout(lane.handshake);
    clearTimeout(lane.firstTimer);
    pendingBytes -= lane.bytes;
    pendingItems -= lane.queue.length - lane.head;
    lane.queue.length = lane.bytes = lane.head = 0;
    const ws = lane.socket;
    lane.socket = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      if (ws.readyState < 2) {
        try { ws.close(); } catch {}
      }
    }
    if (notify && !closed) {
      const frame = new ArrayBuffer(8);
      new DataView(frame).setUint32(0, 3 * 0x1000000 + lane.id);
      try { port.postMessage(frame, [frame]); } catch { fail(); }
    }
  }

  function laneFailed(lane, sentClose = false) {
    if (closed || lane.done) return;
    const lastStartupLane = !delivered && lanes.size === 1 && (startupDeadline || lane.initialBytes > 64);
    finish(lane, !lastStartupLane && !sentClose);
    if (lastStartupLane) fail();
  }

  function shutdown() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    clearTimeout(startupTimer);
    clearTimeout(trafficTimer);
    for (const lane of lanes.values()) finish(lane, false);
    used.clear();
    try { port?.close(); } catch {}
    if (ticket && ticketRemaining() > 0) {
      try {
        fetch(origin + '/api/v1/session', {
          method: 'DELETE', keepalive: true, mode: 'same-origin', credentials: 'omit',
          redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
          headers: { Authorization: 'Bearer ' + ticket },
        }).catch(() => {});
      } catch {}
    }
    ticket = grant = '';
  }

  function fail() {
    if (closed || failing) return;
    failing = true;
    try { report('failed'); } catch {}
    try { port?.postMessage({ t: 'close' }); } catch {}
    shutdown();
  }

  function parentFailed() {
    until = 0;
    fail();
  }

  async function readWelcome(response) {
    const reader = response.body?.getReader();
    if (!reader) return null;
    const welcome = new Uint8Array(8);
    let offset = 0, done = false;
    try {
      for (;;) {
        const chunk = await reader.read();
        done = chunk.done;
        if (done) return offset === welcome.length ? welcome.buffer : null;
        if (chunk.value.byteLength > welcome.length - offset) return null;
        welcome.set(chunk.value, offset);
        offset += chunk.value.byteLength;
      }
    } finally {
      if (!done) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function request(path, auth, body, code) {
    const deadline = Math.min(startupDeadline || Infinity, performance.now() + 21500);
    for (let attempt = 0; attempt < 4 && !closed; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return null;
      const control = new AbortController();
      const cancel = () => control.abort();
      lifetime.signal.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(cancel, Math.min(4500, remaining));
      let retryAfter = 0;
      try {
        const response = await fetch(origin + path, {
          method: 'POST', body, mode: 'same-origin', credentials: 'omit',
          cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { Authorization: 'Bearer ' + auth, ...(body && { 'Content-Type': 'application/octet-stream' }) },
          signal: control.signal,
        });
        if (response.status === code && !control.signal.aborted) {
          const welcome = body ? await readWelcome(response) : null;
          if (!control.signal.aborted && performance.now() <= deadline) return { response, welcome };
        }
        response.body?.cancel().catch(() => {});
        if (!control.signal.aborted) {
          const status = response.status;
          if (status < 500 && status !== 408 && status !== 429) return rejected;
          const after = response.headers.get('Retry-After');
          if (after !== null) {
            const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
            if (delay > 0) retryAfter = delay;
          }
        }
      } catch {
        if (closed) return null;
      } finally {
        clearTimeout(timer);
        lifetime.signal.removeEventListener('abort', cancel);
      }
      if (attempt < 3) {
        const delay = Math.max(retryAfter, 250 * 2 ** attempt) + Math.random() * 120;
        if (closed || delay >= deadline - performance.now()) return null;
        await new Promise(resolve => {
          const timer = setTimeout(done, delay);
          lifetime.signal.addEventListener('abort', done, { once: true });
          if (closed) done();
          function done() {
            clearTimeout(timer);
            lifetime.signal.removeEventListener('abort', done);
            resolve();
          }
        });
      }
    }
    return null;
  }

  function updateTicket(next, ttl) {
    if (!tokenPattern.test(next ?? '') || !Number.isInteger(ttl) || ttl < 1 || ttl > 300) throw Error();
    ticket = next;
    until = performance.now() + 1000 * ttl;
    wallUntil = Date.now() + 1000 * ttl;
  }

  function ticketRemaining() {
    // Sleep can pause one clock. A wall clock adjustment must never extend a ticket.
    return Math.min(until - performance.now(), wallUntil - Date.now());
  }

  async function currentTicket() {
    // All lanes opened together share a renewal, while established lanes continue.
    renewal ??= (async () => {
      const result = await request('/api/v1/session/renew', grant, undefined, 204);
      if (closed || !result) return null;
      if (result === rejected) { parentFailed(); return null; }
      try {
        updateTicket(result.response.headers.get('X-Session-Token'), Number(result.response.headers.get('X-Session-TTL')));
      } catch { parentFailed(); return null; }
      return ticket;
    })().finally(() => { renewal = null; });
    return renewal;
  }

  function socketBuffer(socket, fallback = 0) {
    if (!socket) return 0;
    try {
      const amount = socket.bufferedAmount;
      if (Number.isSafeInteger(amount) && amount >= 0) return amount;
    } catch {}
    // Some WebViews report an invalid value. Keep sampling in those runtimes.
    bufferedUpperBound = Infinity;
    return fallback;
  }

  function setFirstDeadline(lane, delay) {
    clearTimeout(lane.firstTimer);
    lane.firstDeadline = performance.now() + delay;
    lane.firstTimer = setTimeout(() => laneFailed(lane), delay);
  }

  function flush(lane, onCredit = false) {
    const ws = lane.socket;
    if (closed || lane.done || ws?.readyState !== WebSocket.OPEN) return;
    let bufferedAtWake;
    if (lane.timer) {
      // Only bypass a buffer retry. Keep the yield between full send batches.
      if (!onCredit || !lane.stallDelay) return;
      bufferedAtWake = socketBuffer(ws, Infinity);
      if (bufferedAtWake > socketBufferLimit - lane.queue[lane.head].byteLength) return;
      clearTimeout(lane.timer);
      lane.timer = 0;
    }
    if (lane.firstDeadline && performance.now() >= lane.firstDeadline) {
      laneFailed(lane);
      return;
    }
    let progressed = false;
    for (let sends = 0; lane.head < lane.queue.length && sends < 64; sends++) {
      const first = lane.queue[lane.head];
      const buffered = bufferedAtWake ?? socketBuffer(ws);
      bufferedAtWake = undefined;
      if (buffered > socketBufferLimit - first.byteLength) break;
      let length = first.byteLength, last = lane.head + 1;
      while (last < lane.queue.length && length + lane.queue[last].byteLength <= 32768 &&
             buffered + length + lane.queue[last].byteLength <= socketBufferLimit) {
        length += lane.queue[last++].byteLength;
      }
      let data = first;
      if (last > lane.head + 1) {
        const joined = new Uint8Array(length);
        let offset = 0;
        for (let i = lane.head; i < last; i++) {
          joined.set(new Uint8Array(lane.queue[i]), offset);
          offset += lane.queue[i].byteLength;
        }
        data = joined.buffer;
      }
      ws.send(data);
      bufferedUpperBound += length;
      if (lane.firstBusinessEnd && last >= lane.firstBusinessEnd) {
        lane.firstBusinessEnd = 0;
        setFirstDeadline(lane, firstDataMs);
      }
      progressed = true;
      pendingItems -= last - lane.head;
      pendingBytes -= length;
      lane.bytes -= length;
      while (lane.head < last) lane.queue[lane.head++] = null;
      noteTraffic(length, 0);
    }
    if (lane.head === lane.queue.length) {
      lane.queue.length = lane.head = 0;
      lane.stalled = lane.stallDelay = lane.lastBuffered = undefined;
      return;
    }
    if (lane.head >= 128 && lane.head * 2 >= lane.queue.length) {
      lane.queue.splice(0, lane.head);
      if (lane.firstBusinessEnd) lane.firstBusinessEnd -= lane.head;
      lane.head = 0;
    }
    const buffered = socketBuffer(ws);
    const blocked = buffered > socketBufferLimit - lane.queue[lane.head].byteLength;
    // The native queue can drain without enough room for the next frame.
    const stalled = blocked && !progressed && !(buffered < lane.lastBuffered) ? lane.stalled : undefined;
    lane.lastBuffered = blocked ? buffered : undefined;
    const time = blocked ? performance.now() : 0;
    lane.stalled = blocked ? stalled ?? time : undefined;
    if (blocked && time - lane.stalled >= 30000) {
      laneFailed(lane);
      return;
    }
    lane.stallDelay = blocked ? Math.min(80, (stalled === undefined ? 5 : lane.stallDelay) * 2) : 0;
    lane.timer = setTimeout(() => {
      lane.timer = 0;
      try { flush(lane); } catch { laneFailed(lane); }
    }, lane.stallDelay);
  }

  async function openLane(lane) {
    if (lane.opening || lane.done || closed) return;
    lane.opening = true;
    try {
      const auth = ticketRemaining() > 10000 ? ticket : await currentTicket();
      if (closed || lane.done) return;
      if (!auth) { laneFailed(lane); return; }
      const upgradeMs = delivered ? 8000 : firstUpgradeMs;
      const remaining = startupDeadline ? startupDeadline - performance.now() : upgradeMs;
      if (remaining <= 0) { fail(); return; }
      const handshakeMs = Math.min(upgradeMs, remaining);
      const handshakeDeadline = performance.now() + handshakeMs;
      const protocol = 'tproxy-lane-v1.' + auth + '.' + lane.id;
      const ws = lane.socket = new WebSocket(WS, protocol);
      // A queued first packet can already be timing a ticket renewal.
      // While CONNECTING only the bounded handshake timer owns this wait.
      clearTimeout(lane.firstTimer);
      lane.firstDeadline = 0;
      ws.binaryType = 'arraybuffer';
      lane.handshake = setTimeout(() => {
        if (!lane.done && lane.socket === ws && !lane.opened) laneFailed(lane);
      }, handshakeMs);
      ws.onopen = () => {
        if (closed || lane.done || lane.socket !== ws) return;
        if (ws.protocol !== protocol) { fail(); return; }
        if (performance.now() >= handshakeDeadline) { laneFailed(lane); return; }
        clearTimeout(lane.handshake);
        lane.opened = true;
        if (startupDeadline) {
          clearTimeout(startupTimer);
          startupDeadline = 0;
        }
        if (lane.firstBusinessEnd) setFirstDeadline(lane, firstUploadMs);
        try { flush(lane); } catch { laneFailed(lane); }
      };
      ws.onmessage = event => {
        if (closed || lane.done || lane.socket !== ws) return;
        try {
          let ended = false, hasData = false, hasCredit = false;
          let boundaries;
          eachFrame(event.data, (type, id, length, start, end, view) => {
            if (id !== lane.id || ended) throw Error();
            if (port.postFrames && (start || end < event.data.byteLength)) (boundaries ??= []).push(end);
            if (type === 3 && !length) ended = true;
            else if (type === 2 && length) hasData = true;
            else if (type === 4 && length === 4 && view.getUint32(start + 8)) hasCredit = true;
            else throw Error();
          });
          if (lane.firstDeadline && performance.now() >= lane.firstDeadline) {
            laneFailed(lane);
            return;
          }
          noteTraffic(0, event.data.byteLength);
          if (boundaries) port.postFrames(event.data, boundaries);
          else port.postMessage(event.data, [event.data]);
          if (hasData && !lane.received) {
            delivered = lane.received = true;
            clearTimeout(lane.firstTimer);
            lane.firstDeadline = lane.firstBusinessEnd = 0;
          }
          if (ended) laneFailed(lane, true);
          else if (hasCredit && lane.timer) {
            try { flush(lane, true); } catch { laneFailed(lane); }
          }
        } catch { fail(); }
      };
      ws.onclose = event => {
        if (closed || lane.done || lane.socket !== ws) return;
        if (event?.code === 4001) parentFailed();
        else if (event?.code === 1008) fail();
        else laneFailed(lane);
      };
    } catch {
      laneFailed(lane);
    }
  }

  function enqueue(buffer) {
    let buffered = bufferedUpperBound;
    const touched = new Set();
    // Only send() can increase bufferedAmount. Between scans, count every
    // accepted send and ignore drains, which keeps this an upper bound.
    if (pendingBytes + buffered + buffer.byteLength > maxQueued) {
      buffered = 0;
      for (const lane of lanes.values()) buffered += socketBuffer(lane.socket);
      if (bufferedUpperBound !== Infinity) bufferedUpperBound = buffered;
    }
    eachFrame(buffer, (type, id, length, start, end, view) => {
      if (closed) return;
      if (!id) throw Error();
      let lane = lanes.get(id);
      if (type === 1 && !length) {
        if (lane || used.has(id) || lanes.size >= 128 || used.size >= 4096) throw Error();
        used.add(id);
        lane = { id, head: 0, bytes: 0, initialBytes: 0, firstDeadline: 0, firstBusinessEnd: 0, queue: [], socket: null };
        lanes.set(id, lane);
      } else if (type === 3 && !length) {
        if (lane) finish(lane, false);
        return;
      } else if (!(type === 2 && length) &&
                 !(type === 4 && length === 4 && view.getUint32(start + 8))) throw Error();
      if (!lane) return; // Late DATA or WINDOW for a lane that has closed.
      const size = end - start;
      if (pendingBytes + buffered + size > maxQueued || pendingItems >= 16384 ||
          lane.bytes + socketBuffer(lane.socket) + size > 8388608 ||
          lane.queue.length - lane.head >= 1024) {
        finish(lane, true);
        return;
      }
      pendingBytes += size;
      pendingItems++;
      lane.bytes += size;
      lane.queue.push(start === 0 && end === buffer.byteLength ? buffer : buffer.slice(start, end));
      if (type === 2 && !lane.received && lane.initialBytes <= 64) {
        lane.initialBytes += length;
        // Mark the first frame reaching past the header during its existing parse.
        if (lane.initialBytes > 64) lane.firstBusinessEnd = lane.queue.length;
      }
      touched.add(lane);
    });
    for (const lane of touched) {
      if (lane.done || !ready) continue;
      if (!lane.opening) void openLane(lane);
      else {
        try { flush(lane); } catch { laneFailed(lane); }
      }
      // An open WebSocket can still have bytes parked in its local send queue.
      if (!lane.done && (!lane.socket || lane.opened) && lane.firstBusinessEnd && !lane.firstDeadline) {
        setFirstDeadline(lane, firstUploadMs);
      }
    }
  }

  async function create(first) {
    try {
      let welcome;
      const remaining = Math.floor(fast?.ttl - performance.now() / 1000);
      if (remaining > 10 && remaining <= 90 && tokenPattern.test(fast.ticket ?? '') &&
          tokenPattern.test(fast.grant ?? '')) {
        updateTicket(fast.ticket, remaining);
        grant = fast.grant;
        welcome = new Uint8Array([17, 0, 0, 0, 0, 0, 0, 0]).buffer;
      } else {
        const result = await request('/api/v1/session', bootstrap, first, 200);
        if (!result || result === rejected || closed) { fail(); return; }
        welcome = result.welcome;
        const { headers } = result.response;
        if (headers.get('X-Carrier-Mode') !== 'websocket-lanes' || !welcome) throw Error();
        const frame = new DataView(welcome);
        if (frame.getUint32(0) !== 0x11000000 || frame.getUint32(4)) throw Error();
        grant = headers.get('X-Session-Renewal');
        if (!tokenPattern.test(grant ?? '')) throw Error();
        updateTicket(headers.get('X-Session-Token'), Number(headers.get('X-Session-TTL')));
      }
      fast = null;
      bootstrap = '';
      ready = true;
      port.postMessage(welcome, [welcome]);
      report('connected');
      for (const lane of lanes.values()) void openLane(lane);
    } catch { fail(); }
  }

  function start(next) {
    if (port || closed) return;
    port = next;
    port.onmessage = event => {
      if (closed || failing) return;
      const data = event.data;
      try {
        if (data instanceof ArrayBuffer) {
          if (!started) {
            const hello = new DataView(data);
            if (hello.byteLength !== 9 || hello.getUint32(0) !== 0x10000000 ||
                hello.getUint32(4) !== 1 || hello.getUint8(8) !== 1) throw Error();
            started = true;
            void create(data);
          } else if (ready) enqueue(data);
          else throw Error();
        } else if (data?.t === 'close') shutdown();
      } catch { fail(); }
    };
    try {
      startupDeadline = performance.now() + startMs;
      startupTimer = setTimeout(fail, startMs);
      port.start();
      report('connecting');
    } catch { fail(); }
  }

  addEventListener('message', event => {
    const { source, data, ports } = event;
    if (port || closed || source !== parent || !data || typeof data !== 'object' ||
        Object.keys(data).length !== 2 || data.t !== 'tproxy-init' || data.v !== 1 ||
        ports.length !== 1) return;
    let supplied;
    try { supplied = new URL(event.origin); } catch { return; }
    if (supplied.protocol !== 'http:' || supplied.hostname !== '127.0.0.1' ||
        !supplied.port || supplied.origin !== event.origin) return;
    start(ports[0]);
  });
  addEventListener('pagehide', shutdown, { once: true });
  const injected = globalThis.TelegramWebProxy;
  if (fragment && typeof injected?.postMessage === 'function') {
    const adapter = {
      onmessage: null,
      start() {},
      close() { injected.onmessage = null; },
      postMessage(value) {
        injected.postMessage(value instanceof ArrayBuffer ? value : JSON.stringify(value));
      },
      postFrames(buffer, boundaries) {
        let start = 0;
        for (const end of boundaries) {
          injected.postMessage(buffer.slice(start, end));
          start = end;
        }
      },
    };
    injected.onmessage = event => {
      let data = event.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { return; }
      }
      adapter.onmessage?.({ data });
    };
    // Native clients expect the authenticated init before any status or data.
    try {
      injected.postMessage(JSON.stringify({ t: 'tproxy-android-init', v: 1, nonce: fragment }));
      start(adapter);
    } catch {
      adapter.close();
      shutdown();
    }
  }
}
