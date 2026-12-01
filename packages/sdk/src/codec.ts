/**
 * Minimal Borsh writer and little-endian reader matching the program's
 * encodings (`borsh` for instruction parameters, `#[repr(C)]` Pod structs for
 * accounts and events).
 */

import { getAddressDecoder, getAddressEncoder, type Address } from "@solana/kit";

const addressEncoder = getAddressEncoder();
const addressDecoder = getAddressDecoder();

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

export function addressBytes(value: Address): Uint8Array {
  return new Uint8Array(addressEncoder.encode(value));
}

export function bytesToAddress(bytes: Uint8Array): Address {
  return addressDecoder.decode(bytes);
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error("odd-length hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function checkUnsigned(value: bigint, bits: number): bigint {
  if (value < 0n || value >= 1n << BigInt(bits)) throw new RangeError(`u${bits} out of range`);
  return value;
}

export class BorshWriter {
  private readonly bytes: number[] = [];

  u8(value: number): this {
    checkUnsigned(BigInt(value), 8);
    this.bytes.push(value);
    return this;
  }

  bool(value: boolean): this {
    return this.u8(value ? 1 : 0);
  }

  u16(value: number): this {
    checkUnsigned(BigInt(value), 16);
    this.bytes.push(value & 0xff, (value >> 8) & 0xff);
    return this;
  }

  u32(value: number): this {
    checkUnsigned(BigInt(value), 32);
    for (let i = 0; i < 4; i++) this.bytes.push(Math.floor(value / 2 ** (8 * i)) & 0xff);
    return this;
  }

  u64(value: bigint | number): this {
    let v = checkUnsigned(BigInt(value), 64);
    for (let i = 0; i < 8; i++) {
      this.bytes.push(Number(v & 0xffn));
      v >>= 8n;
    }
    return this;
  }

  i64(value: bigint | number): this {
    const v = BigInt(value);
    if (v < I64_MIN || v > I64_MAX) throw new RangeError("i64 out of range");
    return this.u64(v < 0n ? v + (1n << 64n) : v);
  }

  fixed(bytes: Uint8Array): this {
    for (const b of bytes) this.bytes.push(b);
    return this;
  }

  address(value: Address): this {
    return this.fixed(addressBytes(value));
  }

  option<T>(value: T | null | undefined, write: (writer: this, value: T) => void): this {
    if (value === null || value === undefined) return this.u8(0);
    this.u8(1);
    write(this, value);
    return this;
  }

  vec<T>(items: readonly T[], write: (writer: this, item: T) => void): this {
    this.u32(items.length);
    for (const item of items) write(this, item);
    return this;
  }

  toBytes(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** Little-endian reads at absolute offsets with bounds checks. */
export class ByteReader {
  private readonly view: DataView;

  constructor(readonly data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  private check(offset: number, size: number): void {
    if (offset < 0 || offset + size > this.data.length) {
      throw new RangeError(`read of ${size} bytes at ${offset} exceeds ${this.data.length}`);
    }
  }

  u8(offset: number): number {
    this.check(offset, 1);
    return this.view.getUint8(offset);
  }

  i8(offset: number): number {
    this.check(offset, 1);
    return this.view.getInt8(offset);
  }

  u16(offset: number): number {
    this.check(offset, 2);
    return this.view.getUint16(offset, true);
  }

  u32(offset: number): number {
    this.check(offset, 4);
    return this.view.getUint32(offset, true);
  }

  u64(offset: number): bigint {
    this.check(offset, 8);
    return this.view.getBigUint64(offset, true);
  }

  i64(offset: number): bigint {
    this.check(offset, 8);
    return this.view.getBigInt64(offset, true);
  }

  bytes(offset: number, length: number): Uint8Array {
    this.check(offset, length);
    return this.data.slice(offset, offset + length);
  }

  address(offset: number): Address {
    return bytesToAddress(this.bytes(offset, 32));
  }
}

export { U64_MAX };
