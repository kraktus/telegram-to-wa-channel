import { describe, expect, it, vi } from 'vitest'
import { TelegramClient, type AdminController } from '../src/telegram/client'
import type { TdClient, TdMessage, TdMessageContent, TdUpdate } from '../src/telegram/tdlib'

const CHAT_ID = -1004457544765

const logger = {
  level: 'info',
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {}
} as never

const controller: AdminController = {
  requestLogin: async () => 'code',
  requestQr: async () => 'qr',
  logout: async () => 'logged out',
  status: async () => 'status'
}

function file(id: number, size = 1000) {
  return { id, size }
}

function channelMessage(
  id: number,
  content: TdMessageContent,
  overrides: Partial<TdMessage> = {}
): TdMessage {
  return {
    id,
    chat_id: CHAT_ID,
    date: 1_700_000_000,
    is_channel_post: true,
    content,
    ...overrides
  }
}

function privateMessage(id: number, userId: number, text: string): TdMessage {
  return {
    id,
    chat_id: userId,
    date: 1_700_000_000,
    is_outgoing: false,
    sender_id: { _: 'messageSenderUser', user_id: userId },
    content: { _: 'messageText', text: { text } }
  }
}

function makeClient(options: { adminUserId?: number } = {}) {
  const state = new Map<string, string>()
  const updateHandlers: Array<(update: TdUpdate) => void> = []
  const errorHandlers: Array<(error: unknown) => void> = []

  const store = {
    getState: (key: string) => state.get(key),
    setState: vi.fn((key: string, value: string) => {
      state.set(key, value)
    }),
    deleteState: vi.fn(),
    enqueue: vi.fn(() => true),
    enqueueEdit: vi.fn(() => 'queued' as const)
  }

  const invoke = vi.fn(async (query: Record<string, unknown>) => {
    switch (query._) {
      case 'getMe':
        return { id: 1, username: 'relay_bot' }
      case 'getChat':
        return { id: CHAT_ID, title: 'Source', type: { _: 'chatTypeChannel' } }
      case 'createPrivateChat':
        return { id: query.user_id }
      case 'sendMessage':
        return { id: 99 }
      case 'getMessage':
        return channelMessage(
          Number(query.message_id),
          { _: 'messageText', text: { text: 'fetched' } }
        )
      default:
        return {}
    }
  })

  const client: TdClient = {
    invoke: invoke as unknown as TdClient['invoke'],
    on: ((event: string, listener: (value: never) => void) => {
      if (event === 'update') updateHandlers.push(listener as (update: TdUpdate) => void)
      else errorHandlers.push(listener as (error: unknown) => void)
      return client
    }) as TdClient['on'],
    loginAsBot: vi.fn(async () => {}),
    close: vi.fn(async () => {})
  }

  const sink = {
    resume: vi.fn(),
    recent: vi.fn(() => ['line'])
  }

  const onAdminKnown = vi.fn()

  const telegram = new TelegramClient({
    client,
    config: {
      TG_SOURCE_CHAT_ID: String(CHAT_ID),
      TG_ADMIN_USER_ID: options.adminUserId,
      TG_BACKFILL: false,
      RELAY_EDITS: true,
      LOG_LEVEL: 'info'
    } as never,
    store: store as never,
    logger,
    sink: sink as never,
    controller,
    onAdminKnown
  })

  const emit = (update: TdUpdate) => {
    for (const handler of updateHandlers) handler(update)
  }

  return { telegram, emit, store, state, invoke, sink, onAdminKnown }
}

async function started(options: { adminUserId?: number } = {}) {
  const harness = makeClient(options)
  const abort = new AbortController()
  const run = harness.telegram.start(abort.signal)
  await vi.waitFor(() =>
    expect(harness.invoke).toHaveBeenCalledWith(expect.objectContaining({ _: 'getChat' }))
  )
  return { ...harness, abort, run }
}

describe('TelegramClient TDLib ingestion', () => {
  it('enqueues channel posts from the configured chat', async () => {
    const { emit, store, abort, run } = await started()

    emit({
      _: 'updateNewMessage',
      message: channelMessage(42, { _: 'messageText', text: { text: 'hello' } })
    })

    await vi.waitFor(() => expect(store.enqueue).toHaveBeenCalledTimes(1))
    expect(store.enqueue.mock.calls[0]?.[0]).toMatchObject({
      sourceMessageId: 42,
      kind: 'text',
      text: 'hello'
    })

    abort.abort()
    await run
  })

  it('ignores posts from other chats', async () => {
    const { emit, store, abort, run } = await started()

    emit({
      _: 'updateNewMessage',
      message: channelMessage(43, { _: 'messageText', text: { text: 'other' } }, {
        chat_id: -1009999999999
      })
    })

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(store.enqueue).not.toHaveBeenCalled()

    abort.abort()
    await run
  })

  it('registers the first private /start sender as admin', async () => {
    const { emit, store, onAdminKnown, invoke, abort, run } = await started()

    emit({ _: 'updateNewMessage', message: privateMessage(1, 555, '/start') })

    await vi.waitFor(() => expect(onAdminKnown).toHaveBeenCalledWith(555))
    expect(store.setState).toHaveBeenCalledWith('admin_user_id', '555')
    expect(store.setState).toHaveBeenCalledWith('admin_chat_id', '555')
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ _: 'sendMessage', chat_id: 555 })
    )

    abort.abort()
    await run
  })

  it('queues edits when RELAY_EDITS is enabled', async () => {
    const { emit, store, abort, run } = await started()

    emit({
      _: 'updateNewMessage',
      message: channelMessage(42, { _: 'messageText', text: { text: 'original' } })
    })
    await vi.waitFor(() => expect(store.enqueue).toHaveBeenCalledTimes(1))

    emit({
      _: 'updateMessageContent',
      chat_id: CHAT_ID,
      message_id: 42,
      new_content: { _: 'messageText', text: { text: 'edited' } }
    })

    await vi.waitFor(() => expect(store.enqueueEdit).toHaveBeenCalledTimes(1))
    expect(store.enqueueEdit.mock.calls[0]?.[0]).toMatchObject({
      sourceMessageId: 42,
      text: 'edited'
    })

    abort.abort()
    await run
  })

  it('sends pairing material through TDLib', async () => {
    const { telegram, invoke, abort, run } = await started({ adminUserId: 555 })

    const chatId = await telegram.adminChatId()
    expect(chatId).toBe(555)
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ _: 'createPrivateChat', user_id: 555, force: true })
    )

    await telegram.sendText(555, 'hello')
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        _: 'sendMessage',
        chat_id: 555,
        input_message_content: expect.objectContaining({ _: 'inputMessageText' })
      })
    )

    abort.abort()
    await run
  })
})

describe('TelegramClient media helpers', () => {
  it('exposes a status line and tracks the bot identity', async () => {
    const { telegram, abort, run } = await started()
    expect(telegram.statusLine()).toContain('TDLib: ready')
    expect(telegram.statusLine()).toContain('relay_bot')
    abort.abort()
    await run
  })

  it('normalizes media file ids from updates', async () => {
    const { emit, store, abort, run } = await started()

    emit({
      _: 'updateNewMessage',
      message: channelMessage(44, {
        _: 'messageVideo',
        video: { video: file(777), mime_type: 'video/mp4' }
      })
    })

    await vi.waitFor(() => expect(store.enqueue).toHaveBeenCalledTimes(1))
    expect(store.enqueue.mock.calls[0]?.[0]).toMatchObject({
      kind: 'video',
      media: { fileId: 777, mimeType: 'video/mp4' }
    })

    abort.abort()
    await run
  })
})
