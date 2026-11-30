import { act, createElement, StrictMode, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppBroadcast } from '../src/hooks/use-app-broadcast'
import { useIpcListener } from '../src/hooks/use-ipc-listener'
import { useSystemDate } from '../src/hooks/use-system-date'
import { useWidget } from '../src/hooks/use-widget'
import { subscribeHostBroadcast, subscribeHostIpc } from '../src/lib/host-subscriptions'

const host = vi.hoisted(() => ({
  add: vi.fn(),
  remove: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
  getAPI: vi.fn(),
  listeners: new Map<string, (...args: any[]) => void>(),
  subscribe: undefined as undefined | ((channel: string, callback: (...args: any[]) => void) => Promise<() => void>),
}))

vi.mock('@widget-js/core', () => ({
  ElectronApi: {
    addIpcListener: host.add,
    removeIpcListener: host.remove,
    get subscribeIpc() { return host.subscribe },
  },
  ElectronUtils: { getAPI: host.getAPI },
  BroadcastApi: { register: host.register, unregister: host.unregister },
  Channel: { BROADCAST: 'broadcast' },
  SystemApi: { EVENT_DATE_CHANGED: 'system-date-changed' },
  AppApi: { EVENT_LANGUAGE_CHANGED: 'app-language-changed' },
  WidgetApi: { EVENT_DATA_CHANGED: 'widget-data-changed' },
  DeployMode: { OVERLAP: 'overlap' },
}))
vi.mock('../src/hooks/use-widget-params', () => ({ useWidgetParams: () => ({ id: '', mode: 'normal' }) }))
vi.mock('../src/hooks/use-widget-theme', () => ({ useWidgetTheme: () => ({ widgetTheme: {} }) }))
vi.mock('../src/hooks/use-widget-size', () => ({ useWidgetSize: () => ({ width: 100, height: 100, sizeStyle: {} }) }))
vi.mock('../src/hooks/use-default-overlap-context-menu', () => ({ useDefaultOverlapContextMenu: () => {} }))

const cleanup = new Set<() => void>()

function track<T extends { unsubscribe: () => void }>(subscription: T): T {
  cleanup.add(subscription.unsubscribe)
  return subscription
}

function renderHook<T>(useHook: () => T, strictMode = false) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let current: T

  function Harness() {
    current = useHook()
    return null
  }

  const render = () => act(() => root.render(strictMode
    ? createElement(StrictMode, null, createElement(Harness))
    : createElement(Harness)))
  const unmount = () => {
    if (!cleanup.delete(unmount)) {
      return
    }
    act(() => root.unmount())
    container.remove()
  }
  cleanup.add(unmount)
  render()
  return { get current() { return current }, rerender: render, unmount }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}

async function flushQueues() {
  for (let i = 0; i < 30; i++) {
    await Promise.resolve()
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host.listeners.clear()
  host.subscribe = undefined
  host.getAPI.mockReset().mockReturnValue({ addIpcListener: host.add, removeIpcListener: host.remove })
  host.add.mockReset().mockImplementation(async (channel, callback) => { host.listeners.set(channel, callback) })
  host.remove.mockReset().mockImplementation(async (channel) => { host.listeners.delete(channel) })
  host.register.mockReset().mockResolvedValue(undefined)
  host.unregister.mockReset().mockResolvedValue(undefined)
})

