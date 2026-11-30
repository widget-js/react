import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDesktopPermission } from '../src/hooks/use-desktop-permission'
import { useFilePermission } from '../src/hooks/use-file-permission'

const host = vi.hoisted(() => ({
  file: vi.fn(),
  desktop: vi.fn(),
}))

vi.mock('@widget-js/core', () => ({
  FileApi: { requestPermission: host.file },
  DesktopApi: { requestPermission: host.desktop },
}))

const fileRequest = {
  action: 'read',
  scope: 'directory',
  path: 'C:/Photos',
  widgetId: 'photo-1',
  widgetName: 'photos',
} as const

const cleanup = new Set<() => void>()

function renderHook<T>(useHook: () => T, strictMode = false) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let current: T
  let renderCount = 0

  function Harness() {
    current = useHook()
    renderCount++
    return null
  }

  const render = () => {
    act(() => root.render(strictMode
      ? createElement(StrictMode, null, createElement(Harness))
      : createElement(Harness)))
  }
  const unmount = () => {
    if (!cleanup.delete(unmount)) {
      return
    }
    act(() => root.unmount())
    container.remove()
  }
  cleanup.add(unmount)
  render()

  return {
    get current() { return current },
    get renderCount() { return renderCount },
    rerender: render,
    unmount,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
  for (const unmount of cleanup) {
    unmount()
  }
  vi.unstubAllGlobals()
})

