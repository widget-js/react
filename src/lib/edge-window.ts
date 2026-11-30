export type EdgeWindowEdge = 'top' | 'bottom' | 'left' | 'right'

export interface EdgeWindowBounds { x: number, y: number, width: number, height: number }

export interface EdgeWindowHost {
  getBounds: () => Promise<EdgeWindowBounds>
  getWorkArea: (point: { x: number, y: number }) => Promise<EdgeWindowBounds>
  setBounds: (bounds: EdgeWindowBounds) => Promise<unknown>
  show: () => Promise<unknown>
  setAlwaysOnTop: (value: boolean) => Promise<unknown>
  isDraggingWindow: () => Promise<boolean>
}

export interface EdgeWindowOptions {
  initialEdge?: EdgeWindowEdge
  peekSize?: number
  hideDelay?: number
  duration?: number
  enabled?: boolean
  canAutoHide?: () => boolean
  onError?: (error: unknown) => void
}

export interface EdgeWindowState { edge: EdgeWindowEdge, isShown: boolean, error: unknown }

const edges: EdgeWindowEdge[] = ['bottom', 'top', 'left', 'right']

export function validateEdgeWindowOptions(options: EdgeWindowOptions): void {
  if (options.initialEdge !== undefined && !edges.includes(options.initialEdge)) {
    throw new RangeError('initialEdge must be top, bottom, left or right.')
  }
  const peekSize = options.peekSize ?? 6
  if (!Number.isSafeInteger(peekSize) || peekSize <= 0) {
    throw new RangeError('peekSize must be a positive safe integer.')
  }
  for (const [key, value] of [['hideDelay', options.hideDelay ?? 2000], ['duration', options.duration ?? 240]] as const) {
    if (!Number.isFinite(value) || value < 0 || value > 2_147_483_647) {
      throw new RangeError(`${key} must be between 0 and 2147483647 milliseconds.`)
    }
  }
}

function validateBounds(bounds: EdgeWindowBounds): void {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
    || bounds.width <= 0 || bounds.height <= 0) {
    throw new Error('The Widget.js host did not return valid window or display bounds.')
  }
}

