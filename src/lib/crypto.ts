// Encryption for saved documents (used when App lock is on).
//
// How it works:
// - A random 256-bit "data key" encrypts every saved document with AES-GCM.
// - The data key itself is stored encrypted ("wrapped") with a key made from
//   your passcode (PBKDF2-SHA-256, many rounds, random salt).
// - Changing the passcode only re-wraps the data key, so it's instant.
// - The unwrapped data key only ever lives in memory, and is dropped on lock.
// Without the passcode the saved scans can't be read, by anyone.

export interface WrappedKey {
  salt: Uint8Array;
  iterations: number;
  iv: Uint8Array;
  data: ArrayBuffer;
}

export interface Sealed {
  iv: Uint8Array;
  data: ArrayBuffer;
}

const ITERATIONS = 600_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

function random(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(n));
  crypto.getRandomValues(b);
  return b;
}

export function cryptoAvailable(): boolean {
  return typeof crypto !== 'undefined' && !!crypto.subtle && window.isSecureContext;
}

async function passcodeKey(passcode: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(passcode), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function useKey(raw: ArrayBuffer): Promise<CryptoKey> {
  // Not extractable: page scripts can use it but can never read it back out.
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Makes a new data key and wraps it with the passcode. */
export async function createKey(passcode: string): Promise<{ key: CryptoKey; wrapped: WrappedKey }> {
  const raw = random(32);
  const wrapped = await wrapRaw(raw.buffer, passcode);
  const key = await useKey(raw.buffer);
  raw.fill(0);
  return { key, wrapped };
}

async function wrapRaw(raw: ArrayBuffer, passcode: string): Promise<WrappedKey> {
  const salt = random(16);
  const kek = await passcodeKey(passcode, salt, ITERATIONS);
  const iv = random(12);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, kek, raw);
  return { salt, iterations: ITERATIONS, iv, data };
}

async function unwrapRaw(w: WrappedKey, passcode: string): Promise<ArrayBuffer | null> {
  const kek = await passcodeKey(passcode, w.salt, w.iterations);
  try {
    return await crypto.subtle.decrypt({ name: 'AES-GCM', iv: w.iv as BufferSource }, kek, w.data);
  } catch {
    return null; // wrong passcode (AES-GCM refuses to decrypt)
  }
}

/** Returns the data key, or null if the passcode is wrong. */
export async function unlockKey(w: WrappedKey, passcode: string): Promise<CryptoKey | null> {
  const raw = await unwrapRaw(w, passcode);
  if (!raw) return null;
  const key = await useKey(raw);
  new Uint8Array(raw).fill(0);
  return key;
}

/** Re-wraps the same data key with a new passcode. Null if the old passcode is wrong. */
export async function rewrapKey(w: WrappedKey, oldPass: string, newPass: string): Promise<WrappedKey | null> {
  const raw = await unwrapRaw(w, oldPass);
  if (!raw) return null;
  const next = await wrapRaw(raw, newPass);
  new Uint8Array(raw).fill(0);
  return next;
}

export async function seal(key: CryptoKey, plain: ArrayBuffer): Promise<Sealed> {
  const iv = random(12);
  return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain) };
}

export async function open(key: CryptoKey, s: Sealed): Promise<ArrayBuffer> {
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: s.iv as BufferSource }, key, s.data);
}

// ---------- Packing objects that contain Blobs into one ArrayBuffer ----------

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Turns any object (with Blobs inside) into bytes, so it can be encrypted as one piece. */
export async function pack(value: unknown): Promise<ArrayBuffer> {
  const blobs: Blob[] = [];
  const walk = (v: unknown): Json => {
    if (v instanceof Blob) {
      blobs.push(v);
      return { __blob: blobs.length - 1, type: v.type };
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const o: Record<string, Json> = {};
      for (const [k, x] of Object.entries(v)) o[k] = walk(x);
      return o;
    }
    return v as Json;
  };
  const tree = walk(value);
  const buffers = await Promise.all(blobs.map((b) => b.arrayBuffer()));
  const header = enc.encode(JSON.stringify({ tree, sizes: buffers.map((b) => b.byteLength) }));
  const total = 4 + header.byteLength + buffers.reduce((s, b) => s + b.byteLength, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, header.byteLength);
  out.set(header, 4);
  let at = 4 + header.byteLength;
  for (const b of buffers) {
    out.set(new Uint8Array(b), at);
    at += b.byteLength;
  }
  return out.buffer;
}

export function unpack<T>(buf: ArrayBuffer): T {
  const view = new Uint8Array(buf);
  const len = new DataView(buf).getUint32(0);
  const { tree, sizes } = JSON.parse(dec.decode(view.subarray(4, 4 + len))) as { tree: Json; sizes: number[] };
  const blobs: ArrayBuffer[] = [];
  let at = 4 + len;
  for (const s of sizes) {
    blobs.push(buf.slice(at, at + s));
    at += s;
  }
  const walk = (v: Json): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      if (typeof v.__blob === 'number') return new Blob([blobs[v.__blob]], { type: String(v.type || '') });
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) o[k] = walk(x);
      return o;
    }
    return v;
  };
  return walk(tree) as T;
}
