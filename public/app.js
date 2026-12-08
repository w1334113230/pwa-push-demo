const el = {
  installBtn: document.getElementById('installBtn'),
  serverSubCount: document.getElementById('serverSubCount'),
  statusSecure: document.getElementById('statusSecure'),
  statusSW: document.getElementById('statusSW'),
  statusPermission: document.getElementById('statusPermission'),
  statusPush: document.getElementById('statusPush'),
  subscribeBtn: document.getElementById('subscribeBtn'),
  unsubscribeBtn: document.getElementById('unsubscribeBtn'),
  subscriptionDetails: document.getElementById('subscriptionDetails'),
  subscriptionJson: document.getElementById('subscriptionJson'),
  pushForm: document.getElementById('pushForm'),
  titleInput: document.getElementById('titleInput'),
  bodyInput: document.getElementById('bodyInput'),
  urlInput: document.getElementById('urlInput'),
  delayInput: document.getElementById('delayInput'),
  sendServerPushBtn: document.getElementById('sendServerPushBtn'),
  sendLocalBtn: document.getElementById('sendLocalBtn'),
  clearLogBtn: document.getElementById('clearLogBtn'),
  logList: document.getElementById('logList'),
};

let swRegistration = null;
let currentSubscription = null;
let deferredInstallPrompt = null;
let backendAvailable = false;

function setPill(node, text, tone = 'muted') {
  node.textContent = text;
  node.className = `pill pill-${tone}`;
}

function addLog(message, tone = 'info') {
  const item = document.createElement('li');
  item.className = `log-item log-${tone}`;
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  item.innerHTML = `<span class="log-time">[${time}]</span><span class="log-msg"></span>`;
  item.querySelector('.log-msg').textContent = message;
  el.logList.prepend(item);
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function updatePermissionUI() {
  if (!('Notification' in window)) {
    setPill(el.statusPermission, '浏览器不支持', 'err');
    return;
  }
  const perm = Notification.permission;
  if (perm === 'granted') {
    setPill(el.statusPermission, '已授权 (granted)', 'ok');
  } else if (perm === 'denied') {
    setPill(el.statusPermission, '已拒绝 (denied)', 'err');
  } else {
    setPill(el.statusPermission, '未询问 (default)', 'warn');
  }
}

function updateSubscriptionUI(subscription) {
  currentSubscription = subscription;
  if (!backendAvailable) {
    setPill(el.statusPush, '纯静态模式（仅本地通知）', 'muted');
    el.subscribeBtn.textContent = '请求通知权限';
    el.unsubscribeBtn.classList.add('hidden');
    el.subscriptionDetails.classList.add('hidden');
    el.sendServerPushBtn.disabled = true;
    el.sendServerPushBtn.title = '纯静态托管（如 GitHub Pages）没有推送后端，请使用“触发本地 SW 通知”';
    return;
  }

  el.sendServerPushBtn.disabled = false;
  el.sendServerPushBtn.title = '';

  if (subscription) {
    setPill(el.statusPush, '已订阅', 'ok');
    el.subscribeBtn.textContent = '重新同步订阅';
    el.unsubscribeBtn.classList.remove('hidden');
    el.subscriptionDetails.classList.remove('hidden');
    el.subscriptionJson.textContent = JSON.stringify(subscription.toJSON(), null, 2);
  } else {
    setPill(el.statusPush, '未订阅', 'warn');
    el.subscribeBtn.textContent = '开启通知并订阅 Web Push';
    el.unsubscribeBtn.classList.add('hidden');
    el.subscriptionDetails.classList.add('hidden');
    el.subscriptionJson.textContent = '';
  }
}

async function refreshServerSubscriptions() {
  try {
    const res = await fetch('./api/subscriptions');
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      throw new Error('static');
    }
    const data = await res.json();
    backendAvailable = true;
    el.serverSubCount.textContent = `服务端订阅: ${data.count}`;
    el.serverSubCount.className = 'badge badge-neutral';
  } catch {
    backendAvailable = false;
    el.serverSubCount.textContent = '纯静态托管模式';
    el.serverSubCount.className = 'badge pill-warn';
  }
}

