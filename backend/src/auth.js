// Oruva Intents authentication helpers: password hashing, TOTP
// authenticator codes, wallet signature verification and WebAuthn
// passkey verification. Sandbox only; secrets live in server memory.

import { createHash, createHmac, createPublicKey, randomBytes, scryptSync, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';

// ---------- Passwords ----------
export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const candidate = scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

// ---------- TOTP (RFC 6238) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer) {
  let bits = 0; let value = 0; let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { output += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) output += B32[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/=+$/, '');
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error('invalid base32');
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret() {
  return base32Encode(randomBytes(20));
}

function totpAt(secret, counter) {
  const key = base32Decode(secret);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(code % 1000000).padStart(6, '0');
}

export function verifyTotp(secret, code, nowMs = Date.now()) {
  const clean = String(code ?? '').trim();
  if (!/^\d{6}$/.test(clean)) return false;
  const counter = Math.floor(nowMs / 30000);
  return [-1, 0, 1].some((delta) => totpAt(secret, counter + delta) === clean);
}

export function totpUri(secret, accountName) {
  return `otpauth://totp/Oruva%20Intents:${encodeURIComponent(accountName)}?secret=${secret}&issuer=Oruva%20Intents&digits=6&period=30`;
}

// ---------- Ed25519 (Stellar and Solana wallets) ----------
function ed25519PublicKey(raw32) {
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw32]);
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

function crc16Xmodem(buffer) {
  let crc = 0x0000;
  for (const byte of buffer) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export function stellarPublicKeyBytes(address) {
  const decoded = base32Decode(String(address).trim());
  if (decoded.length !== 35 || decoded[0] !== 48) throw new Error('invalid Stellar address');
  const payload = decoded.subarray(0, 33);
  const checksum = decoded.readUInt16LE(33);
  if (crc16Xmodem(payload) !== checksum) throw new Error('invalid Stellar address checksum');
  return decoded.subarray(1, 33);
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Decode(text) {
  let num = 0n;
  for (const ch of String(text).trim()) {
    const idx = B58.indexOf(ch);
    if (idx === -1) throw new Error('invalid base58');
    num = num * 58n + BigInt(idx);
  }
  const bytes = [];
  while (num > 0n) { bytes.unshift(Number(num & 255n)); num >>= 8n; }
  let leading = 0;
  while (leading < text.length && text[leading] === '1') leading++;
  return Buffer.from([...Array(leading).fill(0), ...bytes]);
}

export function verifyEd25519(raw32, message, signature) {
  try {
    return cryptoVerify(null, Buffer.from(message), ed25519PublicKey(raw32), signature);
  } catch {
    return false;
  }
}

// ---------- Keccak-256 and secp256k1 recovery (EVM wallets) ----------
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_RHO = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const MASK64 = (1n << 64n) - 1n;

function rotl64(x, n) {
  if (n === 0) return x;
  const b = BigInt(n);
  return ((x << b) | (x >> (64n - b))) & MASK64;
}

export function keccak256(input) {
  const rate = 136;
  const state = new Array(25).fill(0n);
  const data = Buffer.from(input);
  const padded = Buffer.concat([data, Buffer.from([0x01])]);
  const blocks = [];
  for (let i = 0; i < padded.length; i += rate) blocks.push(padded.subarray(i, i + rate));
  const last = Buffer.from(blocks[blocks.length - 1]);
  const fullLast = Buffer.alloc(rate);
  last.copy(fullLast);
  fullLast[rate - 1] |= 0x80;
  blocks[blocks.length - 1] = fullLast;
  for (const block of blocks) {
    for (let i = 0; i < rate / 8; i++) {
      state[i] ^= block.readBigUInt64LE(i * 8);
    }
    for (let round = 0; round < 24; round++) {
      const c = [];
      for (let x = 0; x < 5; x++) c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
      const d = [];
      for (let x = 0; x < 5; x++) d[x] = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1);
      for (let i = 0; i < 25; i++) state[i] ^= d[i % 5];
      const b = new Array(25).fill(0n);
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(state[x + 5 * y], KECCAK_RHO[x + 5 * y]);
        }
      }
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          state[x + 5 * y] = b[x + 5 * y] ^ ((~b[((x + 1) % 5) + 5 * y] & MASK64) & b[((x + 2) % 5) + 5 * y]);
        }
      }
      state[0] ^= KECCAK_RC[round];
    }
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(state[i], i * 8);
  return out;
}

const SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP_G = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
];

function modPow(base, exp, mod) {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function modInv(a, mod) {
  return modPow(((a % mod) + mod) % mod, mod - 2n, mod);
}

function pointAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  const [x1, y1] = p1;
  const [x2, y2] = p2;
  let slope;
  if (x1 === x2) {
    if ((y1 + y2) % SECP_P === 0n) return null;
    slope = (3n * x1 * x1 * modInv(2n * y1, SECP_P)) % SECP_P;
  } else {
    slope = ((y2 - y1) * modInv(x2 - x1, SECP_P)) % SECP_P;
  }
  const x3 = (((slope * slope - x1 - x2) % SECP_P) + SECP_P) % SECP_P;
  const y3 = (((slope * (x1 - x3) - y1) % SECP_P) + SECP_P) % SECP_P;
  return [x3, y3];
}

function pointMul(k, point) {
  let result = null;
  let addend = point;
  let scalar = k;
  while (scalar > 0n) {
    if (scalar & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  return result;
}

export function recoverEvmAddress(message, signatureHex) {
  const sig = Buffer.from(String(signatureHex).replace(/^0x/, ''), 'hex');
  if (sig.length !== 65) throw new Error('invalid EVM signature');
  const r = BigInt(`0x${sig.subarray(0, 32).toString('hex')}`);
  const s = BigInt(`0x${sig.subarray(32, 64).toString('hex')}`);
  let v = sig[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) throw new Error('invalid signature recovery id');
  const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${Buffer.byteLength(message)}`);
  const hash = keccak256(Buffer.concat([prefix, Buffer.from(message)]));
  const z = BigInt(`0x${hash.toString('hex')}`);
  const x = r;
  const alpha = (modPow(x, 3n, SECP_P) + 7n) % SECP_P;
  let y = modPow(alpha, (SECP_P + 1n) / 4n, SECP_P);
  if ((y & 1n) !== BigInt(v)) y = SECP_P - y;
  const rPoint = [x, y];
  const rInv = modInv(r, SECP_N);
  const q = pointMul(rInv, pointAdd(pointMul(s, rPoint), pointMul((SECP_N - (z % SECP_N)) % SECP_N, SECP_G)));
  if (!q) throw new Error('signature recovery failed');
  const pub = Buffer.concat([
    Buffer.from(q[0].toString(16).padStart(64, '0'), 'hex'),
    Buffer.from(q[1].toString(16).padStart(64, '0'), 'hex'),
  ]);
  return `0x${keccak256(pub).subarray(12).toString('hex')}`;
}

// ---------- WebAuthn (passkeys, attestation "none", ES256) ----------
function cborDecode(buffer, offset = 0) {
  const first = buffer[offset];
  const major = first >> 5;
  let info = first & 31;
  let pos = offset + 1;
  let length;
  if (info < 24) length = info;
  else if (info === 24) { length = buffer[pos]; pos += 1; }
  else if (info === 25) { length = buffer.readUInt16BE(pos); pos += 2; }
  else if (info === 26) { length = buffer.readUInt32BE(pos); pos += 4; }
  else if (info === 27) { length = Number(buffer.readBigUInt64BE(pos)); pos += 8; }
  else throw new Error('unsupported CBOR');
  if (major === 0) return [length, pos];
  if (major === 1) return [-1 - length, pos];
  if (major === 2) return [buffer.subarray(pos, pos + length), pos + length];
  if (major === 3) return [buffer.subarray(pos, pos + length).toString('utf8'), pos + length];
  if (major === 4) {
    const arr = [];
    for (let i = 0; i < length; i++) { const [v, next] = cborDecode(buffer, pos); arr.push(v); pos = next; }
    return [arr, pos];
  }
  if (major === 5) {
    const map = new Map();
    for (let i = 0; i < length; i++) {
      const [k, afterK] = cborDecode(buffer, pos);
      const [v, afterV] = cborDecode(buffer, afterK);
      map.set(k, v); pos = afterV;
    }
    return [map, pos];
  }
  if (major === 7) {
    if (info === 20) return [false, pos];
    if (info === 21) return [true, pos];
    if (info === 22) return [null, pos];
  }
  throw new Error('unsupported CBOR value');
}

function base64UrlDecode(text) {
  return Buffer.from(String(text).replaceAll('-', '+').replaceAll('_', '/'), 'base64');
}

export function base64UrlEncode(buffer) {
  return Buffer.from(buffer).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function verifyClientData(clientDataJSON, expectedType, expectedChallenge) {
  const parsed = JSON.parse(Buffer.from(clientDataJSON).toString('utf8'));
  if (parsed.type !== expectedType) throw new Error('passkey response type mismatch');
  if (parsed.challenge !== expectedChallenge) throw new Error('passkey challenge mismatch');
  return parsed;
}

function checkRpIdHash(authData, rpId) {
  const expected = createHash('sha256').update(rpId).digest();
  if (!timingSafeEqual(authData.subarray(0, 32), expected)) throw new Error('passkey origin mismatch');
}

export function verifyPasskeyRegistration({ attestationObject, clientDataJSON, challenge, rpId }) {
  verifyClientData(clientDataJSON, 'webauthn.create', challenge);
  const [attestation] = cborDecode(Buffer.from(attestationObject));
  const authData = attestation.get('authData');
  if (!authData) throw new Error('passkey attestation missing');
  checkRpIdHash(authData, rpId);
  const flags = authData[32];
  if (!(flags & 0x01)) throw new Error('passkey user presence missing');
  if (!(flags & 0x40)) throw new Error('passkey attested credential data missing');
  const credIdLen = authData.readUInt16BE(53);
  const credId = authData.subarray(55, 55 + credIdLen);
  const [coseKey] = cborDecode(authData, 55 + credIdLen);
  const x = coseKey.get(-2);
  const y = coseKey.get(-3);
  if (!x || !y) throw new Error('passkey public key missing');
  return { credentialId: base64UrlEncode(credId), publicKeyX: Buffer.from(x).toString('hex'), publicKeyY: Buffer.from(y).toString('hex') };
}

function derEncodeInt(buffer) {
  let bytes = Buffer.from(buffer);
  while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1] & 0x80)) bytes = bytes.subarray(1);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes]);
}

export function verifyPasskeyAssertion({ credential, authenticatorData, clientDataJSON, signature, challenge, rpId }) {
  verifyClientData(clientDataJSON, 'webauthn.get', challenge);
  const authData = Buffer.from(authenticatorData);
  checkRpIdHash(authData, rpId);
  if (!(authData[32] & 0x01)) throw new Error('passkey user presence missing');
  const clientHash = createHash('sha256').update(Buffer.from(clientDataJSON)).digest();
  const signed = Buffer.concat([authData, clientHash]);
  const jwk = {
    kty: 'EC', crv: 'P-256',
    x: base64UrlEncode(Buffer.from(credential.publicKeyX, 'hex')),
    y: base64UrlEncode(Buffer.from(credential.publicKeyY, 'hex')),
  };
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const rawSig = Buffer.from(signature);
  let derSig = rawSig;
  if (rawSig.length === 64) {
    const r = derEncodeInt(rawSig.subarray(0, 32));
    const s = derEncodeInt(rawSig.subarray(32, 64));
    derSig = Buffer.concat([Buffer.from([0x30, r.length + s.length]), r, s]);
  }
  return cryptoVerify('sha256', signed, key, derSig);
}

export function decodeBase64Url(text) {
  return base64UrlDecode(text);
}