afterEach(async () => {
  for (const dispose of cleanup) {
    dispose()
  }
  cleanup.clear()
  await act(flushQueues)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('shared IPC listeners', () => {
  it('uses isolated subscriptions with newer core without removing other bridge listeners', async () => {
    const externalCallback = vi.fn()
    const bridgeListeners = new Set<(...args: any[]) => void>([externalCallback])
    const dispose = vi.fn()
    const subscribe = vi.fn(async (_channel, callback) => {
      bridgeListeners.add(callback)
      return () => {
        dispose()
        bridgeListeners.delete(callback)
      }
    })
    host.subscribe = subscribe
    const firstCallback = vi.fn()
    const secondCallback = vi.fn()
    const first = track(subscribeHostIpc('isolated', firstCallback))
    const second = track(subscribeHostIpc('isolated', secondCallback))
    await Promise.all([first.ready, second.ready])

    for (const listener of bridgeListeners) {
      listener('before-unmount')
    }
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(firstCallback).toHaveBeenCalledExactlyOnceWith('before-unmount')
    expect(secondCallback).toHaveBeenCalledExactlyOnceWith('before-unmount')
    first.unsubscribe()
    await flushQueues()
    expect(dispose).not.toHaveBeenCalled()
    second.unsubscribe()
    second.unsubscribe()
    await flushQueues()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(bridgeListeners).toEqual(new Set([externalCallback]))
    expect(host.add).not.toHaveBeenCalled()
    expect(host.remove).not.toHaveBeenCalled()
    expect(host.getAPI).not.toHaveBeenCalled()
  })

  it('uses a new host directly when the installed core lacks subscribeIpc', async () => {
    const dispose = vi.fn()
    const bridge = {
      listeners: new Set<(...args: any[]) => void>(),
      subscribeIpc(_channel: string, callback: (...args: any[]) => void) {
        expect(this).toBe(bridge)
        this.listeners.add(callback)
        return () => {
          dispose()
          this.listeners.delete(callback)
        }
      },
    }
    host.getAPI.mockReturnValue(bridge)
    const callback = vi.fn()
    const subscription = track(subscribeHostIpc('new-host-old-core', callback))
    await subscription.ready
    for (const listener of bridge.listeners) {
      listener('event')
    }
    expect(callback).toHaveBeenCalledExactlyOnceWith('event')
    subscription.unsubscribe()
    await flushQueues()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(bridge.listeners.size).toBe(0)
    expect(host.add).not.toHaveBeenCalled()
    expect(host.remove).not.toHaveBeenCalled()
  })

  it('disposes a newer-core subscription that finishes registering after cancellation', async () => {
    const pending = deferred()
    const dispose = vi.fn()
    host.subscribe = vi.fn(async () => {
      await pending.promise
      return dispose
    })
    const subscription = track(subscribeHostIpc('isolated-pending', vi.fn()))
    await flushQueues()
    subscription.unsubscribe()
    pending.resolve()
    await subscription.ready
    await flushQueues()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(host.remove).not.toHaveBeenCalled()
  })

  it('shares one bridge listener and only removes it when the last hook unmounts', async () => {
    const firstCallback = vi.fn()
    const secondCallback = vi.fn()
    const first = renderHook(() => useIpcListener('shared', firstCallback))
    const second = renderHook(() => useIpcListener('shared', secondCallback))
    await act(flushQueues)

    expect(host.add).toHaveBeenCalledTimes(1)
    host.listeners.get('shared')?.('first', 1)
    expect(firstCallback).toHaveBeenCalledWith('first', 1)
    expect(secondCallback).toHaveBeenCalledWith('first', 1)
    first.unmount()
    await act(flushQueues)
    expect(host.remove).not.toHaveBeenCalled()
    host.listeners.get('shared')?.('second', 2)
    expect(firstCallback).toHaveBeenCalledTimes(1)
    expect(secondCallback).toHaveBeenCalledTimes(2)

    second.unmount()
    await act(flushQueues)
    expect(host.remove).toHaveBeenCalledExactlyOnceWith('shared')
  })

  it('uses the latest inline callback without reinstalling the bridge listener', async () => {
    const callback = vi.fn()
    let label = 'first'
    const hook = renderHook(() => {
      const committedLabel = label
      useIpcListener('inline', value => callback(committedLabel, value))
    })
    await act(flushQueues)
    label = 'next'
    hook.rerender()
    await act(flushQueues)
    host.listeners.get('inline')?.(42)
    expect(callback).toHaveBeenCalledExactlyOnceWith('next', 42)
    expect(host.add).toHaveBeenCalledTimes(1)
    expect(host.remove).not.toHaveBeenCalled()
  })

  it('stops old-channel events before updating the callback for a new channel', async () => {
    let channel = 'old-channel'
    const callback = vi.fn()
    const hook = renderHook(() => {
      const committedChannel = channel
      useIpcListener(committedChannel, value => callback(committedChannel, value))
      useLayoutEffect(() => {
        if (committedChannel === 'new-channel') {
          host.listeners.get('old-channel')?.('during-commit')
        }
      }, [committedChannel])
    })
    await act(flushQueues)
    channel = 'new-channel'
    hook.rerender()
    await act(flushQueues)
    expect(callback).not.toHaveBeenCalled()
    expect(host.listeners.has('old-channel')).toBe(false)
    host.listeners.get('new-channel')?.('after-commit')
    expect(callback).toHaveBeenCalledExactlyOnceWith('new-channel', 'after-commit')
  })

  it('keeps StrictMode registration balanced', async () => {
    const callback = vi.fn()
    const hook = renderHook(() => useIpcListener('strict', callback), true)
    await act(flushQueues)
    host.listeners.get('strict')?.('event')
    expect(callback).toHaveBeenCalledExactlyOnceWith('event')
    expect(host.add).toHaveBeenCalledTimes(1)
    hook.unmount()
    await act(flushQueues)
    expect(host.remove).toHaveBeenCalledExactlyOnceWith('strict')
  })

  it('retains a new subscriber while an earlier registration is pending', async () => {
    const pending = deferred()
    host.add.mockImplementationOnce(async (channel, callback) => {
      await pending.promise
      host.listeners.set(channel, callback)
    })
    const first = track(subscribeHostIpc('pending-add', vi.fn()))
    await flushQueues()
    first.unsubscribe()
    const callback = vi.fn()
    const next = track(subscribeHostIpc('pending-add', callback))
    pending.resolve()
    await next.ready
    await first.ready
    host.listeners.get('pending-add')?.('ready')
    expect(callback).toHaveBeenCalledExactlyOnceWith('ready')
    expect(host.add).toHaveBeenCalledTimes(1)
    expect(host.remove).not.toHaveBeenCalled()
  })

  it('waits for removal to finish before installing a replacement listener', async () => {
    const first = track(subscribeHostIpc('pending-remove', vi.fn()))
    await first.ready
    const pending = deferred()
    host.remove.mockImplementationOnce(async (channel) => {
      await pending.promise
      host.listeners.delete(channel)
    })
    first.unsubscribe()
    await flushQueues()
    const callback = vi.fn()
    const next = track(subscribeHostIpc('pending-remove', callback))
    await flushQueues()
    expect(host.add).toHaveBeenCalledTimes(1)
    pending.resolve()
    await next.ready
    expect(host.add).toHaveBeenCalledTimes(2)
    host.listeners.get('pending-remove')?.('ready')
    expect(callback).toHaveBeenCalledExactlyOnceWith('ready')
  })

  it('reports registration failures and allows a later subscriber to retry', async () => {
    const error = new Error('Bridge unavailable')
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    host.add.mockRejectedValueOnce(error)
    const first = track(subscribeHostIpc('recover', vi.fn()))
    await expect(first.ready).rejects.toBe(error)
    const next = track(subscribeHostIpc('recover', vi.fn()))
    await expect(next.ready).resolves.toBeUndefined()
    expect(host.add).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenCalled()
  })

  it('skips a subscriber removed by an earlier callback during the same dispatch', async () => {
    let removeSecond = () => {}
    const first = track(subscribeHostIpc('unsubscribe-during-dispatch', () => removeSecond()))
    const secondCallback = vi.fn()
    const second = track(subscribeHostIpc('unsubscribe-during-dispatch', secondCallback))
    removeSecond = second.unsubscribe
    await Promise.all([first.ready, second.ready])
    host.listeners.get('unsubscribe-during-dispatch')?.('event')
    expect(secondCallback).not.toHaveBeenCalled()
  })

  it('handles a rejected async subscriber without disrupting other listeners', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    const first = track(subscribeHostBroadcast(['callback-rejection'], async () => { throw new Error('Async callback failed') }))
    const callback = vi.fn()
    const second = track(subscribeHostBroadcast(['callback-rejection'], callback))
    await Promise.all([first.ready, second.ready])
    const event = { event: 'callback-rejection' }
    host.listeners.get('broadcast')?.(event)
    await flushQueues()
    expect(callback).toHaveBeenCalledExactlyOnceWith(event)
    expect(report).toHaveBeenCalled()
  })

  it('does not let one throwing subscriber prevent other callbacks', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    const first = track(subscribeHostIpc('callback-error', () => { throw new Error('Bad callback') }))
    const callback = vi.fn()
    const second = track(subscribeHostIpc('callback-error', callback))
    await Promise.all([first.ready, second.ready])
    host.listeners.get('callback-error')?.('event')
    expect(callback).toHaveBeenCalledExactlyOnceWith('event')
    expect(report).toHaveBeenCalled()
  })
})

