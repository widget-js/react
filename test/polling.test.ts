import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePolling } from '../src/hooks/use-polling'

const cleanup = new Set<() => void>()

function renderHook<T>(useHook: () => T, strict = false) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let current: T
  function Harness() {
    current = useHook()
    return null
  }
  const render = () => act(() => root.render(strict
    ? createElement(StrictMode, null, createElement(Harness))
    : createElement(Harness)))
  const unmount = () => {
    if (cleanup.delete(unmount)) {
      act(() => root.unmount())
      container.remove()
    }
  }
  cleanup.add(unmount)
  render()
  return { get current() { return current }, rerender: render, unmount }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

async function advance(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
})

afterEach(() => {
  for (const unmount of cleanup) unmount()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('usePolling', () => {
  it('loads immediately and starts the next delay only after the request settles', async () => {
    const first = deferred<number>()
    const task = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(2)
    const hook = renderHook(() => usePolling(task, { interval: 1000 }))
    expect(hook.current.loading).toBe(true)
    expect(task).toHaveBeenCalledTimes(1)
    await advance(5000)
    expect(task).toHaveBeenCalledTimes(1)
    await act(async () => {
      first.resolve(1)
      await first.promise
    })
    expect(hook.current.data).toBe(1)
    expect(hook.current.loading).toBe(false)
    await advance(999)
    expect(task).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(task).toHaveBeenCalledTimes(2)
    expect(hook.current.data).toBe(2)
  })

  it('delays the first request when immediate is false', async () => {
    const task = vi.fn().mockResolvedValue('data')
    renderHook(() => usePolling(task, { interval: 1000, immediate: false }))
    expect(task).not.toHaveBeenCalled()
    await advance(1000)
    expect(task).toHaveBeenCalledTimes(1)
  })

  it('shares an in-flight refresh and resets the timer after a manual refresh', async () => {
    const pending = deferred<number>()
    const task = vi.fn<() => Promise<number>>().mockReturnValueOnce(pending.promise).mockResolvedValue(2)
    const hook = renderHook(() => usePolling(task, { interval: 1000, immediate: false }))
    await advance(500)
    let a!: Promise<number>
    let b!: Promise<number>
    act(() => {
      a = hook.current.refresh()
      b = hook.current.refresh()
    })
    expect(a).toBe(b)
    expect(task).toHaveBeenCalledTimes(1)
    await advance(500)
    expect(task).toHaveBeenCalledTimes(1)
    await act(async () => {
      pending.resolve(1)
      await a
    })
    await advance(999)
    expect(task).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(task).toHaveBeenCalledTimes(2)
  })

  it('stores automatic failures and retries, while manual failures still reject', async () => {
    const error = new Error('offline')
    const task = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(3).mockRejectedValueOnce(error)
    const hook = renderHook(() => usePolling(task, { interval: 1000 }))
    await advance()
    expect(hook.current.error).toBe(error)
    expect(hook.current.loading).toBe(false)
    await advance(1000)
    expect(hook.current.data).toBe(3)
    expect(hook.current.error).toBeUndefined()
    await act(async () => { await expect(hook.current.refresh()).rejects.toBe(error) })
    expect(hook.current.data).toBe(3)
    expect(hook.current.error).toBe(error)
  })

  it('allows manual requests when disabled and resumes automatic requests on enable', async () => {
    let enabled = false
    const task = vi.fn().mockResolvedValue(1)
    const hook = renderHook(() => usePolling(task, { interval: 1000, enabled }))
    await advance(5000)
    expect(task).not.toHaveBeenCalled()
    await act(async () => { await hook.current.refresh() })
    await advance(5000)
    expect(task).toHaveBeenCalledTimes(1)
    enabled = true
    hook.rerender()
    await advance()
    expect(task).toHaveBeenCalledTimes(2)
  })

  it('does not start hidden, pauses timers while hidden, and refreshes on return', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get')
    hidden.mockReturnValue(true)
    const task = vi.fn().mockResolvedValue(1)
    renderHook(() => usePolling(task, { interval: 1000 }))
    await advance(5000)
    expect(task).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(task).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(true)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await advance(5000)
    expect(task).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(task).toHaveBeenCalledTimes(2)
  })

  it('does not schedule hidden completions and can opt into polling while hidden', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get')
    const pending = deferred<number>()
    const task = vi.fn<() => Promise<number>>().mockReturnValueOnce(pending.promise).mockResolvedValue(2)
    let pauseWhenHidden = true
    const hook = renderHook(() => usePolling(task, { interval: 1000, pauseWhenHidden }))
    hidden.mockReturnValue(true)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => {
      pending.resolve(1)
      await pending.promise
    })
    await advance(5000)
    expect(task).toHaveBeenCalledTimes(1)
    pauseWhenHidden = false
    hook.rerender()
    await advance(1000)
    expect(task).toHaveBeenCalledTimes(3)
  })

  it('uses the latest callback without restarting for inline callback identities', async () => {
    let value = 1
    const hook = renderHook(() => {
      const snapshot = value
      return usePolling(async () => snapshot, { interval: 1000 })
    })
    await advance()
    expect(hook.current.data).toBe(1)
    const refresh = hook.current.refresh
    value = 2
    hook.rerender()
    await advance(999)
    expect(hook.current.data).toBe(1)
    expect(hook.current.refresh).toBe(refresh)
    await advance(1)
    expect(hook.current.data).toBe(2)
  })

  it('cleans up the previous interval when options change', async () => {
    let interval = 1000
    const task = vi.fn().mockResolvedValue(1)
    const hook = renderHook(() => usePolling(task, { interval, immediate: false }))
    await advance(500)
    interval = 2000
    hook.rerender()
    await advance(1999)
    expect(task).not.toHaveBeenCalled()
    await advance(1)
    expect(task).toHaveBeenCalledTimes(1)
  })

  it('does not restart timers after an in-flight request settles following disable or unmount', async () => {
    const pending = deferred<number>()
    const task = vi.fn().mockReturnValue(pending.promise)
    let enabled = true
    const hook = renderHook(() => usePolling(task, { interval: 1000, enabled }))
    enabled = false
    hook.rerender()
    hook.unmount()
    await act(async () => {
      pending.resolve(1)
      await pending.promise
    })
    await advance(5000)
    expect(task).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shares the initial request across StrictMode effect setup and cleanup', async () => {
    const task = vi.fn().mockResolvedValue(1)
    renderHook(() => usePolling(task, { interval: 1000 }), true)
    await advance()
    expect(task).toHaveBeenCalledTimes(1)
    await advance(1000)
    expect(task).toHaveBeenCalledTimes(2)
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])('rejects invalid interval %s', (interval) => {
    expect(() => renderHook(() => usePolling(async () => 1, { interval }))).toThrow(RangeError)
  })
})
