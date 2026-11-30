import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useReminderScheduler } from '../src/hooks/use-reminder-scheduler'

const host = vi.hoisted(() => ({ send: vi.fn(), available: vi.fn(), subscribe: vi.fn() }))
vi.mock('@widget-js/core', () => ({
  NotificationApi: { reminder: host.send },
  ElectronUtils: { hasElectronApi: host.available },
}))
vi.mock('../src/lib/host-subscriptions', () => ({ subscribeHostBroadcast: host.subscribe }))

const subscriptions: { events: readonly string[], callback: (event: { event: string }) => void, unsubscribe: ReturnType<typeof vi.fn> }[] = []
const cleanup = new Set<() => void>()
function renderHook(strict = false) {
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  let current!: ReturnType<typeof useReminderScheduler>
  const onError = vi.fn()
  function Harness() {
    current = useReminderScheduler({ onError })
    return null
  }
  const unmount = () => {
    if (cleanup.delete(unmount)) {
      act(() => root.unmount())
      node.remove()
    }
  }
  cleanup.add(unmount)
  act(() => root.render(strict ? createElement(StrictMode, null, createElement(Harness)) : createElement(Harness)))
  return { get current() { return current }, unmount, onError }
}
function deferred() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-13T00:00:00Z'))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  subscriptions.length = 0
  host.available.mockReturnValue(true)
  host.send.mockResolvedValue(undefined)
  host.subscribe.mockImplementation((events, callback) => {
    const unsubscribe = vi.fn()
    subscriptions.push({ events, callback, unsubscribe })
    return { ready: Promise.resolve(), unsubscribe }
  })
})
afterEach(() => {
  for (const stop of cleanup) stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useReminderScheduler', () => {
  it('does not schedule or notify merely by mounting, including StrictMode', () => {
    const hook = renderHook(true)
    expect(host.send).not.toHaveBeenCalled()
    expect(host.subscribe).not.toHaveBeenCalled()
    expect(hook.current.activeIds).toEqual([])
  })

  it('waits for action registration before notifying the host', async () => {
    const ready = deferred()
    host.subscribe.mockReturnValueOnce({ ready: ready.promise, unsubscribe: vi.fn() })
    const hook = renderHook()
    let shown!: Promise<void>
    act(() => { shown = hook.current.show('one', { message: 'Task', duration: 30000 }) })
    expect(host.send).not.toHaveBeenCalled()
    expect(hook.current.activeIds).toEqual(['one'])
    await act(async () => {
      ready.resolve()
      await shown
    })
    expect(host.send).toHaveBeenCalledWith(expect.objectContaining({ message: 'Task', duration: 30000 }))
  })

  it('correlates simultaneous reminder actions with their own records and invokes each only once', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const cancelled = vi.fn()
    const hook = renderHook()
    await act(async () => {
      await hook.current.show('first', { message: 'First', onConfirm: first })
      await hook.current.show('second', { message: 'Second', onConfirm: second, onCancel: cancelled })
    })
    const a = host.send.mock.calls[0][0]
    const b = host.send.mock.calls[1][0]
    expect(a.confirmBroadcast).not.toBe(b.confirmBroadcast)
    await act(async () => {
      subscriptions[0].callback({ event: a.confirmBroadcast })
      subscriptions[0].callback({ event: a.confirmBroadcast })
      subscriptions[1].callback({ event: b.cancelBroadcast })
    })
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(hook.current.activeIds).toEqual([])
    expect(subscriptions.every(s => s.unsubscribe.mock.calls.length === 1)).toBe(true)
  })

  it('replaces timers by ID and invalidates actions from the previous displayed reminder', async () => {
    const oldConfirm = vi.fn()
    const hook = renderHook()
    await act(async () => { await hook.current.show('task', { message: 'Old', onConfirm: oldConfirm }) })
    const old = host.send.mock.calls[0][0]
    act(() => {
      hook.current.schedule('task', Date.now() + 1000, { message: 'New' })
      hook.current.schedule('task', Date.now() + 2000, { message: 'Newest' })
    })
    await act(async () => { subscriptions[0].callback({ event: old.confirmBroadcast }) })
    expect(oldConfirm).not.toHaveBeenCalled()
    await advance(1999)
    expect(host.send).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(host.send).toHaveBeenCalledTimes(2)
    expect(host.send.mock.calls[1][0].message).toBe('Newest')
  })

  it('cancels while subscription registration is pending without sending', async () => {
    const ready = deferred()
    const unsubscribe = vi.fn()
    host.subscribe.mockReturnValueOnce({ ready: ready.promise, unsubscribe })
    const hook = renderHook()
    let shown!: Promise<void>
    act(() => {
      shown = hook.current.show('task', { message: 'Task' })
      hook.current.cancel('task')
    })
    await act(async () => {
      ready.resolve()
      await shown
    })
    expect(host.send).not.toHaveBeenCalled()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('supports deadlines beyond the browser timer limit without firing early', async () => {
    const hook = renderHook()
    const delay = 2_147_483_647 + 60000
    act(() => hook.current.schedule('later', Date.now() + delay, { message: 'Later' }))
    await advance(60000)
    expect(host.send).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + delay)
    await advance(60000)
    expect(host.send).toHaveBeenCalledOnce()
  })

  it('uses real timestamps after sleep or a clock jump and delivers overdue requests', async () => {
    const hook = renderHook()
    act(() => hook.current.schedule('task', new Date(Date.now() + 1000), { message: 'Due' }))
    vi.setSystemTime(Date.now() + 10000)
    await advance(1000)
    expect(host.send).toHaveBeenCalledOnce()
    await act(async () => hook.current.schedule('past', Date.now() - 1, { message: 'Past' }))
    expect(host.send).toHaveBeenCalledTimes(2)
  })

  it('rechecks queued deadlines on focus without duplicating in-flight sends', async () => {
    const ready = deferred()
    host.subscribe.mockReturnValueOnce({ ready: ready.promise, unsubscribe: vi.fn() })
    const hook = renderHook()
    act(() => hook.current.schedule('task', Date.now() + 600000, { message: 'Task' }))
    vi.setSystemTime(Date.now() + 700000)
    act(() => {
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('focus'))
    })
    expect(host.subscribe).toHaveBeenCalledTimes(1)
    expect(host.send).not.toHaveBeenCalled()
    await act(async () => { ready.resolve() })
    expect(host.send).toHaveBeenCalledTimes(1)
  })

  it('catches forward clock changes during a long active wait within one minute', async () => {
    const hook = renderHook()
    act(() => hook.current.schedule('task', Date.now() + 600000, { message: 'Task' }))
    vi.setSystemTime(Date.now() + 700000)
    await advance(60000)
    expect(host.send).toHaveBeenCalledTimes(1)
  })

  it('expires action listeners without pretending the user cancelled', async () => {
    const onCancel = vi.fn()
    const hook = renderHook()
    await act(async () => { await hook.current.show('task', { message: 'Task', duration: 1000, onCancel }) })
    await advance(1000)
    expect(hook.current.activeIds).toEqual([])
    expect(subscriptions[0].unsubscribe).toHaveBeenCalledOnce()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('keeps persistent reminders until clear and removes all scheduled work on unmount', async () => {
    const hook = renderHook()
    await act(async () => { await hook.current.show('persistent', { message: 'Stay', duration: -1 }) })
    await advance(10000)
    expect(hook.current.activeIds).toEqual(['persistent'])
    act(() => {
      hook.current.schedule('future', Date.now() + 1000, { message: 'Later' })
      hook.current.clear()
    })
    expect(hook.current.activeIds).toEqual([])
    act(() => hook.current.schedule('other', Date.now() + 1000, { message: 'Other' }))
    hook.unmount()
    await advance(10000)
    expect(host.send).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports registration and host failures, rejects manual calls and cleans up', async () => {
    const error = new Error('host failed')
    const hook = renderHook()
    host.subscribe.mockReturnValueOnce({ ready: Promise.reject(error), unsubscribe: vi.fn() })
    await act(async () => { await expect(hook.current.show('task', { message: 'Task' })).rejects.toBe(error) })
    expect(hook.current.error).toBe(error)
    expect(hook.current.activeIds).toEqual([])
    host.send.mockRejectedValueOnce(error)
    await act(async () => hook.current.schedule('auto', Date.now(), { message: 'Auto' }))
    expect(hook.onError).toHaveBeenCalledTimes(2)
    expect(hook.current.activeIds).toEqual([])
    expect(subscriptions[0].unsubscribe).toHaveBeenCalledOnce()
  })

  it('records errors thrown by asynchronous action callbacks', async () => {
    const error = new Error('save failed')
    const hook = renderHook()
    await act(async () => {
      await hook.current.show('task', {
        message: 'Task',
        onConfirm: async () => { throw error },
      })
    })
    await act(async () => { subscriptions[0].callback({ event: host.send.mock.calls[0][0].confirmBroadcast }) })
    expect(hook.current.error).toBe(error)
    expect(hook.onError).toHaveBeenCalledWith(error)
  })

  it('fails explicitly outside the host and validates IDs, dates and durations', async () => {
    const hook = renderHook()
    host.available.mockReturnValue(false)
    await act(async () => { await expect(hook.current.show('task', { message: 'Task' })).rejects.toThrow('Widget.js host') })
    expect(host.subscribe).not.toHaveBeenCalled()
    expect(() => hook.current.schedule('', Date.now(), { message: 'Task' })).toThrow(TypeError)
    expect(() => hook.current.schedule('task', new Date('invalid'), { message: 'Task' })).toThrow(RangeError)
    expect(() => hook.current.schedule('task', Date.now(), { message: 'Task', duration: Number.NaN })).toThrow(RangeError)
  })
})
