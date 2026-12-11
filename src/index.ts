import http from 'node:http'
import { bootstrapEnv, loadConfig, type Config } from './config.js'
import { createLogger } from './logger.js'
import {
  RelayWorker,
  type RelaySender,
  type RelayWorkerOptions,
  type WaMessageKey
} from './relay/worker.js'
import { Store } from './store/db.js'
import { TelegramClient, type AdminController } from './telegram/client.js'
import { TelegramLogSink } from './telegram/log-sink.js'
import { PairingService } from './telegram/pairing.js'
import { createTdlClient } from './telegram/tdl.js'
import { downloadTdMedia } from './relay/media.js'
import { WhatsAppClient } from './whatsapp/client.js'
import type { MediaHandle, NormalizedPost } from './types.js'

class LazyController implements AdminController {
  private inner?: AdminController

  set(controller: AdminController): void {
    this.inner = controller
  }

  private get(): AdminController {
    if (!this.inner) throw new Error('admin controller is not ready')
    return this.inner
  }

  requestLogin(): Promise<string> {
    return this.get().requestLogin()
  }

  requestQr(): Promise<string> {
    return this.get().requestQr()
  }

  logout(): Promise<string> {
    return this.get().logout()
  }

  status(): Promise<string> {
    return this.get().status()
  }
}

class Controller implements AdminController {
  constructor(
    private readonly wa: WhatsAppClient,
    private readonly store: Store,
    private readonly sink: TelegramLogSink,
    private readonly config: Config,
    private readonly telegramStatus: () => string
  ) {}

  async requestLogin(): Promise<string> {
    if (this.config.DRY_RUN) return 'DRY_RUN is enabled; pairing is disabled.'
    return this.wa.requestPairingCode('manual')
  }

  async requestQr(): Promise<string> {
    if (this.config.DRY_RUN) return 'DRY_RUN is enabled; pairing is disabled.'
    return this.wa.requestQrCode()
  }

  async logout(): Promise<string> {
    if (this.config.DRY_RUN) return 'DRY_RUN is enabled; nothing to log out.'
    return this.wa.logout()
  }

  async status(): Promise<string> {
    const counts = this.store.counts()
    const sinkStats = this.sink.stats()
    const lastUpdateAt = this.store.getState('tg_last_update_at')
    const lastRelayAt = this.store.getState('last_relay_at')
    const uptime = Math.floor(process.uptime())

    return [
      this.telegramStatus(),
      this.wa.status(),
      `Queue: ${counts.pending} pending, ${counts.sending} sending, ${counts.done} done, ` +
        `${counts.failed} failed, ${counts.skipped} skipped`,
      `Last Telegram update: ${
        lastUpdateAt ? new Date(Number(lastUpdateAt)).toISOString() : 'never'
      }`,
      `Last relay: ${lastRelayAt ? new Date(Number(lastRelayAt)).toISOString() : 'never'}`,
      `Logs: ${sinkStats.queued} queued, ${sinkStats.dropped} dropped` +
        (sinkStats.paused ? ' (paused)' : ''),
      `Uptime: ${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m`,
      this.config.DRY_RUN ? 'Mode: DRY_RUN' : 'Mode: live'
    ].join('\n')
  }
}

class DryRunSender implements RelaySender {
  constructor(private readonly logger: ReturnType<typeof createLogger>) {}

  isReady(): boolean {
    return true
  }

  async send(post: NormalizedPost): Promise<{ jid: string; messageId: string }> {
    this.logger.info(
      {
        messageId: post.sourceMessageId,
        kind: post.kind,
        caption: post.caption?.slice(0, 80) ?? post.text?.slice(0, 80)
      },
      '[dry-run] post would be relayed'
    )
    return { jid: 'dry-run', messageId: `dry-${post.sourceMessageId}` }
  }

  async edit(post: NormalizedPost, key: WaMessageKey): Promise<void> {
    this.logger.info(
      {
        messageId: post.sourceMessageId,
        kind: post.kind,
        waMessageId: key.id,
        caption: post.caption?.slice(0, 80) ?? post.text?.slice(0, 80)
      },
      '[dry-run] post edit would be applied'
    )
  }
}

function startHealthServer(port: number, getState: () => Record<string, unknown>): () => void {
  const server = http.createServer((request, response) => {
    if (request.url !== '/healthz') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(getState()))
  })
  server.listen(port, '127.0.0.1')
  return () => server.close()
}

