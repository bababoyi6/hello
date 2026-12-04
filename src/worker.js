// SPDX-License-Identifier: GPL-3.0-only
import { connect } from 'cloudflare:sockets';
import { RouteHistory, RoutePreference } from './route-history.js';
import { append, binary, EMPTY, KiB, LaneFault, MAX_PACKET, MiB, subtle, view } from './relay-primitives.js';
import { advanceCounter, createCTR, makeHead, obfuscationCipher, packetSize, PacketAssembly, readHead } from './transport-crypto.js';
import { runBridge } from './bridge.js';
import { portalCheckAccess, portalLinkActions, portalStyles } from './admin-ui.js';
// Derived from ToiCF/CF-Workers-TGProxy, e565c57ff58656fd544755f67e1c266148c0b88f, with modifications through 2026-11-20.

/* @inline route-history.js */

/* @inline relay-primitives.js */
const WINDOW = 4 * MiB;
const DOWN_FRAME = 64 * KiB;
const TCP_INITIAL_READ = 8 * KiB;
const CRYPT_CHUNK = 512 * KiB;
const SOCKET_BUFFER = 2 * MiB;
const LANE_BUFFER_LIMIT = 32 * MiB;
const SESSION_BUFFER_LIMIT = 36 * MiB;
const INSTANCE_BUFFER_LIMIT = 40 * MiB;
const MAX_MESSAGE = 2 * MiB;
const MAX_FRAME = MiB;
const PACK = 32 * KiB, BULK_PACK = 256 * KiB;
function packLimit(first) {
  // Merge ready media chunks of moderate size. Large chunks bypass the copy.
  return first >= 64 * KiB && first < 128 * KiB ? BULK_PACK : PACK;
}
const OPEN = 1, DATA = 2, CLOSE = 3, CREDIT = 4, WELCOME = 17;
const BOOTSTRAP = 1, SESSION = 2, RENEWAL = 3, PORTAL_SESSION = 4;
const BOOT_LIFETIME = 120, TICKET_LIFETIME = 300, GRANT_LIFETIME = 12 * 3600;
const FAST_TICKET_LIFETIME = 90, PORTAL_LIFETIME = 30 * 60;
const MAX_SID = 0xffffff;
const SESSION_EXPIRED_CLOSE = 4001;
const ADMIN_BODY_LIMIT = 1024;
const FIRST_RESPONSE_MS = 5000;
const FIRST_RESPONSE_MAX_MS = 8000;
const FIRST_TCP_WRITE_MS = 5500;
const FIRST_PACKET_MS = 8000;
const textEncoder = new TextEncoder();
const noStore = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
};
const permissions = 'autoplay=(), camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), hid=(), serial=()';

const unavailable = () => new Response(null, { status: 404, headers: noStore });
const overloaded = () => new Response(null, { status: 503, headers: { ...noStore, 'Retry-After': '1' } });
const now = () => Math.floor(Date.now() / 1000);
const random = n => crypto.getRandomValues(new Uint8Array(n));
const hexString = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const hex = value => Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16));
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
// A canonical 32-byte base64url token has two zero padding bits.
const canonicalTokenPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const accessCodePattern = /^[0-9a-f]{64}$/i;

function decodeToken(value) {
  if (typeof value !== 'string' || !canonicalTokenPattern.test(value)) return null;
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0));
}

function equalBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(a, b);
  let mismatch = 0;
  for (let i = 0; i < a.byteLength; i++) mismatch |= a[i] ^ b[i];
  return mismatch === 0;
}


function canonicalHost(url) {
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.port || host.length > 253) return null;
  if (!host.includes('.') || !/[a-z]/.test(host.split('.').at(-1))) return null;
  return host.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ? host : null;
}

const importMAC = key => subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const derivationSalt = textEncoder.encode('cf-tgproxy-portal-v1');
// The offline setup tool fills this value in the private Dashboard copy.
const dashboardSeed = '';
const configurations = new Map();
const MAX_CONFIGURATIONS = 8;
let storedSeed;

async function derivePasswordSeed(password, host) {
  const key = await subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits']);
  return subtle.deriveBits({
    name: 'PBKDF2',
    hash: 'SHA-256',
    salt: textEncoder.encode('cf-tgproxy-dashboard-v1\0' + host),
    iterations: 16000,
  }, key, 256);
}

export class ProxySeedStore {
  constructor(state) {
    this.storage = state.storage;
  }

  fetch(request) {
    if (request.method !== 'GET' && request.method !== 'PUT') return unavailable();
    const storage = this.storage;
    const seed = request.method === 'PUT' ? storage.transactionSync(() => {
      const existing = storage.kv.get('seed');
      if (existing !== undefined) return existing;
      const generated = hexString(random(32));
      storage.kv.put('seed', generated);
      return generated;
    }) : storage.kv.get('seed');
    return seed === undefined ? unavailable() : new Response(seed, { headers: noStore });
  }
}

async function configuration(env, host, initialize = false, password = portalPassword(env)) {
  let seed = env.PROXY_SEED ?? env.PORTAL_KEY;
  const store = env.PROXY_STATE;
  if (seed === undefined && store) {
    const id = store.idFromName('deployment');
    const storageId = id.toString();
    seed = storedSeed?.id === storageId ? storedSeed.seed : undefined;
    if (seed === undefined) {
      const response = await store.get(id).fetch('https://seed.internal/', {
        method: initialize ? 'PUT' : 'GET',
      });
      if (!response.ok) return null;
      seed = await response.text();
      if (!accessCodePattern.test(seed)) return null;
      storedSeed = { id: storageId, seed };
    }
  }
  // Persisted and manually prepared seeds take precedence over password-only setup.
  seed ??= dashboardSeed || undefined;
  const fromPassword = seed === undefined;
  if (!fromPassword && (typeof seed !== 'string' || !accessCodePattern.test(seed))) return null;
  const source = fromPassword ? env.p : seed.toLowerCase();
  const cached = configurations.get(host);
  if (cached?.source === source && cached?.fromPassword === fromPassword) {
    configurations.delete(host);
    configurations.set(host, cached);
    return cached.result;
  }
  // Only pure WebCrypto work is shared. The legacy binding fetch above
  // stays in the invocation that owns the I/O.
  if (fromPassword && !password) return null;
  const result = deriveConfiguration(host, fromPassword ? password : null, source);
  const entry = { source, fromPassword, result };
  configurations.delete(host);
  configurations.set(host, entry);
  if (configurations.size > MAX_CONFIGURATIONS) configurations.delete(configurations.keys().next().value);
  try {
    return await result;
  } catch (error) {
    if (configurations.get(host) === entry) configurations.delete(host);
    throw error;
  }
}

async function deriveConfiguration(host, password, source) {
  const seed = password ? await derivePasswordSeed(password, host) : hex(source);
  const masterKey = await subtle.importKey('raw', seed, 'HKDF', false, ['deriveBits']);
  const derive = (purpose, length) => subtle.deriveBits({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: derivationSalt,
    info: textEncoder.encode(purpose + '\0' + host),
  }, masterKey, length);
  const [proxy, carrierKey] = await Promise.all([
    derive('telegram-proxy', 128).then(async bits => {
      const key = new Uint8Array(bits);
      return { key, bridgeKey: await importMAC(key) };
    }),
    derive('carrier-signing', 256).then(importMAC),
  ]);
  return { secret: hexString(proxy.key), proxyKey: proxy.key, bridgeKey: proxy.bridgeKey, carrierKey };
}

async function verifyBridge(bridgeKey, host, capability) {
  const signature = decodeToken(capability);
  if (!signature) return false;
  const context = textEncoder.encode('tdesktop-web-proxy-bridge-v1\n' + host);
  return subtle.verify('HMAC', bridgeKey, signature, context);
}

async function carrierMAC(cfg, host, purpose, body) {
  const context = textEncoder.encode('cf-tgproxy-token-v1\0' + purpose + '\0' + host + '\0');
  return new Uint8Array(await subtle.sign('HMAC', cfg.carrierKey, append(context, body))).subarray(0, 16);
}

async function issueToken(cfg, host, purpose, expires, id) {
  const bytes = new Uint8Array(32);
  view(bytes).setUint32(0, expires);
  bytes.set(id, 4);
  bytes.set(await carrierMAC(cfg, host, purpose, bytes.subarray(0, 16)), 16);
  return b64(bytes);
}

function decodeLiveToken(purpose, value, clock = now()) {
  const bytes = decodeToken(value);
  if (!bytes) return null;
  const expires = view(bytes).getUint32(0);
  const maxAge = purpose === BOOTSTRAP ? BOOT_LIFETIME :
    purpose === SESSION ? TICKET_LIFETIME + BOOT_LIFETIME : GRANT_LIFETIME + BOOT_LIFETIME;
  if (expires <= clock || expires > clock + maxAge) return null;
  return { bytes, expires };
}

async function authenticateToken(cfg, host, purpose, { bytes, expires }, clock = now()) {
  if (expires <= clock || !equalBytes(bytes.subarray(16), await carrierMAC(cfg, host, purpose, bytes.subarray(0, 16)))) {
    return null;
  }
  return { expires, id: bytes.subarray(4, 16) };
}

async function verifyToken(cfg, host, purpose, value, clock = now()) {
  const token = decodeLiveToken(purpose, value, clock);
  return token && authenticateToken(cfg, host, purpose, token, clock);
}

async function sessionTickets(cfg, host, expires, id) {
  return Promise.all([
    issueToken(cfg, host, SESSION, expires, id),
    issueToken(cfg, host, RENEWAL, view(id).getUint32(0), id),
  ]);
}

function writeFrame(bytes, header, offset, type, sid, payload) {
  header.setUint32(offset, type * 0x1000000 + sid);
  header.setUint32(offset + 4, payload.byteLength);
  bytes.set(payload, offset + 8);
}

function encodeFrame(type, sid, payload = EMPTY) {
  const bytes = new Uint8Array(8 + payload.byteLength);
  writeFrame(bytes, view(bytes), 0, type, sid, payload);
  return bytes;
}

function encodeDataBatch(sid, payload, size) {
  const bytes = new Uint8Array(size);
  const header = view(bytes);
  for (let start = 0, offset = 0; start < payload.length; start += DOWN_FRAME) {
    const part = payload.subarray(start, start + DOWN_FRAME);
    writeFrame(bytes, header, offset, DATA, sid, part);
    offset += part.length + 8;
  }
  return bytes;
}

function visitFrames(value, visit) {
  const bytes = binary(value);
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_MESSAGE) throw new LaneFault('frame');
  const header = view(bytes);
  let frames = 0;
  for (let offset = 0; offset < bytes.length;) {
    if (bytes.length - offset < 8 || ++frames > 4096) throw new LaneFault('frame');
    const id = header.getUint32(offset);
    const size = header.getUint32(offset + 4);
    const end = offset + 8 + size;
    if (size > MAX_FRAME || end > bytes.length) throw new LaneFault('frame');
    visit(id >>> 24, id & MAX_SID, bytes, offset + 8, end);
    offset = end;
  }
}

