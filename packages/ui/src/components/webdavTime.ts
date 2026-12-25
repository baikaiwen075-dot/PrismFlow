import type { WebDavSyncConfig } from '@prismflow/core'

export function webdavSyncTime(config: WebDavSyncConfig, locale: string) {
  const date = new Date(config.lastSyncedAt ?? NaN)
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString(locale)
}
