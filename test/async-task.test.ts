import { act, Activity, createElement, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAsyncTask } from '../src/hooks/use-async-task'

const cleanup = new Set<() => void>()

function renderHook<T>(useHook: () => T, strictMode = false) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let current: T
  let renderCount = 0
  let hidden = false

  function Harness() {
    current = useHook()
    renderCount++
    return null
  }

  const render = () => {
    const content = createElement(Activity, {
      mode: hidden ? 'hidden' : 'visible',
      children: createElement(Suspense, { fallback: null }, createElement(Harness)),
    })
    act(() => root.render(strictMode ? createElement(StrictMode, null, content) : content))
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
    setHidden(value: boolean) {
      hidden = value
      render()
    },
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
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
  for (const unmount of cleanup) {
    unmount()
  }
  vi.unstubAllGlobals()
})

describe('useAsyncTask', () => {
  it('does not execute on mount or rerender, including StrictMode', () => {
    const task = vi.fn(async () => 'result')
    const hook = renderHook(() => useAsyncTask(task), true)
    hook.rerender()

    expect(task).not.toHaveBeenCalled()
    expect(hook.current).toMatchObject({ loading: false, data: undefined, error: undefined })
  })

  it('forwards typed arguments and returns the result in StrictMode', async () => {
    const task = vi.fn(async (name: string, count: number) => ({ name, count }))
    const hook = renderHook(() => useAsyncTask(task), true)

    await act(async () => {
      await expect(hook.current.execute('photos', 3)).resolves.toEqual({ name: 'photos', count: 3 })
    })
    expect(task).toHaveBeenCalledExactlyOnceWith('photos', 3)
    expect(hook.current).toMatchObject({ loading: false, data: { name: 'photos', count: 3 }, error: undefined })
  })

  it('keeps execute/reset stable and uses the latest committed inline callback', async () => {
    let multiplier = 2
    const hook = renderHook(() => {
      const committedMultiplier = multiplier
      return useAsyncTask(async (value: number) => value * committedMultiplier)
    })
    const { execute, reset } = hook.current
    multiplier = 4
    hook.rerender()

    expect(hook.current.execute).toBe(execute)
    expect(hook.current.reset).toBe(reset)
    await act(async () => {
      await expect(execute(3)).resolves.toBe(12)
    })
    expect(hook.current.data).toBe(12)
  })

  it('does not adopt a callback from a suspended, uncommitted render', async () => {
    let value = 'committed'
    let suspended = false
    const neverReady = new Promise<never>(() => {})
    const hook = renderHook(() => {
      const renderedValue = value
      const result = useAsyncTask(async () => renderedValue)
      if (suspended) {
        throw neverReady
      }
      return result
    })
    const { execute } = hook.current
    value = 'next'
    suspended = true
    hook.rerender()

    await act(async () => {
      await expect(execute()).resolves.toBe('committed')
    })
    suspended = false
    hook.rerender()
    expect(hook.current.loading).toBe(false)
    await act(async () => {
      await expect(execute()).resolves.toBe('next')
    })
  })

  it('preserves previous data while refreshing and after a rejected refresh', async () => {
    const pending = deferred<string>()
    const error = new Error('Refresh failed')
    const task = vi.fn<() => Promise<string>>().mockResolvedValueOnce('cached').mockReturnValueOnce(pending.promise)
    const hook = renderHook(() => useAsyncTask(task))
    await act(async () => { await hook.current.execute() })

    let execution!: Promise<string>
    act(() => { execution = hook.current.execute() })
    expect(hook.current).toMatchObject({ loading: true, data: 'cached', error: undefined })
    const rejection = expect(execution).rejects.toBe(error)
    await act(async () => {
      pending.reject(error)
      await rejection
    })
    expect(hook.current).toMatchObject({ loading: false, data: 'cached', error })
  })

  it('clears errors when retrying and replaces data on success', async () => {
    const error = new Error('Disconnected')
    const pending = deferred<string>()
    const task = vi.fn<() => Promise<string>>().mockRejectedValueOnce(error).mockReturnValueOnce(pending.promise)
    const hook = renderHook(() => useAsyncTask(task))
    await act(async () => {
      await expect(hook.current.execute()).rejects.toBe(error)
    })
    expect(hook.current.error).toBe(error)

    let execution!: Promise<string>
    act(() => { execution = hook.current.execute() })
    expect(hook.current).toMatchObject({ loading: true, error: undefined })
    await act(async () => {
      pending.resolve('recovered')
      await expect(execution).resolves.toBe('recovered')
    })
    expect(hook.current).toMatchObject({ loading: false, data: 'recovered', error: undefined })
  })

  it('turns a synchronous throw into a rejected execution and exposes the original error', async () => {
    const error = { code: 'UNAVAILABLE' }
    const task = (): Promise<string> => { throw error }
    const hook = renderHook(() => useAsyncTask(task))
    await act(async () => {
      await expect(hook.current.execute()).rejects.toBe(error)
    })
    expect(hook.current).toMatchObject({ loading: false, data: undefined, error })
  })

  it('runs identical calls independently and stays loading until all executions settle', async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    const task = vi.fn<(key: string) => Promise<string>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const hook = renderHook(() => useAsyncTask(task))
    let firstExecution!: Promise<string>
    let secondExecution!: Promise<string>
    act(() => {
      firstExecution = hook.current.execute('same-key')
      secondExecution = hook.current.execute('same-key')
    })
    expect(task).toHaveBeenCalledTimes(2)
    expect(hook.current.loading).toBe(true)

    await act(async () => {
      second.resolve('new')
      await expect(secondExecution).resolves.toBe('new')
    })
    expect(hook.current).toMatchObject({ loading: true, data: 'new' })

    await act(async () => {
      first.resolve('old')
      await expect(firstExecution).resolves.toBe('old')
    })
    expect(hook.current).toMatchObject({ loading: false, data: 'new', error: undefined })
  })

  it('ignores an earlier result while the latest execution is pending', async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    const task = vi.fn<() => Promise<string>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const hook = renderHook(() => useAsyncTask(task))
    let firstExecution!: Promise<string>
    let secondExecution!: Promise<string>
    act(() => {
      firstExecution = hook.current.execute()
      secondExecution = hook.current.execute()
    })
    await act(async () => {
      first.resolve('old')
      await firstExecution
    })
    expect(hook.current).toMatchObject({ loading: true, data: undefined, error: undefined })
    await act(async () => {
      second.resolve('new')
      await secondExecution
    })
    expect(hook.current.data).toBe('new')
  })

  it('does not replace the latest success with an older rejection', async () => {
    const first = deferred<string>()
    const error = new Error('Old failure')
    const task = vi.fn<() => Promise<string>>().mockReturnValueOnce(first.promise).mockResolvedValueOnce('new')
    const hook = renderHook(() => useAsyncTask(task))
    let firstExecution!: Promise<string>
    act(() => { firstExecution = hook.current.execute() })
    const rejection = expect(firstExecution).rejects.toBe(error)
    await act(async () => { await hook.current.execute() })
    await act(async () => {
      first.reject(error)
      await rejection
    })
    expect(hook.current).toMatchObject({ loading: false, data: 'new', error: undefined })
  })

  it('does not replace the latest error with an older success', async () => {
    const first = deferred<string>()
    const error = new Error('Latest failure')
    const task = vi.fn<() => Promise<string>>().mockReturnValueOnce(first.promise).mockRejectedValueOnce(error)
    const hook = renderHook(() => useAsyncTask(task))
    let firstExecution!: Promise<string>
    act(() => { firstExecution = hook.current.execute() })
    await act(async () => {
      await expect(hook.current.execute()).rejects.toBe(error)
    })
    await act(async () => {
      first.resolve('old')
      await firstExecution
    })
    expect(hook.current).toMatchObject({ loading: false, data: undefined, error })
  })

  it('resets visible data/error and invalidates pending results without cancelling operations', async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    const error = new Error('Reset request failed')
    const task = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce('cached')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const hook = renderHook(() => useAsyncTask(task))
    await act(async () => { await hook.current.execute() })
    let firstExecution!: Promise<string>
    let secondExecution!: Promise<string>
    act(() => {
      firstExecution = hook.current.execute()
      secondExecution = hook.current.execute()
      hook.current.reset()
    })
    expect(hook.current).toMatchObject({ loading: true, data: undefined, error: undefined })
    const rejection = expect(secondExecution).rejects.toBe(error)

    await act(async () => {
      first.resolve('ignored')
      await expect(firstExecution).resolves.toBe('ignored')
    })
    expect(hook.current).toMatchObject({ loading: true, data: undefined, error: undefined })
    await act(async () => {
      second.reject(error)
      await rejection
    })
    expect(hook.current).toMatchObject({ loading: false, data: undefined, error: undefined })
  })

  it('allows a fresh execution after reset while old work remains pending', async () => {
    const old = deferred<string>()
    const task = vi.fn<() => Promise<string>>().mockReturnValueOnce(old.promise).mockResolvedValueOnce('fresh')
    const hook = renderHook(() => useAsyncTask(task))
    let oldExecution!: Promise<string>
    act(() => {
      oldExecution = hook.current.execute()
      hook.current.reset()
    })
    await act(async () => { await hook.current.execute() })
    expect(hook.current).toMatchObject({ loading: true, data: 'fresh' })
    await act(async () => {
      old.resolve('stale')
      await oldExecution
    })
    expect(hook.current).toMatchObject({ loading: false, data: 'fresh', error: undefined })
  })

  it('clears a settled error on reset', async () => {
    const error = new Error('Failed')
    const hook = renderHook(() => useAsyncTask(async () => { throw error }))
    await act(async () => {
      await expect(hook.current.execute()).rejects.toBe(error)
    })
    act(() => hook.current.reset())
    expect(hook.current).toMatchObject({ loading: false, data: undefined, error: undefined })
  })

  it('settles pending work while Activity is hidden and restores its latest result', async () => {
    const pending = deferred<string>()
    const hook = renderHook(() => useAsyncTask(() => pending.promise))
    let execution!: Promise<string>
    act(() => { execution = hook.current.execute() })
    expect(hook.current.loading).toBe(true)
    hook.setHidden(true)

    await act(async () => {
      pending.resolve('finished while hidden')
      await expect(execution).resolves.toBe('finished while hidden')
    })
    hook.setHidden(false)
    expect(hook.current).toMatchObject({ loading: false, data: 'finished while hidden', error: undefined })
  })

  it('restores a rejection received while Activity is hidden', async () => {
    const pending = deferred<string>()
    const error = new Error('Failed while hidden')
    const hook = renderHook(() => useAsyncTask(() => pending.promise))
    let execution!: Promise<string>
    act(() => { execution = hook.current.execute() })
    hook.setHidden(true)
    const rejection = expect(execution).rejects.toBe(error)

    await act(async () => {
      pending.reject(error)
      await rejection
    })
    hook.setHidden(false)
    expect(hook.current).toMatchObject({ loading: false, data: undefined, error })
  })

  it('preserves pending counts and reset while Activity is disconnected', async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    const task = vi.fn<() => Promise<string>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const hook = renderHook(() => useAsyncTask(task))
    let firstExecution!: Promise<string>
    let secondExecution!: Promise<string>
    act(() => {
      firstExecution = hook.current.execute()
      secondExecution = hook.current.execute()
    })
    hook.setHidden(true)
    await act(async () => {
      second.resolve('latest while hidden')
      await secondExecution
    })
    hook.setHidden(false)
    expect(hook.current).toMatchObject({ loading: true, data: 'latest while hidden', error: undefined })

    hook.setHidden(true)
    act(() => hook.current.reset())
    await act(async () => {
      first.resolve('old while hidden')
      await firstExecution
    })
    hook.setHidden(false)
    expect(hook.current).toMatchObject({ loading: false, data: undefined, error: undefined })
  })

  it.each(['resolve', 'reject'] as const)('preserves the caller promise after unmount: %s', async (outcome) => {
    const pending = deferred<string>()
    const error = new Error('Late failure')
    const hook = renderHook(() => useAsyncTask(() => pending.promise), true)
    let execution!: Promise<string>
    act(() => { execution = hook.current.execute() })
    hook.unmount()
    const rendersAtUnmount = hook.renderCount

    await act(async () => {
      if (outcome === 'resolve') {
        pending.resolve('finished')
        await expect(execution).resolves.toBe('finished')
      }
      else {
        const rejection = expect(execution).rejects.toBe(error)
        pending.reject(error)
        await rejection
      }
    })
    expect(hook.renderCount).toBe(rendersAtUnmount)
  })
})
