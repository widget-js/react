import { SystemApi } from '@widget-js/core'
import { useCallback, useEffect, useState } from 'react'
import { useAppBroadcast } from './use-app-broadcast'

/** Refresh the date on host date changes and page activation, without polling. */
export function useSystemDate(): Date {
  const [date, setDate] = useState(() => new Date())
  const refresh = useCallback(() => setDate(new Date()), [])
  useAppBroadcast([SystemApi.EVENT_DATE_CHANGED], refresh)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refresh()
      }
    }
    // Also catch up when React reconnects effects after an Activity was hidden.
    refresh()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refresh])

  return date
}
