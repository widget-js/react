import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppBroadcast } from '../src/hooks/use-app-broadcast'
import { useReminderScheduler } from '../src/hooks/use-reminder-scheduler'

const host = vi.hoisted(() => ({
  add: vi.fn(),
  remove: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  send: vi.fn(),
  listeners: new Map<string, (...args: any[]) => void>(),
}))

vi.mock('@widget-js/core', () => ({
  ElectronApi: { addIpcListener: host.add, removeIpcListener: host.remove },
  BroadcastApi: { register: host.register, unregister: host.unregister },
  Channel: { BROADCAST: 'broadcast' },
  ElectronUtils: { hasElectronApi: () => true, getAPI: () => null },
  NotificationApi: { reminder: host.send },
}))

const cleanup = new Set<() => void>()

function renderHook<T>(useHook: () => T) {
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  let current: T
  function Harness() {
    current = useHook()
    return null
  }
  const unmount = () => {
    if (cleanup.delete(unmount)) {
      act(() => root.unmount())
      node.remove()
    }
  }
  cleanup.add(unmount)
  act(() => root.render(createElement(Harness)))
  return { get current() { return current }, unmount }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}

async function flushQueues() {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host.listeners.clear()
  host.add.mockReset().mockImplementation(async (channel, callback) => { host.listeners.set(channel, callback) })
  host.remove.mockReset().mockImplementation(async (channel) => { host.listeners.delete(channel) })
  host.register.mockReset().mockResolvedValue(undefined)
  host.unregister.mockReset().mockResolvedValue(undefined)
  host.send.mockReset().mockResolvedValue(undefined)
})

afterEach(async () => {
  for (const stop of cleanup) stop()
  await act(flushQueues)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('reminder scheduler with real host subscriptions', () => {
  it('waits for IPC installation and host event registration before sending', async () => {
    const ipcReady = deferred()
    const eventsReady = deferred()
    const order: string[] = []
    host.add.mockImplementationOnce(async (channel, callback) => {
      order.push('ipc-start')
      await ipcReady.promise
      host.listeners.set(channel, callback)
      order.push('ipc-ready')
    })
    host.register.mockImplementationOnce(async () => {
      order.push('events-start')
      await eventsReady.promise
      order.push('events-ready')
    })
    host.send.mockImplementationOnce(async () => { order.push('notify') })
    const hook = renderHook(useReminderScheduler)
    let shown!: Promise<void>
    act(() => { shown = hook.current.show('task', { message: 'Task', duration: -1 }) })
    await act(flushQueues)
    expect(host.register).not.toHaveBeenCalled()
    expect(host.send).not.toHaveBeenCalled()

    await act(async () => {
      ipcReady.resolve()
      await flushQueues()
    })
    expect(host.register).toHaveBeenCalledTimes(1)
    expect(host.send).not.toHaveBeenCalled()
    await act(async () => {
      eventsReady.resolve()
      await shown
    })
    expect(order).toEqual(['ipc-start', 'ipc-ready', 'events-start', 'events-ready', 'notify'])
    const notification = host.send.mock.calls[0][0]
    expect(host.register.mock.calls[0]).toEqual(expect.arrayContaining([
      notification.confirmBroadcast,
      notification.cancelBroadcast,
    ]))
  })

  it('isolates actions for simultaneous records and preserves unrelated broadcast subscriptions', async () => {
    const unrelated = vi.fn()
    const subscriber = renderHook(() => useAppBroadcast(['unrelated'], unrelated))
    const first = renderHook(useReminderScheduler)
    const second = renderHook(useReminderScheduler)
    const firstConfirm = vi.fn()
    const secondCancel = vi.fn()
    await act(async () => {
      await first.current.show('same-id', { message: 'First instance', duration: -1, onConfirm: firstConfirm })
      await second.current.show('same-id', { message: 'Second instance', duration: -1, onCancel: secondCancel })
    })
    const firstNotification = host.send.mock.calls[0][0]
    const secondNotification = host.send.mock.calls[1][0]
    expect(firstNotification.confirmBroadcast).not.toBe(secondNotification.confirmBroadcast)
    expect(host.add).toHaveBeenCalledTimes(1)

    await act(async () => {
      host.listeners.get('broadcast')?.({ event: firstNotification.confirmBroadcast })
      host.listeners.get('broadcast')?.({ event: firstNotification.confirmBroadcast })
      await flushQueues()
    })
    expect(firstConfirm).toHaveBeenCalledOnce()
    expect(secondCancel).not.toHaveBeenCalled()
    expect(first.current.activeIds).toEqual([])
    expect(second.current.activeIds).toEqual(['same-id'])
    expect(host.remove).not.toHaveBeenCalled()

    await act(async () => {
      host.listeners.get('broadcast')?.({ event: secondNotification.cancelBroadcast })
      await flushQueues()
    })
    expect(secondCancel).toHaveBeenCalledOnce()
    expect(second.current.activeIds).toEqual([])
    host.listeners.get('broadcast')?.({ event: 'unrelated' })
    expect(unrelated).toHaveBeenCalledExactlyOnceWith({ event: 'unrelated' })
    expect(host.remove).not.toHaveBeenCalled()
    subscriber.unmount()
    await act(flushQueues)
    expect(host.remove).toHaveBeenCalledExactlyOnceWith('broadcast')
  })

  it('supersedes an in-flight registration without sending or retaining the old record actions', async () => {
    const registration = deferred()
    host.register.mockReturnValueOnce(registration.promise)
    const hook = renderHook(useReminderScheduler)
    const oldConfirm = vi.fn()
    const newConfirm = vi.fn()
    let oldShown!: Promise<void>
    let newShown!: Promise<void>
    act(() => {
      oldShown = hook.current.show('record', { message: 'Old', duration: -1, onConfirm: oldConfirm })
    })
    await act(flushQueues)
    const oldEvents = [...host.register.mock.calls[0]]
    act(() => {
      newShown = hook.current.show('record', { message: 'New', duration: -1, onConfirm: newConfirm })
    })
    await act(async () => {
      registration.resolve()
      await Promise.all([oldShown, newShown])
    })
    expect(host.send).toHaveBeenCalledTimes(1)
    expect(host.send.mock.calls[0][0].message).toBe('New')
    expect(host.unregister.mock.calls.flat()).toEqual(expect.arrayContaining(oldEvents))
    const notification = host.send.mock.calls[0][0]
    await act(async () => {
      for (const event of oldEvents) host.listeners.get('broadcast')?.({ event })
      host.listeners.get('broadcast')?.({ event: notification.confirmBroadcast })
      await flushQueues()
    })
    expect(oldConfirm).not.toHaveBeenCalled()
    expect(newConfirm).toHaveBeenCalledOnce()
    expect(host.add).toHaveBeenCalledTimes(1)
    expect(host.remove).toHaveBeenCalledExactlyOnceWith('broadcast')
  })
})
