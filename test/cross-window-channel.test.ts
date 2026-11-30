import type { JsonSerialized } from '../src/hooks/use-cross-window-channel'
import { act, createElement, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { useCrossWindowChannel } from '../src/hooks/use-cross-window-channel'

const cleanup = new Set<() => void>()
const unsupportedPattern = /value/u

function renderHook<T>(useHook: () => T, strict = false) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let current: T
  function Harness() {
    current = useHook()
    return null
  }
  const render = () => {
    const content = createElement(Suspense, { fallback: null }, createElement(Harness))
    act(() => root.render(strict ? createElement(StrictMode, null, content) : content))
  }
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

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = []
  static constructionError: Error | undefined
  readonly name: string
  onmessage: ((event: MessageEvent) => void) | null = null
  closed = false
  postError: Error | undefined

  constructor(name: string) {
    if (FakeBroadcastChannel.constructionError) {
      throw FakeBroadcastChannel.constructionError
    }
    this.name = name
    FakeBroadcastChannel.instances.push(this)
  }

  postMessage = vi.fn((data: unknown) => {
    if (this.closed || this.postError) {
      throw this.postError ?? new Error('Channel closed')
    }
    for (const peer of FakeBroadcastChannel.instances) {
      if (peer !== this && peer.name === this.name && !peer.closed) {
        const copy: unknown = JSON.parse(JSON.stringify(data))
        queueMicrotask(() => {
          if (!peer.closed) {
            peer.onmessage?.(new MessageEvent('message', { data: copy }))
          }
        })
      }
    }
  })

  close = vi.fn(() => { this.closed = true })
}

function activeChannels() {
  return FakeBroadcastChannel.instances.filter(channel => !channel.closed)
}

function remoteMessage(channel = 'changes', id = 'message-1', payload: unknown = { value: 1 }) {
  return { version: 1, channel, id, sender: 'remote', payload }
}

function receiveBroadcast(channel: FakeBroadcastChannel, data: unknown) {
  channel.onmessage?.(new MessageEvent('message', { data }))
}

function receiveStorage(key: string, newValue: string | null, storageArea: Storage = localStorage) {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea }))
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  FakeBroadcastChannel.instances = []
  FakeBroadcastChannel.constructionError = undefined
  localStorage.clear()
})