const helloFrame = Uint8Array.of(16, 0, 0, 0, 0, 0, 0, 1, 1);

async function readExactBody(request, expected) {
  const length = request.headers.get('Content-Length');
  if (length !== null && length !== String(expected.length)) return false;
  const body = await readBoundedBody(request, expected.length);
  return body !== null && equalBytes(body, expected);
}

async function readBoundedBody(request, limit) {
  if (!lengthAllowed(request.headers, limit)) return null;
  if (!request.body) return EMPTY;
  const reader = request.body.getReader();
  const body = new Uint8Array(limit);
  let offset = 0, timer;
  const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 2500); });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (!next) return null;
      if (next.done) return body.subarray(0, offset);
      if (!next.value.byteLength || next.value.byteLength > body.length - offset) return null;
      body.set(next.value, offset);
      offset += next.value.byteLength;
    }
  } finally {
    clearTimeout(timer);
    // Reader cancellation can wait for the sender. It must not delay the response.
    void reader.cancel().catch(() => {});
  }
}

function lengthAllowed(headers, limit) {
  const length = headers.get('Content-Length');
  return length === null || (/^\d+$/.test(length) && Number(length) <= limit);
}


// Local admission and memory accounting. Entries never own sockets or other
// request-scoped I/O. Every isolate can independently verify a valid ticket.
const groups = new Map();
const counters = Object.create(null);
const timingBounds = [10, 25, 50, 100, 200, 400, 800, 1600, 3000, 6000];
const newHistogram = () => new Uint32Array(timingBounds.length + 1);
const timings = {
  bridgeConfig: newHistogram(), bridgePage: newHistogram(), client: newHistogram(), upgrade: newHistogram(),
  tcp: newHistogram(), kws: newHistogram(), firstUpstream: newHistogram(), firstForwarded: newHistogram(),
  clientHead: newHistogram(), dialStart: newHistogram(), upstreamHeader: newHistogram(),
  firstBusiness: newHistogram(), businessResponse: newHistogram(), businessForwarded: newHistogram(),
  downCredit: newHistogram(), downSocket: newHistogram(),
};
const tcpStats = Array.from({ length: 5 }, () => ({
  connected: 0, failed: 0, timeout: 0, cooldown: 0, timing: newHistogram(),
}));
const upstreamStats = Array.from({ length: 10 }, () => ({
  connected: 0, failed: 0, cancelled: 0, retries: 0, timeout: 0, network: 0, http: 0, protocol: 0,
  timing: newHistogram(),
}));
const dcIndex = ({ dc, media }) => (dc - 1) * 2 + Number(media);
const responseStats = Array.from({ length: 10 }, () => Array.from({ length: 2 }, () => ({
  success: 0, failed: 0, timeout: 0, timing: newHistogram(),
})));
const peerFeedback = new WeakMap();

function responseLimit(history, now) {
  const delay = history.confident(now) && history.successEWMA >= 0.75 ? history.delayEWMA : 0;
  return Math.min(FIRST_RESPONSE_MAX_MS, Math.max(FIRST_RESPONSE_MS, Math.ceil(delay * 3 + 750)));
}
let uploadedBytes = 0, releasedLanes = 0;
let upstreamBytes = 0, forwardedBytes = 0;
let activeLanes = 0, queuedBytes = 0, peakQueuedBytes = 0, recordedIds = 0, nextSweep = 0;

function getGroup(key, expires) {
  const time = now();
  if (time >= nextSweep) {
    nextSweep = time + 30;
    for (const [id, group] of groups) {
      if (group.expires <= time && !group.active) {
        recordedIds -= group.used.size;
        groups.delete(id);
      }
    }
  }
  let group = groups.get(key);
  if (!group && groups.size < 256) {
    group = { expires, active: 0, used: new Set(), bytes: 0, deleted: false };
    groups.set(key, group);
  }
  if (group) group.expires = Math.max(group.expires, expires);
  return group;
}

function laneBudget(group) {
  let total = 0;
  const canHold = size => size <= LANE_BUFFER_LIMIT - total &&
    size <= SESSION_BUFFER_LIMIT - group.bytes && size <= INSTANCE_BUFFER_LIMIT - queuedBytes;
  return {
    canHold,
    hold(size) {
      if (!canHold(size)) throw new LaneFault('queue');
      total += size;
      group.bytes += size;
      queuedBytes += size;
      if (queuedBytes > peakQueuedBytes) peakQueuedBytes = queuedBytes;
    },
    release(size) {
      total -= size;
      group.bytes -= size;
      queuedBytes -= size;
    },
  };
}

function increment(object, name) {
  object[name] = Math.min((object[name] ?? 0) + 1, 0x7fffffff);
}

function count(kind) {
  if (kind !== 'normal') increment(counters, kind);
}

function clientRtt(request) {
  return request.cf?.clientQuicRtt ?? request.cf?.clientTcpRtt;
}

function observeTiming(histogram, milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return;
  let bucket = 0;
  while (bucket < timingBounds.length && milliseconds > timingBounds[bucket]) bucket++;
  if (histogram[bucket] < 0x7fffffff) histogram[bucket]++;
}

function timingSummary(histogram) {
  const samples = histogram.reduce((sum, count) => sum + count, 0);
  if (!samples) return '暂无样本';
  const bound = quantile => {
    const target = Math.ceil(samples * quantile);
    let seen = 0, bucket = 0;
    while ((seen += histogram[bucket]) < target) bucket++;
    return bucket < timingBounds.length ? '≤ ' + timingBounds[bucket] : '> ' + timingBounds.at(-1);
  };
  return samples + ' 次，P50 ' + bound(0.5) + ' ms，P95 ' + bound(0.95) + ' ms';
}

function createWorker(dial = dialUpstream, directTCP = false) {
  return {
    async fetch(request, env) {
      try {
        return await route(request, env, dial, directTCP);
      } catch {
        count('request');
        return unavailable();
      }
    },
  };
}


function sessionID(bootstrap) {
  const id = random(12);
  view(id).setUint32(0, bootstrap + GRANT_LIFETIME);
  return id;
}

const bearer = request => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
const groupKey = (host, id) => host + '/' + b64(id);
const portalCookie = '__Secure-site_session';
const adminPath = '/admin';
const logoutPath = adminPath + '/logout';
const loginAttempts = new Map();
let loginWindow = -1, loginTotal = 0;

function portalPassword(env) {
  const value = env.p;
  if (typeof value !== 'string' || value.length < 16 || value.length > 256) return null;
  const bytes = textEncoder.encode(value);
  return bytes.length <= 256 ? bytes : null;
}

function allowLogin(request, host) {
  const window = Math.floor(now() / 60);
  if (loginWindow !== window) {
    loginWindow = window;
    loginTotal = 0;
    loginAttempts.clear();
  }
  const key = host + '/' + (request.headers.get('CF-Connecting-IP') ?? '').slice(0, 64);
  const attempts = loginAttempts.get(key) ?? 0;
  if (attempts >= 8 || loginTotal >= 120) return false;
  loginAttempts.set(key, attempts + 1);
  loginTotal++;
  return true;
}

function portalRedirect(location, token = '', age = 0) {
  return new Response(null, { status: 303, headers: {
    ...noStore, Location: location,
    'Set-Cookie': portalCookie + '=' + token + '; Max-Age=' + age + '; Path=' + adminPath + '; Secure; HttpOnly; SameSite=Strict',
  } });
}

const passwordDigest = async bytes => new Uint8Array(await subtle.digest('SHA-256', bytes));

async function portalSessionMAC(cfg, host, password, body) {
  return carrierMAC(cfg, host, PORTAL_SESSION, append(await passwordDigest(password), body));
}

async function routePortal(request, env, url, host, password) {
  const { pathname, search } = url;
  const { method, headers } = request;
  const read = method === 'GET' || method === 'HEAD';
  if (pathname === logoutPath && !search && method === 'POST' && headers.get('Origin') === url.origin) {
    return portalRedirect('/');
  }
  if (pathname !== adminPath) return unavailable();
  if (method === 'POST' && !search) {
    if (headers.get('Origin') !== url.origin ||
        headers.get('Content-Type')?.split(';', 1)[0] !== 'application/x-www-form-urlencoded' ||
        !lengthAllowed(headers, ADMIN_BODY_LIMIT)) return unavailable();
    if (!allowLogin(request, host)) return loginResponse(method, '尝试次数过多，请稍后再试。', 429);
    const body = await readBoundedBody(request, ADMIN_BODY_LIMIT);
    const submitted = body && new URLSearchParams(new TextDecoder().decode(body)).getAll('password');
    const value = submitted?.length === 1 && textEncoder.encode(submitted[0]);
    if (!value || value.length > 256 ||
        !equalBytes(await passwordDigest(value), await passwordDigest(password))) {
      return loginResponse(method, '密码有误，请重试。', 401);
    }
    const cfg = await configuration(env, host, true, password).catch(() => {
      count('configuration-error');
      return null;
    });
    if (!cfg) return loginResponse(method, '页面暂时不可用。', 503);
    const token = random(32);
    view(token).setUint32(0, now() + PORTAL_LIFETIME);
    token.set(await portalSessionMAC(cfg, host, password, token.subarray(0, 16)), 16);
    return portalRedirect(adminPath, b64(token), PORTAL_LIFETIME);
  }
  const probe = search === '?probe=1' && method === 'HEAD';
  if (!read || (search && search !== '?diagnostics=1' && !probe)) return unavailable();
  const cookies = (headers.get('Cookie') ?? '').split(';').map(value => value.trim())
    .filter(value => value.startsWith(portalCookie + '='));
  const token = cookies.length === 1 && decodeToken(cookies[0].slice(portalCookie.length + 1));
  const expiry = token ? view(token).getUint32(0) : 0;
  const clock = now();
  if (expiry <= clock || expiry > clock + PORTAL_LIFETIME + 5) return probe ? unavailable() : loginResponse(method);
  const cfg = await configuration(env, host, false, password);
  if (!cfg || !equalBytes(token.subarray(16), await portalSessionMAC(cfg, host, password, token.subarray(0, 16))) || expiry <= now()) {
    return probe ? unavailable() : loginResponse(method);
  }
  if (probe) return new Response(null, { status: 204, headers: noStore });
  return portalResponse(host, cfg.secret, request, Boolean(search));
}

