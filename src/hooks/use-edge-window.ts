import type { EdgeWindowEdge, EdgeWindowOptions } from '../lib/edge-window'
import { BrowserWindowApi, Channel, DeviceApi } from '@widget-js/core'
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { createEdgeWindowController, validateEdgeWindowOptions } from '../lib/edge-window'
import { useIpcListener } from './use-ipc-listener'

export type { EdgeWindowEdge } from '../lib/edge-window'

export interface UseEdgeWindowOptions extends EdgeWindowOptions {}

export interface UseEdgeWindowReturn {
  edge: EdgeWindowEdge
  isShown: boolean
  error: unknown
  show: () => Promise<void>
  hide: () => Promise<void>
  stickToEdge: (edge: EdgeWindowEdge) => Promise<void>
  /** Move to the current display's bottom center without animation. */
  resetPosition: () => Promise<void>
  scheduleHide: () => void
  cancelHide: () => void
  onMoved: () => Promise<void>
}

/**
 * Keep a desktop window on one of four screen edges. Mounting does not reposition
 * it. Disabling cancels queued work; in-flight IPC cannot be undone. Manual
 * operations reject on host failures, also exposed through error/onError.
 */
export function useEdgeWindow(options: UseEdgeWindowOptions = {}): UseEdgeWindowReturn {
  validateEdgeWindowOptions(options)
  const [controller] = useState(() => createEdgeWindowController({
    getBounds: () => BrowserWindowApi.getBounds(),
    getWorkArea: async point => (await DeviceApi.getDisplayNearestPoint(point)).workArea,
    setBounds: bounds => BrowserWindowApi.setBounds(bounds, false),
    show: () => BrowserWindowApi.show(),
    setAlwaysOnTop: value => BrowserWindowApi.setAlwaysOnTop(value),
    isDraggingWindow: () => BrowserWindowApi.isDraggingWindow(),
  }, options))
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)

  useLayoutEffect(() => {
    controller.configure(options)
  }, [controller, options])

  useEffect(() => {
    controller.activate()
    const enter = () => {
      controller.cancelHide()
      if (!controller.getSnapshot().isShown) { void controller.show().catch(() => {}) }
    }
    const leave = () => controller.scheduleHide()
    document.addEventListener('mouseenter', enter)
    document.addEventListener('mouseleave', leave)
    return () => {
      controller.dispose()
      document.removeEventListener('mouseenter', enter)
      document.removeEventListener('mouseleave', leave)
    }
  }, [controller])

  useIpcListener(Channel.BROWSER_WINDOW, (event: string) => {
    if (event === BrowserWindowApi.EVENT_MOVED) { void controller.onMoved().catch(() => {}) }
  })

  return {
    ...state,
    show: controller.show,
    hide: controller.hide,
    stickToEdge: controller.stickToEdge,
    resetPosition: controller.resetPosition,
    scheduleHide: controller.scheduleHide,
    cancelHide: controller.cancelHide,
    onMoved: controller.onMoved,
  }
}
