import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import type { Readable } from 'node:stream'
import type { AnyMessageContent } from '@whiskeysockets/baileys'
import { isPermanentError, PermanentError } from '../errors.js'
import type { AppLogger } from '../logger.js'
import type { MediaHandle, NormalizedPost } from '../types.js'
import { detectMime, detectMimeFromFile, transcodeToOpusOgg } from '../relay/media.js'

export interface SendDeps {
  download(post: NormalizedPost): Promise<MediaHandle>
  logger: AppLogger
}

export interface Outgoing {
  content: AnyMessageContent
  /** Text sent as a separate message after the media (long captions, venue details). */
  followUp?: string
  /** Remove a temporary downloaded file once the message has been sent. */
  cleanup?: () => Promise<void>
}

const MAX_CAPTION = 1024
const MAX_TEXT = 60_000

function attribution(post: NormalizedPost): string {
  // Forwarded-source labels are intentionally omitted from channel reposts.
  return post.authorSignature ?? ''
}

function composeBody(prefix: string, body?: string): string {
  return [prefix, body?.trim()].filter(Boolean).join('\n\n')
}

function truncate(value: string, max: number): { first: string; rest?: string } {
  if (value.length <= max) return { first: value }
  return { first: value.slice(0, max), rest: value.slice(max) }
}

function mediaFallback(message: string): Outgoing {
  return { content: { text: `⚠️ Media not relayed: ${message}`, linkPreview: null } }
}

async function downloadOrFallback(
  post: NormalizedPost,
  deps: SendDeps
): Promise<{ handle: MediaHandle } | { fallback: Outgoing }> {
  if (!post.media) {
    return {
      fallback: {
        content: { text: composeBody(attribution(post), post.caption), linkPreview: null }
      }
    }
  }
  try {
    const handle = await deps.download(post)
    return { handle }
  } catch (error) {
    if (isPermanentError(error)) {
      deps.logger.warn({ reason: error.message, kind: post.kind }, 'media permanently skipped')
      return { fallback: mediaFallback(error.message) }
    }
    throw error
  }
}

function captionFor(post: NormalizedPost): { caption?: string; followUp?: string } {
  const body = composeBody(attribution(post), post.caption)
  if (!body) return {}
  const { first, rest } = truncate(body, MAX_CAPTION)
  return { caption: first, followUp: rest }
}

/** Caption for the first image of a multi-image post (PDF pages, albums). */
export function firstMediaCaption(post: NormalizedPost): string | undefined {
  return captionFor(post).caption
}

async function readBuffer(handle: MediaHandle): Promise<Buffer> {
  if (handle.kind === 'buffer' && handle.buffer) return handle.buffer
  if (!handle.path) throw new PermanentError('media handle has no data')
  return fs.readFile(handle.path)
}

function uploadFor(handle: MediaHandle): Buffer | { stream: Readable } {
  if (handle.kind === 'buffer' && handle.buffer) return handle.buffer
  if (!handle.path) throw new PermanentError('media handle has no data')
  return { stream: createReadStream(handle.path) }
}

function cleanupFor(handle: MediaHandle): (() => Promise<void>) | undefined {
  if (handle.kind !== 'file' || !handle.path) return undefined
  const filePath = handle.path
  return async () => {
    await fs.rm(filePath, { force: true })
  }
}

async function resolveMime(handle: MediaHandle, post: NormalizedPost): Promise<string> {
  if (handle.mime) return handle.mime
  const detected =
    handle.kind === 'buffer' && handle.buffer
      ? await detectMime(handle.buffer)
      : handle.path
        ? await detectMimeFromFile(handle.path)
        : undefined
  return detected ?? post.media?.mimeType ?? 'application/octet-stream'
}

/**
 * Map a normalized Telegram post onto a Baileys message payload.
 */
export async function buildOutgoing(post: NormalizedPost, deps: SendDeps): Promise<Outgoing> {
  const prefix = attribution(post)

  switch (post.kind) {
    case 'text': {
      const body = composeBody(prefix, post.text)
      if (!body) throw new PermanentError('empty text post')
      return { content: { text: body.slice(0, MAX_TEXT), linkPreview: null } }
    }

    case 'photo':
    case 'video':
    case 'animation':
    case 'document':
    case 'audio':
    case 'voice':
    case 'video_note':
    case 'sticker': {
      const downloaded = await downloadOrFallback(post, deps)
      if ('fallback' in downloaded) return downloaded.fallback

      const handle = downloaded.handle
      const mime = await resolveMime(handle, post)
      const cleanup = cleanupFor(handle)
      const { caption, followUp } = captionFor(post)

      switch (post.kind) {
        case 'photo':
          return { content: { image: await readBuffer(handle), caption }, followUp, cleanup }

        case 'video':
          return { content: { video: uploadFor(handle), caption, mimetype: mime }, followUp, cleanup }

        case 'animation':
          return {
            content: {
              video: uploadFor(handle),
              caption,
              mimetype: mime || 'video/mp4',
              gifPlayback: true
            },
            followUp,
            cleanup
          }

        case 'video_note':
          return {
            content: { video: uploadFor(handle), mimetype: mime || 'video/mp4', ptv: true },
            cleanup
          }

        case 'document': {
          const fileName = post.media?.fileName ?? `file.${mime.split('/')[1] ?? 'bin'}`
          return {
            content: {
              document: uploadFor(handle),
              mimetype: mime,
              fileName,
              caption
            },
            followUp,
            cleanup
          }
        }

        case 'audio':
          return {
            content: { audio: uploadFor(handle), mimetype: mime, ptt: false },
            followUp,
            cleanup
          }

        case 'voice': {
          const isOpus = /ogg|opus/i.test(mime)
          const buffer = await readBuffer(handle)
          const audio = isOpus ? buffer : await transcodeToOpusOgg(buffer)
          return {
            content: {
              audio,
              mimetype: 'audio/ogg; codecs=opus',
              ptt: true
            },
            cleanup
          }
        }

        case 'sticker': {
          const buffer = await readBuffer(handle)
          if (mime === 'image/webp') {
            return { content: { sticker: buffer }, cleanup }
          }
          return {
            content: {
              document: buffer,
              mimetype: mime,
              fileName: post.media?.fileName ?? 'sticker.bin'
            },
            cleanup
          }
        }
      }
      throw new PermanentError(`unhandled media kind ${post.kind}`)
    }

    case 'poll': {
      if (!post.poll) throw new PermanentError('poll without options')
      return {
        content: {
          poll: {
            name: composeBody(prefix, post.poll.question),
            values: post.poll.options,
            selectableCount: post.poll.selectableCount
          }
        }
      }
    }

    case 'location': {
      if (!post.location) throw new PermanentError('location without coordinates')
      return {
        content: {
          location: {
            degreesLatitude: post.location.latitude,
            degreesLongitude: post.location.longitude
          }
        },
        followUp: composeBody(prefix, post.location.venueText)
      }
    }

    case 'contact': {
      if (!post.contact) throw new PermanentError('contact without vcard')
      return {
        content: {
          contacts: {
            displayName: post.contact.displayName,
            contacts: [{ vcard: post.contact.vcard }]
          }
        },
        followUp: prefix ? composeBody(prefix, '') : undefined
      }
    }

    case 'unsupported':
      throw new PermanentError('unsupported Telegram post type')
  }
}
