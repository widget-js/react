import { useCallback, useEffect, useRef } from 'react'
import { useAsyncTask } from './use-async-task'

export interface UsePollingOptions {
  /** Delay in milliseconds after a request settles; must be positive and finite. */
  interval: number
  /** Start immediately when automatic polling is enabled. Defaults to true. */
  immediate?: boolean
  /** Control automatic polling; refresh() remains available. Defaults to true. */
  enabled?: boolean
  /** Pause automatic polling while the document is hidden. Defaults to true. */
  pauseWhenHidden?: boolean
}

export interface UsePollingReturn<T> {
  data: T | undefined
  error: unknown
  loading: boolean
  /** Refresh now, sharing the in-flight request if one already exists. */
  refresh: () => Promise<T>
}

/**
 * Poll a read-only async source without overlapping requests. Automatic failures
 * are stored in error and retried after the interval; manual refresh rejects.
 * Inline callbacks are supported and changes apply to the next request.
 */
export function usePolling<T>(task: () => Promise<T>, options: UsePollingOptions): UsePollingReturn<T> {
  const { interval, immediate = true, enabled = true, pauseWhenHidden = true } = options
  if (!Number.isFinite(interval) || interval <= 0 || interval > 2_147_483_647) {
    throw new RangeError('Polling interval must be between 0 (exclusive) and 2147483647 milliseconds.')
  }

  const { execute, data, error, loading } = useAsyncTask(task)
  const inFlightRef = useRef<Promise<T> | null>(null)
  const clearTimerRef = useRef<() => void>(() => {})
  const scheduleRef = useRef<() => void>(() => {})

  const refresh = useCallback((): Promise<T> => {
    if (inFlightRef.current) {
      return inFlightRef.current
    }
    clearTimerRef.current()
    const request = execute()
    inFlightRef.current = request
    const finish = () => {
      inFlightRef.current = null
      scheduleRef.current()
    }
    // Handle both outcomes here without changing the promise returned to callers.
    void request.then(finish, finish)
    return request
  }, [execute])

  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const canPoll = () => enabled && (!pauseWhenHidden || typeof document === 'undefined' || !document.hidden)
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const run = () => {
      if (!stopped && canPoll()) {
        // execute stores the error; automatic attempts must not leak rejections.
        void refresh().catch(() => {})
      }
    }
    const schedule = () => {
      clearTimer()
      if (!stopped && canPoll() && !inFlightRef.current) {
        timer = setTimeout(run, interval)
      }
    }
    clearTimerRef.current = clearTimer
    scheduleRef.current = schedule

    const onVisibilityChange = () => {
      clearTimer()
      if (canPoll()) {
        run()
      }
    }
    if (pauseWhenHidden && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    if (immediate) {
      run()
    }
    else {
      schedule()
    }

    return () => {
      stopped = true
      clearTimer()
      clearTimerRef.current = () => {}
      scheduleRef.current = () => {}
      if (pauseWhenHidden && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [enabled, immediate, interval, pauseWhenHidden, refresh])

  return { data, error, loading, refresh }
}