async function main(): Promise<void> {
  const envFile = bootstrapEnv()
  const config = loadConfig()

  const store = new Store(config.WA_DB_PATH)
  const sink = new TelegramLogSink({
    ringSize: config.LOG_RING_SIZE,
    digestMs: config.LOG_DIGEST_MS
  })
  const logger = createLogger(config, sink)

  const tdl = createTdlClient(config)
  const lazyController = new LazyController()

  let wa: WhatsAppClient | undefined
  const telegram = new TelegramClient({
    client: tdl,
    restartClient: () => createTdlClient(config),
    config,
    store,
    logger,
    sink,
    controller: lazyController,
    onAdminKnown: userId => {
      logger.info({ userId }, 'admin DM target registered')
      if (!config.DRY_RUN && wa && !wa.isRegistered()) {
        const request =
          wa.getLoginMethod() === 'qr' ? wa.requestQrCode() : wa.requestPairingCode('initial')
        void request.catch(error => {
          logger.error(
            { reason: error instanceof Error ? error.message : String(error) },
            'pairing request after /start failed'
          )
        })
      }
    }
  })

  const getAdminUserId = (): number | undefined =>
    telegram.getAdminUserId() ?? config.TG_ADMIN_USER_ID

  const pairing = new PairingService({
    transport: telegram,
    logger,
    getAdminUserId
  })

  const downloadMedia = (post: NormalizedPost): Promise<MediaHandle> =>
    downloadTdMedia(tdl, post, config.TDLIB_DOWNLOAD_TIMEOUT_MS, logger)

  wa = new WhatsAppClient({
    config,
    store,
    logger,
    pairing,
    downloadMedia,
    getAdminUserId
  })

  const controller = new Controller(wa, store, sink, config, () => telegram.statusLine())
  lazyController.set(controller)

  sink.attach(async text => {
    await telegram.sendTextToAdmin(text)
  })

  logger.info(
    {
      envFile,
      sourceChat: config.TG_SOURCE_CHAT_ID,
      channel: config.WA_CHANNEL_JID ?? config.WA_CHANNEL_INVITE,
      dryRun: config.DRY_RUN,
      logLevel: config.LOG_LEVEL
    },
    'starting telegram-to-whatsapp relay'
  )

  if (config.RELAY_EDITS) {
    logger.info('RELAY_EDITS enabled; text and caption edits will be relayed')
  }

  const abort = new AbortController()
  let shuttingDown = false

  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info({ signal }, 'shutdown requested')
    abort.abort()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  process.on('uncaughtException', error => {
    logger.fatal({ err: error }, 'uncaught exception')
    setTimeout(() => process.exit(1), 1000).unref()
  })
  process.on('unhandledRejection', reason => {
    logger.fatal({ err: reason }, 'unhandled rejection')
    setTimeout(() => process.exit(1), 1000).unref()
  })

  let closeHealth: (() => void) | undefined
  if (config.HEALTH_PORT) {
    closeHealth = startHealthServer(config.HEALTH_PORT, () => ({
      telegram: telegram.statusLine(),
      waReady: wa.isReady(),
      queueDepth: store.queueDepth(),
      counts: store.counts(),
      logs: sink.stats()
    }))
    logger.info({ port: config.HEALTH_PORT }, 'health endpoint listening on 127.0.0.1')
  }

  const sender: RelaySender = config.DRY_RUN ? new DryRunSender(logger) : wa

  const worker = new RelayWorker({
    store,
    sender,
    logger,
    sink,
    delayMs: config.SEND_DELAY_MS
  } satisfies RelayWorkerOptions)

  const workerTask = worker.run(abort.signal).catch(error => {
    logger.error(
      { reason: error instanceof Error ? error.message : String(error) },
      'relay worker crashed'
    )
  })

  if (!config.DRY_RUN) {
    wa.start().catch(error => {
      logger.error(
        { reason: error instanceof Error ? error.message : String(error) },
        'whatsapp failed to start; will retry on /login'
      )
    })
  }

  let failed = false
  try {
    await telegram.start(abort.signal)
  } catch (error) {
    failed = true
    logger.fatal(
      { reason: error instanceof Error ? error.message : String(error) },
      'telegram client failed'
    )
  } finally {
    abort.abort()
  }
  process.exitCode = failed ? 1 : 0

  await workerTask
  await wa.stop()
  await telegram.stop()
  closeHealth?.()
  store.close()
  await Promise.race([
    new Promise<void>(resolve => sink.end(resolve)),
    new Promise<void>(resolve => {
      setTimeout(resolve, 2000).unref()
    })
  ])
}

main().catch(error => {
  // Nothing else can report at this point; a single redacted line on stderr is
  // preferable to a silent crash when the secrets file is unreadable.
  console.error('fatal startup error:', error instanceof Error ? error.message : error)
  process.exit(1)
})
