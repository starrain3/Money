// Service Worker for Ku Money
// 分層容錯快取架構：靜態圖示與應用程式代碼分開管理，單一資源下載失敗不影響離線開啟

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.0.0';
const APP_CACHE_NAME = `ku-money-app-v${APP_VERSION}`;
const STATIC_CACHE_NAME = 'ku-money-static-v1';

const STATIC_EXT_RE = /\.(?:png|ico|svg|webp|woff2|webmanifest)$/i;
const CORE_APP_ASSETS = ['./', './index.html'];

/**
 * 附帶逾時保護的 fetch，避免弱網時請求無限掛起
 */
async function fetchWithTimeout(input, init = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 將 manifest 路徑正規化為相對路徑 (./xxx)
 */
function normalizeAssetUrl(rawUrl) {
  if (!rawUrl) return './';
  if (rawUrl.startsWith('./') || rawUrl.startsWith('/')) {
    return rawUrl.startsWith('/') ? `.${rawUrl}` : rawUrl;
  }
  return `./${rawUrl}`;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const appCache = await caches.open(APP_CACHE_NAME);
      const staticCache = await caches.open(STATIC_CACHE_NAME);

      const rawManifest = self.__WB_MANIFEST;
      const manifestEntries = Array.isArray(rawManifest) ? rawManifest : [];
      const uniqueUrls = new Set(CORE_APP_ASSETS);

      for (const entry of manifestEntries) {
        const rawUrl = typeof entry === 'string' ? entry : entry && entry.url;
        if (rawUrl) {
          uniqueUrls.add(normalizeAssetUrl(rawUrl));
        }
      }

      const staticUrls = [];
      const appUrls = [];

      for (const assetUrl of uniqueUrls) {
        if (STATIC_EXT_RE.test(assetUrl)) {
          staticUrls.push(assetUrl);
        } else {
          appUrls.push(assetUrl);
        }
      }

      // 1. 靜態圖示與外觀資源：優先從既有快取直接遷移（零網路請求），缺失者才逐一補抓
      const missingStaticUrls = [];
      for (const asset of staticUrls) {
        try {
          const existing = await caches.match(asset);
          if (existing) {
            await staticCache.put(asset, existing);
          } else {
            missingStaticUrls.push(asset);
          }
        } catch {
          missingStaticUrls.push(asset);
        }
      }

      for (const asset of missingStaticUrls) {
        try {
          const resp = await fetchWithTimeout(asset, {}, 8000);
          if (resp && resp.ok) {
            await staticCache.put(asset, resp);
          }
        } catch (err) {
          console.warn('[SW] 靜態資源快取略過:', asset, err);
        }
      }

      // 2. 核心應用程式資源：逐檔下載並獨立 try/catch，避免弱網時單一失敗拖垮整個離線快取
      for (const asset of appUrls) {
        try {
          const isEntry = asset === './' || asset === './index.html';
          const resp = await fetchWithTimeout(
            asset,
            isEntry ? { cache: 'reload' } : {},
            10000
          );
          if (resp && resp.ok) {
            await appCache.put(asset, resp);
          }
        } catch (err) {
          console.warn('[SW] 核心資源快取警告:', asset, err);
        }
      }

      await self.skipWaiting();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  const expectedCaches = new Set([APP_CACHE_NAME, STATIC_CACHE_NAME]);
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.map((key) => {
          if (!expectedCaches.has(key)) {
            return caches.delete(key);
          }
          return undefined;
        })
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // 跳過外部跨域請求與即時版本檢查檔
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/version.json')) return;

  // 頁面導航請求：快取優先秒開 + 背景更新 (Stale-While-Revalidate)
  if (event.request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cachedIndex =
          (await caches.match('./index.html')) || (await caches.match('./'));

        const networkUpdate = fetchWithTimeout('./index.html', { cache: 'no-cache' }, 8000)
          .then(async (networkResp) => {
            if (networkResp && networkResp.ok && networkResp.type === 'basic') {
              const cache = await caches.open(APP_CACHE_NAME);
              await cache.put('./index.html', networkResp.clone());
            }
            return networkResp;
          })
          .catch(() => null);

        if (cachedIndex) {
          event.waitUntil(networkUpdate);
          return cachedIndex;
        }

        const freshResp = await networkUpdate;
        if (freshResp) return freshResp;

        return fetch(event.request);
      })()
    );
    return;
  }

  const isStaticAsset = STATIC_EXT_RE.test(url.pathname);

  event.respondWith(
    caches
      .match(event.request)
      .then((cachedResponse) => {
        if (cachedResponse) {
          // 靜態圖示直接回傳快取，不發背景請求
          if (isStaticAsset) {
            return cachedResponse;
          }

          // 一般應用程式代碼：快取優先 + 背景靜默更新
          const revalidate = fetchWithTimeout(event.request, {}, 8000)
            .then((networkResponse) => {
              if (
                networkResponse &&
                networkResponse.status === 200 &&
                networkResponse.type === 'basic'
              ) {
                return caches.open(APP_CACHE_NAME).then((cache) => {
                  return cache.put(event.request, networkResponse);
                });
              }
            })
            .catch(() => {});
          event.waitUntil(revalidate);

          return cachedResponse;
        }

        return fetch(event.request).then((networkResponse) => {
          if (
            networkResponse &&
            networkResponse.status === 200 &&
            networkResponse.type === 'basic'
          ) {
            const responseToCache = networkResponse.clone();
            const targetCacheName = isStaticAsset ? STATIC_CACHE_NAME : APP_CACHE_NAME;
            caches.open(targetCacheName).then((cache) => {
              cache.put(event.request, responseToCache);
            });
          }
          return networkResponse;
        });
      })
      .catch(() => {
        return caches.match('./index.html') || caches.match('./');
      })
  );
});
