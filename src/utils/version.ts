/**
 * 應用程式版本控制與更新管理工具
 */

export const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.0.0'
export const BUILD_TIME = typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : '2026-10-08 01:00'

// 若網址帶有 reload_ts 參數，在載入後自動清除，保持乾淨 URL 與正確的 PWA 作用域
if (typeof window !== 'undefined' && window.location.search.includes('reload_ts')) {
  try {
    const cleanUrl = new URL(window.location.href)
    cleanUrl.searchParams.delete('reload_ts')
    window.history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash)
  } catch {
    // 忽略舊瀏覽器相容問題
  }
}

export interface VersionInfo {
  version: string
  buildTime: string
}

export interface CheckUpdateResult {
  hasUpdate: boolean
  currentVersion: string
  remoteVersion: string
  currentBuildTime: string
  remoteBuildTime: string
  skippedOffline?: boolean
  error?: string
}

export interface CheckUpdateOptions {
  manual?: boolean
  timeoutMs?: number
}

export interface ForceUpdateResult {
  ok: boolean
  reason?: string
}

interface NetworkInformationLike {
  saveData?: boolean
  effectiveType?: string
}

/**
 * 判斷目前是否處於極慢速網路或省流量模式（僅供背景自動檢查參考）
 */
function isConstrainedNetwork(): boolean {
  if (typeof navigator === 'undefined') return false
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection
  if (!conn) return false
  if (conn.saveData) return true
  return conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g'
}

/**
 * 附帶超時保護與優先權設定的版本資訊請求輔助函式
 */
async function fetchRemoteVersionInfo(options: {
  timeoutMs: number
  lowPriority?: boolean
}): Promise<VersionInfo> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs)

  try {
    const response = await fetch(`./version.json?_t=${Date.now()}`, {
      cache: 'no-store',
      signal: controller.signal,
      priority: options.lowPriority ? 'low' : 'auto',
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
      },
    })

    if (!response.ok) {
      throw new Error(`無法取得伺服器版本資訊 (${response.status})`)
    }

    return (await response.json()) as VersionInfo
  } finally {
    clearTimeout(timeoutId)
  }
}

/**
 * 向伺服器檢查是否有新版本發布
 */
export async function checkForUpdates(
  options: CheckUpdateOptions = {}
): Promise<CheckUpdateResult> {
  const { manual = false, timeoutMs = manual ? 5000 : 3000 } = options

  const defaultResult: CheckUpdateResult = {
    hasUpdate: false,
    currentVersion: APP_VERSION,
    remoteVersion: APP_VERSION,
    currentBuildTime: BUILD_TIME,
    remoteBuildTime: BUILD_TIME,
  }

  // 離線或極弱網守門員：背景自動檢查遇到離線或 2G/省流量時直接靜默跳過
  if (
    (typeof navigator !== 'undefined' && !navigator.onLine) ||
    (!manual && isConstrainedNetwork())
  ) {
    if (!manual) {
      return {
        ...defaultResult,
        skippedOffline: true,
      }
    }
    return {
      ...defaultResult,
      skippedOffline: true,
      error: '目前處於離線狀態，PWA 可正常離線記帳，請恢復網路後再檢查更新。',
    }
  }

  try {
    // 背景自動檢查降級優先權 (priority: 'low')，避免與使用者前景互動競爭頻寬
    const data = await fetchRemoteVersionInfo({
      timeoutMs,
      lowPriority: !manual,
    })

    const remoteVersion = data.version || APP_VERSION
    const remoteBuildTime = data.buildTime || BUILD_TIME

    // 比對版號或建置時間是否有更新
    const hasUpdate =
      remoteVersion !== APP_VERSION ||
      (remoteBuildTime !== BUILD_TIME && Boolean(remoteBuildTime))

    return {
      hasUpdate,
      currentVersion: APP_VERSION,
      remoteVersion,
      currentBuildTime: BUILD_TIME,
      remoteBuildTime,
    }
  } catch (err: unknown) {
    const isAbort = err instanceof DOMException && err.name === 'AbortError'
    const errorMsg = isAbort
      ? '連線逾時，目前網路訊號不穩，請稍後再試。'
      : err instanceof Error
      ? err.message
      : '檢查更新失敗'

    if (manual) {
      console.warn('[Version] 手動檢查更新異常:', errorMsg)
    }
    return {
      ...defaultResult,
      error: errorMsg,
    }
  }
}

/**
 * 執行強制更新：
 * 0. 事前網路連通驗證（Pre-flight Check），防止離線或弱網時清空離線保護快取導致無法開啟
 * 1. 取消註冊所有 Service Worker
 * 2. 清除所有 Cache Storage
 * 3. 嚴格保留 localStorage 中的記帳資料（絕不刪除記帳資料）
 * 4. 繞過瀏覽器快取重新載入最新頁面
 */
export async function forceUpdateApp(): Promise<ForceUpdateResult> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      ok: false,
      reason: '目前處於離線狀態，為保護您的離線記帳快取，已暫停強制更新。請連線後再試！',
    }
  }

  // Pre-flight 實測伺服器與入口 HTML 是否真的可連通（防範弱網下清空 PWA 快取後重載失敗）
  try {
    await fetchRemoteVersionInfo({ timeoutMs: 3500, lowPriority: false })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const htmlResp = await fetch(`./index.html?_t=${Date.now()}`, {
        cache: 'reload',
        signal: controller.signal,
      })
      if (!htmlResp.ok) {
        throw new Error(`index.html 回應異常 (${htmlResp.status})`)
      }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return {
      ok: false,
      reason: '目前網路連線不穩，無法完整取得新版頁面。為保護離線快取不被清空，已取消強制更新！',
    }
  }

  try {
    // 1. 優先嘗試觸發 Service Worker 更新；僅清除應用程式快取，保留靜態圖示快取與離線 SW
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations()
      for (const registration of registrations) {
        await registration.update().catch(() => {})
        if (registration.waiting) {
          registration.waiting.postMessage({ type: 'SKIP_WAITING' })
        }
      }
    }

    // 2. 僅清除舊版應用程式與 legacy Workbox 快取，保留 ku-money-static-* 圖示快取
    if ('caches' in window) {
      const cacheNames = await caches.keys()
      for (const cacheName of cacheNames) {
        if (!cacheName.startsWith('ku-money-static-')) {
          await caches.delete(cacheName)
        }
      }
    }
  } catch (error) {
    console.error('[Version] 清除快取時發生錯誤:', error)
  }

  // 3. 附帶 timestamp 參數重新載入網頁，徹底避開快取
  const url = new URL(window.location.href)
  url.searchParams.set('reload_ts', Date.now().toString())
  window.location.replace(url.toString())
  return { ok: true }
}
