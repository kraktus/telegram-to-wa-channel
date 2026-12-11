import type { ContactExtra, NormalizedPost, PostKind, PostMedia } from '../types.js'
import type {
  TdContact,
  TdFile,
  TdFormattedText,
  TdMessage,
  TdMessageContent,
  TdMessageOrigin,
  TdPhotoSize,
  TdPoll
} from './tdlib.js'

const MAX_POLL_OPTIONS = 12

function largestPhoto(sizes: TdPhotoSize[]): TdPhotoSize | undefined {
  return [...sizes].sort((a, b) => a.width * a.height - b.width * b.height).at(-1)
}

function mediaFrom(
  file: TdFile,
  extra: { fileName?: string; mimeType?: string } = {}
): PostMedia {
  return {
    fileId: file.id,
    fileSize: file.size > 0 ? file.size : undefined,
    fileName: extra.fileName,
    mimeType: extra.mimeType ?? file.mime_type
  }
}

function kindOf(content: TdMessageContent): PostKind {
  switch (content._) {
    case 'messageText':
      return 'text'
    case 'messagePhoto':
      return 'photo'
    case 'messageVideo':
      return 'video'
    case 'messageAnimation':
      return 'animation'
    case 'messageDocument':
      return 'document'
    case 'messageAudio':
      return 'audio'
    case 'messageVoiceNote':
      return 'voice'
    case 'messageVideoNote':
      return 'video_note'
    case 'messageSticker':
      return 'sticker'
    case 'messagePoll':
      return 'poll'
    case 'messageLocation':
    case 'messageVenue':
      return 'location'
    case 'messageContact':
      return 'contact'
    default:
      return 'unsupported'
  }
}

function captionOf(content: TdMessageContent): TdFormattedText | undefined {
  return 'caption' in content ? (content.caption as TdFormattedText | undefined) : undefined
}

/** The media file a content variant points at, if any. */
export function fileFromContent(content: TdMessageContent): TdFile | undefined {
  switch (content._) {
    case 'messagePhoto':
      return largestPhoto(content.photo.sizes)?.photo
    case 'messageVideo':
      return content.video.video
    case 'messageAnimation':
      return content.animation.animation
    case 'messageDocument':
      return content.document.document
    case 'messageAudio':
      return content.audio.audio
    case 'messageVoiceNote':
      return content.voice_note.voice
    case 'messageVideoNote':
      return content.video_note.video
    case 'messageSticker':
      return content.sticker.sticker
    default:
      return undefined
  }
}

function mediaOf(content: TdMessageContent): PostMedia | undefined {
  switch (content._) {
    case 'messagePhoto': {
      const largest = largestPhoto(content.photo.sizes)
      return largest ? mediaFrom(largest.photo) : undefined
    }
    case 'messageVideo':
      return mediaFrom(content.video.video, {
        fileName: content.video.file_name,
        mimeType: content.video.mime_type
      })
    case 'messageAnimation':
      return mediaFrom(content.animation.animation, {
        fileName: content.animation.file_name,
        mimeType: content.animation.mime_type
      })
    case 'messageDocument':
      return mediaFrom(content.document.document, {
        fileName: content.document.file_name,
        mimeType: content.document.mime_type
      })
    case 'messageAudio':
      return mediaFrom(content.audio.audio, {
        fileName: content.audio.file_name,
        mimeType: content.audio.mime_type
      })
    case 'messageVoiceNote':
      return mediaFrom(content.voice_note.voice, { mimeType: content.voice_note.mime_type })
    case 'messageVideoNote':
      return mediaFrom(content.video_note.video, { mimeType: content.video_note.mime_type })
    case 'messageSticker':
      return mediaFrom(content.sticker.sticker, { mimeType: content.sticker.mime_type })
    default:
      return undefined
  }
}

function forwardedFrom(origin?: TdMessageOrigin): string | undefined {
  if (!origin) return undefined
  switch (origin._) {
    case 'messageOriginHiddenUser':
      return origin.sender_user_name
    case 'messageOriginChannel':
    case 'messageOriginChat':
      return origin.author_signature
    case 'messageOriginUser':
      return undefined
  }
}

function buildVcard(contact: TdContact): ContactExtra {
  const displayName =
    [contact.first_name, contact.last_name].filter(Boolean).join(' ') || contact.phone_number
  const digits = contact.phone_number.replace(/[^\d]/g, '')
  const phone = contact.phone_number.startsWith('+') ? contact.phone_number : `+${digits}`
  const vcard =
    contact.vcard?.trim() ||
    [
      'BEGIN:VCARD',
      'VERSION:3.0',
      `FN:${displayName}`,
      `TEL;type=CELL;type=VOICE;waid=${digits}:${phone}`,
      'END:VCARD'
    ].join('\n')
  return { displayName, vcard }
}

function pollExtra(poll: TdPoll): NormalizedPost['poll'] | null {
  const options = poll.options
    .map(option => option.text.trim())
    .filter(Boolean)
    .slice(0, MAX_POLL_OPTIONS)
  if (options.length < 2) return null

  const multiple =
    poll.type?._ === 'pollTypeRegular' && Boolean(poll.type.allow_multiple_answers)
  return {
    question: poll.question,
    options,
    selectableCount: multiple ? options.length : 1
  }
}

/**
 * Convert a TDLib `message` into the relay's normalized shape.
 * Returns null for updates that cannot be relayed at all.
 */
export function normalizeTdMessage(message: TdMessage): NormalizedPost | null {
  const content = message.content
  const kind = kindOf(content)

  const normalized: NormalizedPost = {
    sourceChatId: String(message.chat_id),
    sourceMessageId: message.id,
    mediaGroupId: message.media_album_id ? String(message.media_album_id) : undefined,
    kind,
    date: message.date,
    forwardedFrom: forwardedFrom(message.forward_info?.origin),
    authorSignature: message.author_signature
  }

  if (kind === 'text') {
    const text = content._ === 'messageText' ? content.text.text : undefined
    if (!text?.trim()) return null
    normalized.text = text
    return normalized
  }

  if (kind === 'unsupported') {
    return normalized
  }

  if (
    kind === 'photo' ||
    kind === 'video' ||
    kind === 'animation' ||
    kind === 'document' ||
    kind === 'audio' ||
    kind === 'voice' ||
    kind === 'video_note' ||
    kind === 'sticker'
  ) {
    normalized.media = mediaOf(content)
    if (!normalized.media) return null
  }

  const caption = captionOf(content)?.text
  if (caption?.trim()) normalized.caption = caption

  if (kind === 'poll' && content._ === 'messagePoll') {
    const poll = pollExtra(content.poll)
    if (!poll) return null
    normalized.poll = poll
  }

  if (kind === 'location') {
    if (content._ === 'messageVenue') {
      const venue = content.venue
      normalized.location = {
        latitude: venue.location.latitude,
        longitude: venue.location.longitude,
        venueText: [venue.title, venue.address].filter(Boolean).join(' — ') || undefined
      }
    } else if (content._ === 'messageLocation') {
      normalized.location = {
        latitude: content.location.latitude,
        longitude: content.location.longitude
      }
    } else {
      return null
    }
  }

  if (kind === 'contact') {
    if (content._ !== 'messageContact') return null
    normalized.contact = buildVcard(content.contact)
  }

  return normalized
}
