/**
 * Browser side of the login proof-of-work captcha (server half:
 * src/lib/pow-captcha.ts).
 *
 * The server hands out `{ challenge, difficulty, expiresAt, sig }`; this file
 * finds a `nonce` such that `sha256(challenge + nonce)` starts with
 * `difficulty` zero BITS, and reports progress while it grinds.
 *
 * WHY A HAND-WRITTEN SHA-256 rather than `crypto.subtle.digest`. WebCrypto's
 * digest is Promise-based, so a ~2^18-iteration search means ~260 000 awaited
 * promises: an order of magnitude slower than the synchronous loop below, and
 * every one of those awaits is a MICROtask, which does not let the browser
 * paint — so the progress bar would freeze anyway and we would still need the
 * explicit yields. A synchronous hash plus a deliberate macrotask yield every
 * `CHUNK` attempts is both faster and the only shape that keeps the UI alive.
 * `sha256Hex` is pinned to Node's `crypto` output by a unit test, so this is not
 * "trust my bit twiddling".
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** SHA-256 of a byte array, as 32 bytes. */
export function sha256(bytes: Uint8Array): Uint8Array {
  const bitLen = bytes.length * 8;
  // message + 0x80 + zero padding + 8-byte big-endian bit length, rounded up to
  // a whole number of 64-byte blocks.
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  // Lengths here are far below 2^32 bits, so the high word is always zero.
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i]! + w[i]!) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((word, i) =>
    outView.setUint32(i * 4, word >>> 0, false),
  );
  return out;
}

const HEX = '0123456789abcdef';

export function sha256Hex(input: string): string {
  const digest = sha256(asciiBytes(input));
  let hex = '';
  for (const byte of digest) hex += HEX[byte >> 4]! + HEX[byte & 15]!;
  return hex;
}

/**
 * The challenge is hex and the nonce is base36, so every byte of the hashed
 * string is ASCII — `TextEncoder` would give the identical result, this just
 * avoids allocating one per attempt inside the hot loop.
 */
function asciiBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0x7f;
  return out;
}

/** Number of leading zero BITS in a digest — must match the server's count. */
export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}

/** Attempts between yields to the event loop, so the page can repaint. */
const CHUNK = 4096;

export interface PowSolvedNonce {
  nonce: string;
  attempts: number;
}

/**
 * Finds a nonce for `challenge` at `difficulty` bits.
 *
 * `onProgress` receives a 0..1 estimate: the expected number of attempts is
 * `2^difficulty`, so `attempts / 2^difficulty` is an honest "how far through a
 * typical solve are we" — it is a geometric distribution, not a countdown, so
 * the value is clamped at 0.99 rather than being allowed to imply completion.
 */
export async function solvePow(
  challenge: string,
  difficulty: number,
  onProgress?: (fraction: number) => void,
): Promise<PowSolvedNonce> {
  const expected = Math.pow(2, difficulty);
  let attempts = 0;

  for (;;) {
    for (let i = 0; i < CHUNK; i++) {
      const nonce = attempts.toString(36);
      attempts++;
      if (leadingZeroBits(sha256(asciiBytes(challenge + nonce))) >= difficulty) {
        onProgress?.(1);
        return { nonce, attempts };
      }
    }
    onProgress?.(Math.min(0.99, attempts / expected));
    // A real macrotask, not a microtask: only this lets the browser paint the
    // progress indicator between chunks.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}
