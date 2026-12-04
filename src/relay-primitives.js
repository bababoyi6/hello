export const KiB = 1024;

export const MiB = 1024 * KiB;

export const MAX_PACKET = 8 * MiB + 4;

export const EMPTY = new Uint8Array(0);

export const subtle = crypto.subtle;

export const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export const binary = value => value instanceof ArrayBuffer ? new Uint8Array(value) : value;

export function append(a, b) {
  const bytes = new Uint8Array(a.byteLength + b.byteLength);
  bytes.set(a);
  bytes.set(b, a.byteLength);
  return bytes;
}

export class LaneFault extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}
