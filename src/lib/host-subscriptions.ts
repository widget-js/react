import type { BroadcastEvent } from '@widget-js/core'
import { BroadcastApi, Channel, ElectronApi, ElectronUtils } from '@widget-js/core'

export interface HostSubscription {
  /** Resolves after host registration; callers should still check their own cancellation. */
  ready: Promise<void>
  unsubscribe: () => void
}

type IpcCallback = (...args: any[]) => void
type IpcDisposer = () => void | Promise<void>

interface IpcSubscriptionApi {
  subscribeIpc?: (channel: string, callback: IpcCallback) => IpcDisposer | Promise<IpcDisposer>
}

// Older supported core versions only expose the channel-based add/remove API.
const ipcApi = ElectronApi as typeof ElectronApi & IpcSubscriptionApi

interface IpcChannel {
  listeners: Set<IpcCallback>
  registered: boolean
  unsubscribe?: IpcDisposer
  queue: Promise<void>
  dispatch: IpcCallback
}

const ipcChannels = new Map<string, IpcChannel>()

function reportSubscriptionError(error: unknown) {
  console.error('[widget-js/react] Host subscription failed:', error)
}

function enqueueIpc(channel: string, entry: IpcChannel): Promise<void> {
  const operation = entry.queue.then(async () => {
    if (entry.listeners.size > 0 && !entry.registered) {
      // A new host can provide isolated cleanup even with an older installed core.
      const subscriptionApi: IpcSubscriptionApi | null = typeof ipcApi.subscribeIpc === 'function'
        ? ipcApi
        : ElectronUtils.getAPI()
      if (typeof subscriptionApi?.subscribeIpc === 'function') {
        entry.unsubscribe = await subscriptionApi.subscribeIpc(channel, entry.dispatch)
      }
      else {
        await ElectronApi.addIpcListener(channel, entry.dispatch)
        entry.unsubscribe = () => ElectronApi.removeIpcListener(channel)
      }
      entry.registered = true
    }
    if (entry.listeners.size === 0 && entry.registered) {
      await entry.unsubscribe?.()
      entry.unsubscribe = undefined
      entry.registered = false
    }
    if (entry.listeners.size === 0 && !entry.registered && ipcChannels.get(channel) === entry) {
      ipcChannels.delete(channel)
    }
  })
  // Recover the queue after a failure and also handle ignored ready promises.
  entry.queue = operation.catch(reportSubscriptionError)
  return operation
}

/** Share one host subscription per channel, including with older core versions. */
export function subscribeHostIpc(channel: string, callback: IpcCallback): HostSubscription {
  let entry = ipcChannels.get(channel)
  if (!entry) {
    const listeners = new Set<IpcCallback>()
    entry = {
      listeners,
      registered: false,
      queue: Promise.resolve(),
      dispatch: (...args) => {
        for (const listener of [...listeners]) {
          if (!listeners.has(listener)) {
            continue
          }
          try {
            void Promise.resolve(listener(...args)).catch(reportSubscriptionError)
          }
          catch (error) {
            reportSubscriptionError(error)
          }
        }
      },
    }
    ipcChannels.set(channel, entry)
  }
  // A distinct wrapper makes repeated subscriptions of the same callback independent.
  const listener: IpcCallback = (...args) => callback(...args)
  entry.listeners.add(listener)
  const ready = enqueueIpc(channel, entry)
  return {
    ready,
    unsubscribe: () => {
      if (entry.listeners.delete(listener)) {
        void enqueueIpc(channel, entry)
      }
    },
  }
}

interface BroadcastRegistration {
  count: number
  registered: boolean
}

const broadcastEvents = new Map<string, BroadcastRegistration>()
let broadcastQueue = Promise.resolve()

async function reconcileBroadcasts() {
  const register = [...broadcastEvents]
    .filter(([, registration]) => registration.count > 0 && !registration.registered)
    .sort(([a], [b]) => a.localeCompare(b))
  if (register.length > 0) {
    await BroadcastApi.register(...register.map(([event]) => event))
    for (const [, registration] of register) {
      registration.registered = true
    }
  }
  const unregister = [...broadcastEvents]
    .filter(([, registration]) => registration.count === 0 && registration.registered)
    .sort(([a], [b]) => a.localeCompare(b))
  if (unregister.length > 0) {
    await BroadcastApi.unregister(...unregister.map(([event]) => event))
    for (const [, registration] of unregister) {
      registration.registered = false
    }
  }
  for (const [event, registration] of broadcastEvents) {
    if (registration.count === 0 && !registration.registered) {
      broadcastEvents.delete(event)
    }
  }
}

function enqueueBroadcast(operation: () => Promise<void>): Promise<void> {
  const ready = broadcastQueue.then(operation)
  broadcastQueue = ready.catch(reportSubscriptionError)
  return ready
}

/** Register event names only after the shared IPC listener is ready. */
export function subscribeHostBroadcast(
  events: readonly string[],
  callback: (event: BroadcastEvent) => void,
): HostSubscription {
  const names = [...new Set(events)]
  names.sort()
  if (names.length === 0) {
    return { ready: Promise.resolve(), unsubscribe: () => {} }
  }
  const eventNames = new Set(names)
  const ipc = subscribeHostIpc(Channel.BROADCAST, (event?: BroadcastEvent) => {
    if (event && eventNames.has(event.event)) {
      return callback(event)
    }
  })
  for (const event of names) {
    const registration = broadcastEvents.get(event) ?? { count: 0, registered: false }
    registration.count++
    broadcastEvents.set(event, registration)
  }
  const ready = enqueueBroadcast(async () => {
    await ipc.ready
    await reconcileBroadcasts()
  })
  let active = true
  return {
    ready,
    unsubscribe: () => {
      if (!active) {
        return
      }
      active = false
      for (const event of names) {
        const registration = broadcastEvents.get(event)
        if (registration) {
          registration.count--
        }
      }
      void enqueueBroadcast(reconcileBroadcasts)
      ipc.unsubscribe()
    },
  }
}
