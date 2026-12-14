import { append, binary, EMPTY, KiB, LaneFault, MAX_PACKET, subtle, view } from './relay-primitives.js';

// Counters are big-endian, including carries through the highest bytes.
export function advanceCounter(counter, blocks) {
  for (let i = counter.length - 1; i >= 0 && blocks; i--) {
    const sum = counter[i] + (blocks & 255);
    counter[i] = sum;
    blocks = Math.floor(blocks / 256) + (sum >>> 8);
  }
  return blocks !== 0;
}

export function createCTR(rawKey, counter) {
  const pendingKey = subtle.importKey('raw', rawKey, 'AES-CTR', false, ['encrypt']);
  let key;
  // A lane can close before using every key. The first use still sees a failed import.
  void pendingKey.catch(() => {});
  const iv = new Uint8Array(counter);
  const ivLow = view(iv);
  const start = new Uint8Array(16);
  const tail = new Uint8Array(16);
  let remaining = 0, busy = false, exhausted = false;

  return async function crypt(value, reusePadding = false) {
    if (busy) throw new Error('concurrent CTR use');
    const bytes = binary(value);
    if (!bytes.byteLength) return EMPTY;
    if (bytes.length <= remaining) {
      const out = new Uint8Array(bytes.length);
      for (let i = 0; i < out.length; i++) out[i] = bytes[i] ^ tail[16 - remaining + i];
      remaining -= out.length;
      return out;
    }
    if (exhausted) throw new Error('CTR exhausted');
    busy = true;
    try {
      const skip = remaining ? 16 - remaining : 0;
      const end = skip + bytes.length;
      const padded = Math.ceil(end / 16) * 16;
      const blocks = (padded >>> 4) - (skip ? 1 : 0);
      start.set(iv);
      // Check the full counter only when the low word would carry. The
      // common path keeps the original starting block without a second copy.
      if (ivLow.getUint32(12) + blocks - 1 > 0xffffffff) {
        if (advanceCounter(start, blocks - 1)) throw new Error('CTR exhausted');
        start.set(iv);
      }
      if (skip) {
        for (let i = 15; i >= 0; i--) if (start[i]--) break;
      }
      let input = bytes;
      if (padded !== bytes.length) {
        if (reusePadding && bytes.byteOffset === skip && bytes.buffer.byteLength === padded) {
          // Callers pass only a full, freshly decrypted view. Bytes beyond
          // that view are private scratch and the tail must start at zero.
          input = new Uint8Array(bytes.buffer);
          input.fill(0, 0, skip);
          input.fill(0, end);
        } else {
          input = new Uint8Array(padded);
          input.set(bytes, skip);
        }
      }
      key ??= await pendingKey;
      const result = new Uint8Array(await subtle.encrypt(
        { name: 'AES-CTR', counter: start, length: 128 }, key, input,
      ));
      exhausted = advanceCounter(iv, blocks);
      remaining = padded - end;
      if (remaining) tail.set(result.subarray(end), 16 - remaining);
      return skip || remaining ? result.subarray(skip, end) : result;
    } finally {
      busy = false;
    }
  };
}

export async function obfuscationCipher(head, secret, reverse = false) {
  const bytes = reverse ? head.slice(8, 56).reverse() : head.subarray(8, 56);
  const raw = bytes.subarray(0, 32);
  const key = secret.length ? await subtle.digest('SHA-256', append(raw, secret)) : raw;
  return createCTR(key, bytes.subarray(32));
}

export function readHead(head) {
  const header = view(head);
  const tag = header.getUint32(56, true);
  const mode = tag === 0xefefefef ? 0xef : tag === 0xeeeeeeee ? 0xee : tag === 0xdddddddd ? 0xdd : 0;
  const dc = header.getInt16(60, true);
  if (!mode || Math.abs(dc) < 1 || Math.abs(dc) > 5) throw new LaneFault('obfuscation');
  return { mode, dc: Math.abs(dc), media: dc < 0 };
}

const forbiddenHeadPrefixes = [0x48454144, 0x504f5354, 0x47455420, 0x4f505449, 0xeeeeeeee, 0xdddddddd, 0x16030102];

export function makeHead({ mode, dc, media }) {
  const head = new Uint8Array(64);
  const header = view(head);
  do {
    crypto.getRandomValues(head);
  } while (head[0] === 0xef || forbiddenHeadPrefixes.includes(header.getUint32(0)) || !header.getUint32(4));
  head.fill(mode, 56, 60);
  header.setInt16(60, media ? -dc : dc, true);
  return head;
}

export function packetSize(bytes, offset, mode) {
  const available = bytes.length - offset;
  let header, payload;
  if (mode === 0xef) {
    const words = bytes[offset] & 127;
    if (words === 127 && available < 4) return 0;
    header = words === 127 ? 4 : 1;
    payload = header === 1 ? words * 4 :
      (bytes[offset + 1] | (bytes[offset + 2] << 8) | (bytes[offset + 3] << 16)) * 4;
  } else {
    if (available < 4) return 0;
    header = 4;
    payload = (bytes[offset] | (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) & 0x7fffffff;
  }
  if (!payload || header + payload > MAX_PACKET) throw new LaneFault('packet');
  return header + payload;
}

export class PacketAssembly {
  prefix = new Uint8Array(4);
  size = 0;
  length = 0;
  packet = null;
  filled = 0;

  constructor(mode, budget) {
    this.mode = mode;
    this.budget = budget;
  }

  get pending() { return this.length > 0 || this.size > 0; }

  add(bytes, offset) {
    if (!this.length) {
      const width = this.mode === 0xef && ((this.size ? this.prefix[0] : bytes[offset]) & 127) !== 127 ? 1 : 4;
      const take = Math.min(width - this.size, bytes.length - offset);
      this.prefix.set(bytes.subarray(offset, offset + take), this.size);
      this.size += take;
      offset += take;
      if (this.size < width) return { offset, packet: null };
      this.length = packetSize(this.prefix, 0, this.mode);
      this.filled = width;
      this.size = 0;
    }
    const take = Math.min(this.length - this.filled, bytes.length - offset);
    const required = this.filled + take;
    const previous = this.packet?.length ?? 0;
    if (required > previous) {
      // Grow with received bytes, so a four-byte length cannot reserve an
      // entire maximum-size packet. Charge both buffers during a resize.
      const capacity = Math.min(this.length, Math.max(required, 64 * KiB, 2 * previous));
      this.budget.hold(capacity);
      try {
        const next = new Uint8Array(capacity);
        next.set(this.packet ? this.packet.subarray(0, this.filled) : this.prefix.subarray(0, this.filled));
        this.packet = next;
      } catch (error) {
        this.budget.release(capacity);
        throw error;
      }
      if (previous) this.budget.release(previous);
    }
    this.packet.set(bytes.subarray(offset, offset + take), this.filled);
    this.filled += take;
    offset += take;
    if (this.filled < this.length) return { offset, packet: null };
    const packet = this.packet;
    this.packet = null;
    this.length = 0;
    return { offset, packet };
  }

  clear() {
    if (this.packet) this.budget.release(this.packet.length);
    this.packet = null;
    this.size = this.length = 0;
  }
}
