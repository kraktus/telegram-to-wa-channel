import * as tdl from 'tdl'
import fs from 'node:fs'
import { getTdjson } from 'prebuilt-tdlib'
import type { Config } from '../config.js'
import type { TdClient } from './tdlib.js'

let configured = false

/**
 * Create the real tdl client. Kept in its own module so unit tests never load
 * the native `libtdjson` through `prebuilt-tdlib`.
 */
export function createTdlClient(config: Config): TdClient {
  if (!configured) {
    // `configure` must run before the first createClient/execute call.
    tdl.configure({ tdjson: getTdjson() })
    configured = true
  }

  for (const directory of [config.TDLIB_DATABASE_DIR, config.TDLIB_FILES_DIR]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(directory, 0o700)
    } catch {
      // Best effort; a shared volume may not allow chmod.
    }
  }

  const client = tdl.createClient({
    apiId: config.TELEGRAM_API_ID,
    apiHash: config.TELEGRAM_API_HASH,
    databaseDirectory: config.TDLIB_DATABASE_DIR,
    filesDirectory: config.TDLIB_FILES_DIR,
    databaseEncryptionKey: Buffer.from(config.TDLIB_ENCRYPTION_KEY, 'base64').toString('base64'),
    skipOldUpdates: !config.TG_BACKFILL
  })

  return client as unknown as TdClient
}