async function route(request, env, dial, directTCP) {
  const url = new URL(request.url);
  const host = canonicalHost(url);
  if (!host) return unavailable();
  const { method, headers } = request;
  const path = url.pathname;
  if (path === '/' && !url.search && (method === 'GET' || method === 'HEAD')) {
    return publicHomeResponse(method);
  }
  if (path === adminPath || path === logoutPath) {
    const password = portalPassword(env);
    return password ? routePortal(request, env, url, host, password) : unavailable();
  }
  const sameOrigin = !headers.has('Origin') || headers.get('Origin') === url.origin;
  const capability = method === 'GET' && path === '/' && /^\?bridge=([A-Za-z0-9_-]{43})$/.exec(url.search)?.[1];
  const api = !url.search && sameOrigin;
  const session = api && path === '/api/v1/session' && (method === 'POST' || method === 'DELETE');
  const renewal = api && path === '/api/v1/session/renew' && method === 'POST';
  const upgrade = api && path === '/api/v1/ws' && method === 'GET' &&
    headers.get('Upgrade')?.toLowerCase() === 'websocket' && parseLaneProtocol(headers);
  if (renewal || (session && method === 'POST')) {
    const length = headers.get('Content-Length');
    if (length !== null && length !== String(renewal ? 0 : helloFrame.length)) return unavailable();
    if (session && headers.get('Content-Type')?.trim().toLowerCase() !== 'application/octet-stream') return unavailable();
  }
  const token = (session || renewal) && !headers.has('Cookie') ? bearer(request) : null;
  const purpose = upgrade || method === 'DELETE' ? SESSION : renewal ? RENEWAL : BOOTSTRAP;
  const claims = decodeLiveToken(purpose, upgrade ? upgrade.token : token);
  if (!((capability && canonicalTokenPattern.test(capability)) || claims)) return unavailable();
  const password = portalPassword(env);
  if (!password) return unavailable();

  const started = upgrade || capability ? Date.now() : 0;
  const cfg = await configuration(env, host, false, password);
  if (!cfg) return unavailable();

  if (capability) {
    const configured = Date.now();
    if (!(await verifyBridge(cfg.bridgeKey, host, capability))) return unavailable();
    // The verified Bridge request already authenticates the client. It can
    // carry the first ticket while the bridge validates HELLO locally.
    const issued = now();
    const expires = issued + BOOT_LIFETIME;
    const id = sessionID(expires);
    const fastExpiry = issued + FAST_TICKET_LIFETIME;
    const [boot, [ticket, grant]] = await Promise.all([
      issueToken(cfg, host, BOOTSTRAP, expires, id),
      sessionTickets(cfg, host, fastExpiry, id),
    ]);
    const response = bridgeResponse(host, boot, { ticket, grant, ttl: fastExpiry - now() });
    observeTiming(timings.bridgeConfig, configured - started);
    observeTiming(timings.bridgePage, Date.now() - started);
    return response;
  }
  const auth = await authenticateToken(cfg, host, purpose, claims);
  if (!auth || now() >= auth.expires) return unavailable();
  if (upgrade) return upgradeLane(request, cfg, host, upgrade, auth, started, dial, directTCP);
  const deadline = view(auth.id).getUint32(0);
  const key = groupKey(host, auth.id);
  if (method === 'DELETE') {
    const group = getGroup(key, deadline);
    if (!group) return overloaded();
    group.deleted = true;
    return new Response(null, { status: 204, headers: noStore });
  }
  if (groups.get(key)?.deleted) return unavailable();
  if (renewal) {
    if (!(await readExactBody(request, EMPTY)) || now() >= auth.expires || groups.get(key)?.deleted) return unavailable();
    const expires = Math.min(now() + TICKET_LIFETIME, auth.expires);
    const ticket = await issueToken(cfg, host, SESSION, expires, auth.id);
    const ttl = expires - now();
    if (ttl <= 0 || groups.get(key)?.deleted) return unavailable();
    return new Response(null, { status: 204, headers: {
      ...noStore, 'X-Session-Token': ticket, 'X-Session-TTL': String(ttl),
    } });
  }
  if (!(await readExactBody(request, helloFrame)) || now() >= auth.expires || groups.get(key)?.deleted) return unavailable();
  // Byte-identical creation retries get the same tickets in every isolate.
  const expires = auth.expires - BOOT_LIFETIME + TICKET_LIFETIME;
  const [ticket, refresh] = await sessionTickets(cfg, host, expires, auth.id);
  const issued = now();
  if (issued >= auth.expires || groups.get(key)?.deleted) return unavailable();
  return new Response(encodeFrame(WELCOME, 0), {
    headers: {
      ...noStore, 'Content-Type': 'application/octet-stream',
      'X-Carrier-Mode': 'websocket-lanes', 'X-Down-Cursor': '0',
      'X-Session-Token': ticket, 'X-Session-TTL': String(expires - issued), 'X-Session-Renewal': refresh,
    },
  });
}

function parseLaneProtocol(headers) {
  const version = headers.get('Sec-WebSocket-Version');
  if (version !== null && version !== '13') return null;
  const protocol = headers.get('Sec-WebSocket-Protocol');
  const match = /^tproxy-lane-v1\.([A-Za-z0-9_-]{43})\.([1-9][0-9]{0,7})$/.exec(protocol ?? '');
  if (!match || Number(match[2]) > MAX_SID) return null;
  return { protocol, token: match[1], sid: Number(match[2]) };
}

function upgradeLane(request, cfg, host, { protocol, sid }, auth, started, dial, directTCP) {
  const group = getGroup(groupKey(host, auth.id), view(auth.id).getUint32(0));
  if (group?.deleted || group?.used.has(sid)) return unavailable();
  if (!group || group.used.size >= 4096 || group.active >= 64 || group.bytes >= SESSION_BUFFER_LIMIT ||
      activeLanes >= 128 || recordedIds >= 16384 || queuedBytes >= INSTANCE_BUFFER_LIMIT) return overloaded();

  const [client, server] = Object.values(new WebSocketPair());
  group.active++;
  group.used.add(sid);
  activeLanes++;
  recordedIds++;
  const release = () => { group.active--; activeLanes--; };
  let lane;
  try {
    lane = new Lane(server, sid, cfg.proxyKey, group, dial, { release, directTCP });
    lane.attach();
    const response = new Response(null, { status: 101, webSocket: client, headers: {
      ...noStore, 'Sec-WebSocket-Protocol': protocol, 'Sec-WebSocket-Extensions': '',
    } });
    observeTiming(timings.client, clientRtt(request));
    observeTiming(timings.upgrade, Date.now() - started);
    return response;
  } catch {
    if (lane) lane.stop('attach', false);
    else {
      release();
      releaseSocket(server);
    }
    group.used.delete(sid);
    recordedIds--;
    return unavailable();
  }
}

/* @inline transport-crypto.js */

class Queue {
  items = [];
  head = 0;
  bytes = 0;

  get length() { return this.items.length - this.head; }
  prefixBytes(limit) {
    let bytes = 0;
    for (let index = this.head; index < this.items.length; index++) {
      const size = this.items[index].data.length;
      if (bytes + size > limit) break;
      bytes += size;
    }
    return bytes;
  }

  add(item) {
    this.items.push(item);
    this.bytes += item.data.length;
  }

  take() {
    const item = this.items[this.head];
    this.items[this.head++] = null;
    this.bytes -= item.data.length;
    if (this.head === this.items.length) {
      this.items.length = this.head = 0;
    } else if (this.head >= 256 && 2 * this.head >= this.items.length) {
      this.items.splice(0, this.head);
      this.head = 0;
    }
    return item;
  }

  clear(release) {
    while (this.length) release(this.take());
  }
}

const kwsHosts = ({ dc, media }) => [
  'kws' + dc + (media ? '-1' : '') + '.web.telegram.org',
  'kws' + dc + (media ? '' : '-1') + '.web.telegram.org',
];

function safeClose(socket, code = 1000) {
  try { socket?.close(code); } catch {}
}

function releaseSocket(socket) {
  try { socket.accept(); } catch {}
  safeClose(socket);
}

function releaseUpgrade(response) {
  if (response.webSocket) releaseSocket(response.webSocket);
  else void response.body?.cancel().catch(() => {});
}

const MAX_PARALLEL_BACKUPS = 8;
const MAX_PENDING_DIALS = 128 + MAX_PARALLEL_BACKUPS;
let parallelBackups = 0;
let pendingDials = 0;

function startDial() {
  if (pendingDials >= MAX_PENDING_DIALS) throw new LaneFault('upstream-dial-limit');
  pendingDials++;
}

const newRoute = () => ({ dial: new RouteHistory(), response: new RouteHistory() });

// Each route keeps state for its two official endpoints only. A new isolate
// starts with the protocol's original control/media preference.
class UpstreamRouter {
  paths = Array.from({ length: 10 }, () => Array.from({ length: 2 }, () => ({
    failures: 0, lastFailure: 0, retryAt: 0, serial: 0, latestDial: 0,
    responseRetryAt: 0, latestResponse: 0, ...newRoute(),
  })));
  preferences = Array.from({ length: 10 }, () => new RoutePreference());

  constructor(clock = Date.now) {
    this.clock = clock;
  }

  path(info, candidate) {
    return this.paths[dcIndex(info)][candidate];
  }

  plan(info) {
    const primary = this.retryAt(info, 0);
    const alternate = this.retryAt(info, 1);
    const time = this.clock();
    const [first, second] = this.paths[dcIndex(info)];
    const selected = Math.max(primary, alternate) > time ?
      Number(primary > alternate) : this.preferences[dcIndex(info)].choose(first, second, time);
    return [selected, 1 - selected];
  }

  canHedge(info, candidate) {
    return this.retryAt(info, candidate) <= this.clock();
  }

  retryAt(info, candidate) {
    const path = this.path(info, candidate);
    return Math.max(path.retryAt, path.responseRetryAt);
  }

  start(info, candidate) {
    const path = this.path(info, candidate);
    const generation = ++path.serial;
    const time = this.clock();
    if (path.retryAt && path.retryAt <= time) path.retryAt = time + 5000;
    const record = (success, reason) => {
      if (generation < path.latestDial) return;
      path.latestDial = generation;
      const completed = this.clock();
      path.dial.record(success ? 'success' : reason === 'timeout' ? 'timeout' : 'failed', completed - time, completed);
      if (success) {
        path.failures = path.retryAt = 0;
      } else {
        path.failures = completed - path.lastFailure <= 30000 ? path.failures + 1 : 1;
        path.lastFailure = completed;
        if (path.failures >= 2) path.retryAt = completed + 15000;
      }
    };
    record.report = (outcome, elapsed) => {
      if (generation < path.latestResponse) return;
      path.latestResponse = generation;
      const time = this.clock();
      path.response.record(outcome, elapsed, time);
      path.responseRetryAt = outcome === 'success' ? 0 : time + 15000;
    };
    record.limit = () => responseLimit(path.response, this.clock());
    return record;
  }
}

const kwsRouter = new UpstreamRouter();

function dialKWS(info, signal, allowHedge) {
  return connectKWS(info, signal, fetch, 2800, 650, kwsRouter, allowHedge, 4200);
}

