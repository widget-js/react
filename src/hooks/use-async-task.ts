import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface UseAsyncTaskReturn<TArgs extends unknown[], TResult> {
  /** Run the latest committed task; each call retains its own result or rejection. */
  execute: (...args: TArgs) => Promise<TResult>
  /** The latest successful result, retained while refreshing or after a failure. */
  data: TResult | undefined
  error: unknown
  /** Whether any execution is pending, including executions invalidated by reset. */
  loading: boolean
  /** Clear data/error and ignore pending results without cancelling their operations. */
  reset: () => void
}

interface AsyncTaskState<TResult> {
  pending: number
  data: TResult | undefined
  error: unknown
}

/**
 * Manage an explicitly triggered asynchronous task without caching or combining calls.
 * Only the latest execution updates data/error; mounting never executes the task.
 */
export function useAsyncTask<TArgs extends unknown[], TResult>(
  task: (...args: TArgs) => Promise<TResult>,
): UseAsyncTaskReturn<TArgs, TResult> {
  const [state, setState] = useState<AsyncTaskState<TResult>>({
    pending: 0,
    data: undefined,
    error: undefined,
  })
  const stateRef = useRef(state)
  const taskRef = useRef(task)
  const mountedRef = useRef(true)
  const latestExecutionRef = useRef(0)

  // Updating after commit keeps abandoned renders from replacing the active task.
  useLayoutEffect(() => {
    taskRef.current = task
  }, [task])

  useEffect(() => {
    mountedRef.current = true
    // Activity reconnects effects after hiding while retaining this hook's state.
    setState(stateRef.current)
    return () => {
      mountedRef.current = false
    }
  }, [])

  const updateState = useCallback((update: (previous: AsyncTaskState<TResult>) => AsyncTaskState<TResult>) => {
    // Always settle task bookkeeping, even while Activity has disconnected effects.
    stateRef.current = update(stateRef.current)
    if (mountedRef.current) {
      setState(stateRef.current)
    }
  }, [])

  const execute = useCallback(async (...args: TArgs): Promise<TResult> => {
    const executionId = ++latestExecutionRef.current
    updateState(previous => ({ ...previous, pending: previous.pending + 1, error: undefined }))

    const finish = (update: Partial<Pick<AsyncTaskState<TResult>, 'data' | 'error'>>) => {
      updateState(previous => ({
        ...previous,
        pending: previous.pending - 1,
        ...(executionId === latestExecutionRef.current ? update : {}),
      }))
    }

    try {
      const data = await taskRef.current(...args)
      finish({ data, error: undefined })
      return data
    }
    catch (error) {
      finish({ error })
      throw error
    }
  }, [updateState])

  const reset = useCallback(() => {
    latestExecutionRef.current++
    updateState(previous => ({ ...previous, data: undefined, error: undefined }))
  }, [updateState])

  return { execute, data: state.data, error: state.error, loading: state.pending > 0, reset }
}
