import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Config } from '../config.js'
import type { AppLogger } from '../logger.js'
import type { Store } from '../store/db.js'
import type { NormalizedPost } from '../types.js'
import { MediaGroupBuffer } from '../relay/groups.js'
import { normalizeTdMessage } from './normalize.js'
import type { TelegramLogSink } from './log-sink.js'
import type { TdChat, TdClient, TdMessage, TdMessageContent, TdUpdate, TdUser } from './tdlib.js'
import type { TelegramTransport } from './transport.js'

export interface AdminController {
  requestLogin(): Promise<string>
  requestQr(): Promise<string>
  logout(): Promise<string>
  status(): Promise<string>
}

export interface TelegramClientOptions {
  client: TdClient
  /** Recreate the TDLib client after authorizationStateClosed. */
  restartClient?: () => TdClient
  config: Config
  store: Store
  logger: AppLogger
  sink?: TelegramLogSink
  controller: AdminController
  onAdminKnown?: (userId: number) => void
}

const ADMIN_STATE_KEY = 'admin_user_id'
const ADMIN_CHAT_STATE_KEY = 'admin_chat_id'
const LAST_UPDATE_STATE_KEY = 'tg_last_update_at'
const TDL_CHAT_STATE_KEY = 'tdl_chat_id'
const MESSAGE_CACHE_LIMIT = 1000
const LOGIN_ATTEMPTS = 5

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function textOf(content: TdMessageContent): string | undefined {
  return content._ === 'messageText' ? content.text.text : undefined
}

/**
 * Owns the single TDLib bot client: channel ingestion, admin commands, and the
 * admin transport (pairing codes, QR photos, log digests).
 */
export class TelegramClient implements TelegramTransport {
  client: TdClient
  private readonly restartClient?: () => TdClient
  private readonly config: Config
  private readonly store: Store
  private readonly logger: AppLogger
  private readonly sink?: TelegramLogSink
  private readonly controller: AdminController
  private readonly onAdminKnown?: (userId: number) => void
  private readonly mediaGroups: MediaGroupBuffer

  private readonly sourceChatId: number
  private sourceChatTitle?: string
  private botUserId?: number
  private botUsername?: string
  private adminUserId: number | undefined
  private adminChat?: number
  private ready = false
  private authorizationState = 'unknown'
  private connectionState = 'unknown'
  private readonly privateChats = new Set<number>()
  private readonly messageCache = new Map<string, TdMessage>()
  private updateChain: Promise<void> = Promise.resolve()
  private restarting = false
  private stopping = false

  constructor(options: TelegramClientOptions) {
    this.client = options.client
    this.restartClient = options.restartClient
    this.config = options.config
    this.store = options.store
    this.logger = options.logger
    this.sink = options.sink
    this.controller = options.controller
    this.onAdminKnown = options.onAdminKnown
    this.sourceChatId = Number(options.config.TG_SOURCE_CHAT_ID)

    const configuredAdmin = options.config.TG_ADMIN_USER_ID
    const storedAdmin = options.store.getState(ADMIN_STATE_KEY)
    const storedAdminId = storedAdmin ? Number(storedAdmin) : undefined
    this.adminUserId =
      configuredAdmin ??
      (typeof storedAdminId === 'number' && Number.isInteger(storedAdminId) && storedAdminId > 0
        ? storedAdminId
        : undefined)

    const storedChat = options.store.getState(ADMIN_CHAT_STATE_KEY)
    const storedChatId = storedChat ? Number(storedChat) : undefined
    if (typeof storedChatId === 'number' && Number.isInteger(storedChatId) && storedChatId > 0) {
      this.adminChat = storedChatId
    }

    this.mediaGroups = new MediaGroupBuffer({
      logger: this.logger,
      onFlush: posts => {
        for (const post of posts) this.enqueue(post)
      }
    })

    this.attachClient(this.client)
  }

  private attachClient(client: TdClient): void {
    client.on('update', update => this.queueUpdate(update))
    client.on('error', error =>
      this.logger.error({ reason: errorMessage(error) }, 'tdlib client error')
    )
  }

  getAdminUserId(): number | undefined {
    return this.adminUserId
  }

  isAdmin(userId: number | undefined): boolean {
    return userId !== undefined && this.adminUserId === userId
  }

