import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Base64URL helpers (RFC 4648 §5, no padding)
 */
export function toBase64Url(buffer) {
  return Buffer.from(buffer)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function fromBase64Url(str) {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

/**
 * Generate a P-256 (prime256v1) VAPID key pair.
 * Returns raw base64url public/private keys plus PEM private key for signing.
 */
export function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });

  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });

  // Uncompressed EC point: 0x04 || X (32B) || Y (32B)
  const rawPublicKey = Buffer.concat([
    Buffer.from([0x04]),
    fromBase64Url(pubJwk.x),
    fromBase64Url(pubJwk.y),
  ]);

  return {
    publicKey: toBase64Url(rawPublicKey),
    privateKey: privJwk.d,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
}

/**
 * Load persisted VAPID keys from disk, or generate and save new ones.
 */
export function loadOrCreateVapidKeys(filePath) {
  if (fs.existsSync(filePath)) {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw.publicKey && raw.privateKeyPem) {
      return raw;
    }
  }

  const keys = generateVapidKeys();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(keys, null, 2), 'utf8');
  return keys;
}

/**
 * Build RFC 8292 VAPID Authorization header using ES256 (ECDSA P-256 + SHA-256).
 */
export function createVapidAuthHeader(endpoint, vapidKeys, subject = 'mailto:demo@example.com') {
  const url = new URL(endpoint);
  const audience = `${url.protocol}//${url.host}`;
  const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60; // 12 hours

  const header = toBase64Url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = toBase64Url(JSON.stringify({ aud: audience, exp, sub: subject }));
  const unsignedToken = `${header}.${payload}`;

  const signature = crypto.sign('sha256', Buffer.from(unsignedToken), {
    key: vapidKeys.privateKeyPem,
    dsaEncoding: 'ieee-p1363', // raw 64-byte r||s signature required by JWS ES256
  });

  const jwt = `${unsignedToken}.${toBase64Url(signature)}`;
  return `vapid t=${jwt}, k=${vapidKeys.publicKey}`;
}

/**
 * Encrypt Web Push payload according to RFC 8291 (Content-Encoding: aes128gcm)
 * and RFC 8188 (Encrypted Content-Encoding for HTTP).
 */
export function encryptPayload(subscription, payload) {
  if (!subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new Error('Invalid subscription: missing keys.p256dh or keys.auth');
  }

  const plaintext = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');

  const userPublicKey = fromBase64Url(subscription.keys.p256dh);
  const authSecret = fromBase64Url(subscription.keys.auth);

  if (userPublicKey.length !== 65 || userPublicKey[0] !== 0x04) {
    throw new Error('Invalid p256dh public key (expected 65-byte uncompressed P-256 point)');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid auth secret (expected 16 bytes)');
  }

  // Ephemeral application server ECDH key pair
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublicKey = ecdh.getPublicKey(); // 65 bytes uncompressed
  const sharedSecret = ecdh.computeSecret(userPublicKey); // 32 bytes

  // Random 16-byte salt
  const salt = crypto.randomBytes(16);

  // RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    userPublicKey,
    asPublicKey,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));

  // RFC 8291 §3.4: CEK (16 bytes) and Nonce (12 bytes)
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  // RFC 8188 §2: Append final record delimiter 0x02
  const paddedPlaintext = Buffer.concat([plaintext, Buffer.from([0x02])]);

  // AES-128-GCM encryption
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(paddedPlaintext), cipher.final()]);
  const authTag = cipher.getAuthTag(); // 16 bytes

  // RFC 8188 §2.1 Content-Coding Header:
  // salt (16B) || rs (4B uint32BE) || idlen (1B) || keyid (asPublicKey, 65B)
  const recordSize = Math.max(4096, paddedPlaintext.length + 16);
  const header = Buffer.alloc(16 + 4 + 1 + asPublicKey.length);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(asPublicKey.length, 20);
  asPublicKey.copy(header, 21);

  return Buffer.concat([header, ciphertext, authTag]);
}

/**
 * Send an encrypted Web Push message to a browser push endpoint.
 */
export async function sendWebPush(subscription, payload, vapidKeys, options = {}) {
  const {
    ttl = 86400,
    urgency = 'normal',
    subject = 'mailto:demo@example.com',
    topic,
  } = options;

  const body = encryptPayload(subscription, payload);
  const authorization = createVapidAuthHeader(subscription.endpoint, vapidKeys, subject);

  const headers = {
    Authorization: authorization,
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'aes128gcm',
    'Content-Length': String(body.length),
    TTL: String(ttl),
    Urgency: urgency,
  };

  if (topic) {
    headers.Topic = topic;
  }

  const response = await fetch(subscription.endpoint, {
    method: 'POST',
    headers,
    body,
  });

  const responseText = await response.text().catch(() => '');

  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    body: responseText,
    expired: response.status === 404 || response.status === 410,
  };
}