// Regular IPv4 bootstrap DCs from TDLib's ConnectionCreator.cpp. Media
// destinations have separate options and must keep using the KWS route.
const telegramTCP = Object.freeze([
  '149.154.175.50', '149.154.167.51', '149.154.175.100', '149.154.167.91', '149.154.171.5',
]);
const TCP_DIAL_MS = 750;
const TCP_COOLDOWN_MS = 15000;

function closeTCP(socket) {
  try { void socket.close().catch(() => {}); } catch {}
}

class TCPPeer {
  constructor(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader({ mode: 'byob' });
    try { this.writer = socket.writable.getWriter(); }
    catch (error) {
      this.reader.releaseLock();
      throw error;
    }
  }

  read(size) {
    return this.reader.read(new Uint8Array(size));
  }

  write(bytes) {
    return this.writer.write(bytes);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    closeTCP(this.socket);
    try { this.reader.releaseLock(); }
    finally { this.writer.releaseLock(); }
  }
}

function createTCPEngine(open, timeout = TCP_DIAL_MS) {
  return async ({ dc, media }, signal) => {
    if (!Number.isInteger(dc) || dc < 1 || dc > telegramTCP.length || media !== false) {
      throw new LaneFault('obfuscation');
    }
    if (signal.aborted) throw new LaneFault('tcp-cancelled');
    startDial();
    let socket, timer, abort;
    try {
      socket = open({ hostname: telegramTCP[dc - 1], port: 443 }, { secureTransport: 'off', allowHalfOpen: false });
      void socket.closed.catch(() => {});
      const stopped = new Promise((_, reject) => {
        abort = () => reject(new LaneFault('tcp-cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => reject(new LaneFault('tcp-connect-timeout')), timeout);
        if (signal.aborted) abort();
      });
      await Promise.race([socket.opened, stopped]);
      if (signal.aborted) throw new LaneFault('tcp-cancelled');
      return new TCPPeer(socket);
    } catch (error) {
      if (socket) closeTCP(socket);
      throw error;
    } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener('abort', abort);
      pendingDials--;
    }
  };
}

const tcpRoutes = Array.from({ length: 5 }, newRoute);

function createUpstreamDial(tcpDial, kwsDial = dialKWS, options = {}) {
  const retryAt = new Float64Array(telegramTCP.length);
  const responseRetryAt = new Float64Array(telegramTCP.length);
  const generations = new Float64Array(telegramTCP.length);
  const latestDial = new Float64Array(telegramTCP.length);
  const latestResponse = new Float64Array(telegramTCP.length);
  const routes = options.tcpRoutes ?? Array.from({ length: 5 }, newRoute);
  const kwsRoutes = options.kwsRoutes ?? (kwsDial === dialKWS ? kwsRouter : null);
  const coldHedgeMs = options.coldHedgeMs ?? null;
  const preferences = Array.from({ length: 5 }, () => new RoutePreference());
  return async (info, signal) => {
    const { dc, media } = info;
    if (!Number.isInteger(dc) || dc < 1 || dc > telegramTCP.length || typeof media !== 'boolean') {
      throw new LaneFault('obfuscation');
    }
    if (signal.aborted) throw new LaneFault('upstream-cancelled');
    const index = dc - 1;
    if (media) return kwsDial(info, signal);
    const time = Date.now();
    if (Math.max(retryAt[index], responseRetryAt[index]) > time) {
      increment(tcpStats[index], 'cooldown');
      return kwsDial(info, signal);
    }
    const route = routes[index];
    const kwsCandidate = kwsRoutes?.preferences[dcIndex(info)].choice ?? 0;
    const kws = kwsRoutes?.path(info, kwsCandidate);
    const available = !kws || kwsRoutes.canHedge(info, kwsCandidate);
    const viable = kws && available && kws.response.confident(time);
    const preferKWS = viable && preferences[index].choose(route, kws, time) === 1;
    const primary = preferKWS ? kws : route;
    const canRace = viable && route.dial.confident(time) && primary.dial.confident(time) &&
      primary.dial.delayEWMA !== null;
    const delay = canRace ? Math.min(500, Math.max(120, Math.round(primary.dial.delayEWMA * 1.5 + 30))) :
      available && !preferKWS ? coldHedgeMs : null;
    const methods = [openTCP, (child, allowHedge) => kwsDial(info, child, allowHedge)];
    if (preferKWS) methods.reverse();
    return selectUpstream(methods, signal, delay);

    async function openTCP(child) {
      const stats = tcpStats[index];
      const started = Date.now();
      const generation = ++generations[index];
      const cool = (outcome, elapsed) => {
        if (generation < latestResponse[index]) return;
        latestResponse[index] = generation;
        const completed = Date.now();
        if (outcome !== 'init-failed') route.response.record(outcome, elapsed, completed);
        responseRetryAt[index] = outcome === 'success' ? 0 : completed + TCP_COOLDOWN_MS;
      };
      try {
        const peer = await tcpDial(info, child);
        if (child.aborted) {
          safeClose(peer);
          throw new LaneFault('tcp-cancelled');
        }
        increment(stats, 'connected');
        const completed = Date.now();
        const elapsed = completed - started;
        if (generation >= latestDial[index]) {
          latestDial[index] = generation;
          route.dial.record('success', elapsed, completed);
          retryAt[index] = 0;
        }
        observeTiming(stats.timing, elapsed);
        observeTiming(timings.tcp, elapsed);
        peerFeedback.set(peer, { report: cool, limit: () => responseLimit(route.response, Date.now()) });
        return peer;
      } catch (error) {
        if (child.aborted || error?.kind === 'upstream-dial-limit') throw error;
        increment(stats, 'failed');
        const timeout = error?.kind === 'tcp-connect-timeout';
        if (timeout) increment(stats, 'timeout');
        const completed = Date.now();
        if (generation >= latestDial[index]) {
          latestDial[index] = generation;
          route.dial.record(timeout ? 'timeout' : 'failed', completed - started, completed);
          retryAt[index] = completed + TCP_COOLDOWN_MS;
        }
        throw error;
      }
    }
  };
}

// Race the transport handshakes only. The Lane creates and sends one
// Obfuscated2 header, after selecting the transport that owns the stream.
function selectUpstream(methods, signal, delay) {
  return new Promise((resolve, reject) => {
    const attempts = [new AbortController(), new AbortController()];
    const pending = [false, false];
    let done = false, fallback = false, reserved = false;
    const timer = delay === null ? null : setTimeout(() => {
      if (parallelBackups >= MAX_PARALLEL_BACKUPS) return;
      reserved = true;
      parallelBackups++;
      count('transport-hedge');
      startBackup();
    }, delay);
    const abort = () => finish(-1, null, new LaneFault('tcp-cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    start(0);

    function finish(winner, peer, error) {
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (reserved) parallelBackups--;
      for (const [index, attempt] of attempts.entries()) if (index !== winner) attempt.abort();
      if (!peer) reject(error);
      else {
        if (winner === 1) count('transport-backup-won');
        resolve(peer);
      }
    }

    function startBackup() {
      clearTimeout(timer);
      fallback = true;
      count('transport-fallback');
      start(1);
    }

    function start(index) {
      pending[index] = true;
      const child = attempts[index].signal;
      // Once a TCP/KWS hedge exists, KWS may switch endpoints on
      // failure but cannot open another parallel endpoint.
      const dial = async () => methods[index](child, () => !pending[1 - index]);
      void dial().then(peer => {
        pending[index] = false;
        if (done) releaseSocket(peer);
        else finish(index, peer);
      }, error => {
        pending[index] = false;
        if (done) return;
        if (!fallback) startBackup();
        else if (!pending[1 - index]) finish(-1, null, error);
      });
    }
  });
}

const dialUpstream = createUpstreamDial(createTCPEngine(connect), dialKWS, { tcpRoutes, coldHedgeMs: 400 });
export default createWorker();

async function attemptKWS(host, attempt, fetcher, timeout, record) {
  const signal = attempt.signal;
  if (signal.aborted) return null;
  try { startDial(); }
  catch (error) {
    count(error.kind);
    return null;
  }
  let wake;
  const stopped = new Promise(resolve => { wake = () => resolve(null); });
  signal.addEventListener('abort', wake, { once: true });
  const timer = setTimeout(() => {
    record('timeout');
    attempt.abort();
  }, timeout);
  try {
    const response = await Promise.race([stopped, fetcher('https://' + host + '/apiws', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'binary' },
      redirect: 'manual',
      signal,
    }).then(result => {
      if (!signal.aborted) return result;
      releaseUpgrade(result);
      return null;
    })]);
    if (!response) return null;
    if (signal.aborted || response.status !== 101 || !response.webSocket ||
        response.headers.get('Sec-WebSocket-Protocol') !== 'binary') {
      if (!signal.aborted) {
        record(response.status === 101 ? 'protocol' : 'http');
      }
      releaseUpgrade(response);
      return null;
    }
    record(null);
    return response.webSocket;
  } catch {
    if (!signal.aborted) record('network');
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', wake);
    pendingDials--;
  }
}

async function connectKWS(info, signal, fetcher = fetch, timeout = 3000, backupDelay = 900, router, allowHedge, totalMs = Infinity) {
  if (!Number.isInteger(info.dc) || info.dc < 1 || info.dc > 5 || typeof info.media !== 'boolean') {
    throw new LaneFault('obfuscation');
  }
  if (signal.aborted) throw new LaneFault('kws-connect');

  const hosts = kwsHosts(info);
  const stats = upstreamStats[dcIndex(info)];
  const order = router?.plan(info) ?? [0, 1];
  if (order[0] === 1 && !router.canHedge(info, 0)) count('kws-cooldown-bypass');
  const attempts = [];
  const started = Date.now();

  return new Promise((resolve, reject) => {
    let done = false, pending = 0, backupStarted = false, parallel = false;
    const timer = setTimeout(() => {
      if (done || backupStarted || parallelBackups >= MAX_PARALLEL_BACKUPS) return;
      if (allowHedge && !allowHedge()) return;
      if (router && !router.canHedge(info, order[1])) return;
      parallel = true;
      parallelBackups++;
      count('kws-parallel-backup');
      startBackup();
    }, backupDelay);

    const abort = () => finish(-1, null);
    signal.addEventListener('abort', abort, { once: true });
    start(0);

    function finish(winner, socket) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (parallel) parallelBackups--;
      for (const [i, attempt] of attempts.entries()) {
        if (i !== winner) attempt.abort();
      }
      if (!socket) {
        increment(stats, signal.aborted ? 'cancelled' : 'failed');
        reject(new LaneFault('kws-connect'));
        return;
      }
      if (winner === 1) count('kws-backup-won');
      increment(stats, 'connected');
      const elapsed = Date.now() - started;
      observeTiming(timings.kws, elapsed);
      observeTiming(stats.timing, elapsed);
      resolve(socket);
    }

    function startBackup() {
      backupStarted = true;
      clearTimeout(timer);
      count('kws-retry');
      increment(stats, 'retries');
      start(1);
    }

    function start(index) {
      const remaining = totalMs - (Date.now() - started);
      if (remaining <= 0) {
        if (!pending) finish(-1, null);
        return;
      }
      pending++;
      const attempt = new AbortController();
      attempts[index] = attempt;
      const candidate = order[index];
      const record = router?.start(info, candidate);
      void attemptKWS(hosts[candidate], attempt, fetcher, Math.min(timeout, remaining), reason => {
        if (reason) {
          count('kws-handshake-' + reason);
          increment(stats, reason);
        }
        record?.(!reason, reason);
      }).then(socket => {
        pending--;
        if (done) {
          if (socket) releaseSocket(socket);
          return;
        }
        if (socket) {
          if (record) peerFeedback.set(socket, record);
          finish(index, socket);
        } else if (!backupStarted) {
          startBackup();
        } else if (!pending) {
          finish(-1, null);
        }
      });
    }
  });
}