describe('shared broadcast registrations', () => {
  it('deduplicates event values and keeps shared events registered until their last subscriber leaves', async () => {
    const firstCallback = vi.fn()
    const secondCallback = vi.fn()
    const first = track(subscribeHostBroadcast(['shared-event', 'first-event', 'shared-event'], firstCallback))
    const second = track(subscribeHostBroadcast(['shared-event'], secondCallback))
    await Promise.all([first.ready, second.ready])
    expect(host.register).toHaveBeenCalledExactlyOnceWith('first-event', 'shared-event')
    expect(host.add).toHaveBeenCalledTimes(1)
    const event = { event: 'shared-event', payload: 1 }
    host.listeners.get('broadcast')?.(event)
    expect(firstCallback).toHaveBeenCalledExactlyOnceWith(event)
    expect(secondCallback).toHaveBeenCalledExactlyOnceWith(event)

    first.unsubscribe()
    first.unsubscribe()
    await flushQueues()
    expect(host.unregister).toHaveBeenCalledExactlyOnceWith('first-event')
    host.listeners.get('broadcast')?.(event)
    expect(firstCallback).toHaveBeenCalledTimes(1)
    expect(secondCallback).toHaveBeenCalledTimes(2)
    second.unsubscribe()
    await flushQueues()
    expect(host.unregister).toHaveBeenLastCalledWith('shared-event')
    expect(host.remove).toHaveBeenCalledExactlyOnceWith('broadcast')
  })

  it('keeps equal event arrays stable and updates inline callbacks', async () => {
    let events = ['b', 'a', 'a']
    let label = 'old'
    const callback = vi.fn()
    const hook = renderHook(() => {
      const committedLabel = label
      useAppBroadcast(events, event => callback(committedLabel, event))
    })
    await act(flushQueues)
    events = ['a', 'b']
    label = 'new'
    hook.rerender()
    await act(flushQueues)
    const event = { event: 'a' }
    host.listeners.get('broadcast')?.(event)
    host.listeners.get('broadcast')?.({ event: 'unrelated' })
    expect(callback).toHaveBeenCalledExactlyOnceWith('new', event)
    expect(host.register).toHaveBeenCalledExactlyOnceWith('a', 'b')
    expect(host.unregister).not.toHaveBeenCalled()
    expect(host.remove).not.toHaveBeenCalled()
  })

  it('resolves ready only after IPC and event registration both finish', async () => {
    const addPending = deferred()
    const registerPending = deferred()
    host.add.mockImplementationOnce(async (channel, callback) => {
      await addPending.promise
      host.listeners.set(channel, callback)
    })
    host.register.mockReturnValueOnce(registerPending.promise)
    const subscription = track(subscribeHostBroadcast(['ordered-ready'], vi.fn()))
    const ready = vi.fn()
    void subscription.ready.then(ready)
    await flushQueues()
    expect(host.register).not.toHaveBeenCalled()
    addPending.resolve()
    await flushQueues()
    expect(host.register).toHaveBeenCalledExactlyOnceWith('ordered-ready')
    expect(ready).not.toHaveBeenCalled()
    registerPending.resolve()
    await subscription.ready
    expect(ready).toHaveBeenCalledOnce()
  })

  it('serializes an unsubscribe during an unfinished host registration', async () => {
    const pending = deferred()
    const calls: string[] = []
    host.register.mockImplementationOnce(async () => {
      calls.push('register-start')
      await pending.promise
      calls.push('register-end')
    })
    host.unregister.mockImplementationOnce(async () => { calls.push('unregister') })
    const subscription = track(subscribeHostBroadcast(['late-register'], vi.fn()))
    await flushQueues()
    subscription.unsubscribe()
    await flushQueues()
    expect(host.unregister).not.toHaveBeenCalled()
    pending.resolve()
    await subscription.ready
    await flushQueues()
    expect(calls).toEqual(['register-start', 'register-end', 'unregister'])
  })

  it('recovers the shared event queue after a registration rejection', async () => {
    const error = new Error('Host registration failed')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    host.register.mockRejectedValueOnce(error)
    const first = track(subscribeHostBroadcast(['retry-event'], vi.fn()))
    await expect(first.ready).rejects.toBe(error)
    const next = track(subscribeHostBroadcast(['retry-event'], vi.fn()))
    await expect(next.ready).resolves.toBeUndefined()
    expect(host.register).toHaveBeenCalledTimes(2)
  })

  it('keeps an empty event subscription a no-op', async () => {
    const empty = track(subscribeHostBroadcast([], vi.fn()))
    await empty.ready
    empty.unsubscribe()
    await flushQueues()
    expect(host.add).not.toHaveBeenCalled()
    expect(host.register).not.toHaveBeenCalled()
  })

  it('does not mutate the events array supplied to useWidget', async () => {
    const events = Object.freeze(['custom', 'custom']) as unknown as string[]
    const hook = renderHook(() => useWidget({ useBroadcastEvent: events }))
    await act(flushQueues)
    hook.rerender()
    await act(flushQueues)
    expect(events).toEqual(['custom', 'custom'])
    expect(host.register).toHaveBeenCalledExactlyOnceWith('app-language-changed', 'custom', 'widget-data-changed')
  })
})

