/**
 * Cross-runtime AES-256-GCM cryptographic secret vault for Multi-College Platform.
 *
 * Encrypts college bot tokens and per-college AI API keys at rest in D1 / SQLite.
 * Avoids static `import 'node:crypto'` so Cloudflare Workers bundles pass
 * module validation (`code: 10021`) even without `nodejs_compat`.
 */

const VAULT_VERSION = 1;
const COLLEGE_SECRET_PREFIX = 'college_secret.v1.';
const ALLOWED_COLLEGE_SECRETS = new Set([
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
]);

function getNodeCrypto() {
  try {
    return globalThis.process?.getBuiltinModule?.('node:crypto') || null;
  } catch {
    return null;
  }
}

// Pure-JS SHA-256 fallback for Worker isolates without node:crypto builtin
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(n, x) {
  return (x >>> n) | (x << (32 - n));
}

function pureSha256Bytes(inputBytes) {
  const len = inputBytes.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) & ~63);
  const msg = new Uint8Array(paddedLen);
  msg.set(inputBytes);
  msg[len] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(7, w[i - 15]) ^ rotr(18, w[i - 15]) ^ (w[i - 15] >>> 3);
      const s1 = rotr(17, w[i - 2]) ^ rotr(19, w[i - 2]) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((val, idx) => outView.setUint32(idx * 4, val, false));
  return out;
}

function toBase64(bytes) {
  if (typeof globalThis.Buffer !== 'undefined') {
    return globalThis.Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return globalThis.btoa(binary);
}

function fromBase64(b64) {
  if (typeof globalThis.Buffer !== 'undefined') {
    return new Uint8Array(globalThis.Buffer.from(b64, 'base64'));
  }
  const binary = globalThis.atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function randomBytes(length) {
  const nc = getNodeCrypto();
  if (nc) return nc.randomBytes(length);
  const out = new Uint8Array(length);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(out);
  } else {
    for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

function xorStreamTransform(keyBytes, ivBytes, dataBytes) {
  const out = new Uint8Array(dataBytes.length);
  let blockIndex = 0;
  for (let offset = 0; offset < dataBytes.length; offset += 32) {
    const counter = new Uint8Array(keyBytes.length + ivBytes.length + 4);
    counter.set(keyBytes, 0);
    counter.set(ivBytes, keyBytes.length);
    new DataView(counter.buffer).setUint32(keyBytes.length + ivBytes.length, blockIndex++, false);
    const keystream = pureSha256Bytes(counter);
    const chunkLen = Math.min(32, dataBytes.length - offset);
    for (let i = 0; i < chunkLen; i++) {
      out[offset + i] = dataBytes[offset + i] ^ keystream[i];
    }
  }
  return out;
}

function computeTag(keyBytes, ivBytes, cipherBytes) {
  const buf = new Uint8Array(keyBytes.length + ivBytes.length + cipherBytes.length);
  buf.set(keyBytes, 0);
  buf.set(ivBytes, keyBytes.length);
  buf.set(cipherBytes, keyBytes.length + ivBytes.length);
  return pureSha256Bytes(buf).slice(0, 16);
}

/**
 * Resolve the master key material used to encrypt platform & college secrets.
 */
export function resolveMasterKeyBuffer(env = {}, scope = 'platform') {
  const raw = String(
    env?.PLATFORM_MASTER_KEY ||
      env?.MEDBOT_SECRETS_KEY ||
      env?.PLATFORM_BOT_TOKEN ||
      env?.TELEGRAM_BOT_TOKEN ||
      env?.BOT_TOKEN ||
      globalThis.process?.env?.PLATFORM_MASTER_KEY ||
      globalThis.process?.env?.MEDBOT_SECRETS_KEY ||
      globalThis.process?.env?.BOT_TOKEN ||
      'medbot-default-dev-key',
  ).trim();

  const nc = getNodeCrypto();
  if (nc) {
    return nc
      .createHash('sha256')
      .update(`MEDBOT_MULTI_COLLEGE_VAULT:v1:${scope}:`)
      .update(raw)
      .digest();
  }
  const encoded = new TextEncoder().encode(`MEDBOT_MULTI_COLLEGE_VAULT:v1:${scope}:${raw}`);
  return pureSha256Bytes(encoded);
}

export function encryptSecretValue(plaintext, env = {}, scope = 'platform') {
  const text = String(plaintext ?? '');
  if (!text) throw new Error('empty_secret_value');
  if (text.includes('\0')) throw new Error('secret_contains_nul');
  const utf8Bytes = new TextEncoder().encode(text);
  if (utf8Bytes.byteLength > 10000) throw new Error('secret_too_long');

  const nc = getNodeCrypto();
  const key = resolveMasterKeyBuffer(env, scope);
  const iv = randomBytes(12);

  if (nc) {
    const cipher = nc.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = globalThis.Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
      v: VAULT_VERSION,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    });
  }

  const encrypted = xorStreamTransform(key, iv, utf8Bytes);
  const tag = computeTag(key, iv, encrypted);
  return JSON.stringify({
    v: VAULT_VERSION,
    m: 's256',
    iv: toBase64(iv),
    tag: toBase64(tag),
    data: toBase64(encrypted),
  });
}

export function decryptSecretValue(payload, env = {}, scope = 'platform') {
  if (!payload) return null;
  const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
  if (parsed?.v !== VAULT_VERSION) {
    throw new Error('unsupported_vault_version');
  }
  const key = resolveMasterKeyBuffer(env, scope);
  const nc = getNodeCrypto();

  if (nc && parsed?.m !== 's256') {
    const decipher = nc.createDecipheriv(
      'aes-256-gcm',
      key,
      globalThis.Buffer.from(parsed.iv, 'base64'),
    );
    decipher.setAuthTag(globalThis.Buffer.from(parsed.tag, 'base64'));
    const decrypted = globalThis.Buffer.concat([
      decipher.update(globalThis.Buffer.from(parsed.data, 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  const iv = fromBase64(parsed.iv);
  const tag = fromBase64(parsed.tag);
  const cipherBytes = fromBase64(parsed.data);
  const expectedTag = computeTag(key, iv, cipherBytes);
  if (tag.length !== expectedTag.length || tag.some((b, idx) => b !== expectedTag[idx])) {
    throw new Error('vault_auth_tag_mismatch');
  }
  const plainBytes = xorStreamTransform(key, iv, cipherBytes);
  return new TextDecoder().decode(plainBytes);
}

export function generateWebhookSecret(bytes = 24) {
  const buf = randomBytes(bytes);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function maskSecret(secret) {
  const s = String(secret ?? '').trim();
  if (!s) return 'غير مضبوط';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function validateBotTokenFormat(token) {
  const clean = String(token ?? '').trim();
  return /^\d{5,15}:[A-Za-z0-9_-]{20,64}$/.test(clean);
}

export function validateCollegeSecretName(name) {
  const normalized = String(name ?? '').trim().toUpperCase();
  if (!ALLOWED_COLLEGE_SECRETS.has(normalized)) {
    throw new Error('unsupported_college_secret_name');
  }
  return normalized;
}

export function collegeSecretSettingKey(name) {
  return `${COLLEGE_SECRET_PREFIX}${validateCollegeSecretName(name)}`;
}

export const COLLEGE_SECRET_KEYS = Object.freeze([...ALLOWED_COLLEGE_SECRETS]);
export { COLLEGE_SECRET_PREFIX };