function pause(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

function nativeBufferedAmount(socket) {
  try {
    const amount = socket?.bufferedAmount;
    return Number.isSafeInteger(amount) && amount >= 0 ? amount : undefined;
  } catch {
    return undefined;
  }
}

function congested(socket, length) {
  return (nativeBufferedAmount(socket) ?? 0) > SOCKET_BUFFER - Math.min(length, SOCKET_BUFFER);
}

class Lane {
  phase = 'waiting';
  up = new Queue();
  down = new Queue();
  controller = new AbortController();
  upItems = 0;
  receiving = WINDOW;
  sending = WINDOW;
  head = new Uint8Array(64);
  headSize = 0;
  peer = null;
  peerEnded = false;
  packets = null;
  upBusy = false;
  downBusy = false;
  creditWake = null;
  openTimer = null;
  responseTimer = null;
  firstDispatch = false;
  firstSentAt = null;
  responseAt = null;
  responseOffset = 0;
  receivedUpstream = 0;
  forwardedUpstream = 0;
  expiryTimer = null;
  packetTimer = null;
  writeTimer = null;
  nativeTimer = null;
  peerDrainTimer = null;
  nativeBytes = [0, 0];
  nativeProgressAt = [0, 0];

  constructor(socket, sid, secret, group, dial = connectKWS, options = {}) {
    this.socket = socket;
    this.sid = sid;
    this.secret = secret;
    this.group = group;
    this.dial = dial;
    this.directTCP = options.directTCP === true;
    this.budget = laneBudget(group);
    this.release = options.release ?? (() => { group.active--; });
    this.openMs = options.openMs ?? 12000;
    this.responseMs = options.responseMs;
    this.stallMs = options.stallMs ?? 30000;
    this.expiresAt = group.expires === undefined ? Infinity : group.expires * 1000;
    this.openedAt = Date.now();
    this.firstUpstream = false;
    this.firstForwarded = false;
    this.onMessage = event => this.receive(event.data);
    this.onClose = () => this.stop('normal', false);
    this.onError = () => this.stop('client-socket', false);
    this.onDown = event => { void this.enqueueDown(event.data); };
    this.onPeerClose = event => this.closeFromPeer(event.code);
    this.onPeerError = () => this.stop('kws-socket');
  }

  attach() {
    const socket = this.socket;
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('message', this.onMessage);
    socket.addEventListener('close', this.onClose);
    socket.addEventListener('error', this.onError);
    socket.accept();
    this.openTimer = setTimeout(() => this.stop('stream-timeout'), this.openMs);
    if (this.expiresAt !== Infinity) {
      this.expiryTimer = setTimeout(() => this.stop('session-expired'), Math.max(0, this.expiresAt - Date.now()));
    }
  }

  get ended() { return this.phase === 'closed'; }

  assertLive() {
    if (this.ended) throw new LaneFault('normal');
    if (this.group.deleted) throw new LaneFault('revoked');
    if (this.expiresAt !== Infinity && Date.now() >= this.expiresAt) throw new LaneFault('session-expired');
  }

  assertSocket(socket) {
    this.assertLive();
    if (socket?.readyState !== 1) throw new LaneFault(socket === this.socket ? 'client-socket' : 'kws-socket');
  }

  fault(error) {
    const kind = error instanceof LaneFault ? error.kind : 'internal';
    // A concurrent upload can encounter the closed peer while its final
    // downlink bytes are still being forwarded.
    if (kind !== 'kws-socket' || !this.peerEnded) this.stop(kind);
  }

  closeFromPeer(code) {
    if (this.ended || this.peerEnded) return;
    if (code !== 1000 || !this.downBusy) {
      this.stop('kws-close');
      return;
    }
    this.peerEnded = true;
    this.peerDrainTimer = setTimeout(() => this.stop('kws-close'), this.stallMs);
  }

  receive(value) {
    if (this.ended) return;
    let retention;
    try {
      this.assertLive();
      visitFrames(value, (type, id, bytes, start, end) => {
        if (this.ended) return;
        if (id !== this.sid) throw new LaneFault('frame');
        const length = end - start;
        if (type === OPEN && !length && this.phase === 'waiting') {
          this.phase = 'header';
        } else if (this.phase === 'waiting') {
          throw new LaneFault('frame');
        } else if (type === DATA && length) {
          if (this.peerEnded) return;
          if (length > this.receiving || this.upItems >= 1024) throw new LaneFault('queue');
          const first = !retention;
          this.budget.hold(256 + (first ? bytes.length : 0));
          retention ??= { size: bytes.length, refs: 0 };
          retention.refs++;
          this.receiving -= length;
          this.upItems++;
          this.up.add({ data: bytes.subarray(start, end), retention });
        } else if (type === CREDIT && length === 4) {
          const delta = view(bytes).getUint32(start);
          if (!delta) throw new LaneFault('frame');
          this.sending = Math.min(WINDOW, this.sending + delta);
          this.creditWake?.();
        } else if (type === CLOSE && !length) {
          this.stop('normal', false);
        } else {
          throw new LaneFault('frame');
        }
      });
      if (!this.upBusy && !this.ended && !this.peerEnded && this.up.length) void this.pumpUp();
    } catch (error) {
      this.fault(error);
    }
  }

  releaseUp(item) {
    const { retention } = item;
    this.upItems--;
    this.budget.release(256 + (--retention.refs ? 0 : retention.size));
  }

  releaseDown(item) {
    this.budget.release(item.charge);
  }

  async drain(socket, length) {
    const threshold = SOCKET_BUFFER - Math.min(length, SOCKET_BUFFER);
    let deadline = 0, delay = 8, previous = Infinity;
    for (let amount; (amount = nativeBufferedAmount(socket) ?? 0) > threshold;) {
      this.assertSocket(socket);
      const time = Date.now();
      const progressed = amount < previous;
      if (progressed) deadline = time + this.stallMs;
      const remaining = deadline - time;
      if (remaining <= 0) throw new LaneFault('socket-backpressure');
      delay = progressed ? 8 : Math.min(delay * 2, 32);
      previous = amount;
      await pause(Math.min(delay, remaining), this.controller.signal);
    }
    this.assertSocket(socket);
  }

  async startStream() {
    const header = this.head;
    // Both directions derive from the same completed header, with distinct
    // inputs and independent counter state.
    const reverse = obfuscationCipher(header, this.secret, true);
    void reverse.catch(() => {});
    const clientRead = await obfuscationCipher(header, this.secret);
    const info = readHead(await clientRead(header));
    this.assertLive();
    this.info = info;
    const head = makeHead(info);
    observeTiming(timings.dialStart, Date.now() - this.openedAt);
    const dialing = Promise.resolve(this.dial(info, this.controller.signal));
    let peer, prepared;
    const prepare = Promise.all([
      reverse,
      obfuscationCipher(head, EMPTY),
      obfuscationCipher(head, EMPTY, true),
    ]).then(async ([clientWrite, peerWrite, peerRead]) => {
      const wire = await peerWrite(head);
      wire.set(head.subarray(0, 56));
      return { clientWrite, peerWrite, peerRead, wire };
    });
    try {
      [prepared, peer] = await Promise.all([prepare, dialing]);
      this.assertLive();
    } catch (error) {
      this.controller.abort();
      void dialing.then(releaseSocket, () => {});
      throw error;
    }
    const { clientWrite, peerWrite, peerRead, wire } = prepared;
    this.peer = peer;
    this.directTCP ||= peer instanceof TCPPeer;
    // CTR ciphertext = plaintext XOR keystream. Set the unsent header's
    // signed DC bytes to encrypted zero for direct TCP. Only the selected
    // transport ever sees this buffer, and there is no second CTR use.
    if (this.directTCP) {
      wire[60] ^= head[60];
      wire[61] ^= head[61];
    }
    this.clientRead = clientRead;
    this.clientWrite = clientWrite;
    this.peerRead = peerRead;
    this.peerWrite = peerWrite;
    this.packets = new PacketAssembly(info.mode, this.budget);
    this.head = null;
    if (this.directTCP) {
      await this.writeTCP(peer, wire);
    } else {
      peer.binaryType = 'arraybuffer';
      peer.addEventListener('message', this.onDown);
      peer.addEventListener('close', this.onPeerClose);
      peer.addEventListener('error', this.onPeerError);
      peer.accept();
      this.assertSocket(peer);
      this.writeNative(peer, wire);
    }
    this.phase = 'streaming';
    clearTimeout(this.openTimer);
    this.openTimer = null;
    observeTiming(timings.upstreamHeader, Date.now() - this.openedAt);
    if (this.directTCP) void this.readTCP(peer);
  }

  async writeTCP(peer, bytes) {
    this.assertLive();
    try {
      await new Promise((resolve, reject) => {
        this.cancelWrite = () => reject(new LaneFault('normal'));
        const limit = this.firstSentAt === null ? Math.min(this.stallMs, FIRST_TCP_WRITE_MS) : this.stallMs;
        this.writeTimer = setTimeout(() => this.stop('tcp-write-timeout'), limit);
        Promise.resolve(peer.write(bytes)).then(resolve, reject);
      });
      this.assertLive();
    } catch {
      throw new LaneFault('tcp-write');
    } finally {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
      this.cancelWrite = null;
    }
  }

  async readTCP(peer) {
    let readSize = TCP_INITIAL_READ;
    try {
      while (!this.ended) {
        if (!this.sending) await this.waitForCredit();
        if (congested(this.socket, Math.min(DOWN_FRAME, this.sending) + 8)) {
          await this.drain(this.socket, Math.min(DOWN_FRAME, this.sending) + 8);
        }
        // A BYOB read can neither exceed credit nor allocate an unbounded chunk.
        const size = Math.min(this.sending, readSize);
        this.budget.hold(size);
        try {
          const { done, value } = await peer.read(size);
          this.assertLive();
          if (done) {
            this.stop('tcp-close');
            return;
          }
          // Increase capacity only when the reader uses the entire buffer.
          if (size === readSize) {
            if (value.byteLength === size) readSize = Math.min(CRYPT_CHUNK, Math.max(DOWN_FRAME, size * 2));
            else if (size > DOWN_FRAME) readSize = size / 2;
          }
          // The BYOB allocation stays charged until the downlink finishes
          // with the view. Charge only any extra backing bytes in the queue.
          await this.enqueueDown(value, size);
        } finally {
          this.budget.release(size);
        }
      }
    } catch (error) {
      this.fault(error instanceof LaneFault ? error : new LaneFault('tcp-read'));
    }
  }

  async feed(raw) {
    this.assertLive();
    if (this.head) {
      const size = Math.min(64 - this.headSize, raw.length);
      this.head.set(raw.subarray(0, size), this.headSize);
      this.headSize += size;
      if (this.headSize < 64) return;
      observeTiming(timings.clientHead, Date.now() - this.openedAt);
      await this.startStream();
      if (size === raw.length) return;
      raw = raw.subarray(size);
    }
    this.assertLive();
    // Account for input padding and the crypto result while parsing packet spans.
    const transient = 2 * (raw.length + 32);
    this.budget.hold(transient);
    try {
      const plain = await this.clientRead(raw);
      this.assertLive();
      await this.writePackets(plain);
    } finally {
      this.budget.release(transient);
    }
  }

  async writePackets(bytes) {
    const assembly = this.packets;
    const ends = [];
    for (let offset = 0; offset < bytes.length;) {
      const size = assembly.pending ? 0 : packetSize(bytes, offset, assembly.mode);
      if (!size || size > bytes.length - offset) {
        const limit = this.firstSentAt === null ? Math.min(this.stallMs, FIRST_PACKET_MS) : this.stallMs;
        this.packetTimer ??= setTimeout(() => this.stop('packet-timeout'), limit);
        const part = assembly.add(bytes, offset);
        offset = part.offset;
        if (part.packet) {
          clearTimeout(this.packetTimer);
          this.packetTimer = null;
          try { await this.sendPackets(part.packet, [part.packet.length]); }
          finally { this.budget.release(part.packet.length); }
        }
        continue;
      }
      const start = offset;
      offset += size;
      ends[0] = size;
      const limit = packLimit(size);
      while (offset < bytes.length && ends.length < 128 && offset - start < limit) {
        const next = packetSize(bytes, offset, assembly.mode);
        if (!next || next > bytes.length - offset || offset - start + next > limit) break;
        offset += next;
        ends.push(offset - start);
      }
      const whole = start === 0 && offset === bytes.length;
      await this.sendPackets(whole ? bytes : bytes.subarray(start, offset), ends, whole);
      ends.length = 0;
    }
  }

  async sendPackets(bytes, ends, ownsPadding = false) {
    this.assertLive();
    const peer = this.peer;
    let wire;
    // A single native call needs at most the previous output + chunk reserve
    // up to 512 KiB. Bigger packets keep bounded padding scratch space.
    const large = bytes.length > CRYPT_CHUNK;
    const reserve = large ? bytes.length + 512 * KiB + 64 : 2 * (bytes.length + 32);
    this.budget.hold(reserve);
    try {
      if (large) {
        wire = new Uint8Array(bytes.length);
        for (let offset = 0; offset < bytes.length; offset += BULK_PACK) {
          wire.set(await this.peerWrite(bytes.subarray(offset, offset + BULK_PACK)), offset);
          this.assertLive();
        }
      } else {
        wire = await this.peerWrite(bytes, ownsPadding);
      }
      if (this.directTCP) {
        this.firstDispatch = true;
        await this.writeTCP(peer, wire);
        this.businessSent(wire.length);
        return;
      }
      let start = 0;
      for (const end of ends) {
        this.assertSocket(peer);
        if (congested(peer, end - start)) await this.drain(peer, end - start);
        // Each KWS message is a complete MTProto transport packet.
        this.firstDispatch = true;
        this.writeNative(peer, start === 0 && end === wire.length ? wire : wire.subarray(start, end));
        this.businessSent(end - start);
        start = end;
      }
    } finally {
      this.budget.release(reserve);
    }
  }

  businessSent(size) {
    uploadedBytes += size;
    if (this.firstSentAt !== null || this.ended) return;
    this.firstSentAt = Date.now();
    this.responseMs ??= peerFeedback.get(this.peer)?.limit() ?? FIRST_RESPONSE_MS;
    observeTiming(timings.firstBusiness, this.firstSentAt - this.openedAt);
    if (this.responseAt !== null) this.finishResponse('success');
    else this.responseTimer = setTimeout(() => this.stop('first-response-timeout'), this.responseMs);
  }

  finishResponse(outcome) {
    clearTimeout(this.responseTimer);
    this.responseTimer = null;
    const stats = responseStats[dcIndex(this.info)][Number(!this.directTCP)];
    increment(stats, outcome);
    const elapsed = outcome === 'success' ? Math.max(0, this.responseAt - this.firstSentAt) : null;
    if (elapsed !== null) {
      observeTiming(stats.timing, elapsed);
      observeTiming(timings.businessResponse, elapsed);
    }
    peerFeedback.get(this.peer)?.report(outcome, elapsed);
  }

  async pumpUp() {
    this.upBusy = true;
    try {
      while (!this.ended && !this.peerEnded && this.up.length) {
        let item = this.up.take();
        let raw = item.data, copy = 0;
        // An incomplete large packet already has to await more bytes.
        // Combine ready medium fragments under the existing bulk cap.
        const fragment = raw.length >= PACK && raw.length < 64 * KiB && this.packets?.length >= BULK_PACK;
        const packing = fragment ? BULK_PACK : packLimit(raw.length);
        let length = raw.length + this.up.prefixBytes(packing - raw.length);
        if (fragment && length !== raw.length && !this.budget.canHold(3 * length + 64)) length = raw.length;
        try {
          if (length !== raw.length) {
            this.budget.hold(length);
            copy = length;
            const packed = new Uint8Array(length);
            packed.set(raw);
            let offset = raw.length;
            this.releaseUp(item);
            item = null;
            while (offset < length) {
              const next = this.up.take();
              packed.set(next.data, offset);
              offset += next.data.length;
              this.releaseUp(next);
            }
            raw = packed;
          }
          await this.feed(raw);
          // The CREDIT notification can block even after the upstream send.
          raw = null;
          if (item) {
            this.releaseUp(item);
            item = null;
          }
          if (copy) {
            this.budget.release(copy);
            copy = 0;
          }
          this.assertLive();
          if (congested(this.socket, 12)) await this.drain(this.socket, 12);
          this.sendCredit(length);
          this.receiving += length;
        } finally {
          if (item) this.releaseUp(item);
          if (copy) this.budget.release(copy);
        }
      }
    } catch (error) {
      this.fault(error);
    } finally {
      this.upBusy = false;
    }
  }

  enqueueDown(value, reserved = 0) {
    if (this.ended || this.peerEnded) return;
    try {
      this.assertLive();
      const data = binary(value);
      if (!(data instanceof Uint8Array) || !data.length || data.length > MAX_PACKET) throw new LaneFault('kws-frame');
      if (data.length + this.down.bytes > MAX_PACKET + WINDOW || this.down.length >= 512) throw new LaneFault('queue');
      const charge = 256 + (reserved ? Math.max(0, data.buffer.byteLength - reserved) : data.length);
      this.budget.hold(charge);
      if (this.firstDispatch && this.responseAt === null) {
        const arrived = Date.now();
        if (this.firstSentAt !== null && arrived - this.firstSentAt >= this.responseMs) {
          this.budget.release(charge);
          this.stop('first-response-timeout');
          return;
        }
        this.responseOffset = this.receivedUpstream;
        this.responseAt = arrived;
        if (this.firstSentAt !== null) this.finishResponse('success');
      }
      this.receivedUpstream += data.length;
      upstreamBytes += data.length;
      if (!this.firstUpstream) {
        observeTiming(timings.firstUpstream, Date.now() - this.openedAt);
        this.firstUpstream = true;
      }
      this.down.add({ data, charge });
      if (!this.downBusy) return this.pumpDown();
    } catch (error) {
      this.fault(error);
    }
  }

  async waitForCredit() {
    let timer;
    const started = Date.now();
    try {
      await new Promise((resolve, reject) => {
        this.creditWake = resolve;
        timer = setTimeout(() => reject(new LaneFault('window-timeout')), this.stallMs);
      });
    } finally {
      observeTiming(timings.downCredit, Date.now() - started);
      clearTimeout(timer);
      this.creditWake = null;
    }
    this.assertLive();
  }

  recordForwarded(size) {
    forwardedBytes += size;
    this.forwardedUpstream += size;
    if (this.responseAt !== null && this.forwardedUpstream > this.responseOffset && !this.businessForwarded) {
      this.businessForwarded = true;
      observeTiming(timings.businessForwarded, Date.now() - this.openedAt);
    }
    if (this.firstForwarded) return;
    this.firstForwarded = true;
    observeTiming(timings.firstForwarded, Date.now() - this.openedAt);
  }

  async pumpDown() {
    this.downBusy = true;
    try {
      while (!this.ended && this.down.length) {
        let item = this.down.take();
        let bytes = item.data, copy = 0;
        const length = bytes.length + this.down.prefixBytes(packLimit(bytes.length) - bytes.length);
        try {
          if (length !== bytes.length) {
            this.budget.hold(length);
            copy = length;
            const packed = new Uint8Array(length);
            packed.set(bytes);
            let offset = bytes.length;
            this.releaseDown(item);
            item = null;
            while (offset < length) {
              const next = this.down.take();
              packed.set(next.data, offset);
              offset += next.data.length;
              this.releaseDown(next);
            }
            bytes = packed;
          }
          for (let offset = 0; offset < length;) {
            if (!this.sending) await this.waitForCredit();
            const size = Math.min(this.sending, CRYPT_CHUNK, length - offset);
            const reserve = 4 * (size + 32);
            this.budget.hold(reserve);
            try {
              const plain = await this.peerRead(bytes.subarray(offset, offset + size));
              if (offset + size === length) {
                // Sending may wait on the client. The upstream ciphertext is
                // no longer referenced by WebCrypto or by the send queue.
                bytes = null;
                if (copy) {
                  this.budget.release(copy);
                  copy = 0;
                } else {
                  this.releaseDown(item);
                  item = null;
                }
              }
              this.assertLive();
              const wire = await this.clientWrite(plain, true);
              for (let pos = 0; pos < wire.length;) {
                this.assertSocket(this.socket);
                const remaining = wire.length - pos;
                const minimum = Math.min(remaining, DOWN_FRAME) + 8;
                const available = SOCKET_BUFFER - (nativeBufferedAmount(this.socket) ?? 0);
                if (available < minimum) {
                  const started = Date.now();
                  try { await this.drain(this.socket, minimum); }
                  finally { observeTiming(timings.downSocket, Date.now() - started); }
                  continue;
                }
                let payloadBytes = remaining;
                let framedBytes = remaining + Math.ceil(remaining / DOWN_FRAME) * 8;
                if (available < framedBytes) {
                  const frames = Math.floor(available / (DOWN_FRAME + 8));
                  payloadBytes = frames * DOWN_FRAME;
                  framedBytes = payloadBytes + frames * 8;
                }
                const payload = wire.subarray(pos, pos + payloadBytes);
                const message = payloadBytes <= DOWN_FRAME ? encodeFrame(DATA, this.sid, payload) :
                  encodeDataBatch(this.sid, payload, framedBytes);
                this.sending -= payloadBytes;
                this.writeNative(this.socket, message);
                this.recordForwarded(payloadBytes);
                pos += payloadBytes;
              }
            } finally {
              this.budget.release(reserve);
            }
            offset += size;
          }
        } finally {
          if (item) this.releaseDown(item);
          if (copy) this.budget.release(copy);
        }
      }
    } catch (error) {
      this.fault(error);
    } finally {
      this.downBusy = false;
      if (this.peerEnded) this.stop('kws-close');
    }
  }

  sendCredit(length) {
    this.assertSocket(this.socket);
    const bytes = new Uint8Array(12);
    const header = view(bytes);
    header.setUint32(0, CREDIT * 0x1000000 + this.sid);
    header.setUint32(4, 4);
    header.setUint32(8, length);
    this.writeNative(this.socket, bytes);
  }

  reconcileNative(socket, side, queued = nativeBufferedAmount(socket)) {
    const before = this.nativeBytes[side];
    if (!before) return;
    if (queued === undefined) {
      // This socket previously exposed a nonempty native queue. Its bytes
      // cannot safely be treated as drained when the reading disappears.
      this.stop('socket-buffer-unavailable');
    } else if (queued < before) {
      this.nativeBytes[side] = queued;
      if (queued) this.nativeProgressAt[side] = Date.now();
      this.budget.release(before - queued);
    }
  }

  scheduleNativeCheck(delay = 30) {
    if (this.nativeTimer !== null || !(this.nativeBytes[0] || this.nativeBytes[1])) return;
    const [clientBytes, peerBytes] = this.nativeBytes;
    const deadline = Math.min(
      clientBytes ? this.nativeProgressAt[0] + this.stallMs : Infinity,
      peerBytes ? this.nativeProgressAt[1] + this.stallMs : Infinity,
    );
    this.nativeTimer = setTimeout(() => {
      this.nativeTimer = null;
      if (this.ended) return;
      const before = this.nativeBytes[0] + this.nativeBytes[1];
      if (this.nativeBytes[0]) this.reconcileNative(this.socket, 0);
      if (this.nativeBytes[1]) this.reconcileNative(this.peer, 1);
      const time = Date.now();
      if (this.nativeBytes.some((bytes, side) => bytes && time - this.nativeProgressAt[side] >= this.stallMs)) {
        this.stop('socket-buffer-stall');
        return;
      }
      // Bound the polling cost while the native queue makes no progress.
      const drained = this.nativeBytes[0] + this.nativeBytes[1] < before;
      this.scheduleNativeCheck(drained ? 30 : Math.min(delay * 2, 250));
    }, Math.min(delay, Math.max(0, deadline - Date.now())));
  }

  writeNative(socket, payload) {
    const side = socket === this.socket ? 0 : 1;
    const queued = nativeBufferedAmount(socket);
    if (queued === undefined) {
      if (this.nativeBytes[side]) throw new LaneFault('socket-buffer-unavailable');
      socket.send(payload);
      return;
    }
    this.reconcileNative(socket, side, queued);
    this.budget.hold(payload.byteLength);
    const wasEmpty = this.nativeBytes[side] === 0;
    this.nativeBytes[side] += payload.byteLength;
    socket.send(payload);
    this.reconcileNative(socket, side);
    if (wasEmpty && this.nativeBytes[side]) this.nativeProgressAt[side] = Date.now();
    this.scheduleNativeCheck();
  }

  stop(kind, notify = true) {
    if (this.ended) return;
    this.phase = 'closed';
    count(kind);
    if (this.responseTimer !== null) {
      if (kind === 'first-response-timeout') this.finishResponse('timeout');
      else if (['tcp-close', 'tcp-read', 'tcp-write', 'tcp-write-timeout', 'kws-close', 'kws-socket', 'kws-frame'].includes(kind)) {
        this.finishResponse('failed');
      }
    } else if ((kind === 'tcp-write' || kind === 'tcp-write-timeout') && this.firstSentAt === null) {
      // Preserve pre-business TCP initialization failure feedback.
      peerFeedback.get(this.peer)?.report('init-failed', null);
    }
    clearTimeout(this.responseTimer);
    this.responseTimer = null;
    clearTimeout(this.openTimer);
    clearTimeout(this.expiryTimer);
    clearTimeout(this.packetTimer);
    clearTimeout(this.writeTimer);
    clearTimeout(this.nativeTimer);
    clearTimeout(this.peerDrainTimer);
    this.openTimer = this.expiryTimer = this.packetTimer = this.nativeTimer = this.writeTimer = null;
    this.peerDrainTimer = null;
    this.budget.release(this.nativeBytes[0] + this.nativeBytes[1]);
    this.nativeBytes.fill(0);
    this.controller.abort();
    this.cancelWrite?.();
    this.creditWake?.();
    this.up.clear(item => this.releaseUp(item));
    this.down.clear(item => this.releaseDown(item));
    this.packets?.clear();
    this.packets = this.head = null;
    this.clientRead = this.clientWrite = this.peerRead = this.peerWrite = null;
    const { socket, peer } = this;
    this.peer = null;
    if (peer) peerFeedback.delete(peer);
    socket.removeEventListener('message', this.onMessage);
    socket.removeEventListener('close', this.onClose);
    socket.removeEventListener('error', this.onError);
    if (peer && !this.directTCP) {
      peer.removeEventListener('message', this.onDown);
      peer.removeEventListener('close', this.onPeerClose);
      peer.removeEventListener('error', this.onPeerError);
    }
    this.release();
    releasedLanes = Math.min(releasedLanes + 1, 0x7fffffff);
    const parentInvalid = kind === 'session-expired' || kind === 'revoked';
    // These close codes carry parent or policy status. A preceding lane CLOSE
    // would make the Bridge detach before it receives the WebSocket close.
    if (notify && !parentInvalid && kind !== 'frame' && socket.readyState === 1 && !congested(socket, 8)) {
      try { socket.send(encodeFrame(CLOSE, this.sid)); } catch {}
    }
    safeClose(socket, parentInvalid ? SESSION_EXPIRED_CLOSE : kind === 'frame' ? 1008 : kind === 'queue' ? 1013 : 1000);
    safeClose(peer);
  }
}


/* @inline bridge.js */

/* @inline admin-ui.js */

function htmlResponse(body, csp, permissionsPolicy, { status = 200, form = false, noIndex = form } = {}) {
  return new Response(body, { status, headers: {
    ...noStore,
    // Navigation form POSTs can send Origin: null under no-referrer.
    'Referrer-Policy': form ? 'same-origin' : noStore['Referrer-Policy'],
    ...(noIndex && { 'X-Robots-Tag': 'noindex, nofollow' }),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    'Permissions-Policy': permissionsPolicy,
  } });
}

function bridgeResponse(host, boot, fast) {
  const nonce = b64(random(18));
  const body = '<!doctype html><meta charset="utf-8"><script nonce="' + nonce + '">' +
    '(' + runBridge.toString() + ')(' + JSON.stringify('https://' + host) + ',' +
    JSON.stringify(fast) + ',' + JSON.stringify(boot) + ');</script>';
  return htmlResponse(body, [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-src 'none'",
    "frame-ancestors http://127.0.0.1:*", "connect-src 'self' wss://" + host,
    "script-src 'nonce-" + nonce + "'", 'sandbox allow-same-origin allow-scripts',
  ].join('; '), permissions + ', clipboard-read=(), clipboard-write=()', { noIndex: true });
}

function portalDocument(method, title, content, { layout = '', script, connect = false, clipboard = false, status = 200 } = {}) {
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; " +
    (connect ? "connect-src 'self'; " : '') +
    (script ? "script-src 'nonce-" + nonce + "'; " : '') + "style-src 'nonce-" + nonce + "'";
  const body = method === 'HEAD' ? null : `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · 站点管理</title>
<style nonce="${nonce}">${portalStyles}</style>
</head>
<body>
<main class="${layout}">${content}</main>
${script ? '<script nonce="' + nonce + '">(' + script.toString() + ')();</script>' : ''}
</body>
</html>`;
  const clipboardPolicy = clipboard ? '(self)' : '()';
  return htmlResponse(body, csp, permissions + ', clipboard-read=(), clipboard-write=' + clipboardPolicy,
    { status, form: true });
}

function portalResponse(host, secret, request, diagnostics) {
  const toolbar = `<header class="toolbar">
  <nav aria-label="管理导航">
    <a href="${adminPath}"${diagnostics ? '' : ' aria-current="page"'}>代理设置</a>
    <a href="${adminPath}?diagnostics=1"${diagnostics ? ' aria-current="page"' : ''}>连接检查</a>
  </nav>
  <form action="${logoutPath}" method="post"><button type="submit">退出登录</button></form>
</header>`;
  if (diagnostics) {
    const panel = `${toolbar}
<h1>连接检查</h1>
<p class="muted">如果 Telegram 一直显示「连接中」，先检查这台设备能否访问代理站点。</p>
<section class="panel" aria-labelledby="device-check">
  <h2 id="device-check">这台设备</h2>
  <button type="button" id="probe">检查站点连接</button>
  <p class="feedback" id="probe-result" role="status"></p>
  <p class="connection-note">${portalConnectionNote()}</p>
</section>
${request.method === 'HEAD' ? '' : portalDiagnostics(request)}`;
    return portalDocument(request.method, '连接检查', panel, { script: portalCheckAccess, connect: true });
  }

  const link = 'tg://webproxy?server=' + encodeURIComponent(host) + '&amp;secret=' + encodeURIComponent(secret);
  const panel = `${toolbar}
<h1>代理设置</h1>
<p class="host">${host}</p>
<section class="panel" aria-labelledby="proxy-link">
  <h2 id="proxy-link">代理链接</h2>
  <p class="muted">打开 Telegram，按提示添加并启用代理。请妥善保管此链接。</p>
  <div class="actions">
    <button class="primary" type="button" id="launch">打开 Telegram</button>
    <button type="button" id="copy">复制链接</button>
  </div>
  <p class="feedback" id="feedback" role="status"></p>
  <details class="disclosure" id="link-disclosure">
    <summary>查看代理链接</summary>
    <textarea id="link" aria-label="代理链接" readonly spellcheck="false" autocomplete="off">${link}</textarea>
  </details>
</section>`;
  return portalDocument(request.method, '代理设置', panel, { script: portalLinkActions, clipboard: true });
}

function upstreamSummary() {
  let rows = '';
  for (const [index, stats] of upstreamStats.entries()) {
    const finished = stats.connected + stats.failed;
    if (!finished && !stats.cancelled && !stats.retries) continue;
    const rate = finished ? Math.round(stats.connected * 100 / finished) + '%' : '暂无';
    rows += '<dt>DC ' + (Math.floor(index / 2) + 1) + (index % 2 ? ' · 媒体' : ' · 通用') + '</dt><dd>' +
      '成功 ' + stats.connected + ' / ' + finished + '（' + rate + '），取消 ' + stats.cancelled +
      '，备用尝试 ' + stats.retries + '<br>' + timingSummary(stats.timing) +
      '<br>拨号错误：超时 ' + stats.timeout + '，网络 ' + stats.network +
      '，HTTP ' + stats.http + '，协议 ' + stats.protocol +
      routeHistorySummary('官方主端点', kwsRouter.paths[index][0]) +
      routeHistorySummary('官方备用端点', kwsRouter.paths[index][1]) + '</dd>';
  }
  return rows ? '<dl>' + rows + '</dl>' : '<p>暂无 KWS 拨号样本。</p>';
}

function tcpSummary() {
  let rows = '';
  for (const [index, stats] of tcpStats.entries()) {
    const finished = stats.connected + stats.failed;
    if (!finished && !stats.cooldown) continue;
    rows += '<dt>DC ' + (index + 1) + '</dt><dd>建连 ' + stats.connected + ' / ' + finished +
      '，超时 ' + stats.timeout + '，冷却回退 ' + stats.cooldown +
      '<br>' + timingSummary(stats.timing) + routeHistorySummary('TCP', tcpRoutes[index]) + '</dd>';
  }
  return rows ? '<dl>' + rows + '</dl>' : '<p>暂无 TCP 拨号样本。</p>';
}

function routeHistorySummary(label, route) {
  const time = Date.now();
  const line = (phase, history) => {
    const stats = history.summary(time);
    if (!stats) return '<br>' + label + ' ' + phase + ' · 暂无近期样本';
    const delay = stats.delay === null ? '暂无' : Math.round(stats.delay) + ' ms';
    const percentiles = stats.p50 === null ? '暂无' : stats.p50 + ' / ' + stats.p95 + ' ms';
    return '<br>' + label + ' ' + phase + ' · 成功 ' + stats.successful + ' / ' + stats.count +
      '，超时 ' + stats.timeouts + '，成功率 EWMA ' + Math.round(stats.success * 100) + '%' +
      '，耗时 EWMA ' + delay + '，P50 / P95 ' + percentiles;
  };
  return line('拨号', route.dial) + line('首响应', route.response);
}

function businessResponseSummary() {
  let rows = '';
  for (const [index, routes] of responseStats.entries()) {
    for (const [type, stats] of routes.entries()) {
      const total = stats.success + stats.failed + stats.timeout;
      if (!total) continue;
      rows += '<dt>DC ' + (Math.floor(index / 2) + 1) + (index % 2 ? ' · 媒体' : ' · 普通') +
        (type ? ' · KWS' : ' · TCP') + '</dt><dd>收到响应 ' + stats.success + ' / ' + total +
        '，超时 ' + stats.timeout + '，提前断开 ' + stats.failed +
        '<br>' + timingSummary(stats.timing) + '</dd>';
    }
  }
  return rows ? '<dl>' + rows + '</dl>' : '<p>暂无首响应样本。</p>';
}

function portalConnectionNote() {
  let attempted = false;
  for (const group of responseStats) {
    for (const route of group) {
      if (route.success) return '本站已有连接收到过 Telegram 的回应。';
      attempted ||= Boolean(route.failed || route.timeout);
    }
  }
  return attempted ? '本站有连接请求，暂未收到 Telegram 的回应。' : '本站暂未记录到 Telegram 回应。';
}

function portalDiagnostics(request) {
  const colo = request.cf?.colo ?? '';
  const incoming = /^[A-Z]{3}$/.test(colo) ? colo : '未提供';
  const rtt = clientRtt(request);
  const pageRtt = Number.isFinite(rtt) && rtt >= 0 ? rtt + ' ms' : '未提供';

  return '<details class="metrics"><summary>详细记录</summary><h2>当前实例诊断</h2>' +
    '<p>机房和 RTT 来自本次管理页请求的 Cloudflare 元数据，反映该请求的接入位置与往返耗时。</p><dl>' +
    '<dt>接入机房（colo）</dt><dd>' + incoming + '</dd>' +
    '<dt>客户端到 Cloudflare RTT</dt><dd>' + pageRtt + '</dd></dl>' +
    '<details class="timings"><summary>连接时序与流控</summary>' +
    '<p>百分位数按时间区间统计。业务响应从首包交给上游传输后计时。</p><dl>' +
    '<dt>Bridge 配置与密钥准备</dt><dd>' + timingSummary(timings.bridgeConfig) + '</dd>' +
    '<dt>成功签发 Bridge 页面</dt><dd>' + timingSummary(timings.bridgePage) + '</dd>' +
    '<dt>代理升级请求的入口 RTT</dt><dd>' + timingSummary(timings.client) + '</dd>' +
    '<dt>客户端 WebSocket 升级成功</dt><dd>' + timingSummary(timings.upgrade) + '</dd>' +
    '<dt>升级后收齐 64 字节头部</dt><dd>' + timingSummary(timings.clientHead) + '</dd>' +
    '<dt>升级后开始上游拨号</dt><dd>' + timingSummary(timings.dialStart) + '</dd>' +
    '<dt>Telegram TCP 建连成功</dt><dd>' + timingSummary(timings.tcp) + '</dd>' +
    '<dt>Telegram KWS 握手成功</dt><dd>' + timingSummary(timings.kws) + '</dd>' +
    '<dt>升级后送出上游初始化头部</dt><dd>' + timingSummary(timings.upstreamHeader) + '</dd>' +
    '<dt>升级后送出首份业务数据</dt><dd>' + timingSummary(timings.firstBusiness) + '</dd>' +
    '<dt>发送首包至收到业务响应</dt><dd>' + timingSummary(timings.businessResponse) + '</dd>' +
    '<dt>升级后首次业务响应转发</dt><dd>' + timingSummary(timings.businessForwarded) + '</dd>' +
    '<dt>升级后收到首批上游数据</dt><dd>' + timingSummary(timings.firstUpstream) + '</dd>' +
    '<dt>升级后转发首批数据</dt><dd>' + timingSummary(timings.firstForwarded) + '</dd>' +
    '<dt>等待客户端接收额度</dt><dd>' + timingSummary(timings.downCredit) + '</dd>' +
    '<dt>等待 WebSocket 发送缓冲</dt><dd>' + timingSummary(timings.downSocket) + '</dd>' +
    '<dt>上游接收 / 已转发</dt><dd>' + upstreamBytes + ' / ' + forwardedBytes + ' 字节</dd></dl></details>' +
    '<h2>业务首响应</h2>' + businessResponseSummary() +
    '<h2>普通 DC · TCP</h2>' + tcpSummary() +
    '<h2>Telegram KWS</h2><p>成功率按已完成的 KWS 拨号计算。取消单列，失败原因按实际尝试计数。</p>' + upstreamSummary() +
    '<h2>资源与故障</h2><dl>' +
    Object.entries(counters).sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, value]) => '<dt>' + kind + '</dt><dd>' + value + '</dd>').join('') +
    '<dt>活动 / 已释放连接</dt><dd>' + activeLanes + ' / ' + releasedLanes + '</dd>' +
    '<dt>已发送上行字节</dt><dd>' + uploadedBytes + '</dd>' +
    '<dt>进行中的拨号</dt><dd>' + pendingDials + ' / ' + MAX_PENDING_DIALS + '</dd>' +
    '<dt>应用缓冲当前 / 峰值</dt><dd>' + queuedBytes + ' / ' + peakQueuedBytes + ' 字节</dd></dl>' +
    '<p>应用缓冲基于代码记账，运行时原生缓冲仅在接口提供读数时可见。</p></details>';
}

