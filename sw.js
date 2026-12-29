/* 校招信息查询站 Service Worker：应用外壳缓存 + 数据网络优先 */
const VERSION = 'v53';
const SHELL = `campus-jobs-shell-${VERSION}`;
const DATA = `campus-jobs-data-${VERSION}`;
const SHELL_FILES = [
  './', './index.html', './assets/app.js', './assets/tools-fallback.js', './assets/styles.css',
  './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png',
  './tools/career/', './tools/ai/',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL)
      // 逐个 add 而不是 addAll：addAll 是原子的，只要有一个路径 404
      //（例如某次部署里暂时缺 tools/），整个 install 就会失败，老 SW 于是
      // 永远不更新，用户长期停留在旧的工具页上，表现就是「工具箱打不开」。
      .then((cache) => Promise.allSettled(SHELL_FILES.map((f) => cache.add(f))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !k.endsWith(VERSION)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // 接口不缓存

  if (req.mode === 'navigate') {
    // 回退必须按路径走：以前统一回退 ./index.html，网络一慢，访问 /tools/career/
    // 就会被渲染成首页 HTML —— 地址是工具箱、内容却是别的页面。
    event.respondWith(networkFirst(req, SHELL, navFallback(url.pathname)));
  } else if (url.pathname.includes('/data/')) {
    event.respondWith(networkFirst(req, DATA));
  } else if (url.pathname.includes('/assets/')) {
    // 静态资源也走网络优先：部署后刷新一次就能拿到新 JS/CSS，断网时回退缓存
    event.respondWith(networkFirst(req, SHELL));
  } else {
    // 根路径静态文件（manifest / 图标 / feeds.xml 等）：网络优先并缓存，保证离线可安装 PWA
    event.respondWith(networkFirst(req, SHELL));
  }
});

function navFallback(pathname) {
  if (pathname.startsWith('/tools/career')) return './tools/career/';
  if (pathname.startsWith('/tools/ai')) return './tools/ai/';
  return './index.html';
}

async function networkFirst(req, cacheName, fallback) {
  try {
    const res = await fetch(req);
    if (res && res.ok) {
      const cache = await caches.open(cacheName);
      cache.put(req, res.clone());
    }
    return res;
  } catch {
    // ignoreSearch：导航地址常带 ?q= / ?tool= 之类参数，忽略参数才能命中预缓存的外壳
    const cached = await caches.match(req, { ignoreSearch: true });
    if (cached) return cached;
    if (fallback) {
      const shell = await caches.match(fallback);
      if (shell) return shell;
    }
    return new Response('离线且暂无缓存', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}
