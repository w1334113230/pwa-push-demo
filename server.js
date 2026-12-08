import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOrCreateVapidKeys, sendWebPush } from './lib/webpush.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function createSubscriptionStore(filePath) {
  let subscriptions = [];

  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) {
        subscriptions = parsed;
      }
    } catch {
      subscriptions = [];
    }
  }

  function save() {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(subscriptions, null, 2), 'utf8');
  }

  return {
    list() {
      return subscriptions;
    },
    upsert(subscription, userAgent = '') {
      const id = crypto.createHash('sha256').update(subscription.endpoint).digest('hex').slice(0, 12);
      const existingIndex = subscriptions.findIndex((item) => item.endpoint === subscription.endpoint);
      const record = {
        id,
        endpoint: subscription.endpoint,
        expirationTime: subscription.expirationTime ?? null,
        keys: subscription.keys,
        userAgent,
        updatedAt: new Date().toISOString(),
        createdAt: existingIndex >= 0 ? subscriptions[existingIndex].createdAt : new Date().toISOString(),
      };

      if (existingIndex >= 0) {
        subscriptions[existingIndex] = record;
      } else {
        subscriptions.push(record);
      }
      save();
      return record;
    },
    removeByEndpoint(endpoint) {
      const before = subscriptions.length;
      subscriptions = subscriptions.filter((item) => item.endpoint !== endpoint);
      const removed = subscriptions.length < before;
      if (removed) save();
      return removed;
    },
    summary() {
      return subscriptions.map((sub) => {
        let host = 'unknown';
        try {
          host = new URL(sub.endpoint).host;
        } catch {
          // ignore
        }
        return {
          id: sub.id,
          host,
          createdAt: sub.createdAt,
          updatedAt: sub.updatedAt,
        };
      });
    },
  };
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function createAppServer(options = {}) {
  const publicDir = options.publicDir ?? path.join(__dirname, 'public');
  const dataDir = options.dataDir ?? path.join(__dirname, 'data');
  const vapidSubject = options.vapidSubject ?? process.env.VAPID_SUBJECT ?? 'mailto:demo@example.com';
  const pushSender = options.pushSender ?? sendWebPush;

  const vapidKeys = loadOrCreateVapidKeys(path.join(dataDir, 'vapid.json'));
  const store = createSubscriptionStore(path.join(dataDir, 'subscriptions.json'));

  async function dispatchPush(targets, payload) {
    const results = await Promise.all(
      targets.map(async (sub) => {
        try {
          const result = await pushSender(sub, payload, vapidKeys, {
            subject: vapidSubject,
            urgency: 'high',
          });
          if (result.expired) {
            store.removeByEndpoint(sub.endpoint);
          }
          return {
            id: sub.id,
            ok: result.ok,
            status: result.status,
            expired: result.expired,
            error: result.ok ? null : result.body || result.statusText,
          };
        } catch (err) {
          return {
            id: sub.id,
            ok: false,
            status: 0,
            expired: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })
    );
    return results;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    try {
      // --- API Routes ---
      if (req.method === 'GET' && pathname === '/api/vapid-public-key') {
        return sendJson(res, 200, { publicKey: vapidKeys.publicKey });
      }

      if (req.method === 'GET' && pathname === '/api/subscriptions') {
        const list = store.summary();
        return sendJson(res, 200, { count: list.length, subscriptions: list });
      }

      if (req.method === 'POST' && pathname === '/api/subscribe') {
        const body = await readJsonBody(req);
        if (!body?.endpoint || !body?.keys?.p256dh || !body?.keys?.auth) {
          return sendJson(res, 400, { error: '无效的 PushSubscription 对象（缺少 endpoint 或 keys）' });
        }
        const record = store.upsert(body, req.headers['user-agent'] ?? '');
        return sendJson(res, 201, {
          ok: true,
          id: record.id,
          count: store.list().length,
        });
      }

      if (req.method === 'POST' && pathname === '/api/unsubscribe') {
        const body = await readJsonBody(req);
        if (!body?.endpoint) {
          return sendJson(res, 400, { error: '缺少 endpoint 参数' });
        }
        const removed = store.removeByEndpoint(body.endpoint);
        return sendJson(res, 200, {
          ok: true,
          removed,
          count: store.list().length,
        });
      }

      if (req.method === 'POST' && pathname === '/api/push') {
        const body = await readJsonBody(req);
        const allSubs = store.list();
        const targets = body?.endpoint
          ? allSubs.filter((s) => s.endpoint === body.endpoint)
          : allSubs;

        if (targets.length === 0) {
          return sendJson(res, 400, {
            error: '当前没有活跃的推送订阅，请先在页面点击“开启推送订阅”。',
          });
        }

        const delaySeconds = Math.min(60, Math.max(0, Number(body?.delaySeconds ?? 0) || 0));
        const payload = {
          title: String(body?.title || 'PWA 推送通知').slice(0, 120),
          body: String(body?.body || '这是一条来自服务端的真实 Web Push 消息！').slice(0, 500),
          url: String(body?.url || '/?from=push'),
          tag: String(body?.tag || 'pwa-push-demo'),
          timestamp: Date.now(),
        };

        if (delaySeconds > 0) {
          setTimeout(() => {
            dispatchPush(targets, payload).catch((err) => {
              console.error('[push delayed error]', err);
            });
          }, delaySeconds * 1000);

          return sendJson(res, 202, {
            ok: true,
            scheduled: true,
            delaySeconds,
            targetCount: targets.length,
            payload,
          });
        }

        const results = await dispatchPush(targets, payload);
        const sent = results.filter((r) => r.ok).length;
        return sendJson(res, 200, {
          ok: sent > 0,
          sent,
          failed: results.length - sent,
          results,
          remainingSubscriptions: store.list().length,
        });
      }

      // --- Static Files ---
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }

      const relPath = pathname === '/' ? '/index.html' : pathname;
      const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(publicDir, safePath);

      if (!fullPath.startsWith(publicDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(fullPath);
      const headers = {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      };

      if (safePath === '/sw.js' || safePath === '/manifest.webmanifest') {
        headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
      }
      if (safePath === '/sw.js') {
        headers['Service-Worker-Allowed'] = '/';
      }

      const content = fs.readFileSync(fullPath);
      headers['Content-Length'] = content.length;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal Server Error';
      const status = message.includes('Invalid JSON') ? 400 : 500;
      sendJson(res, status, { error: message });
    }
  });

  return { server, vapidKeys, store };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  const { server, vapidKeys } = createAppServer();
  server.listen(port, host, () => {
    console.log(`PWA Push Demo listening at http://localhost:${port}`);
    console.log(`VAPID Public Key: ${vapidKeys.publicKey}`);
  });
}
