import { useLayoutEffect, useRef } from 'react'
import { subscribeHostIpc } from '../lib/host-subscriptions'

export function useIpcListener(
  channel: string,
  callback: (...args: any[]) => void,
): void {
  const callbackRef = useRef(callback)
  useLayoutEffect(() => {
    callbackRef.current = callback
  }, [callback])

  // Clean up the old channel during commit, before the new callback becomes active.
  useLayoutEffect(() => {
    const subscription = subscribeHostIpc(channel, (...args) => callbackRef.current(...args))
    return subscription.unsubscribe
  }, [channel])
}
