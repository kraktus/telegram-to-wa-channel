import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildOutgoing, type SendDeps } from '../src/whatsapp/send'
import type { MediaHandle, NormalizedPost } from '../src/types'
import { PermanentError } from '../src/errors'

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {}
} as unknown as SendDeps['logger']

function bufferHandle(buffer: Buffer, mime?: string): MediaHandle {
  return { kind: 'buffer', buffer, size: buffer.length, mime }
}

function deps(download: SendDeps['download']): SendDeps {
  return { download, logger }
}

function basePost(overrides: Partial<NormalizedPost> = {}): NormalizedPost {
  return {
    sourceChatId: '-1004457544765',
    sourceMessageId: 1,
    kind: 'text',
    date: 1_700_000_000,
    ...overrides
  }
}

describe('buildOutgoing', () => {
  it('maps text posts and attribution', async () => {
    const outgoing = await buildOutgoing(
      basePost({ text: 'Body', forwardedFrom: 'Origin', authorSignature: 'Newsroom' }),
      deps(async () => bufferHandle(Buffer.alloc(0)))
    )
    expect(outgoing.content).toEqual({
      text: 'Newsroom\n\nBody',
      linkPreview: null
    })
  })

  it('splits captions longer than 1024 characters', async () => {
    const caption = 'x'.repeat(1200)
    const outgoing = await buildOutgoing(
      basePost({
        kind: 'photo',
        caption,
        media: { fileId: 1 }
      }),
      deps(async () => bufferHandle(Buffer.from('not-an-image')))
    )
    const content = outgoing.content as { caption: string }
    expect(content.caption).toHaveLength(1024)
    expect(outgoing.followUp).toBe('x'.repeat(176))
  })

  it('falls back to a notice when media is too large', async () => {
    const outgoing = await buildOutgoing(
      basePost({ kind: 'video', media: { fileId: 1 } }),
      deps(async () => {
        throw new PermanentError('media too large (25 MB > 20 MB)')
      })
    )
    expect(outgoing.content).toEqual({
      text: '⚠️ Media not relayed: media too large (25 MB > 20 MB)',
      linkPreview: null
    })
  })

  it('sends voice notes as ptt audio', async () => {
    const outgoing = await buildOutgoing(
      basePost({
        kind: 'voice',
        media: { fileId: 1, mimeType: 'audio/ogg' }
      }),
      deps(async () => bufferHandle(Buffer.from('ogg'), 'audio/ogg'))
    )
    const content = outgoing.content as { ptt: boolean; mimetype: string }
    expect(content.ptt).toBe(true)
    expect(content.mimetype).toContain('opus')
  })

  it('streams file handles and exposes a cleanup hook', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-send-test-'))
    const filePath = path.join(directory, 'video.mp4')
    await fs.writeFile(filePath, Buffer.from('video-bytes'))

    const outgoing = await buildOutgoing(
      basePost({ kind: 'video', media: { fileId: 1, mimeType: 'video/mp4' } }),
      deps(async () => ({ kind: 'file', path: filePath, size: 11, mime: 'video/mp4' }))
    )

    expect((outgoing.content as { video: { stream: unknown } }).video.stream).toBeDefined()
    await outgoing.cleanup?.()
    await expect(fs.stat(filePath)).rejects.toThrow()
    await fs.rm(directory, { recursive: true, force: true })
  })

  it('maps polls', async () => {
    const outgoing = await buildOutgoing(
      basePost({
        kind: 'poll',
        poll: { question: 'Pick', options: ['A', 'B'], selectableCount: 1 }
      }),
      deps(async () => bufferHandle(Buffer.alloc(0)))
    )
    expect(outgoing.content).toEqual({
      poll: { name: 'Pick', values: ['A', 'B'], selectableCount: 1 }
    })
  })

  it('maps locations and appends venue text as a follow-up', async () => {
    const outgoing = await buildOutgoing(
      basePost({
        kind: 'location',
        location: { latitude: 48.8, longitude: 2.3, venueText: 'Cafe — Paris' }
      }),
      deps(async () => bufferHandle(Buffer.alloc(0)))
    )
    expect(outgoing.content).toEqual({
      location: { degreesLatitude: 48.8, degreesLongitude: 2.3 }
    })
    expect(outgoing.followUp).toBe('Cafe — Paris')
  })

  it('rejects unsupported posts', async () => {
    await expect(
      buildOutgoing(basePost({ kind: 'unsupported' }), deps(async () => bufferHandle(Buffer.alloc(0))))
    ).rejects.toBeInstanceOf(PermanentError)
  })
})
