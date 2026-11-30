import type { DesktopPermissionRequest, DesktopPermissionResult } from '@widget-js/core'
import type { UsePermissionRequestReturn } from './use-permission-request'
import { DesktopApi } from '@widget-js/core'
import { usePermissionRequest } from './use-permission-request'

export type UseDesktopPermissionReturn = UsePermissionRequestReturn<DesktopPermissionRequest, DesktopPermissionResult>

function requestDesktopPermission(request: DesktopPermissionRequest) {
  return DesktopApi.requestPermission(request)
}

/**
 * Request wallpaper or wallpaper-widget access from a user action.
 * The last decision is informational: each operation should request permission
 * again because one-time grants are consumed and other grants can be revoked.
 */
export function useDesktopPermission(): UseDesktopPermissionReturn {
  return usePermissionRequest(requestDesktopPermission)
}