function publicHomeResponse(method) {
  return publicPage(method, 'Welcome to nginx!', `<h1>Welcome to nginx!</h1>
<p>This is the default welcome page. Further site configuration may be required.</p>
<p>For documentation and community support, visit <a href="https://nginx.org/">nginx.org</a>.<br>
Commercial support is available at <a href="https://nginx.com/">nginx.com</a>.</p>
<p><em>Thank you for using nginx.</em></p>`);
}

function loginResponse(method, error = '', status = 200) {
  return portalDocument(method, '登录', `<section class="panel"><h1>站点管理</h1>
<form action="${adminPath}" method="post">
  <label for="password">访问密码</label>
  <input id="password" name="password" type="password" maxlength="256" required autocomplete="current-password">
  <button class="primary" type="submit">登录</button>
</form>
${error ? '<p role="alert">' + error + '</p>' : ''}
<p><a href="/">返回首页</a></p></section>`, { status, layout: 'sign-in' });
}

function publicPage(method, title, content, form = false, status = 200) {
  const nonce = b64(random(18));
  const csp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action " + (form ? "'self'; " : "'none'; ") +
    "style-src 'nonce-" + nonce + "'";
  const body = `<!doctype html>
<html lang="${form ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">
  ${form ? `:root { color-scheme: light dark; font: 16px/1.6 system-ui, sans-serif; }
  body { min-height: 100vh; margin: 0; display: grid; place-items: center; }
  main { margin: 24px; padding: 32px; border: 1px solid GrayText; border-radius: 16px; }
  h1 { margin: 0; font-size: 1.6rem; }
  form { margin-top: 16px; display: grid; gap: 8px; }
  input, button { font: inherit; padding: 6px 10px; }
  a { color: LinkText; }` :
    'body { max-width: 35rem; margin: 0 auto; padding: 0 1rem; font-family: Tahoma, Verdana, Arial, sans-serif; }'}
</style>
</head>
<body>
<main>${content}</main>
</body>
</html>`;
  return htmlResponse(method === 'HEAD' ? null : body, csp,
    permissions + ', clipboard-read=(), clipboard-write=()', { status, form });
}

export {
  advanceCounter, configuration, connectKWS, createCTR, createTCPEngine, createUpstreamDial, createWorker, encodeFrame, issueToken,
  Lane, makeHead, packetSize, readHead, UpstreamRouter, verifyBridge, verifyToken, visitFrames,
};
