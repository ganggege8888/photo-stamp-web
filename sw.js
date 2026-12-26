const APP_VERSION = '7.2.7';
const CACHE_PREFIX = 'photo-stamp-cache-';
const CACHE_VERSION = CACHE_PREFIX + 'v' + APP_VERSION;
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png'
];
// 由 scripts/build-dist.mjs 在构建 dist/ 时注入真实 SHA-256 哈希；强制校验，缺失或非法一律拒绝写入缓存
const EXPECTED_INTEGRITY = {
  './': '3edfcf6532966c6d1eba967e10bc99d40acd96be91dcb70f8252f08731a71a80',
  './index.html': '3edfcf6532966c6d1eba967e10bc99d40acd96be91dcb70f8252f08731a71a80',
  './manifest.webmanifest': '598bd93f7d8e7c6437b1f74e6d9e52f4b7c68b44a30c45ce1330431c4b685773',
  './icon-192.png': '1ab43544d2959ea0642286d33838b10839876f1fb7f81d00f9690e80bf714e34',
  './icon-512.png': '6480fa30e1e4c1a824725ba42db95d39666a8dfd7cfc1baf2476c25942472069'
};

function getScopeInfo() {
  const scopeStr = (self.registration && self.registration.scope) || new URL('./', self.location.href).href;
  const scopeUrl = new URL(scopeStr);
  const scopePath = scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : scopeUrl.pathname + '/';
  return { origin: scopeUrl.origin, scopePath };
}

function getRelPath(url) {
  const { origin, scopePath } = getScopeInfo();
  if (url.origin !== origin || !url.pathname.startsWith(scopePath)) return null;
  return url.pathname.slice(scopePath.length);
}

function isAppEntryRel(rel) {
  return rel === '' || rel === 'index.html';
}

function isCoreAssetRel(rel) {
  if (rel === null) return false;
  return CORE_ASSETS.includes('./' + rel);
}

function isRealSha256(val) {
  return typeof val === 'string' && /^[0-9a-f]{64}$/i.test(val);
}

async function computeSha256Hex(buf) {
  if (!self.crypto || !self.crypto.subtle) return null;
  const digest = await self.crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyAssetIntegrity(assetKey, resp) {
  if (!resp || !resp.ok || resp.type !== 'basic') return false;
  // 强制完整性摘要存在且合法：缺失、占位符或格式错误一律拒绝（不可退化为可选）
  const expectedSha = EXPECTED_INTEGRITY[assetKey];
  if (!isRealSha256(expectedSha)) return false;
  try {
    const buf = await resp.clone().arrayBuffer();
    if (!buf || buf.byteLength === 0) return false;

    if (assetKey === './' || assetKey === './index.html') {
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('text/html')) return false;
      const text = new TextDecoder('utf-8').decode(buf);
      const trimmed = text.trim();
      if (
        !trimmed.startsWith('<!DOCTYPE html>') ||
        !trimmed.endsWith('</html>') ||
        !text.includes('id="verTag"') ||
        !text.includes('id="btnExportZip"') ||
        !text.includes('id="edC"') ||
        !text.includes('id="edTxt"') ||
        !text.includes('function renderCleanOutput') ||
        !text.includes(`APP_VERSION = '${APP_VERSION}'`)
      ) {
        return false;
      }
    }

    const actualSha = await computeSha256Hex(buf);
    if (!actualSha || actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
      return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

self.addEventListener('install', event => {
  event.waitUntil(
    Promise.all(
      CORE_ASSETS.map(async u => {
        const r = await fetch(new Request(u, { cache: 'reload' }));
        const ok = await verifyAssetIntegrity(u, r);
        if (!ok) {
          throw new Error('Asset integrity or version mismatch during SW install: ' + u);
        }
        return [u, r];
      })
    )
      .then(async verifiedPairs => {
        // 全部核心资源在内存中校验完全通过后，再原子写入新版专属缓存；写入中断立即回滚删除残缺缓存
        const cache = await caches.open(CACHE_VERSION);
        try {
          await Promise.all(verifiedPairs.map(([u, r]) => cache.put(u, r)));
        } catch (err) {
          await caches.delete(CACHE_VERSION).catch(() => {});
          throw err;
        }
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        // 仅清理本应用命名空间下的旧缓存，绝不删除同源其他应用缓存
        keys.filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_VERSION).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  if (!event.data) return;
  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (event.data.type === 'GET_SW_VERSION' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: APP_VERSION, cacheVersion: CACHE_VERSION });
  }
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  const rel = getRelPath(url);
  if (rel === null) return;

  // 1. release.json 与旧版 version.json 始终直连网络，绝不读旧缓存
  if (rel === 'release.json' || rel === 'version.json') {
    event.respondWith(
      fetch(req, { cache: 'no-store' }).catch(() => new Response(JSON.stringify({ offline: true }), {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      }))
    );
    return;
  }

  // 2. 带 ?upd= 的请求：
  //    - 非导航 fetch（更新预检）直连网络返回原始响应，供页面严格校验；
  //    - 导航请求绝不返回未经校验的截断 200 或 503 错误页，优先使用已验证合格的新版缓存兜底
  if (url.searchParams.has('upd')) {
    if (!isAppEntryRel(rel) || req.mode !== 'navigate') {
      event.respondWith(fetch(req, { cache: 'no-store' }));
      return;
    }
    const updParam = url.searchParams.get('upd') || '';
    const verMatch = updParam.match(/^(\d+\.\d+\.\d+)(?:_\d+)?$/);
    const expectedVer = verMatch ? verMatch[1] : null;

    event.respondWith(
      caches.open(CACHE_VERSION).then(async cache => {
        const cachedIndex = await cache.match('./index.html', { ignoreSearch: true });
        if (expectedVer === APP_VERSION && cachedIndex) {
          return cachedIndex;
        }
        try {
          const resp = await fetch(req, { cache: 'no-store' });
          if (expectedVer === APP_VERSION && await verifyAssetIntegrity('./index.html', resp)) {
            await Promise.all([
              cache.put('./index.html', resp.clone()),
              cache.put('./', resp.clone())
            ]).catch(() => {});
            return resp;
          }
          if (cachedIndex) return cachedIndex;
          return new Response('应用页面校验未通过，请稍后重试', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        } catch (_) {
          if (cachedIndex) return cachedIndex;
          return Response.error();
        }
      })
    );
    return;
  }

  // 3. 普通页面导航：仅接管应用首页路径，回填前同样强制通过结构+SHA-256 校验
  if (req.mode === 'navigate') {
    if (!isAppEntryRel(rel)) return;
    event.respondWith(
      caches.open(CACHE_VERSION).then(cache =>
        cache.match('./index.html', { ignoreSearch: true }).then(cached => {
          if (cached) return cached;
          return fetch(req).then(async resp => {
            if (await verifyAssetIntegrity('./index.html', resp)) {
              const copy = resp.clone();
              cache.put('./index.html', copy).catch(() => {});
            }
            return resp;
          });
        })
      )
    );
    return;
  }

  // 4. 仅白名单核心资源走本应用命名空间缓存，且写入前强制通过 SHA-256 校验
  if (!isCoreAssetRel(rel)) return;
  const assetKey = './' + rel;
  event.respondWith(
    caches.open(CACHE_VERSION).then(cache =>
      cache.match(req, { ignoreSearch: true }).then(cached => {
        if (cached) return cached;
        return fetch(req).then(async resp => {
          if (await verifyAssetIntegrity(assetKey, resp)) {
            const copy = resp.clone();
            cache.put(req, copy).catch(() => {});
          }
          return resp;
        });
      })
    )
  );
});