async function syncSubscriptionToServer(subscription) {
  const res = await fetch('./api/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(subscription.toJSON()),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || '服务端保存订阅失败');
  }
  el.serverSubCount.textContent = `服务端订阅: ${data.count}`;
  return data;
}

async function subscribeWebPush() {
  if (!swRegistration) {
    addLog('Service Worker 尚未就绪。', 'err');
    return;
  }
  if (!('Notification' in window)) {
    addLog('当前浏览器不支持 Notification API。', 'err');
    return;
  }

  el.subscribeBtn.disabled = true;
  try {
    const permission = await Notification.requestPermission();
    updatePermissionUI();

    if (permission !== 'granted') {
      addLog(`通知权限未授予 (${permission})，请在浏览器站点设置中允许通知。`, 'warn');
      return;
    }

    if (!backendAvailable) {
      addLog('通知权限已授予！当前为纯静态模式，请点击“触发本地 SW 通知”测试。', 'ok');
      return;
    }

    if (!('PushManager' in window)) {
      addLog('当前浏览器不支持 PushManager API。', 'err');
      return;
    }

    const keyRes = await fetch('./api/vapid-public-key');
    const { publicKey } = await keyRes.json();

    let subscription = await swRegistration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await swRegistration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      addLog('已向浏览器 Push Service 创建新的推送订阅。', 'ok');
    }

    const result = await syncSubscriptionToServer(subscription);
    updateSubscriptionUI(subscription);
    addLog(`订阅已同步到服务端 (ID: ${result.id})。`, 'ok');
  } catch (err) {
    addLog(`操作失败: ${err.message}`, 'err');
  } finally {
    el.subscribeBtn.disabled = false;
  }
}

async function unsubscribeWebPush() {
  if (!currentSubscription) return;
  el.unsubscribeBtn.disabled = true;
  try {
    const endpoint = currentSubscription.endpoint;
    await currentSubscription.unsubscribe();
    if (backendAvailable) {
      await fetch('./api/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint }),
      });
    }
    updateSubscriptionUI(null);
    await refreshServerSubscriptions();
    addLog('已取消 Web Push 订阅并从服务端移除。', 'warn');
  } catch (err) {
    addLog(`取消订阅失败: ${err.message}`, 'err');
  } finally {
    el.unsubscribeBtn.disabled = false;
  }
}

async function triggerLocalNotification() {
  if (!swRegistration) {
    addLog('Service Worker 未注册，无法触发本地通知。', 'err');
    return;
  }

  const permission =
    Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  updatePermissionUI();

  if (permission !== 'granted') {
    addLog('请先允许浏览器通知权限。', 'warn');
    return;
  }

  const delaySeconds = Math.min(30, Math.max(0, Number(el.delayInput.value) || 0));
  const payload = {
    title: el.titleInput.value.trim() || '本地 Service Worker 通知',
    body: el.bodyInput.value.trim() || '这是一条本地测试通知。',
    url: el.urlInput.value.trim() || './?from=local',
    tag: 'pwa-local-demo',
    delaySeconds,
  };

  if (navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({ type: 'LOCAL_NOTIFICATION', payload });
  } else {
    if (delaySeconds > 0) {
      await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
    }
    await swRegistration.showNotification(payload.title, {
      body: payload.body,
      icon: './icons/icon-192.png',
      badge: './icons/badge-72.png',
      tag: payload.tag,
      data: { url: payload.url },
    });
  }

  if (delaySeconds > 0) {
    addLog(`已安排本地 Service Worker 通知（${delaySeconds} 秒后弹出）：「${payload.title}」`, 'ok');
  } else {
    addLog(`已触发本地 Service Worker 通知：「${payload.title}」`, 'ok');
  }
}

