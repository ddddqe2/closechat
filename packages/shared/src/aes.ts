/*
 * Portable AES-256 block cipher used where the platform exposes no ECB primitive.
 * The browser has no raw-block API, so IGE needs this core; Node verifies it against
 * the native implementation in the test suite, keeping one wire format everywhere.
 */
const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);

function buildSbox(): void {
  let p = 1;
  let q = 1;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0)) & 0xff;
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    const value = q ^ ((q << 1) | (q >>> 7)) ^ ((q << 2) | (q >>> 6)) ^ ((q << 3) | (q >>> 5)) ^ ((q << 4) | (q >>> 4));
    SBOX[p] = (value ^ 0x63) & 0xff;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let index = 0; index < 256; index++) INV_SBOX[SBOX[index]!] = index;
}
buildSbox();

const xtime = (value: number): number => ((value << 1) ^ (value & 0x80 ? 0x1b : 0)) & 0xff;
const mul = (a: number, b: number): number => {
  let result = 0;
  let left = a;
  let right = b;
  while (right > 0) {
    if (right & 1) result ^= left;
    left = xtime(left);
    right >>= 1;
  }
  return result & 0xff;
};

function expandKey(key: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error('AES-256 requires a 32-byte key');
  const rounds = 14;
  const schedule = new Uint8Array(16 * (rounds + 1));
  schedule.set(key);
  let rcon = 1;
  for (let word = 8; word < 4 * (rounds + 1); word++) {
    let temp = schedule.subarray((word - 1) * 4, word * 4).slice();
    if (word % 8 === 0) {
      temp = new Uint8Array([SBOX[temp[1]!]! ^ rcon, SBOX[temp[2]!]!, SBOX[temp[3]!]!, SBOX[temp[0]!]!]);
      rcon = xtime(rcon) || 1;
    } else if (word % 8 === 4) {
      temp = new Uint8Array([SBOX[temp[0]!]!, SBOX[temp[1]!]!, SBOX[temp[2]!]!, SBOX[temp[3]!]!]);
    }
    for (let byte = 0; byte < 4; byte++) {
      schedule[word * 4 + byte] = schedule[(word - 8) * 4 + byte]! ^ temp[byte]!;
    }
  }
  return schedule;
}

function addRoundKey(state: Uint8Array, schedule: Uint8Array, round: number): void {
  for (let index = 0; index < 16; index++) state[index] = state[index]! ^ schedule[round * 16 + index]!;
}

function shiftRows(state: Uint8Array): void {
  const copy = state.slice();
  for (let row = 1; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      state[row + 4 * column] = copy[row + 4 * ((column + row) % 4)]!;
    }
  }
}

function invShiftRows(state: Uint8Array): void {
  const copy = state.slice();
  for (let row = 1; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      state[row + 4 * ((column + row) % 4)] = copy[row + 4 * column]!;
    }
  }
}

function mixColumns(state: Uint8Array): void {
  for (let column = 0; column < 4; column++) {
    const index = column * 4;
    const a0 = state[index]!; const a1 = state[index + 1]!; const a2 = state[index + 2]!; const a3 = state[index + 3]!;
    state[index] = mul(a0, 2) ^ mul(a1, 3) ^ a2 ^ a3;
    state[index + 1] = a0 ^ mul(a1, 2) ^ mul(a2, 3) ^ a3;
    state[index + 2] = a0 ^ a1 ^ mul(a2, 2) ^ mul(a3, 3);
    state[index + 3] = mul(a0, 3) ^ a1 ^ a2 ^ mul(a3, 2);
  }
}

function invMixColumns(state: Uint8Array): void {
  for (let column = 0; column < 4; column++) {
    const index = column * 4;
    const a0 = state[index]!; const a1 = state[index + 1]!; const a2 = state[index + 2]!; const a3 = state[index + 3]!;
    state[index] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
    state[index + 1] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
    state[index + 2] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
    state[index + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
  }
}

/** Encrypts one 16-byte block in place on a copy. */
export function aesEncryptBlock(key: Uint8Array, block: Uint8Array): Uint8Array {
  const schedule = expandKey(key);
  const state = block.slice();
  addRoundKey(state, schedule, 0);
  for (let round = 1; round <= 14; round++) {
    for (let index = 0; index < 16; index++) state[index] = SBOX[state[index]!]!;
    shiftRows(state);
    if (round !== 14) mixColumns(state);
    addRoundKey(state, schedule, round);
  }
  return state;
}

export function aesDecryptBlock(key: Uint8Array, block: Uint8Array): Uint8Array {
  const schedule = expandKey(key);
  const state = block.slice();
  addRoundKey(state, schedule, 14);
  for (let round = 13; round >= 0; round--) {
    invShiftRows(state);
    for (let index = 0; index < 16; index++) state[index] = INV_SBOX[state[index]!]!;
    addRoundKey(state, schedule, round);
    if (round !== 0) invMixColumns(state);
  }
  return state;
}

/** IGE chaining over the block cipher: c_i = E(p_i xor c_{i-1}) xor p_{i-1}. */
export function igeEncryptPortable(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Uint8Array {
  if (iv.length !== 32 || plaintext.length === 0 || plaintext.length % 16 !== 0) throw new Error('bad ige input');
  let previousCipher = iv.slice(0, 16);
  let previousPlain = iv.slice(16, 32);
  const out = new Uint8Array(plaintext.length);
  for (let offset = 0; offset < plaintext.length; offset += 16) {
    const plain = plaintext.slice(offset, offset + 16);
    const mixed = new Uint8Array(16);
    for (let index = 0; index < 16; index++) mixed[index] = plain[index]! ^ previousCipher[index]!;
    const encrypted = aesEncryptBlock(key, mixed);
    const cipherBlock = new Uint8Array(16);
    for (let index = 0; index < 16; index++) cipherBlock[index] = encrypted[index]! ^ previousPlain[index]!;
    out.set(cipherBlock, offset);
    previousCipher = cipherBlock;
    previousPlain = plain;
  }
  return out;
}

export function igeDecryptPortable(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  if (iv.length !== 32 || ciphertext.length === 0 || ciphertext.length % 16 !== 0) throw new Error('bad ige input');
  let previousCipher = iv.slice(0, 16);
  let previousPlain = iv.slice(16, 32);
  const out = new Uint8Array(ciphertext.length);
  for (let offset = 0; offset < ciphertext.length; offset += 16) {
    const cipherBlock = ciphertext.slice(offset, offset + 16);
    const mixed = new Uint8Array(16);
    for (let index = 0; index < 16; index++) mixed[index] = cipherBlock[index]! ^ previousPlain[index]!;
    const decrypted = aesDecryptBlock(key, mixed);
    const plain = new Uint8Array(16);
    for (let index = 0; index < 16; index++) plain[index] = decrypted[index]! ^ previousCipher[index]!;
    out.set(plain, offset);
    previousCipher = cipherBlock;
    previousPlain = plain;
  }
  return out;
}
