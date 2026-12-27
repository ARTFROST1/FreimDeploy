/**
 * Browser side of the proof-of-work captcha.
 *
 * Must produce a digest identical to the server's, so the hash input format is
 * fixed: `sha256(challenge + solution)`, counting LEADING ZERO BITS. Keep this
 * in lockstep with `server/src/lib/pow-captcha.ts`.
 *
 * Why a hand-written SHA-256 rather than WebCrypto: `crypto.subtle.digest`
 * returns a Promise per hash. At ~260k attempts that is 260k microtask hops,
 * which is both far slower and — worse — never yields to the renderer, so the
 * progress indicator would freeze. A synchronous implementation lets us hash in
 * tight batches and hand control back to the browser between them.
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

const W = new Uint32Array(64);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** SHA-256 of a byte array, returning the 32-byte digest. */
export function sha256(bytes: Uint8Array): Uint8Array {
  const bitLen = bytes.length * 8;
  // Pad to a multiple of 64 bytes: 0x80, zeros, then the length as a 64-bit BE int.
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  // Length fits comfortably in 32 bits for our inputs; write the high word as 0.
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, bitLen >>> 0, false);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = W[i - 15]!;
      const w2 = W[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      W[i] = (W[i - 16]! + s0 + W[i - 7]! + s1) >>> 0;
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
      const t1 = (h + S1 + ch + K[i]! + W[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0, false);
  odv.setUint32(4, h1, false);
  odv.setUint32(8, h2, false);
  odv.setUint32(12, h3, false);
  odv.setUint32(16, h4, false);
  odv.setUint32(20, h5, false);
  odv.setUint32(24, h6, false);
  odv.setUint32(28, h7, false);
  return out;
}

/** Leading zero bits of a digest — must match the server's counting exactly. */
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

const encoder = new TextEncoder();

export function meetsDifficulty(challenge: string, solution: string, difficulty: number): boolean {
  return leadingZeroBits(sha256(encoder.encode(`${challenge}${solution}`))) >= difficulty;
}

export interface SolveOptions {
  /** Called with 0..1 progress so the UI can show something is happening. */
  onProgress?: (fraction: number) => void;
  /** Safety valve; the default is far above what difficulty 18 needs. */
  maxIterations?: number;
}

/**
 * Find a nonce satisfying the difficulty.
 *
 * Batched with a yield between batches: at difficulty 18 this takes a few
 * hundred milliseconds, and blocking the main thread for that long would drop
 * the spinner and make the page feel broken.
 */
export async function solveChallenge(
  challenge: string,
  difficulty: number,
  opts: SolveOptions = {},
): Promise<string> {
  const maxIterations = opts.maxIterations ?? 50_000_000;
  const batch = 4096;
  // Expected attempts for N leading zero bits is 2^N — used only to render a
  // plausible progress bar, never to bound the search.
  const expected = Math.pow(2, difficulty);

  for (let i = 0; i < maxIterations; i++) {
    const candidate = i.toString(36);
    if (meetsDifficulty(challenge, candidate, difficulty)) {
      opts.onProgress?.(1);
      return candidate;
    }
    if (i % batch === batch - 1) {
      opts.onProgress?.(Math.min(0.99, i / expected));
      // Yield to the renderer.
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  throw new Error('Не удалось пройти проверку браузера');
}