/** Internal controller: one queue survives option changes and effect reconnections. */
export function createEdgeWindowController(host: EdgeWindowHost, initialOptions: EdgeWindowOptions = {}) {
  validateEdgeWindowOptions(initialOptions)
  let options = initialOptions
  let state: EdgeWindowState = { edge: options.initialEdge ?? 'bottom', isShown: true, error: undefined }
  const listeners = new Set<() => void>()
  let active = false
  let generation = 0
  let intent: 'show' | 'hide' | undefined
  let moving = false
  let queue = Promise.resolve()
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  let wakeFrame: (() => void) | undefined
  let visibleBounds: EdgeWindowBounds | undefined
  let lastPosition: { x: number, y: number } | undefined

  const enabled = () => active && (options.enabled ?? true)
  const publish = (patch: Partial<EdgeWindowState>) => {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }
  const clearHideTimer = () => {
    clearTimeout(hideTimer)
    hideTimer = undefined
  }
  const invalidate = () => {
    generation++
    clearHideTimer()
    wakeFrame?.()
  }
  const cancelHide = () => {
    clearHideTimer()
    if (intent === 'hide') { invalidate() }
  }
  const waitFrame = () => new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout>
    const finish = () => {
      clearTimeout(timer)
      wakeFrame = undefined
      resolve()
    }
    timer = setTimeout(finish, 16)
    wakeFrame = finish
  })
  const report = (error: unknown) => {
    if (active) {
      publish({ error })
      try {
        options.onError?.(error)
      }
      catch {
        // An error observer must not replace the original host failure.
      }
    }
  }
  const enqueue = (operation: (current: () => boolean) => Promise<void>) => {
    const token = generation
    const current = () => enabled() && token === generation
    const result = queue.then(async () => {
      if (!current()) { return }
      try {
        publish({ error: undefined })
        await operation(current)
      }
      catch (error) {
        if (current()) { report(error) }
        throw error
      }
      finally {
        if (token === generation) { intent = undefined }
      }
    })
    queue = result.catch(() => {})
    return result
  }

  async function move(visible: boolean, target: EdgeWindowEdge | 'nearest' | 'bottom-center' | undefined, current: () => boolean, knownBounds?: EdgeWindowBounds) {
    const proceed = () => current() && (visible || (options.canAutoHide?.() ?? true))
    if (!proceed()) { return }
    moving = true
    try {
      const dragging = await host.isDraggingWindow()
      if (!proceed()) { return }
      if (dragging) {
        visibleBounds = undefined
        lastPosition = undefined
        publish({ isShown: true })
        return
      }
      const bounds = knownBounds ?? await host.getBounds()
      if (!proceed()) { return }
      validateBounds(bounds)
      const anchor = !target && !state.isShown && visibleBounds ? visibleBounds : bounds
      const area = await host.getWorkArea({ x: anchor.x + anchor.width / 2, y: anchor.y + anchor.height / 2 })
      if (!proceed()) { return }
      validateBounds(area)
      const maxX = area.x + Math.max(0, area.width - bounds.width)
      const maxY = area.y + Math.max(0, area.height - bounds.height)
      const position = { x: Math.min(maxX, Math.max(area.x, anchor.x)), y: Math.min(maxY, Math.max(area.y, anchor.y)) }
      let edge = target === 'bottom-center' ? 'bottom' : target === 'nearest' ? state.edge : target ?? state.edge
      if (target === 'nearest') {
        const distances: Record<EdgeWindowEdge, number> = {
          bottom: Math.abs(bounds.y + bounds.height - area.y - area.height),
          top: Math.abs(bounds.y - area.y),
          left: Math.abs(bounds.x - area.x),
          right: Math.abs(bounds.x + bounds.width - area.x - area.width),
        }
        edge = edges.reduce((nearest, candidate) => distances[candidate] < distances[nearest] ? candidate : nearest, edges[0])
      }
      if (target === 'bottom-center') { position.x = Math.round((area.x + maxX) / 2) }
      if (edge === 'left') { position.x = area.x }
      if (edge === 'right') { position.x = maxX }
      if (edge === 'top') { position.y = area.y }
      if (edge === 'bottom') { position.y = maxY }
      visibleBounds = { ...bounds, ...position }
      if (!visible) {
        const peek = Math.min(options.peekSize ?? 6, edge === 'left' || edge === 'right' ? bounds.width : bounds.height)
        if (edge === 'left') { position.x = area.x - bounds.width + peek }
        if (edge === 'right') { position.x = area.x + area.width - peek }
        if (edge === 'top') { position.y = area.y - bounds.height + peek }
        if (edge === 'bottom') { position.y = area.y + area.height - peek }
        // Keep the visible anchor before the first hide frame, so show can reverse it.
        publish({ edge, isShown: false })
      }
      else {
        await host.show()
        if (!proceed()) { return }
        await host.setAlwaysOnTop(true)
        if (!proceed()) { return }
      }
      const duration = target === 'bottom-center' || (bounds.x === position.x && bounds.y === position.y)
        ? 0
        : options.duration ?? 240
      const started = Date.now()
      while (proceed()) {
        const draggingNow = await host.isDraggingWindow()
        if (!proceed()) { return }
        if (draggingNow) {
          // The user now owns the position, even if moved events were suppressed
          // during our animation. Never restore the old hidden-window anchor.
          visibleBounds = undefined
          lastPosition = undefined
          publish({ isShown: true })
          return
        }
        const progress = duration === 0 ? 1 : Math.min(1, (Date.now() - started) / duration)
        const eased = 1 - (1 - progress) ** 3
        lastPosition = {
          x: Math.round(bounds.x + (position.x - bounds.x) * eased),
          y: Math.round(bounds.y + (position.y - bounds.y) * eased),
        }
        await host.setBounds({ ...lastPosition, width: bounds.width, height: bounds.height })
        if (!proceed()) { return }
        if (progress === 1) {
          publish({ edge, isShown: visible })
          return
        }
        await waitFrame()
      }
    }
    finally {
      moving = false
    }
  }

  const requestMove = (visible: boolean, target?: EdgeWindowEdge | 'bottom-center') => {
    invalidate()
    intent = visible ? 'show' : 'hide'
    return enqueue(current => move(visible, target, current))
  }
  const show = () => requestMove(true)
  const hide = () => requestMove(false)
  const scheduleHide = () => {
    cancelHide()
    if (!enabled()) { return }
    try {
      if (options.canAutoHide?.() === false) { return }
    }
    catch (error) {
      report(error)
      return
    }
    hideTimer = setTimeout(() => { void hide().catch(() => {}) }, options.hideDelay ?? 2000)
  }
  const onMoved = () => {
    if (!enabled() || moving) { return Promise.resolve() }
    return enqueue(async (current) => {
      const bounds = await host.getBounds()
      if (!current()) { return }
      validateBounds(bounds)
      if (bounds.x === lastPosition?.x && bounds.y === lastPosition?.y) { return }
      cancelHide()
      // An external move supersedes the previously hidden anchor.
      visibleBounds = undefined
      await move(true, 'nearest', current, bounds)
      if (current()) { scheduleHide() }
    })
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    configure(next: EdgeWindowOptions) {
      validateEdgeWindowOptions(next)
      if (options.enabled !== next.enabled || options.peekSize !== next.peekSize
        || options.hideDelay !== next.hideDelay || options.duration !== next.duration) {
        invalidate()
      }
      options = next
    },
    activate() { active = true },
    dispose() { active = false; invalidate() },
    show,
    hide,
    stickToEdge: (edge: EdgeWindowEdge) => requestMove(true, edge),
    resetPosition: () => requestMove(true, 'bottom-center'),
    cancelHide,
    scheduleHide,
    onMoved,
  }
}