describe('permission hooks', () => {
  it('does not request on mount or rerender, including StrictMode', () => {
    const hook = renderHook(() => ({ file: useFilePermission(), desktop: useDesktopPermission() }), true)
    const requestFile = hook.current.file.requestPermission
    const requestDesktop = hook.current.desktop.requestPermission
    hook.rerender()

    expect(host.file).not.toHaveBeenCalled()
    expect(host.desktop).not.toHaveBeenCalled()
    expect(hook.current.file).toMatchObject({ requesting: false, result: undefined, error: undefined })
    expect(hook.current.desktop).toMatchObject({ requesting: false, result: undefined, error: undefined })
    expect(hook.current.file.requestPermission).toBe(requestFile)
    expect(hook.current.desktop.requestPermission).toBe(requestDesktop)
  })

  it.each(['allow', 'allow-once', 'deny'] as const)('returns the file decision %s and forwards all fields', async (decision) => {
    host.file.mockResolvedValue(decision)
    const hook = renderHook(useFilePermission)

    await act(async () => {
      await expect(hook.current.requestPermission(fileRequest)).resolves.toBe(decision)
    })

    expect(host.file).toHaveBeenCalledExactlyOnceWith(fileRequest)
    expect(host.desktop).not.toHaveBeenCalled()
    expect(hook.current).toMatchObject({ requesting: false, result: decision, error: undefined })
  })

  it.each(['allow', 'allow-once', 'deny'] as const)('returns the desktop decision %s for both actions', async (decision) => {
    host.desktop.mockResolvedValue(decision)
    const hook = renderHook(useDesktopPermission)

    for (const action of ['set-wallpaper', 'set-wallpaper-widget'] as const) {
      await act(async () => {
        await expect(hook.current.requestPermission({ action })).resolves.toBe(decision)
      })
      expect(host.desktop).toHaveBeenLastCalledWith({ action })
      expect(hook.current).toMatchObject({ requesting: false, result: decision, error: undefined })
    }
    expect(host.file).not.toHaveBeenCalled()
  })

  it('makes a new host request for each operation after both one-time and persistent decisions', async () => {
    host.file.mockResolvedValueOnce('allow-once').mockResolvedValueOnce('allow').mockResolvedValueOnce('deny')
    const hook = renderHook(useFilePermission)

    for (const decision of ['allow-once', 'allow', 'deny']) {
      await act(async () => {
        await expect(hook.current.requestPermission(fileRequest)).resolves.toBe(decision)
      })
    }
    expect(host.file).toHaveBeenCalledTimes(3)
  })

  it('exposes rejections, clears the error while retrying, and recovers on success', async () => {
    const error = new Error('IPC disconnected')
    host.file.mockRejectedValueOnce(error)
    const hook = renderHook(useFilePermission)

    await act(async () => {
      await expect(hook.current.requestPermission(fileRequest)).rejects.toBe(error)
    })
    expect(hook.current).toMatchObject({ requesting: false, result: undefined, error })

    const retry = deferred<'allow'>()
    host.file.mockReturnValueOnce(retry.promise)
    let request!: Promise<string>
    act(() => { request = hook.current.requestPermission(fileRequest) })
    expect(hook.current).toMatchObject({ requesting: true, result: undefined, error: undefined })

    await act(async () => {
      retry.resolve('allow')
      await expect(request).resolves.toBe('allow')
    })
    expect(hook.current).toMatchObject({ requesting: false, result: 'allow', error: undefined })
  })

  it('handles synchronous host failures as rejected requests', async () => {
    const error = new Error('Unsupported host API')
    host.desktop.mockImplementationOnce(() => { throw error })
    const hook = renderHook(useDesktopPermission)

    await act(async () => {
      await expect(hook.current.requestPermission({ action: 'set-wallpaper' })).rejects.toBe(error)
    })
    expect(hook.current).toMatchObject({ requesting: false, result: undefined, error })
  })

  it.each([undefined, null, 'granted'])('rejects invalid host decisions such as %s', async (decision) => {
    host.file.mockResolvedValueOnce(decision)
    host.desktop.mockResolvedValueOnce(decision)
    const hook = renderHook(() => ({ file: useFilePermission(), desktop: useDesktopPermission() }))

    await act(async () => {
      await expect(hook.current.file.requestPermission(fileRequest)).rejects.toThrow('Widget.js host')
      await expect(hook.current.desktop.requestPermission({ action: 'set-wallpaper' })).rejects.toThrow('Widget.js host')
    })
    for (const state of [hook.current.file, hook.current.desktop]) {
      expect(state.requesting).toBe(false)
      expect(state.result).toBeUndefined()
      expect(state.error).toBeInstanceOf(Error)
    }
  })

  it('does not merge overlapping requests and keeps pending until every request settles', async () => {
    const first = deferred<'allow-once'>()
    const second = deferred<'deny'>()
    host.file.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const hook = renderHook(useFilePermission)
    let firstRequest!: Promise<string>
    let secondRequest!: Promise<string>

    act(() => {
      firstRequest = hook.current.requestPermission(fileRequest)
      secondRequest = hook.current.requestPermission(fileRequest)
    })
    expect(host.file).toHaveBeenCalledTimes(2)
    expect(hook.current.requesting).toBe(true)

    await act(async () => {
      second.resolve('deny')
      await expect(secondRequest).resolves.toBe('deny')
    })
    expect(hook.current).toMatchObject({ requesting: true, result: 'deny', error: undefined })

    await act(async () => {
      first.resolve('allow-once')
      await expect(firstRequest).resolves.toBe('allow-once')
    })
    expect(hook.current).toMatchObject({ requesting: false, result: 'deny', error: undefined })
  })

  it('does not show an earlier result while the latest target is pending', async () => {
    const first = deferred<'allow'>()
    const second = deferred<'deny'>()
    host.file.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const hook = renderHook(useFilePermission)
    let firstRequest!: Promise<string>
    let secondRequest!: Promise<string>
    const nextTarget = { action: 'write', scope: 'file', path: 'C:/Photos/new.png' } as const

    act(() => {
      firstRequest = hook.current.requestPermission(fileRequest)
      secondRequest = hook.current.requestPermission(nextTarget)
    })
    await act(async () => {
      first.resolve('allow')
      await firstRequest
    })
    expect(hook.current).toMatchObject({ requesting: true, result: undefined, error: undefined })
    expect(host.file).toHaveBeenNthCalledWith(2, nextTarget)

    await act(async () => {
      second.resolve('deny')
      await secondRequest
    })
    expect(hook.current.result).toBe('deny')
  })

  it('keeps the latest decision when an older request later rejects', async () => {
    const first = deferred<'allow'>()
    host.desktop.mockReturnValueOnce(first.promise).mockResolvedValueOnce('allow')
    const hook = renderHook(useDesktopPermission)
    let firstRequest!: Promise<string>
    act(() => { firstRequest = hook.current.requestPermission({ action: 'set-wallpaper' }) })
    const rejection = expect(firstRequest).rejects.toThrow('Old request failed')

    await act(async () => {
      await hook.current.requestPermission({ action: 'set-wallpaper-widget' })
    })
    await act(async () => {
      first.reject(new Error('Old request failed'))
      await rejection
    })
    expect(hook.current).toMatchObject({ requesting: false, result: 'allow', error: undefined })
  })

  it('resolves a pending request after unmount without rendering again', async () => {
    const pending = deferred<'allow-once'>()
    host.file.mockReturnValueOnce(pending.promise)
    const hook = renderHook(useFilePermission, true)
    let request!: Promise<string>
    act(() => { request = hook.current.requestPermission(fileRequest) })
    hook.unmount()
    const rendersAtUnmount = hook.renderCount

    await act(async () => {
      pending.resolve('allow-once')
      await expect(request).resolves.toBe('allow-once')
    })
    expect(hook.renderCount).toBe(rendersAtUnmount)
  })
})
