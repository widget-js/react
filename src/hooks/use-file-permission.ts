import type { FilePermissionRequest, FilePermissionResult } from '@widget-js/core'
import type { UsePermissionRequestReturn } from './use-permission-request'
import { FileApi } from '@widget-js/core'
import { usePermissionRequest } from './use-permission-request'

export type UseFilePermissionReturn = UsePermissionRequestReturn<FilePermissionRequest, FilePermissionResult>

function requestFilePermission(request: FilePermissionRequest) {
  return FileApi.requestPermission(request)
}

/**
 * Request file or directory access from a user action; mounting does not prompt.
 * Only allow / allow-once permit the next operation. A one-time grant may be
 * consumed by checks such as exists(), so request again for subsequent operations.
 */
export function useFilePermission(): UseFilePermissionReturn {
  return usePermissionRequest(requestFilePermission)
}
