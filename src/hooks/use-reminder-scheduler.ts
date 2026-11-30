import type { ReminderNotificationOption } from '@widget-js/core'
import { ElectronUtils, NotificationApi } from '@widget-js/core'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { subscribeHostBroadcast } from '../lib/host-subscriptions'

export interface ReminderRequest extends Omit<ReminderNotificationOption, 'confirmBroadcast' | 'cancelBroadcast'> {
  onConfirm?: () => void | Promise<void>
  onCancel?: () => void | Promise<void>
}

export interface UseReminderSchedulerOptions {
  onError?: (error: unknown) => void
}

export interface UseReminderSchedulerReturn {
  /** Schedule by record ID; rescheduling the same ID invalidates its previous actions. */
  schedule: (id: string, at: Date | number, request: ReminderRequest) => void
  /** Register action listeners, then show a reminder immediately. */
  show: (id: string, request: ReminderRequest) => Promise<void>
  /** Stop this record's timer and actions; does not hide a host-global notification. */
  cancel: (id: string) => void
  clear: () => void
  /** Scheduled records and displayed reminders still accepting actions. */
  activeIds: string[]
  error: unknown
}

interface ReminderEntry {
  id: string
  request: ReminderRequest
  timer?: ReturnType<typeof setTimeout>
  unsubscribe?: () => void
  checkDeadline?: () => void
}

let nextReminder = 0
const maxTimeout = 2_147_483_647

function createEventPrefix() {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
  return `widget-js:reminder:${random}:${++nextReminder}`
}

/** Active-effect-lifetime reminders; the caller owns persistence and overdue-record policy. */
export function useReminderScheduler(options: UseReminderSchedulerOptions = {}): UseReminderSchedulerReturn {
  const entriesRef = useRef(new Map<string, ReminderEntry>())
  const mountedRef = useRef(true)
  const optionsRef = useRef(options)
  const [activeIds, setActiveIds] = useState<string[]>([])
  const [error, setError] = useState<unknown>()

  useLayoutEffect(() => { optionsRef.current = options }, [options])

  const reportError = useCallback((cause: unknown) => {
    if (!mountedRef.current) { return }
    setError(cause)
    try {
      optionsRef.current.onError?.(cause)
    }
    catch (callbackError) {
      console.error(callbackError)
    }
  }, [])

  const cancel = useCallback((id: string) => {
    const entry = entriesRef.current.get(id)
    if (!entry) { return }
    entriesRef.current.delete(id)
    clearTimeout(entry.timer)
    entry.unsubscribe?.()
    if (mountedRef.current) { setActiveIds([...entriesRef.current.keys()]) }
  }, [])

  const clear = useCallback(() => {
    for (const id of entriesRef.current.keys()) cancel(id)
  }, [cancel])

  useEffect(() => {
    mountedRef.current = true
    setActiveIds([...entriesRef.current.keys()])
    const checkDeadlines = () => {
      for (const entry of [...entriesRef.current.values()]) entry.checkDeadline?.()
    }
    const onVisibilityChange = () => {
      if (!document.hidden) { checkDeadlines() }
    }
    window.addEventListener('focus', checkDeadlines)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      mountedRef.current = false
      clear()
      window.removeEventListener('focus', checkDeadlines)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [clear])

  const createEntry = useCallback((id: string, request: ReminderRequest) => {
    if (!mountedRef.current) { throw new Error('The reminder scheduler is not mounted.') }
    if (!id.trim()) { throw new TypeError('A non-empty reminder ID is required.') }
    if (request.duration !== undefined && !Number.isFinite(request.duration)) {
      throw new RangeError('Reminder duration must be finite.')
    }
    cancel(id)
    const entry: ReminderEntry = { id, request: { ...request } }
    entriesRef.current.set(id, entry)
    setError(undefined)
    setActiveIds([...entriesRef.current.keys()])
    return entry
  }, [cancel])

  const deliver = useCallback(async (entry: ReminderEntry) => {
    const isCurrent = () => mountedRef.current && entriesRef.current.get(entry.id) === entry
    if (!isCurrent()) { return }
    clearTimeout(entry.timer)
    entry.checkDeadline = undefined
    try {
      if (typeof window === 'undefined' || !ElectronUtils.hasElectronApi()) {
        throw new Error('Reminders require the Widget.js host.')
      }
      const prefix = createEventPrefix()
      const confirmBroadcast = `${prefix}:confirm`
      const cancelBroadcast = `${prefix}:cancel`
      const subscription = subscribeHostBroadcast([confirmBroadcast, cancelBroadcast], (event) => {
        if (!isCurrent()) { return }
        const callback = event.event === confirmBroadcast
          ? entry.request.onConfirm
          : event.event === cancelBroadcast ? entry.request.onCancel : undefined
        if (event.event !== confirmBroadcast && event.event !== cancelBroadcast) { return }
        cancel(entry.id)
        if (callback) { void Promise.resolve().then(callback).catch(reportError) }
      })
      entry.unsubscribe = subscription.unsubscribe
      await subscription.ready
      if (!isCurrent()) { return }
      const { onConfirm: _onConfirm, onCancel: _onCancel, ...notification } = entry.request
      await NotificationApi.reminder({ ...notification, confirmBroadcast, cancelBroadcast })
      if (!isCurrent()) { return }

      // Match the public notification duration; expiry is not a user cancellation.
      const duration = notification.duration ?? 5000
      if (duration > 0) {
        const expiresAt = Date.now() + duration
        const expire = () => {
          if (!isCurrent()) { return }
          const remaining = expiresAt - Date.now()
          if (remaining <= 0) { cancel(entry.id) }
          else {
            entry.timer = setTimeout(expire, Math.min(remaining, maxTimeout))
          }
        }
        expire()
      }
    }
    catch (cause) {
      if (isCurrent()) {
        cancel(entry.id)
        reportError(cause)
      }
      throw cause
    }
  }, [cancel, reportError])

  const show = useCallback(async (id: string, request: ReminderRequest) => {
    await deliver(createEntry(id, request))
  }, [createEntry, deliver])

  const schedule = useCallback((id: string, at: Date | number, request: ReminderRequest) => {
    const target = at instanceof Date ? at.getTime() : at
    if (!Number.isFinite(target)) { throw new RangeError('Reminder time must be a valid timestamp.') }
    const entry = createEntry(id, request)
    const tick = () => {
      if (!mountedRef.current || entriesRef.current.get(id) !== entry || entry.checkDeadline !== tick) { return }
      clearTimeout(entry.timer)
      const remaining = target - Date.now()
      if (remaining <= 0) {
        // deliver records failures. Automatic timers must not leak rejections.
        void deliver(entry).catch(() => {})
      }
      else {
        // Recheck wall-clock changes without overflowing long browser timer delays.
        entry.timer = setTimeout(tick, Math.min(remaining, 60_000))
      }
    }
    entry.checkDeadline = tick
    tick()
  }, [createEntry, deliver])

  return { schedule, show, cancel, clear, activeIds, error }
}
