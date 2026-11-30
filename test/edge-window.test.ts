import type { EdgeWindowEdge } from '../src/lib/edge-window'
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEdgeWindow } from '../src/hooks/use-edge-window'
import { createEdgeWindowController } from '../src/lib/edge-window'

const bridge = vi.hoisted(() => ({
  bounds: { x: 800, y: 890, width: 150, height: 150 },
  moved: undefined as ((event: string) => void) | undefined,
  getBounds: vi.fn(),
  getDisplay: vi.fn(),
  setBounds: vi.fn(),
  show: vi.fn(),
  setAlwaysOnTop: vi.fn(),
  isDragging: vi.fn(),
}))
vi.mock('@widget-js/core', () => ({
  BrowserWindowApi: {
    EVENT_MOVED: 'moved',
    getBounds: bridge.getBounds,
    setBounds: bridge.setBounds,
    show: bridge.show,
    setAlwaysOnTop: bridge.setAlwaysOnTop,
    isDraggingWindow: bridge.isDragging,
  },
  DeviceApi: { getDisplayNearestPoint: bridge.getDisplay },
  Channel: { BROWSER_WINDOW: 'window' },
}))
vi.mock('../src/hooks/use-ipc-listener', () => ({
  useIpcListener: (_channel: string, callback: (event: string) => void) => { bridge.moved = callback },
}))

