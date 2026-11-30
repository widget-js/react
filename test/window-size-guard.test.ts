import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWindowSizeGuard } from '../src/hooks/use-window-size-guard'

const host = vi.hoisted(() => ({
  getBounds: vi.fn(),
  getMinimumSize: vi.fn(),
  getMaximumSize: vi.fn(),
  setMinimumSize: vi.fn(),
  setMaximumSize: vi.fn(),
  setSize: vi.fn(),
}))
vi.mock('@widget-js/core', () => ({ BrowserWindowApi: host }))
const cleanup = new Set<() => void>()
let bounds: { x: number, y: number, width: number, height: number }
let min: number[]
let max: number[]
let mutations: string[]

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  bounds = { x: 10, y: 20, width: 150, height: 180 }
  min = [150, 180]
  max = [150, 180]
  mutations = []
  host.getBounds.mockImplementation(async () => ({ ...bounds }))
  host.getMinimumSize.mockImplementation(async () => [...min])
  host.getMaximumSize.mockImplementation(async () => [...max])
  host.setMinimumSize.mockImplementation(async (w, h) => {
    min = [w, h]
    mutations.push(`min:${w},${h}`)
  })
  host.setMaximumSize.mockImplementation(async (w, h) => {
    max = [w, h]
    mutations.push(`max:${w},${h}`)
  })
  host.setSize.mockImplementation(async (w, h) => {
    Object.assign(bounds, { width: w, height: h })
    mutations.push(`size:${w},${h}`)
  })
})
afterEach(() => {
  for (const dispose of cleanup) dispose()
  cleanup.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function renderHook(useHook: () => ReturnType<typeof useWindowSizeGuard>, strict = false) {
  const root = createRoot(document.createElement('div'))
  let current!: ReturnType<typeof useWindowSizeGuard>
  function Harness() {
    current = useHook()
    return null
  }
  const rerender = () => act(() => root.render(strict
    ? createElement(StrictMode, null, createElement(Harness))
    : createElement(Harness)))
  const unmount = () => {
    if (cleanup.delete(unmount)) { act(() => root.unmount()) }
  }
  cleanup.add(unmount)
  rerender()
  return { get current() { return current }, rerender, unmount }
}
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

describe('useWindowSizeGuard', () => {
  it('waits for three stable positions and restores min/max/size in the required order', async () => {
    renderHook(() => useWindowSizeGuard({ width: 150, height: 160 }))
    await advance(300)
    bounds.y = 30
    await advance(600)
    expect(host.setSize).not.toHaveBeenCalled()
    await advance(300)
    expect(mutations).toEqual(['min:0,0', 'max:150,160', 'size:150,160', 'min:150,160'])
    expect(host.setSize).toHaveBeenCalledWith(150, 160, false)
    await advance(900)
    expect(host.setSize).toHaveBeenCalledTimes(1)
    bounds.height = 180
    await advance(300)
    expect(host.setSize).toHaveBeenCalledTimes(2)
  })

  it('does not overlap asynchronous checks', async () => {
    const pending = deferred<typeof bounds>()
    host.getBounds.mockReturnValueOnce(pending.promise)
    renderHook(() => useWindowSizeGuard({ width: 150, height: 160, stableSamples: 1 }))
    await advance(3000)
    expect(host.getBounds).toHaveBeenCalledTimes(1)
    await act(async () => {
      pending.resolve(bounds)
      await pending.promise
    })
    expect(host.setSize).toHaveBeenCalledTimes(1)
    await advance(299)
    expect(host.getBounds).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(host.getBounds).toHaveBeenCalledTimes(2)
  })

  it('stops the old mutation chain after a parameter change and serializes the replacement', async () => {
    let width = 150
    const pending = deferred<void>()
    host.setMinimumSize.mockImplementationOnce(() => pending.promise)
    const hook = renderHook(() => useWindowSizeGuard({ width, height: 160, stableSamples: 1 }))
    await advance(300)
    width = 200
    hook.rerender()
    await advance(600)
    expect(host.getBounds).toHaveBeenCalledTimes(1)
    await act(async () => {
      pending.resolve()
      await pending.promise
    })
    expect(host.setMaximumSize).toHaveBeenCalledTimes(1)
    expect(host.setMaximumSize).toHaveBeenCalledWith(200, 160)
    expect(host.setSize).toHaveBeenCalledWith(200, 160, false)
  })

  it.each(['getBounds', 'getMinimumSize', 'getMaximumSize', 'setMinimumSize', 'setMaximumSize', 'setSize'] as const)('does no further IPC after unmount while %s is pending', async (method) => {
    const pending = deferred<unknown>()
    host[method].mockReturnValueOnce(pending.promise)
    const hook = renderHook(() => useWindowSizeGuard({ width: 150, height: 160, stableSamples: 1 }))
    await advance(300)
    hook.unmount()
    const totalBefore = Object.values(host).reduce((count, fn) => count + fn.mock.calls.length, 0)
    await act(async () => {
      pending.resolve(method === 'getBounds' ? bounds : method.startsWith('get') ? [150, 180] : undefined)
      await pending.promise
    })
    await advance(1000)
    expect(Object.values(host).reduce((count, fn) => count + fn.mock.calls.length, 0)).toBe(totalBefore)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports failures, retries, and clears the error after recovery', async () => {
    const error = new Error('IPC failed')
    host.getBounds.mockRejectedValueOnce(error)
    const onError = vi.fn()
    const hook = renderHook(() => useWindowSizeGuard({ width: 150, height: 160, stableSamples: 1, onError }))
    await advance(300)
    expect(hook.current.error).toBe(error)
    expect(onError).toHaveBeenCalledWith(error)
    await advance(300)
    expect(hook.current.error).toBeUndefined()
    expect(host.setSize).toHaveBeenCalledTimes(1)
  })

  it('supports disabled polling and StrictMode without duplicate checks', async () => {
    let enabled = false
    const hook = renderHook(() => useWindowSizeGuard({ width: 150, height: 160, stableSamples: 1, enabled }), true)
    await advance(3000)
    expect(host.getBounds).not.toHaveBeenCalled()
    enabled = true
    hook.rerender()
    await advance(300)
    expect(host.getBounds).toHaveBeenCalledTimes(1)
    enabled = false
    hook.rerender()
    await advance(3000)
    expect(host.getBounds).toHaveBeenCalledTimes(1)
  })

  it.each([{ width: 0 }, { height: 1.5 }, { stableSamples: 0 }, { interval: 0 }, { interval: Infinity }])('rejects invalid options %j', (options) => {
    expect(() => renderHook(() => useWindowSizeGuard({ width: 150, height: 160, ...options }))).toThrow(RangeError)
  })
})