describe('useSystemDate', () => {
  it('reads the current clock for host date changes without creating a polling timer', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-13T12:00:00Z'))
    const hook = renderHook(useSystemDate)
    await act(flushQueues)
    expect(hook.current.toISOString()).toBe('2026-11-13T12:00:00.000Z')
    const timers = vi.getTimerCount()
    vi.setSystemTime(new Date('2026-11-15T09:30:00Z'))
    act(() => host.listeners.get('broadcast')?.({ event: 'system-date-changed', payload: 'ignored payload' }))
    expect(hook.current.toISOString()).toBe('2026-11-15T09:30:00.000Z')
    expect(vi.getTimerCount()).toBe(timers)
  })

  it('catches up on focus and visible-page restoration and removes both listeners', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-13T00:00:00Z'))
    const removeWindow = vi.spyOn(window, 'removeEventListener')
    const removeDocument = vi.spyOn(document, 'removeEventListener')
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const hook = renderHook(useSystemDate)
    await act(flushQueues)
    vi.setSystemTime(new Date('2026-11-14T00:00:00Z'))
    act(() => window.dispatchEvent(new Event('focus')))
    expect(hook.current.toISOString()).toBe('2026-11-14T00:00:00.000Z')
    vi.setSystemTime(new Date('2026-11-16T00:00:00Z'))
    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(hook.current.toISOString()).toBe('2026-11-14T00:00:00.000Z')
    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(hook.current.toISOString()).toBe('2026-11-16T00:00:00.000Z')
    hook.unmount()
    await act(flushQueues)
    expect(removeWindow).toHaveBeenCalledWith('focus', expect.any(Function))
    expect(removeDocument).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(host.unregister).toHaveBeenCalledExactlyOnceWith('system-date-changed')
  })

  it('renders safely without window or document on the server', () => {
    vi.stubGlobal('window', undefined)
    vi.stubGlobal('document', undefined)
    function ServerDate() {
      return createElement('time', null, useSystemDate().toISOString())
    }
    expect(() => renderToString(createElement(ServerDate))).not.toThrow()
    expect(host.add).not.toHaveBeenCalled()
    expect(host.register).not.toHaveBeenCalled()
  })
})