const cleanup = new Set<() => void>()
beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  bridge.bounds = { x: 800, y: 890, width: 150, height: 150 }
  bridge.getBounds.mockImplementation(async () => ({ ...bridge.bounds }))
  bridge.getDisplay.mockResolvedValue({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } })
  bridge.setBounds.mockImplementation(async (bounds) => { Object.assign(bridge.bounds, bounds) })
  bridge.isDragging.mockResolvedValue(false)
})
afterEach(() => {
  for (const dispose of cleanup) dispose()
  cleanup.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function setup(edge: EdgeWindowEdge = 'bottom', area = { x: 0, y: 0, width: 1920, height: 1040 }, duration = 240) {
  const bounds = { x: area.x + area.width - 150, y: area.y + area.height - 150, width: 150, height: 150 }
  const host = {
    getBounds: vi.fn(async () => ({ ...bounds })),
    getWorkArea: vi.fn(async (_point: { x: number, y: number }) => area),
    setBounds: vi.fn(async (value: typeof bounds) => { Object.assign(bounds, value) }),
    show: vi.fn(async () => {}),
    setAlwaysOnTop: vi.fn(async (_value: boolean) => {}),
    isDraggingWindow: vi.fn(async () => false),
  }
  const controller = createEdgeWindowController(host, { initialEdge: edge, duration })
  controller.activate()
  cleanup.add(controller.dispose)
  return { controller, host, bounds, area }
}

async function finish(action: Promise<void>) {
  await vi.advanceTimersByTimeAsync(350)
  await action
}

function renderHook(useHook: () => ReturnType<typeof useEdgeWindow>, strict = false) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let current!: ReturnType<typeof useEdgeWindow>
  function Harness() {
    current = useHook()
    return null
  }
  const rerender = () => act(() => root.render(strict
    ? createElement(StrictMode, null, createElement(Harness))
    : createElement(Harness)))
  const unmount = () => {
    if (cleanup.delete(unmount)) {
      act(() => root.unmount())
      container.remove()
    }
  }
  cleanup.add(unmount)
  rerender()
  return { get current() { return current }, rerender, unmount }
}

describe('edge window controller', () => {
  it.each(['left', 'right', 'top', 'bottom'] as const)('hides and restores the %s edge using a secondary display origin', async (edge) => {
    const { controller, host, bounds } = setup(edge, { x: -1920, y: 80, width: 1920, height: 1000 })
    await finish(controller.stickToEdge(edge))
    const visible = { ...bounds }
    await finish(controller.hide())
    expect(controller.getSnapshot().isShown).toBe(false)
    if (edge === 'left') { expect(bounds.x).toBe(-2064) }
    if (edge === 'right') { expect(bounds.x).toBe(-6) }
    if (edge === 'top') { expect(bounds.y).toBe(-64) }
    if (edge === 'bottom') { expect(bounds.y).toBe(1074) }
    await finish(controller.show())
    expect(bounds).toEqual(visible)
    expect(host.getWorkArea).toHaveBeenLastCalledWith({ x: visible.x + 75, y: visible.y + 75 })
    expect(host.setBounds.mock.calls.every(([value]) => value.width === 150 && value.height === 150)).toBe(true)
  })

  it('reverses a hide animation without losing the visible anchor', async () => {
    const { controller, host, bounds } = setup()
    controller.scheduleHide()
    await vi.advanceTimersByTimeAsync(2080)
    const interruptedY = bounds.y
    expect(interruptedY).toBeGreaterThan(890)
    expect(interruptedY).toBeLessThan(1034)
    host.setBounds.mockClear()
    await finish(controller.show())
    expect(bounds.y).toBe(890)
    expect(host.setBounds.mock.calls.every(([value]) => value.y <= interruptedY)).toBe(true)
    expect(controller.getSnapshot().isShown).toBe(true)
  })

  it('waits for outstanding IPC before processing a newer intent', async () => {
    const { controller, host, area } = setup('bottom', undefined, 0)
    const pending = deferred<typeof area>()
    host.getWorkArea.mockReturnValueOnce(pending.promise)
    const hidden = controller.hide()
    await vi.advanceTimersByTimeAsync(0)
    const shown = controller.show()
    expect(host.getWorkArea).toHaveBeenCalledTimes(1)
    pending.resolve(area)
    await Promise.all([hidden, shown])
    expect(host.setBounds).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().isShown).toBe(true)
  })

  it('stops after disposal during a host await, and keeps the queue across reactivation', async () => {
    const { controller, host, area } = setup('bottom', undefined, 0)
    const pending = deferred<typeof area>()
    host.getWorkArea.mockReturnValueOnce(pending.promise)
    const hidden = controller.hide()
    await vi.advanceTimersByTimeAsync(0)
    controller.dispose()
    controller.activate()
    const shown = controller.show()
    pending.resolve(area)
    await Promise.all([hidden, shown])
    expect(host.setBounds).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().isShown).toBe(true)
  })

  it('does not send more frames after disposal and clears scheduled work', async () => {
    const { controller, host } = setup()
    const pending = controller.hide()
    await vi.advanceTimersByTimeAsync(80)
    controller.dispose()
    const calls = host.setBounds.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    await pending
    expect(host.setBounds).toHaveBeenCalledTimes(calls)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['isDraggingWindow', 'getBounds', 'getWorkArea', 'show', 'setAlwaysOnTop', 'setBounds'] as const)('stops at the await boundary when disposed during %s', async (method) => {
    const { controller, host, bounds, area } = setup('bottom', undefined, 0)
    const pending = deferred<unknown>()
    host[method].mockReturnValueOnce(pending.promise as never)
    const shown = controller.show()
    await vi.advanceTimersByTimeAsync(0)
    controller.dispose()
    const calls = Object.values(host).reduce((count, fn) => count + fn.mock.calls.length, 0)
    pending.resolve(method === 'getBounds' ? bounds : method === 'getWorkArea' ? area : false)
    await shown
    expect(Object.values(host).reduce((count, fn) => count + fn.mock.calls.length, 0)).toBe(calls)
  })

  it('ignores self-generated moved events, including after hiding completes', async () => {
    const { controller, host } = setup('bottom', undefined, 0)
    await controller.hide()
    host.setBounds.mockClear()
    await controller.onMoved()
    expect(host.setBounds).not.toHaveBeenCalled()
    expect(controller.getSnapshot().isShown).toBe(false)
  })

  it.each([
    ['left', 10, 400, 0, 400],
    ['right', 1750, 400, 1770, 400],
    ['top', 700, 10, 700, 0],
    ['bottom', 700, 880, 700, 890],
  ] as const)('snaps an external move to %s and schedules hiding', async (edge, x, y, expectedX, expectedY) => {
    const { controller, bounds } = setup('bottom', undefined, 0)
    Object.assign(bounds, { x, y })
    await controller.onMoved()
    expect(bounds).toEqual({ x: expectedX, y: expectedY, width: 150, height: 150 })
    expect(controller.getSnapshot().edge).toBe(edge)
    await vi.advanceTimersByTimeAsync(2000)
    expect(controller.getSnapshot().isShown).toBe(false)
  })

  it('does not fight native dragging and rechecks dragging before every frame', async () => {
    const { controller, host, bounds } = setup()
    host.isDraggingWindow.mockResolvedValue(true)
    await controller.hide()
    expect(host.setBounds).not.toHaveBeenCalled()
    host.isDraggingWindow.mockResolvedValue(false)
    const hidden = controller.hide()
    await vi.advanceTimersByTimeAsync(80)
    host.isDraggingWindow.mockResolvedValue(true)
    const before = { ...bounds }
    await finish(hidden)
    expect(bounds).toEqual(before)
  })

  it('discards a hidden anchor when dragging interrupts animation, even without a final moved event', async () => {
    const { controller, host, bounds } = setup()
    const hidden = controller.hide()
    await vi.advanceTimersByTimeAsync(80)
    host.isDraggingWindow.mockResolvedValue(true)
    Object.assign(bounds, { x: -1000, y: 300 })
    await finish(hidden)
    expect(controller.getSnapshot().isShown).toBe(true)
    host.isDraggingWindow.mockResolvedValue(false)
    host.getWorkArea.mockResolvedValue({ x: -1920, y: 80, width: 1920, height: 1000 })
    await finish(controller.show())
    expect(host.getWorkArea).toHaveBeenLastCalledWith({ x: -925, y: 375 })
    expect(bounds).toEqual({ x: -1000, y: 930, width: 150, height: 150 })
  })

  it('cancels hiding when the automatic-hide predicate changes and allows manual showing', async () => {
    const { controller, host } = setup()
    let allowed = true
    controller.configure({ canAutoHide: () => allowed })
    const hidden = controller.hide()
    await vi.advanceTimersByTimeAsync(80)
    allowed = false
    const calls = host.setBounds.mock.calls.length
    await finish(hidden)
    expect(host.setBounds).toHaveBeenCalledTimes(calls)
    controller.scheduleHide()
    expect(vi.getTimerCount()).toBe(0)
    await finish(controller.show())
    expect(controller.getSnapshot().isShown).toBe(true)
  })

  it('rejects manual failures, reports them, and allows a later operation to recover', async () => {
    const { controller, host } = setup('bottom', undefined, 0)
    const onError = vi.fn()
    controller.configure({ duration: 0, onError })
    const error = new Error('IPC failed')
    host.getBounds.mockRejectedValueOnce(error)
    await expect(controller.hide()).rejects.toBe(error)
    expect(onError).toHaveBeenCalledWith(error)
    expect(controller.getSnapshot().error).toBe(error)
    await controller.show()
    expect(controller.getSnapshot().error).toBeUndefined()
  })

  it('reports automatic failures without leaving an unhandled rejection', async () => {
    const { controller, host } = setup('bottom', undefined, 0)
    const error = new Error('Window closed')
    host.getBounds.mockRejectedValueOnce(error)
    controller.scheduleHide()
    await vi.advanceTimersByTimeAsync(2000)
    expect(controller.getSnapshot().error).toBe(error)
  })

  it('preserves the original error when an onError observer throws', async () => {
    const { controller, host } = setup('bottom', undefined, 0)
    const error = new Error('Host failure')
    const onError = vi.fn(() => { throw new Error('Observer failed') })
    controller.configure({ duration: 0, onError })
    host.getBounds.mockRejectedValueOnce(error)
    await expect(controller.hide()).rejects.toBe(error)
    expect(controller.getSnapshot().error).toBe(error)
    const predicateError = new Error('Predicate failed')
    controller.configure({ onError, canAutoHide: () => { throw predicateError } })
    expect(() => controller.scheduleHide()).not.toThrow()
    expect(controller.getSnapshot().error).toBe(predicateError)
  })

  it('resetPosition is explicit and resets to the bottom center without animation', async () => {
    const { controller, host, bounds } = setup('left', { x: -1920, y: 80, width: 1920, height: 1000 })
    expect(host.getBounds).not.toHaveBeenCalled()
    await controller.resetPosition()
    expect(bounds).toEqual({ x: -1035, y: 930, width: 150, height: 150 })
    expect(controller.getSnapshot().edge).toBe('bottom')
  })
})