afterEach(() => {
  for (const unmount of cleanup) unmount()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useCrossWindowChannel', () => {
  it('delivers between hooks in the same document without echoing to the sender', async () => {
    const onSender = vi.fn()
    const onReceiver = vi.fn()
    const sender = renderHook(() => useCrossWindowChannel('changes', onSender))
    renderHook(() => useCrossWindowChannel('changes', onReceiver))
    const unrelated = vi.fn()
    renderHook(() => useCrossWindowChannel('other', unrelated))

    await act(async () => { sender.current.postMessage({ type: 'update' }) })

    expect(onReceiver).toHaveBeenCalledExactlyOnceWith({ type: 'update' })
    expect(onSender).not.toHaveBeenCalled()
    expect(unrelated).not.toHaveBeenCalled()
    expect(sender.current.error).toBeUndefined()
  })

  it.each(['broadcast-first', 'storage-first'])('deduplicates dual delivery: %s', async (order) => {
    const onSender = vi.fn()
    const onReceiver = vi.fn()
    const sender = renderHook(() => useCrossWindowChannel('changes', onSender))
    renderHook(() => useCrossWindowChannel('changes', onReceiver))
    const key = activeChannels()[0].name
    if (order === 'broadcast-first') {
      await act(async () => { sender.current.postMessage('updated') })
      act(() => receiveStorage(key, localStorage.getItem(key)))
    }
    else {
      await act(async () => {
        sender.current.postMessage('updated')
        receiveStorage(key, localStorage.getItem(key))
      })
    }
    expect(onReceiver).toHaveBeenCalledExactlyOnceWith('updated')
    expect(onSender).not.toHaveBeenCalled()
  })

  it('uses storage events when BroadcastChannel is missing', () => {
    vi.stubGlobal('BroadcastChannel', undefined)
    const senderCallback = vi.fn()
    const receiverCallback = vi.fn()
    const sender = renderHook(() => useCrossWindowChannel('changes', senderCallback))
    renderHook(() => useCrossWindowChannel('changes', receiverCallback))
    act(() => sender.current.postMessage({ value: 2 }))
    const key = localStorage.key(0)!
    expect(receiverCallback).not.toHaveBeenCalled()
    act(() => receiveStorage(key, localStorage.getItem(key)))
    expect(receiverCallback).toHaveBeenCalledExactlyOnceWith({ value: 2 })
    expect(senderCallback).not.toHaveBeenCalled()
    expect(sender.current.error).toBeUndefined()
  })

  it('keeps storage usable when constructing BroadcastChannel fails', () => {
    FakeBroadcastChannel.constructionError = new Error('Blocked channel')
    const hook = renderHook(() => useCrossWindowChannel('changes', vi.fn()))
    act(() => { expect(() => hook.current.postMessage('value')).not.toThrow() })
    expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!).payload).toBe('value')
    expect(hook.current.error).toBeUndefined()
  })

  it('keeps storage usable when a native send fails', () => {
    const hook = renderHook(() => useCrossWindowChannel('changes', vi.fn()))
    activeChannels()[0].postError = new Error('Native transport failed')
    act(() => { expect(() => hook.current.postMessage('value')).not.toThrow() })
    expect(JSON.parse(localStorage.getItem(activeChannels()[0].name)!).payload).toBe('value')
    expect(hook.current.error).toBeUndefined()
  })

  it('still delivers by BroadcastChannel when localStorage is blocked', async () => {
    const onMessage = vi.fn()
    const sender = renderHook(() => useCrossWindowChannel('changes', vi.fn()))
    renderHook(() => useCrossWindowChannel('changes', onMessage))
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage blocked') })
    await act(async () => { expect(() => sender.current.postMessage('value')).not.toThrow() })
    expect(onMessage).toHaveBeenCalledExactlyOnceWith('value')
    expect(sender.current.error).toBeUndefined()
  })

  it('throws and stores an aggregate error only if both transports fail, then clears it on success', () => {
    const hook = renderHook(() => useCrossWindowChannel('changes', vi.fn()))
    const broadcastError = new Error('Native failed')
    const storageError = new Error('Storage failed')
    const channel = activeChannels()[0]
    channel.postError = broadcastError
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw storageError })
    let failure: unknown
    act(() => {
      try { hook.current.postMessage('failed') }
      catch (error) { failure = error }
    })
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toEqual([broadcastError, storageError])
    expect(hook.current.error).toBe(failure)
    storage.mockRestore()
    act(() => hook.current.postMessage('recovered'))
    expect(hook.current.error).toBeUndefined()
  })

  it('normalizes Dates identically in both transports without mutating the caller payload', async () => {
    const onMessage = vi.fn()
    const sender = renderHook(() => useCrossWindowChannel('changes', vi.fn()))
    renderHook(() => useCrossWindowChannel('changes', onMessage))
    const date = new Date('2026-11-13T08:00:00Z')
    const payload = Object.freeze({ date, nested: Object.freeze({ value: 1 }) })
    await act(async () => { sender.current.postMessage(payload) })
    const channel = activeChannels()[0]
    const nativeMessage = channel.postMessage.mock.calls[0][0]
    expect(nativeMessage).toEqual(JSON.parse(localStorage.getItem(channel.name)!))
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({ date: date.toISOString(), nested: { value: 1 } })
    expect(payload.date).toBe(date)
    expect(payload.date).toBeInstanceOf(Date)
    expect(Object.keys(payload)).toEqual(['date', 'nested'])
  })

  it.each([
    ['top-level undefined', () => undefined],
    ['nested undefined', () => ({ value: undefined })],
    ['undefined array item', () => [undefined]],
    ['bigint', () => ({ value: 1n })],
    ['invalid Date', () => ({ when: new Date(Number.NaN) })],
    ['function', () => ({ value: () => 1 })],
    ['symbol', () => Symbol('value')],
    ['non-finite number', () => ({ value: Number.NaN })],
    ['Map', () => new Map([['key', 'value']])],
    ['Set', () => new Set(['value'])],
    ['RegExp', () => unsupportedPattern],
    ['typed array', () => new Uint8Array([1, 2])],
    ['symbol-keyed property', () => ({ [Symbol('key')]: 'value' })],
    ['cycle', () => {
      const value: { self?: unknown } = {}
      value.self = value
      return value
    }],
  ])('rejects %s before either transport sends', (_name, createPayload) => {
    const hook = renderHook(() => useCrossWindowChannel<unknown>('changes', vi.fn()))
    act(() => { expect(() => hook.current.postMessage(createPayload())).toThrow(TypeError) })
    expect(hook.current.error).toBeInstanceOf(TypeError)
    expect(activeChannels()[0].postMessage).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
    act(() => hook.current.postMessage(null))
    expect(hook.current.error).toBeUndefined()
  })

  it('types received Dates and toJSON results as their serialized values while accepting the original payload', async () => {
    interface Payload {
      when: Date
      dates: Date[]
      custom: { toJSON: () => { at: Date } }
    }
    const onMessage = vi.fn()
    const sender = renderHook(() => useCrossWindowChannel<Payload>('changes', () => {}))
    renderHook(() => useCrossWindowChannel<Payload>('changes', (payload) => {
      expectTypeOf(payload.when).toEqualTypeOf<string>()
      expectTypeOf(payload.dates).toEqualTypeOf<string[]>()
      expectTypeOf(payload.custom).toEqualTypeOf<{ at: string }>()
      onMessage(payload)
    }))
    expectTypeOf(sender.current.postMessage).parameter(0).toEqualTypeOf<Payload>()
    expectTypeOf<JsonSerialized<undefined | bigint | symbol | (() => void)>>().toEqualTypeOf<never>()
    expectTypeOf<JsonSerialized<Map<string, number> | Set<string> | RegExp>>().toEqualTypeOf<never>()
    const when = new Date('2026-11-13T08:00:00Z')
    await act(async () => {
      sender.current.postMessage({ when, dates: [when], custom: { toJSON: () => ({ at: when }) } })
    })
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({
      when: when.toISOString(),
      dates: [when.toISOString()],
      custom: { at: when.toISOString() },
    })
  })

  it('uses the latest committed inline callback without reopening the channel', () => {
    const observed: string[] = []
    let label = 'old'
    const hook = renderHook(() => {
      const snapshot = label
      return useCrossWindowChannel<string>('changes', value => observed.push(`${snapshot}:${value}`))
    })
    const postMessage = hook.current.postMessage
    const channel = activeChannels()[0]
    label = 'new'
    hook.rerender()
    act(() => receiveBroadcast(channel, remoteMessage('changes', 'new', 'value')))
    expect(observed).toEqual(['new:value'])
    expect(hook.current.postMessage).toBe(postMessage)
    expect(activeChannels()).toEqual([channel])
    expect(channel.close).not.toHaveBeenCalled()
  })

  it('does not use a callback from an abandoned suspended render', () => {
    const observed: string[] = []
    let label = 'old'
    let suspended = false
    const neverReady = new Promise<never>(() => {})
    const hook = renderHook(() => {
      const snapshot = label
      const result = useCrossWindowChannel<string>('changes', value => observed.push(`${snapshot}:${value}`))
      if (suspended) {
        throw neverReady
      }
      return result
    })
    const channel = activeChannels()[0]
    label = 'uncommitted'
    suspended = true
    hook.rerender()
    act(() => receiveBroadcast(channel, remoteMessage('changes', 'before', 'value')))
    expect(observed).toEqual(['old:value'])
    suspended = false
    hook.rerender()
    act(() => receiveBroadcast(channel, remoteMessage('changes', 'after', 'value')))
    expect(observed).toEqual(['old:value', 'uncommitted:value'])
  })

  it('isolates channel changes, ignores queued old messages, and rejects retained send functions', () => {
    let name = 'first'
    const onMessage = vi.fn()
    const hook = renderHook(() => useCrossWindowChannel(name, onMessage))
    const oldPost = hook.current.postMessage
    const oldChannel = activeChannels()[0]
    const queuedHandler = oldChannel.onmessage!
    name = 'second'
    hook.rerender()
    const newChannel = activeChannels()[0]
    expect(oldChannel.closed).toBe(true)
    expect(oldChannel.close).toHaveBeenCalledTimes(1)
    expect(newChannel.name).not.toBe(oldChannel.name)
    act(() => {
      expect(() => oldPost('wrong channel')).toThrow('not mounted')
      queuedHandler(new MessageEvent('message', { data: remoteMessage('first', 'queued') }))
      receiveStorage(oldChannel.name, JSON.stringify(remoteMessage('first', 'storage')))
      receiveBroadcast(newChannel, remoteMessage('second', 'valid', 'current'))
    })
    expect(onMessage).toHaveBeenCalledExactlyOnceWith('current')
    expect(newChannel.postMessage).not.toHaveBeenCalled()
    act(() => hook.current.postMessage('new channel'))
    expect(newChannel.postMessage).toHaveBeenCalledTimes(1)
  })

  it('cleans native and storage listeners on unmount, including StrictMode replay', () => {
    const onMessage = vi.fn()
    const removeListener = vi.spyOn(window, 'removeEventListener')
    const hook = renderHook(() => useCrossWindowChannel('changes', onMessage), true)
    expect(activeChannels()).toHaveLength(1)
    const postMessage = hook.current.postMessage
    const channel = activeChannels()[0]
    const queuedHandler = channel.onmessage!
    hook.unmount()
    expect(activeChannels()).toHaveLength(0)
    expect(channel.onmessage).toBeNull()
    expect(removeListener.mock.calls.some(([type]) => type === 'storage')).toBe(true)
    expect(() => postMessage('late')).toThrow('not mounted')
    queuedHandler(new MessageEvent('message', { data: remoteMessage() }))
    receiveStorage(channel.name, JSON.stringify(remoteMessage()))
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('does not replay the stored last message on mount', () => {
    const first = renderHook(() => useCrossWindowChannel('changes', vi.fn()))
    act(() => first.current.postMessage('past event'))
    first.unmount()
    const onMessage = vi.fn()
    renderHook(() => useCrossWindowChannel('changes', onMessage))
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('ignores malformed envelopes, foreign channels, deletion events and sessionStorage', () => {
    const onMessage = vi.fn()
    const hook = renderHook(() => useCrossWindowChannel('changes', onMessage))
    const channel = activeChannels()[0]
    const invalid = [
      null,
      [],
      {},
      'invalid-json',
      { ...remoteMessage(), version: 2 },
      { ...remoteMessage(), channel: 'other' },
      { ...remoteMessage(), id: 1 },
      { ...remoteMessage(), id: '' },
      { ...remoteMessage(), sender: '' },
      { version: 1, channel: 'changes', id: 'missing', sender: 'remote' },
      { ...remoteMessage(), payload: undefined },
      { ...remoteMessage(), payload: 1n },
    ]
    act(() => {
      for (const value of invalid) receiveBroadcast(channel, value)
      receiveStorage(channel.name, '{invalid')
      receiveStorage(channel.name, null)
      receiveStorage('other-storage-key', JSON.stringify(remoteMessage()))
      receiveStorage(channel.name, JSON.stringify(remoteMessage()), sessionStorage)
    })
    expect(onMessage).not.toHaveBeenCalled()
    expect(hook.current.error).toBeUndefined()
    act(() => receiveBroadcast(channel, remoteMessage('changes', 'valid', null)))
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('bounds duplicate history to the most recent 100 messages', () => {
    const onMessage = vi.fn()
    renderHook(() => useCrossWindowChannel('changes', onMessage))
    const channel = activeChannels()[0]
    act(() => {
      for (let index = 0; index < 101; index++) {
        receiveBroadcast(channel, remoteMessage('changes', `id-${index}`, index))
      }
      receiveBroadcast(channel, remoteMessage('changes', 'id-100', 100))
      receiveBroadcast(channel, remoteMessage('changes', 'id-0', 0))
    })
    expect(onMessage).toHaveBeenCalledTimes(102)
    expect(onMessage).toHaveBeenLastCalledWith(0)
  })

  it('renders safely without window and rejects sends before mounting', () => {
    let send: ((payload: string) => void) | undefined
    function ServerComponent() {
      send = useCrossWindowChannel<string>('server', vi.fn()).postMessage
      return null
    }
    vi.stubGlobal('window', undefined)
    expect(() => renderToString(createElement(ServerComponent))).not.toThrow()
    expect(() => send?.('not mounted')).toThrow('not mounted')
    expect(FakeBroadcastChannel.instances).toHaveLength(0)
  })
})
