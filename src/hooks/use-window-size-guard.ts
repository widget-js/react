import { BrowserWindowApi } from '@widget-js/core'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface UseWindowSizeGuardOptions {
  width: number
  height: number
  interval?: number
  stableSamples?: number
  enabled?: boolean
  onError?: (error: unknown) => void
}

export interface UseWindowSizeGuardReturn { error: unknown }

/** Restore fixed dimensions only after consecutive samples have the same position. */
export function useWindowSizeGuard(options: UseWindowSizeGuardOptions): UseWindowSizeGuardReturn {
  const { width, height, interval = 300, stableSamples = 3, enabled = true, onError } = options
  for (const [key, value] of [['width', width], ['height', height], ['stableSamples', stableSamples]] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) { throw new RangeError(`${key} must be a positive safe integer.`) }
  }
  if (!Number.isFinite(interval) || interval <= 0 || interval > 2_147_483_647) {
    throw new RangeError('interval must be between 0 (exclusive) and 2147483647 milliseconds.')
  }
  const [error, setError] = useState<unknown>()
  const onErrorRef = useRef(onError)
  // Keep one queue across option changes so old in-flight mutations settle first.
  const queueRef = useRef(Promise.resolve())
  useLayoutEffect(() => { onErrorRef.current = onError }, [onError])

  useEffect(() => {
    if (!enabled) { return }
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let previous: { x: number, y: number } | undefined
    let samples = 0

    async function check() {
      if (stopped) { return }
      try {
        const bounds = await BrowserWindowApi.getBounds()
        if (stopped) { return }
        if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) {
          throw new Error('The Widget.js host did not return valid window bounds.')
        }
        samples = previous?.x === bounds.x && previous?.y === bounds.y ? samples + 1 : 1
        previous = bounds
        if (samples < stableSamples) { return }
        const min = await BrowserWindowApi.getMinimumSize()
        if (stopped) { return }
        const max = await BrowserWindowApi.getMaximumSize()
        if (stopped) { return }
        if (!min || !max) { throw new Error('The Widget.js host did not return window size limits.') }
        if (min[0] !== width || min[1] !== height || max[0] !== width || max[1] !== height
          || bounds.width !== width || bounds.height !== height) {
          await BrowserWindowApi.setMinimumSize(0, 0)
          if (stopped) { return }
          await BrowserWindowApi.setMaximumSize(width, height)
          if (stopped) { return }
          await BrowserWindowApi.setSize(width, height, false)
          if (stopped) { return }
          await BrowserWindowApi.setMinimumSize(width, height)
          if (stopped) { return }
        }
        setError(undefined)
      }
      catch (error) {
        if (!stopped) {
          setError(error)
          onErrorRef.current?.(error)
        }
      }
      finally {
        if (!stopped) { timer = setTimeout(run, interval) }
      }
    }
    function run() {
      queueRef.current = queueRef.current.then(check).catch(() => {})
    }
    timer = setTimeout(run, interval)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [enabled, height, interval, stableSamples, width])

  return { error }
}
