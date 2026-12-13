import { useState, useEffect, useCallback, useRef } from 'react'
import {
  APP_VERSION,
  BUILD_TIME,
  checkForUpdates,
  forceUpdateApp,
} from '../utils/version'
import { useNotification } from '../context/NotificationContext'

// 自動背景檢查冷卻時間：10 分鐘內不重複發送請求，避免頻繁切換視窗造成無謂網路請求
const AUTO_CHECK_COOLDOWN_MS = 10 * 60 * 1000

export function useAppVersion() {
  const [isChecking, setIsChecking] = useState(false)
  const [hasUpdate, setHasUpdate] = useState(false)
  const [remoteVersion, setRemoteVersion] = useState<string>(APP_VERSION)
  const [remoteBuildTime, setRemoteBuildTime] = useState<string>(BUILD_TIME)
  const [lastCheckMessage, setLastCheckMessage] = useState<string | null>(null)
  const [isCheckError, setIsCheckError] = useState(false)
  const [isUpdating, setIsUpdating] = useState(false)

  const { showToast } = useNotification()
  const lastAutoCheckAtRef = useRef<number>(0)

  // 檢查更新函式
  const checkUpdate = useCallback(async (manual = false) => {
    if (!manual) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        return null
      }
      const now = Date.now()
      if (now - lastAutoCheckAtRef.current < AUTO_CHECK_COOLDOWN_MS) {
        return null
      }
      lastAutoCheckAtRef.current = now
    }

    setIsChecking(true)
    try {
      const res = await checkForUpdates({ manual, timeoutMs: manual ? 5000 : 3000 })

      if (res.error) {
        if (manual) {
          setIsCheckError(true)
          setLastCheckMessage(
            res.skippedOffline ? res.error : '檢查更新時連線不穩，請確認網路後再試。'
          )
        }
        return res
      }

      setHasUpdate(res.hasUpdate)
      setRemoteVersion(res.remoteVersion)
      setRemoteBuildTime(res.remoteBuildTime)

      if (manual) {
        setIsCheckError(false)
        if (res.hasUpdate) {
          setLastCheckMessage(`發現新版本 v${res.remoteVersion}！可點選強制更新。`)
        } else {
          setLastCheckMessage('目前已是最新版本！')
        }
      }
      return res
    } catch {
      if (manual) {
        setIsCheckError(true)
        setLastCheckMessage('檢查更新時發生連線錯誤，請稍後再試。')
      }
      return null
    } finally {
      setIsChecking(false)
    }
  }, [])

  // 強制更新函式（含離線保護攔截提示）
  const forceUpdate = useCallback(async () => {
    setIsUpdating(true)
    const result = await forceUpdateApp()
    if (!result.ok) {
      setIsUpdating(false)
      if (result.reason) {
        setIsCheckError(true)
        setLastCheckMessage(result.reason)
        showToast(result.reason, 'warning', 4500)
      }
    }
  }, [showToast])

  // 應用程式載入時與返回前景時在背景低干擾檢查更新
  useEffect(() => {
    let visibilityTimer: ReturnType<typeof setTimeout> | null = null

    const initialTimer = setTimeout(() => {
      void checkUpdate(false)
    }, 3000)

    // 當頁面切換回前台時，延遲 1.5 秒待行動網卡喚醒穩定後再依冷卻時間檢查
    const handleVisibility = () => {
      if (visibilityTimer !== null) {
        clearTimeout(visibilityTimer)
        visibilityTimer = null
      }
      if (document.visibilityState === 'visible') {
        visibilityTimer = setTimeout(() => {
          void checkUpdate(false)
        }, 1500)
      }
    }

    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      clearTimeout(initialTimer)
      if (visibilityTimer !== null) {
        clearTimeout(visibilityTimer)
      }
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [checkUpdate])

  return {
    currentVersion: APP_VERSION,
    buildTime: BUILD_TIME,
    isChecking,
    hasUpdate,
    remoteVersion,
    remoteBuildTime,
    lastCheckMessage,
    isCheckError,
    isUpdating,
    checkUpdate: () => checkUpdate(true),
    forceUpdate,
  }
}