  statusLine(): string {
    const state = this.ready ? 'ready' : 'degraded'
    const who = this.botUsername ? ` as @${this.botUsername}` : ''
    return `TDLib: ${state}${who} (connection ${this.connectionState}, auth ${this.authorizationState})`
  }

  async start(signal: AbortSignal): Promise<void> {
    this.stopping = false
    await this.loginWithRetry(signal)

    const me = await this.client.invoke<TdUser>({ _: 'getMe' })
    this.botUserId = me.id
    this.botUsername = me.username
    await this.resolveSourceChat()

    this.ready = true
    this.logger.info(
      {
        bot: me.username,
        botId: me.id,
        sourceChatId: this.sourceChatId,
        sourceTitle: this.sourceChatTitle
      },
      'telegram TDLib client ready'
    )

    if (signal.aborted) {
      await this.stop()
      return
    }

    await new Promise<void>(resolve => {
      if (signal.aborted) return resolve()
      signal.addEventListener('abort', () => resolve(), { once: true })
    })

    this.mediaGroups.flushAll()
    await this.updateChain
    await this.stop()
    this.logger.info('telegram TDLib client stopped')
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.ready = false
    try {
      await this.client.close()
    } catch {
      // Closing an already closed client is harmless.
    }
  }

  private async restart(): Promise<void> {
    if (this.stopping || this.restarting || !this.restartClient) return
    this.restarting = true
    this.ready = false
    try {
      await this.client.close().catch(() => {})
      const next = this.restartClient()
      this.client = next
      this.attachClient(next)
      await next.loginAsBot(this.config.TG_BOT_TOKEN)
      const me = await next.invoke<TdUser>({ _: 'getMe' })
      this.botUserId = me.id
      this.botUsername = me.username
      await this.resolveSourceChat()
      this.ready = true
      this.logger.info({ bot: me.username }, 'TDLib client reconnected')
    } catch (error) {
      this.logger.error({ reason: errorMessage(error) }, 'TDLib client reconnection failed')
    } finally {
      this.restarting = false
    }
  }

