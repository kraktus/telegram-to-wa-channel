export type PostKind =
  | 'text'
  | 'photo'
  | 'video'
  | 'animation'
  | 'document'
  | 'audio'
  | 'voice'
  | 'video_note'
  | 'sticker'
  | 'poll'
  | 'location'
  | 'contact'
  | 'unsupported'

export interface PostMedia {
  /** TDLib file id (local to the TDLib database). */
  fileId: number
  fileSize?: number
  fileName?: string
  mimeType?: string
}

/** A downloaded Telegram media item, buffered or written to disk. */
export interface MediaHandle {
  kind: 'buffer' | 'file'
  buffer?: Buffer
  path?: string
  size: number
  mime?: string
}

export interface PollExtra {
  question: string
  options: string[]
  selectableCount: number
}

export interface LocationExtra {
  latitude: number
  longitude: number
  venueText?: string
}

export interface ContactExtra {
  displayName: string
  vcard: string
}

export interface NormalizedPost {
  sourceChatId: string
  sourceMessageId: number
  mediaGroupId?: string
  kind: PostKind
  /** Plain text body for text posts. */
  text?: string
  /** Caption attached to a media post. */
  caption?: string
  media?: PostMedia
  poll?: PollExtra
  location?: LocationExtra
  contact?: ContactExtra
  forwardedFrom?: string
  authorSignature?: string
  date: number
}
