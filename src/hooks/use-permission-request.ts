import { useCallback, useEffect, useRef, useState } from 'react'

type PermissionDecision = 'allow' | 'allow-once' | 'deny'

export interface UsePermissionRequestReturn<TRequest, TResult extends PermissionDecision> {
  /** Request a decision from the host. Rejections are also exposed through error. */
  requestPermission: (request: TRequest) => Promise<TResult>
  /** Whether any request made by this hook is still pending. */
  requesting: boolean
  /** The latest request's decision, not a query of currently granted permissions. */
  result: TResult | undefined
  error: unknown
}

/** Shared request state; permission decisions are never cached or reused. */
export function usePermissionRequest<TRequest, TResult extends PermissionDecision>(
  requestFromHost: (request: TRequest) => Promise<TResult>,
): UsePermissionRequestReturn<TRequest, TResult> {
  const [state, setState] = useState<{
    pending: number
    result: TResult | undefined
    error: unknown
  }>({ pending: 0, result: undefined, error: undefined })
  const mountedRef = useRef(true)
  const latestRequestRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const requestPermission = useCallback(async (request: TRequest): Promise<TResult> => {
    const requestId = ++latestRequestRef.current
    if (mountedRef.current) {
      setState(previous => ({ pending: previous.pending + 1, result: undefined, error: undefined }))
    }

    const finish = (result: TResult | undefined, error: unknown) => {
      if (mountedRef.current) {
        setState(previous => ({
          ...previous,
          pending: previous.pending - 1,
          ...(requestId === latestRequestRef.current ? { result, error } : {}),
        }))
      }
    }

    try {
      const result = await requestFromHost(request)
      // Browser previews can resolve undefined when the Electron bridge is absent.
      if (result !== 'allow' && result !== 'allow-once' && result !== 'deny') {
        throw new Error('No valid permission decision was returned. A Widget.js host with permission support is required.')
      }
      finish(result, undefined)
      return result
    }
    catch (error) {
      finish(undefined, error)
      throw error
    }
  }, [requestFromHost])

  return { requestPermission, requesting: state.pending > 0, result: state.result, error: state.error }
}
