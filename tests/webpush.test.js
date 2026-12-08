import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createVapidAuthHeader,
  encryptPayload,
  fromBase64Url,
  generateVapidKeys,
  toBase64Url,
} from '../lib/webpush.js';
import { createAppServer } from '../server.js';

/**
 * Helper: Client-side RFC 8291 aes128gcm decryption to verify our server encryption.
 */
function decryptAes128Gcm(encrypted, uaEcdh, authSecret) {
  const salt = encrypted.subarray(0, 16);
  const rs = encrypted.readUInt32BE(16);
  const idlen = encrypted.readUInt8(20);
  assert.equal(idlen, 65, 'expected 65-byte uncompressed P-256 server key');
  const asPublicKey = encrypted.subarray(21, 21 + idlen);
  const body = encrypted.subarray(21 + idlen);
  assert.ok(rs >= body.length, 'record size must be >= encrypted record length');

  const ciphertext = body.subarray(0, body.length - 16);
  const authTag = body.subarray(body.length - 16);

  const sharedSecret = uaEcdh.computeSecret(asPublicKey);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    uaEcdh.getPublicKey(),
    asPublicKey,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Strip trailing 0x00 padding and final 0x02 delimiter
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end -= 1;
  assert.equal(padded[end], 0x02, 'missing RFC 8188 final record delimiter 0x02');
  return padded.subarray(0, end);
}

test('VAPID key generation and ES256 JWT verification', () => {
  const keys = generateVapidKeys();
  const rawPub = fromBase64Url(keys.publicKey);
  assert.equal(rawPub.length, 65);
  assert.equal(rawPub[0], 0x04);

  const authHeader = createVapidAuthHeader(
    'https://fcm.googleapis.com/fcm/send/sample-token',
    keys,
    'mailto:test@example.com'
  );
  assert.match(authHeader, /^vapid t=[^,]+, k=.+$/);

  const jwt = authHeader.slice('vapid t='.length, authHeader.indexOf(', k='));
  const [headerB64, payloadB64, sigB64] = jwt.split('.');

  const header = JSON.parse(fromBase64Url(headerB64).toString('utf8'));
  const payload = JSON.parse(fromBase64Url(payloadB64).toString('utf8'));
  assert.equal(header.alg, 'ES256');
  assert.equal(header.typ, 'JWT');
  assert.equal(payload.aud, 'https://fcm.googleapis.com');
  assert.equal(payload.sub, 'mailto:test@example.com');
  assert.ok(payload.exp > Math.floor(Date.now() / 1000));

  // Verify ES256 signature using public key imported from raw uncompressed point
  const pubKeyObj = crypto.createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: toBase64Url(rawPub.subarray(1, 33)),
      y: toBase64Url(rawPub.subarray(33, 65)),
    },
    format: 'jwk',
  });
  const valid = crypto.verify(
    'sha256',
    Buffer.from(`${headerB64}.${payloadB64}`),
    { key: pubKeyObj, dsaEncoding: 'ieee-p1363' },
    fromBase64Url(sigB64)
  );
  assert.equal(valid, true);
});

test('RFC 8291 aes128gcm encryption round-trips cleanly', () => {
  const uaEcdh = crypto.createECDH('prime256v1');
  uaEcdh.generateKeys();
  const authSecret = crypto.randomBytes(16);

  const subscription = {
    endpoint: 'https://push.example.com/sub/123',
    keys: {
      p256dh: toBase64Url(uaEcdh.getPublicKey()),
      auth: toBase64Url(authSecret),
    },
  };

  const original = {
    title: 'PWA 推送通知',
    body: '中文与 Emoji 🚀 加密传输测试',
    url: '/?from=test',
  };

  const encrypted = encryptPayload(subscription, original);
  const decrypted = decryptAes128Gcm(encrypted, uaEcdh, authSecret);
  assert.deepEqual(JSON.parse(decrypted.toString('utf8')), original);
});

test('HTTP server API lifecycle (subscribe, push, expire cleanup, static assets)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwa-push-test-'));
  const sentMessages = [];

  const { server } = createAppServer({
    dataDir: tmpDir,
    pushSender: async (sub, payload) => {
      sentMessages.push({ endpoint: sub.endpoint, payload });
      if (sub.endpoint.includes('expired')) {
        return { ok: false, status: 410, statusText: 'Gone', body: 'Gone', expired: true };
      }
      return { ok: true, status: 201, statusText: 'Created', body: '', expired: false };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Static files & manifest & SW headers
    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get('service-worker-allowed'), '/');

    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.display, 'standalone');

    // 2. VAPID public key
    const keyRes = await fetch(`${baseUrl}/api/vapid-public-key`);
    assert.equal(keyRes.status, 200);
    const { publicKey } = await keyRes.json();
    assert.equal(fromBase64Url(publicKey).length, 65);

    // 3. Subscribe two endpoints (one valid, one expired)
    const dummyKeys = {
      p256dh: toBase64Url(Buffer.concat([Buffer.from([0x04]), crypto.randomBytes(64)])),
      auth: toBase64Url(crypto.randomBytes(16)),
    };

    const sub1 = await fetch(`${baseUrl}/api/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example.com/ok', keys: dummyKeys }),
    });
    assert.equal(sub1.status, 201);

    const sub2 = await fetch(`${baseUrl}/api/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example.com/expired', keys: dummyKeys }),
    });
    assert.equal(sub2.status, 201);

    // 4. Trigger push -> 1 ok, 1 expired (auto-removed)
    const pushRes = await fetch(`${baseUrl}/api/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '测试标题', body: '测试正文' }),
    });
    assert.equal(pushRes.status, 200);
    const pushJson = await pushRes.json();
    assert.equal(pushJson.sent, 1);
    assert.equal(pushJson.failed, 1);
    assert.equal(pushJson.remainingSubscriptions, 1);
    assert.equal(sentMessages.length, 2);

    // 5. Unsubscribe remaining
    const unsubRes = await fetch(`${baseUrl}/api/unsubscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example.com/ok' }),
    });
    assert.equal(unsubRes.status, 200);
    const unsubJson = await unsubRes.json();
    assert.equal(unsubJson.removed, true);
    assert.equal(unsubJson.count, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