  private async loginWithRetry(signal: AbortSignal): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt < LOGIN_ATTEMPTS; attempt += 1) {
      if (signal.aborted) throw new Error('aborted before TDLib login')
      try {
        await this.client.loginAsBot(this.config.TG_BOT_TOKEN)
        return
      } catch (error) {
        lastError = error
        this.logger.error(
          { attempt: attempt + 1, reason: errorMessage(error) },
          'TDLib bot login failed'
        )
        if (attempt + 1 < LOGIN_ATTEMPTS) {
          await sleep(Math.min(30_000, 2000 * 2 ** attempt), signal)
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  private async resolveSourceChat(): Promise<void> {
    const chat = await this.client.invoke<TdChat>({
      _: 'getChat',
      chat_id: this.sourceChatId
    })
    this.sourceChatTitle = chat.title
    this.store.setState(TDL_CHAT_STATE_KEY, String(chat.id))
  }

  private queueUpdate(update: TdUpdate): void {
    // Download progress is noisy and irrelevant to the relay.
    if (update._ === 'updateFile') return
    this.updateChain = this.updateChain
      .then(() => this.handleUpdate(update))
      .catch(error =>
        this.logger.error({ update: update._, reason: errorMessage(error) }, 'telegram update failed')
      )
  }

  private async handleUpdate(update: TdUpdate): Promise<void> {
    switch (update._) {
      case 'updateNewMessage': {
        const message = update.message as TdMessage | undefined
        if (message) await this.handleNewMessage(message)
        break
      }
      case 'updateMessageContent': {
        await this.handleContentUpdate(
          update.chat_id as number,
          update.message_id as number,
          update.new_content as TdMessageContent
        )
        break
      }
      case 'updateNewChat': {
        const chat = update.chat as TdChat | undefined
        if (chat?.type?._ === 'chatTypePrivate') this.privateChats.add(chat.id)
        break
      }
      case 'updateAuthorizationState': {
        const state = update.authorization_state as { _?: string } | undefined
        this.authorizationState = state?._ ?? 'unknown'
        if (state?._ === 'authorizationStateReady') {
          this.ready = true
        } else if (state?._ === 'authorizationStateClosed') {
          this.ready = false
          this.logger.error('TDLib authorization closed; reconnecting')
          void this.restart()
        }
        break
      }
      case 'updateConnectionState': {
        const state = update.state as { _?: string } | undefined
        this.connectionState =
          state?._ === 'connectionStateReady' ? 'ready' : (state?._ ?? 'unknown')
        if (state?._ !== 'connectionStateReady') {
          this.logger.warn({ state: state?._ }, 'TDLib connection is not ready')
        }
        break
      }
      default:
        break
    }
  }

  private async handleNewMessage(message: TdMessage): Promise<void> {
    this.store.setState(LAST_UPDATE_STATE_KEY, String(Date.now()))
    if (message.is_outgoing) return

    if (message.is_channel_post) {
      if (message.chat_id !== this.sourceChatId) return
      this.cacheMessage(message)
      const normalized = normalizeTdMessage(message)
      if (!normalized) {
        this.logger.warn({ messageId: message.id }, 'channel post could not be normalized')
        return
      }
      if (this.mediaGroups.add(normalized)) return
      this.enqueue(normalized)
      return
    }

    await this.handlePrivateMessage(message)
  }

  private async handlePrivateMessage(message: TdMessage): Promise<void> {
    const sender = message.sender_id
    if (!sender || sender._ !== 'messageSenderUser') return
    const userId = sender.user_id
    if (userId === this.botUserId) return

    const text = textOf(message.content)
    if (!text?.trim().startsWith('/')) return
    if (!(await this.isPrivateChat(message.chat_id))) return

    const trimmed = text.trim()
    const isStart = /^\/start(?:@\w+)?(?:\s|$)/.test(trimmed)
    if (!this.isAdmin(userId) && !(this.adminUserId === undefined && isStart)) return
    if (this.isAdmin(userId)) this.sink?.resume()

    await this.handleCommand(message.chat_id, userId, trimmed)
  }

  private async isPrivateChat(chatId: number): Promise<boolean> {
    if (this.privateChats.has(chatId)) return true
    // TDLib private chat ids are positive; groups and channels are negative.
    if (chatId > 0) return true
    try {
      const chat = await this.client.invoke<TdChat>({ _: 'getChat', chat_id: chatId })
      return chat.type?._ === 'chatTypePrivate'
    } catch {
      return false
    }
  }

  private async handleCommand(chatId: number, userId: number, text: string): Promise<void> {
    const match = /^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text)
    if (!match) return
    const name = match[1]!.toLowerCase()
    const args = (match[2] ?? '').trim()

    const reply = async (body: string): Promise<void> => {
      try {
        await this.sendText(chatId, body)
      } catch (error) {
        this.logger.warn({ reason: errorMessage(error) }, 'could not reply to admin command')
      }
    }

    if (name === 'start') {
      if (this.adminUserId === undefined) {
        this.adminUserId = userId
        this.store.setState(ADMIN_STATE_KEY, String(userId))
        this.logger.info({ userId }, 'admin user registered')
        this.onAdminKnown?.(userId)
      }
      this.adminChat = chatId
      this.store.setState(ADMIN_CHAT_STATE_KEY, String(chatId))
      await reply(
        'Relay bot online.\n' +
          'Commands: /login (pairing code), /qr (scan a QR), /status, /logs [n], ' +
          '/debug on|off, /logout'
      )
      return
    }

    if (!this.isAdmin(userId)) return

    try {
      switch (name) {
        case 'login': {
          const message =
            args.toLowerCase() === 'qr'
              ? await this.controller.requestQr()
              : await this.controller.requestLogin()
          await reply(message)
          return
        }
        case 'qr':
          await reply(await this.controller.requestQr())
          return
        case 'status':
          await reply(await this.controller.status())
          return
        case 'logs': {
          const requested = Number(args || '20')
          const count = Number.isFinite(requested) ? requested : 20
          const lines = this.sink?.recent(count) ?? ['(log sink not attached)']
          await reply(lines.join('\n').slice(0, 3900))
          return
        }
        case 'debug': {
          const mode = args.toLowerCase()
          if (mode === 'on') {
            this.logger.level = 'debug'
            await reply('Debug logging enabled.')
          } else if (mode === 'off') {
            this.logger.level = this.config.LOG_LEVEL
            await reply(`Debug logging disabled (level ${this.config.LOG_LEVEL}).`)
          } else {
            await reply('Usage: /debug on|off')
          }
          return
        }
        case 'logout': {
          if (args.toLowerCase() !== 'confirm') {
            await reply('This unlinks the WhatsApp device. Send `/logout confirm` to proceed.')
            return
          }
          await reply(await this.controller.logout())
          return
        }
        default:
          return
      }
    } catch (error) {
      await reply(`${name} failed: ${errorMessage(error)}`)
    }
  }

  private cacheMessage(message: TdMessage): void {
    const key = `${message.chat_id}:${message.id}`
    this.messageCache.delete(key)
    this.messageCache.set(key, message)
    while (this.messageCache.size > MESSAGE_CACHE_LIMIT) {
      const oldest = this.messageCache.keys().next().value
      if (oldest === undefined) break
      this.messageCache.delete(oldest)
    }
  }

  private async handleContentUpdate(
    chatId: number,
    messageId: number,
    content: TdMessageContent
  ): Promise<void> {
    if (chatId !== this.sourceChatId) return

    const key = `${chatId}:${messageId}`
    let message = this.messageCache.get(key)
    if (!message) {
      try {
        message = await this.client.invoke<TdMessage>({
          _: 'getMessage',
          chat_id: chatId,
          message_id: messageId
        })
      } catch (error) {
        this.logger.warn(
          { messageId, reason: errorMessage(error) },
          'edited post could not be fetched'
        )
        return
      }
    }

    const updated: TdMessage = { ...message, content }
    this.cacheMessage(updated)
    this.store.setState(LAST_UPDATE_STATE_KEY, String(Date.now()))

    const normalized = normalizeTdMessage(updated)
    if (!normalized) {
      this.logger.warn({ messageId }, 'edited post could not be normalized')
      return
    }
    if (!this.config.RELAY_EDITS) {
      this.logger.debug({ messageId }, 'edited post ignored because RELAY_EDITS is off')
      return
    }
    this.enqueueEdit(normalized)
  }

  private enqueueEdit(post: NormalizedPost): void {
    const result = this.store.enqueueEdit(post)
    if (result === 'no-original') {
      this.logger.warn(
        { messageId: post.sourceMessageId },
        'edited post has no relayed original; ignoring'
      )
      return
    }
    this.logger.info({ messageId: post.sourceMessageId, result }, 'edited post queued')
  }

  private enqueue(post: NormalizedPost): void {
    const added = this.store.enqueue(post)
    this.logger.debug(
      {
        messageId: post.sourceMessageId,
        kind: post.kind,
        queued: added
      },
      added ? 'post enqueued' : 'duplicate post ignored'
    )
  }

  async sendText(chatId: number, text: string): Promise<number> {
    const message = await this.client.invoke<TdMessage>({
      _: 'sendMessage',
      chat_id: chatId,
      input_message_content: {
        _: 'inputMessageText',
        text: { _: 'formattedText', text, entities: [] },
        disable_web_page_preview: true,
        clear_draft: false
      }
    })
    return message.id
  }

  async sendPhoto(chatId: number, png: Buffer, caption: string, fileName = 'photo.png'): Promise<number> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-photo-'))
    const filePath = path.join(directory, fileName)
    await fs.writeFile(filePath, png)
    try {
      const message = await this.client.invoke<TdMessage>({
        _: 'sendMessage',
        chat_id: chatId,
        input_message_content: {
          _: 'inputMessagePhoto',
          photo: { _: 'inputFileLocal', path: filePath },
          thumbnail: null,
          added_sticker_file_ids: [],
          width: 720,
          height: 720,
          caption: { _: 'formattedText', text: caption, entities: [] },
          show_caption_above_media: false,
          has_spoiler: false,
          self_destruct_type: null
        }
      })
      return message.id
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  }

  async deleteMessages(chatId: number, messageIds: number[]): Promise<void> {
    if (messageIds.length === 0) return
    await this.client.invoke({
      _: 'deleteMessages',
      chat_id: chatId,
      message_ids: messageIds,
      revoke: true
    })
  }

  async adminChatId(): Promise<number> {
    if (this.adminChat !== undefined) return this.adminChat
    const userId = this.getAdminUserId()
    if (!userId) {
      throw new Error('admin user id unknown; send /start to the bot first')
    }
    const chat = await this.client.invoke<TdChat>({
      _: 'createPrivateChat',
      user_id: userId,
      force: true
    })
    this.adminChat = chat.id
    this.store.setState(ADMIN_CHAT_STATE_KEY, String(chat.id))
    return chat.id
  }

  async sendTextToAdmin(text: string): Promise<void> {
    const chatId = await this.adminChatId()
    await this.sendText(chatId, text)
  }
}
