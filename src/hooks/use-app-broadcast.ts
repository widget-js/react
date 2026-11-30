import type { BroadcastEvent } from '@widget-js/core'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { subscribeHostBroadcast } from '../lib/host-subscriptions'

/** Subscribe by event value; multiple hooks share the host registration. */
export function useAppBroadcast(events: string[], callback: (event: BroadcastEvent) => void) {
  const callbackRef = useRef(callback)
  const eventNames = [...new Set(events)]
  eventNames.sort()
  const eventsKey = JSON.stringify(eventNames)
  useLayoutEffect(() => {
    callbackRef.current = callback
  }, [callback])

  useEffect(() => {
    const subscription = subscribeHostBroadcast(
      JSON.parse(eventsKey) as string[],
      event => callbackRef.current(event),
    )
    return subscription.unsubscribe
  }, [eventsKey])
}