async function sendServerPush(event) {
  event.preventDefault();
  if (!backendAvailable) {
    addLog('当前为纯静态托管模式（无推送后端），请点击“触发本地 SW 通知”进行测试。', 'warn');
    return;
  }

  el.sendServerPushBtn.disabled = true;

  const payload = {
    title: el.titleInput.value.trim(),
    body: el.bodyInput.value.trim(),
    url: el.urlInput.value.trim() || './?from=push',
    delaySeconds: Number(el.delayInput.value) || 0,
  };

  try {
    const res = await fetch('./api/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();

    if (!res.ok) {
      addLog(`推送失败: ${data.error || res.statusText}`, 'err');
      return;
    }

    if (data.scheduled) {
      addLog(
        `服务端已安排延迟推送（${data.delaySeconds} 秒后发送给 ${data.targetCount} 个订阅）。现在可以切到后台测试！`,
        'ok'
      );
      return;
    }

    if (data.sent > 0) {
      addLog(`服务端 Web Push 发送成功：${data.sent} 成功，${data.failed} 失败。`, 'ok');
    } else {
      const firstErr = data.results?.[0]?.error || '推送服务返回错误';
      addLog(`服务端推送未送达：${firstErr}`, 'err');
    }
    await refreshServerSubscriptions();
  } catch (err) {
    addLog(`请求服务端推送失败: ${err.message}`, 'err');
  } finally {
    el.sendServerPushBtn.disabled = false;
  }
}

async function init() {
  if (window.isSecureContext) {
    setPill(el.statusSecure, '满足要求', 'ok');
  } else {
    setPill(el.statusSecure, '非安全上下文 (需 HTTPS / localhost)', 'err');
  }

  updatePermissionUI();
  await refreshServerSubscriptions();
  if (!backendAvailable) {
    addLog('检测到纯静态托管环境（如 GitHub Pages）：支持 PWA 安装与本地 Service Worker 通知；服务端 Web Push 需搭配后端运行。', 'warn');
  }

  const params = new URLSearchParams(window.location.search);
  if (params.get('from')) {
    addLog(`应用通过通知打开 (from=${params.get('from')})。`, 'ok');
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const { type, payload, title } = event.data || {};
      if (type === 'PUSH_RECEIVED') {
        addLog(`Service Worker 收到 Web Push：「${payload?.title}」`, 'ok');
      } else if (type === 'NOTIFICATION_CLICKED') {
        addLog(`用户点击了通知：「${title}」`, 'ok');
      } else if (type === 'NOTIFICATION_DISMISSED') {
        addLog(`用户忽略了通知：「${title}」`, 'warn');
      }
    });

    try {
      swRegistration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      await navigator.serviceWorker.ready;
      setPill(el.statusSW, '已激活 (active)', 'ok');
      addLog('Service Worker 注册并激活成功。', 'ok');

      if (!backendAvailable) {
        updateSubscriptionUI(null);
      } else if ('pushManager' in swRegistration) {
        const existingSub = await swRegistration.pushManager.getSubscription();
        updateSubscriptionUI(existingSub);
        if (existingSub) {
          await syncSubscriptionToServer(existingSub).catch(() => {});
        }
      } else {
        setPill(el.statusPush, '不支持 PushManager', 'err');
      }
    } catch (err) {
      setPill(el.statusSW, '注册失败', 'err');
      addLog(`Service Worker 注册失败: ${err.message}`, 'err');
    }
  } else {
    setPill(el.statusSW, '浏览器不支持', 'err');
    addLog('当前浏览器不支持 Service Worker。', 'err');
  }
}

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  el.installBtn.classList.remove('hidden');
  addLog('检测到可安装为 PWA 应用，可点击右上角按钮安装。', 'ok');
});

el.installBtn.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  const { outcome } = await deferredInstallPrompt.userChoice;
  addLog(`PWA 安装提示结果: ${outcome}`, outcome === 'accepted' ? 'ok' : 'warn');
  deferredInstallPrompt = null;
  el.installBtn.classList.add('hidden');
});

el.subscribeBtn.addEventListener('click', subscribeWebPush);
el.unsubscribeBtn.addEventListener('click', unsubscribeWebPush);
el.sendLocalBtn.addEventListener('click', triggerLocalNotification);
el.pushForm.addEventListener('submit', sendServerPush);
el.clearLogBtn.addEventListener('click', () => {
  el.logList.innerHTML = '';
});

init();
