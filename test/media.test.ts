import { describe, expect, it, vi } from 'vitest'
import { downloadTdMedia } from '../src/relay/media'
import type { TdClient } from '../src/telegram/tdlib'
import type { NormalizedPost } from '../src/types'

const logger = { debug: () => {} } as never

function post(overrides: Partial<NormalizedPost> = {}): NormalizedPost {
  return {
    sourceChatId: '-1004457544765',
    sourceMessageId: 1,
    kind: 'video',
    date: 1_700_000_000,
    media: { fileId: 1 },
    ...overrides
  }
}

function makeClient(invoke: (query: Record<string, unknown>) => Promise<unknown>): TdClient {
  return {
    invoke: invoke as unknown as TdClient['invoke'],
    on: vi.fn(),
    loginAsBot: vi.fn(async () => {}),
    close: vi.fn(async () => {})
  } as unknown as TdClient
}

describe('downloadTdMedia', () => {
  it('downloads through TDLib and returns a file handle', async () => {
    const invoke = vi.fn(async () => ({
      id: 1,
      size: 123,
      mime_type: 'video/mp4',
      local: { path: '/tmp/relay-file', is_downloading_completed: true }
    }))

    const handle = await downloadTdMedia(makeClient(invoke), post(), 1000, logger)

    expect(handle).toMatchObject({
      kind: 'file',
      path: '/tmp/relay-file',
      size: 123,
      mime: 'video/mp4'
    })
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ _: 'downloadFile', file_id: 1, synchronous: true })
    )
  })

  it('falls back to getMessage when the TDLib file id is stale', async () => {
    const invoke = vi.fn(async (query: Record<string, unknown>) => {
      if (query._ === 'downloadFile' && query.file_id === 1) {
        throw new Error('file not found')
      }
      if (query._ === 'getMessage') {
        return {
          id: 1,
          chat_id: -1004457544765,
          date: 1_700_000_000,
          content: { _: 'messageVideo', video: { video: { id: 2, size: 10 } } }
        }
      }
      if (query._ === 'downloadFile' && query.file_id === 2) {
        return {
          id: 2,
          size: 10,
          local: { path: '/tmp/relay-file-2', is_downloading_completed: true }
        }
      }
      return {}
    })

    const handle = await downloadTdMedia(makeClient(invoke), post(), 1000, logger)
    expect(handle).toMatchObject({ kind: 'file', path: '/tmp/relay-file-2', size: 10 })
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ _: 'getMessage', chat_id: -1004457544765, message_id: 1 })
    )
  })

  it('cancels a download that exceeds the timeout', async () => {
    const invoke = vi.fn((query: Record<string, unknown>) => {
      if (query._ === 'downloadFile') return new Promise(() => {})
      if (query._ === 'cancelDownloadFile') return Promise.resolve({})
      return Promise.reject(new Error('not available'))
    })

    await expect(downloadTdMedia(makeClient(invoke), post(), 5, logger)).rejects.toThrow(
      /timed out/
    )

    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        expect.objectContaining({ _: 'cancelDownloadFile', file_id: 1 })
      )
    )
  })
})
