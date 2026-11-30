import { act, createElement, StrictMode, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useIpcListener } from '../../../widgets/src/hooks/use-ipc-listener'

type Callback = (...args: any[]) => unknown
type Subscribe = (channel: string, callback: Callback) => Promise<() => void>

const host = vi.hoisted(() => ({
  add: vi.fn(),
  remove: vi.fn(),
  subscribe: vi.fn(),
  disposed: vi.fn(),
  coreSubscribe: undefined as Subscribe | undefined,
  bridge: undefined as { subscribeIpc: Subscribe } | undefined,
  listeners: new Map<string, Callback>(),
}))

vi.mock('@widget-js/core', () => ({
  ElectronApi: {
    addIpcListener: host.add,
    removeIpcListener: host.remove,
    get subscribeIpc() { return host.coreSubscribe },
  },
  ElectronUtils: { getAPI: () => host.bridge },
}))

const cleanup = new Set<() => void>()

function renderHook(useHook: () => void, strict = false) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  function Harness() {
    useHook()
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
  return { rerender: render, unmount }
}

async function flushQueues() {
  for (let i = 0; i < 30; i++) {
    await Promise.resolve()
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host.listeners.clear()
  host.coreSubscribe = undefined
  host.bridge = undefined
  host.disposed.mockReset()
  host.add.mockReset().mockImplementation(async (channel, callback) => {
    host.listeners.set(channel, callback)
  })
  host.remove.mockReset().mockImplementation(async (channel) => {
    host.listeners.delete(channel)
  })
  host.subscribe.mockReset().mockImplementation(async (channel, callback) => {
    host.listeners.set(channel, callback)
    return () => {
      host.disposed(channel)
      host.listeners.delete(channel)
    }
  })
})

afterEach(async () => {
  for (const unmount of cleanup) {
    unmount()
  }
  await act(flushQueues)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('app IPC hook compatibility', () => {
  it.each(['new-core', 'new-preload', 'legacy'])('shares and cleans up listeners with %s', async (mode) => {
    if (mode === 'new-core') {
      host.coreSubscribe = host.subscribe
    }
    else if (mode === 'new-preload') {
      host.bridge = { subscribeIpc: host.subscribe }
    }
    let label = 'first'
    const firstCallback = vi.fn()
    const secondCallback = vi.fn()
    const first = renderHook(() => {
      const committedLabel = label
      useIpcListener('shared', value => firstCallback(committedLabel, value))
    }, true)
    const second = renderHook(() => useIpcListener('shared', secondCallback))
    await act(flushQueues)
    label = 'updated'
    first.rerender()
    host.listeners.get('shared')?.(42)
    expect(firstCallback).toHaveBeenCalledExactlyOnceWith('updated', 42)
    expect(secondCallback).toHaveBeenCalledExactlyOnceWith(42)

    first.unmount()
    await act(flushQueues)
    host.listeners.get('shared')?.(43)
    expect(firstCallback).toHaveBeenCalledTimes(1)
    expect(secondCallback).toHaveBeenCalledTimes(2)
    expect(host.disposed).not.toHaveBeenCalled()
    expect(host.remove).not.toHaveBeenCalled()
    second.unmount()
    await act(flushQueues)

    if (mode === 'legacy') {
      expect(host.add).toHaveBeenCalledTimes(1)
      expect(host.remove).toHaveBeenCalledExactlyOnceWith('shared')
      expect(host.subscribe).not.toHaveBeenCalled()
    }
    else {
      expect(host.subscribe).toHaveBeenCalledTimes(1)
      expect(host.disposed).toHaveBeenCalledExactlyOnceWith('shared')
      expect(host.add).not.toHaveBeenCalled()
      expect(host.remove).not.toHaveBeenCalled()
    }
  })

  it('disposes an async registration that finishes after unmount', async () => {
    host.coreSubscribe = host.subscribe
    let complete!: (unsubscribe: () => void) => void
    host.subscribe.mockImplementationOnce((channel, callback) => {
      host.listeners.set(channel, callback)
      return new Promise<() => void>((resolve) => { complete = resolve })
    })
    const callback = vi.fn()
    const hook = renderHook(() => useIpcListener('pending', callback))
    await act(flushQueues)
    hook.unmount()
    host.listeners.get('pending')?.('after-unmount')
    expect(callback).not.toHaveBeenCalled()
    const dispose = vi.fn()
    complete(dispose)
    await act(flushQueues)
    expect(dispose).toHaveBeenCalledOnce()
    expect(host.remove).not.toHaveBeenCalled()
  })

  it('finishes legacy removal before registering a replacement', async () => {
    let complete!: () => void
    host.remove.mockImplementationOnce(async (channel) => {
      await new Promise<void>((resolve) => { complete = resolve })
      host.listeners.delete(channel)
    })
    const first = renderHook(() => useIpcListener('pending-remove', vi.fn()))
    await act(flushQueues)
    first.unmount()
    await act(flushQueues)
    const callback = vi.fn()
    renderHook(() => useIpcListener('pending-remove', callback))
    await act(flushQueues)
    expect(host.add).toHaveBeenCalledTimes(1)
    complete()
    await act(flushQueues)
    expect(host.add).toHaveBeenCalledTimes(2)
    host.listeners.get('pending-remove')?.('replacement')
    expect(callback).toHaveBeenCalledExactlyOnceWith('replacement')
  })

  it('does not route the old channel to a newly committed callback', async () => {
    host.coreSubscribe = host.subscribe
    let channel = 'old'
    const callback = vi.fn()
    const hook = renderHook(() => {
      const committedChannel = channel
      useIpcListener(channel, value => callback(committedChannel, value))
      useLayoutEffect(() => {
        if (committedChannel === 'new') {
          host.listeners.get('old')?.('during-commit')
        }
      }, [committedChannel])
    })
    await act(flushQueues)
    channel = 'new'
    hook.rerender()
    expect(callback).not.toHaveBeenCalled()
    await act(flushQueues)
    host.listeners.get('new')?.('current')
    expect(callback).toHaveBeenCalledExactlyOnceWith('new', 'current')
  })
})
