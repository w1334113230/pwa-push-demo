# PWA 推送通知 Demo

一个**零外部依赖**的 PWA Web Push 推送通知演示项目，使用 Node.js 内置模块实现标准 **RFC 8291 (`aes128gcm`)** 载荷加密与 **RFC 8292 (VAPID / ES256)** 身份签名，前端包含完整的 `manifest.webmanifest`、Service Worker 离线缓存与通知交互逻辑。

## 目录结构

```text
.
├── package.json              # 项目配置与脚本
├── server.js                 # Node HTTP 静态服务 + Push 订阅/推送 API
├── lib/
│   └── webpush.js            # 纯 Node crypto 实现的 VAPID + aes128gcm 加密推送
├── public/
│   ├── index.html            # 演示控制台页面
│   ├── styles.css            # 响应式深色 UI 样式
│   ├── app.js                # SW 注册、通知授权、Push 订阅与安装提示
│   ├── sw.js                 # Service Worker（缓存、push、notificationclick）
│   ├── manifest.webmanifest  # PWA 应用清单
│   └── icons/                # 192px / 512px PNG 应用图标与 72px 通知角标
└── tests/
    └── webpush.test.js       # 加密/签名/接口自动化测试
```

## 快速开始

需要 Node.js 20+（无需 `npm install`）：

```bash
npm start
```

启动后访问：<http://localhost:3000>

> **说明**：浏览器要求 PWA 和 Web Push 必须运行在安全上下文（`https://` 或 `http://localhost`）中。请使用 `http://localhost:3000` 打开，不要使用局域网 IP（除非配置 HTTPS）。

## 使用步骤

1. 在页面点击 **「开启通知并订阅 Web Push」**，浏览器会弹出通知授权请求，选择 **允许**。
2. 订阅成功后，即可测试两种通知方式：
   - **发送服务端 Web Push**：请求 `POST /api/push`，服务端使用 VAPID + `aes128gcm` 加密发送给浏览器推送服务（Chrome/Edge 走 FCM，Firefox 走 Autopush，Safari 走 Apple Push），再由 Service Worker 的 `push` 事件弹出系统通知。
   - **触发本地 SW 通知**：直接由页面向 Service Worker 发送消息弹出系统通知（无网络/离线也能测）。
3. 可将 **「服务端延迟发送」** 设为 `3~5` 秒，点击发送后切换标签页或最小化浏览器，体验后台系统推送。
4. 点击弹出的系统通知，会自动聚焦或打开应用页面并在「实时事件日志」记录点击事件。

## 运行测试

```bash
npm test
```

## 注意事项

- 首次启动会自动在 `data/vapid.json` 生成并持久化 VAPID 密钥对，订阅信息保存在 `data/subscriptions.json`。
- macOS / Windows 若系统设置中关闭了对应浏览器的通知权限（如 macOS「系统设置 → 通知 → Chrome」），页面授权后也可能看不到系统横幅，请确认系统级通知已开启且未处于「专注/勿扰模式」。
- iOS Safari 需在 HTTPS 域名下，先通过「分享 → 添加到主屏幕」安装为 PWA，再从桌面图标打开后订阅推送（iOS 16.4+）。
