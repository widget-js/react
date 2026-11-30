import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** The JSON representation delivered by both transports, including Date/toJSON conversion. */
export type JsonSerialized<T>
  = T extends Date ? string
    : T extends { toJSON: (...args: never[]) => infer TValue } ? JsonSerialized<TValue>
      : T extends undefined | bigint | symbol | ((...args: never[]) => unknown) ? never
        : T extends ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> | RegExp ? never
          : T extends string | number | boolean | null ? T
            : T extends readonly unknown[] ? { [K in keyof T]: JsonSerialized<T[K]> }
              : T extends object ? { [K in keyof T as K extends string | number ? K : never]: JsonSerialized<T[K]> }
                : unknown

export interface UseCrossWindowChannelReturn<T> {
  /** Send a JSON-compatible payload to other listeners on this origin and channel. */
  postMessage: (payload: T) => void
  /** The last serialization or complete transport failure; cleared by a successful send. */
  error: unknown
}

interface ChannelMessage {
  version: 1
  channel: string
  id: string
  sender: string
  payload: unknown
}

interface ChannelSession {
  name: string
  key: string
  active: boolean
  broadcast?: BroadcastChannel
  broadcastError?: unknown
}

const CHANNEL_PREFIX = '@widget-js/react:cross-window:'
const MAX_SEEN_MESSAGES = 100
let fallbackId = 0

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${++fallbackId}-${Math.random().toString(36).slice(2)}`
}

function serialize(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, item: unknown) {
    const original = this[key]
    if (Object.prototype.toString.call(original) === '[object Date]' && !Number.isFinite(Date.prototype.getTime.call(original))) {
      throw new TypeError('Cross-window messages require valid Dates.')
    }
    if (item === undefined || typeof item === 'bigint' || typeof item === 'function' || typeof item === 'symbol'
      || (typeof item === 'number' && !Number.isFinite(item))) {
      throw new TypeError('Cross-window messages must contain JSON-compatible values.')
    }
    if (item !== null && typeof item === 'object') {
      const tag = Object.prototype.toString.call(item)
      if ((tag !== '[object Object]' && tag !== '[object Array]') || Object.getOwnPropertySymbols(item).length > 0) {
        throw new TypeError('Cross-window messages cannot contain non-JSON containers or symbol keys.')
      }
    }
    return item
  })
}

function parseMessage(value: unknown, name: string): ChannelMessage | undefined {
  try {
    // Normalize native-channel inputs as well, so both transports expose JSON data.
    const message: unknown = JSON.parse(typeof value === 'string' ? value : serialize(value))
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return undefined
    }
    const candidate = message as Record<string, unknown>
    if (candidate.version !== 1 || candidate.channel !== name
      || typeof candidate.id !== 'string' || candidate.id.length === 0
      || typeof candidate.sender !== 'string' || candidate.sender.length === 0
      || !Object.hasOwn(candidate, 'payload')) {
      return undefined
    }
    return candidate as unknown as ChannelMessage
  }
  catch {
    return undefined
  }
}

/**
 * Same-origin messages through BroadcastChannel and localStorage, with bounded
 * duplicate filtering. Mounting never replays storage. Dates become strings;
 * unsupported JSON values and cycles throw without mutating the caller's payload.
 */
export function useCrossWindowChannel<T>(name: string, onMessage: (payload: JsonSerialized<T>) => void): UseCrossWindowChannelReturn<T> {
  const [error, setError] = useState<unknown>()
  const [sender] = useState(createId)
  const callbackRef = useRef(onMessage)
  const sessionRef = useRef<ChannelSession | undefined>(undefined)

  useLayoutEffect(() => {
    callbackRef.current = onMessage
  }, [onMessage])

  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }
    const target = window
    const session: ChannelSession = { name, key: `${CHANNEL_PREFIX}${name}`, active: true }
    const seen = new Set<string>()
    sessionRef.current = session
    setError(undefined)

    const receive = (value: unknown) => {
      if (!session.active) {
        return
      }
      const message = parseMessage(value, name)
      if (!message || message.sender === sender || seen.has(message.id)) {
        return
      }
      seen.add(message.id)
      if (seen.size > MAX_SEEN_MESSAGES) {
        const oldest = seen.values().next().value
        if (oldest !== undefined) {
          seen.delete(oldest)
        }
      }
      callbackRef.current(message.payload as JsonSerialized<T>)
    }

    try {
      session.broadcast = new BroadcastChannel(session.key)
      session.broadcast.onmessage = event => receive(event.data)
    }
    catch (cause) {
      // localStorage remains usable when BroadcastChannel is unavailable or blocked.
      session.broadcastError = cause
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key !== session.key || event.newValue === null) {
        return
      }
      try {
        if (event.storageArea && event.storageArea !== target.localStorage) {
          return
        }
      }
      catch {
        return
      }
      receive(event.newValue)
    }
    target.addEventListener('storage', onStorage)

    return () => {
      session.active = false
      if (sessionRef.current === session) {
        sessionRef.current = undefined
      }
      target.removeEventListener('storage', onStorage)
      if (session.broadcast) {
        session.broadcast.onmessage = null
        session.broadcast.close()
      }
    }
  }, [name, sender])

  const postMessage = useCallback((payload: T) => {
    const session = sessionRef.current
    if (!session?.active || session.name !== name) {
      throw new Error('The cross-window channel is not mounted for this channel name.')
    }

    try {
      const encoded = serialize({ version: 1, channel: name, sender, id: createId(), payload })
      const message: ChannelMessage = JSON.parse(encoded)
      const failures: unknown[] = []
      let sent = false
      try {
        if (!session.broadcast) {
          throw session.broadcastError ?? new Error('BroadcastChannel is unavailable.')
        }
        session.broadcast.postMessage(message)
        sent = true
      }
      catch (cause) {
        failures.push(cause)
      }
      try {
        window.localStorage.setItem(session.key, encoded)
        sent = true
      }
      catch (cause) {
        failures.push(cause)
      }
      if (!sent) {
        throw new AggregateError(failures, 'Unable to send a cross-window message through either transport.')
      }
      setError(undefined)
    }
    catch (cause) {
      setError(cause)
      throw cause
    }
  }, [name, sender])

  return { postMessage, error }
}