describe('useEdgeWindow', () => {
  it('does not reposition on mount and handles document enter/leave and native moves', async () => {
    const hook = renderHook(() => useEdgeWindow({ duration: 0, hideDelay: 100 }))
    expect(bridge.getBounds).not.toHaveBeenCalled()
    await act(async () => {
      document.dispatchEvent(new Event('mouseleave'))
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(hook.current.isShown).toBe(false)
    await act(async () => { document.dispatchEvent(new Event('mouseenter')) })
    expect(hook.current.isShown).toBe(true)
    expect(bridge.setBounds).toHaveBeenLastCalledWith({ x: 800, y: 890, width: 150, height: 150 }, false)
    bridge.bounds.x = 10
    bridge.bounds.y = 400
    await act(async () => { bridge.moved?.('moved') })
    expect(hook.current.edge).toBe('left')
  })

  it('survives StrictMode and removes timers/listeners on unmount', async () => {
    const hook = renderHook(() => useEdgeWindow({ duration: 0, hideDelay: 100 }), true)
    await act(async () => {
      document.dispatchEvent(new Event('mouseleave'))
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(bridge.setBounds).toHaveBeenCalledTimes(1)
    hook.unmount()
    document.dispatchEvent(new Event('mouseenter'))
    document.dispatchEvent(new Event('mouseleave'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(bridge.setBounds).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disables pending movement and uses updated callbacks without resetting the visible anchor', async () => {
    let enabled = true
    const onError = vi.fn()
    const hook = renderHook(() => useEdgeWindow({ duration: 240, enabled, onError }))
    let hidden!: Promise<void>
    await act(async () => {
      hidden = hook.current.hide()
      await vi.advanceTimersByTimeAsync(80)
    })
    enabled = false
    hook.rerender()
    const calls = bridge.setBounds.mock.calls.length
    await act(async () => {
      await hidden
      await hook.current.show()
    })
    expect(bridge.setBounds).toHaveBeenCalledTimes(calls)
    enabled = true
    hook.rerender()
    await act(async () => {
      const shown = hook.current.show()
      await vi.advanceTimersByTimeAsync(300)
      await shown
    })
    expect(bridge.bounds.y).toBe(890)
    expect(hook.current.isShown).toBe(true)
  })

  it.each([{ peekSize: 0 }, { hideDelay: -1 }, { duration: Number.NaN }])('rejects invalid options %j', (options) => {
    expect(() => renderHook(() => useEdgeWindow(options))).toThrow(RangeError)
  })
})
