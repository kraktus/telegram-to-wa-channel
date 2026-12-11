/**
 * Minimal structural types for the TDLib objects and updates the relay uses.
 * Keeping our own subset avoids coupling the code to a generated `tdlib-types`
 * version and keeps unit tests free of the native library.
 */

export interface TdFile {
  id: number
  size: number
  expected_size?: number
  mime_type?: string
  local?: {
    path?: string
    is_downloading_completed?: boolean
    downloaded_prefix_size?: number
  }
  remote?: { unique_id?: string }
}

export interface TdFormattedText {
  text: string
}

export interface TdPhotoSize {
  width: number
  height: number
  photo: TdFile
}

export interface TdVideo {
  file_name?: string
  mime_type?: string
  duration?: number
  width?: number
  height?: number
  video: TdFile
}

export interface TdAnimation {
  file_name?: string
  mime_type?: string
  duration?: number
  width?: number
  height?: number
  animation: TdFile
}

export interface TdDocument {
  file_name?: string
  mime_type?: string
  document: TdFile
}

export interface TdAudio {
  file_name?: string
  mime_type?: string
  duration?: number
  title?: string
  performer?: string
  audio: TdFile
}

export interface TdVoiceNote {
  mime_type?: string
  duration?: number
  voice: TdFile
}

export interface TdVideoNote {
  mime_type?: string
  duration?: number
  length?: number
  video: TdFile
}

export interface TdSticker {
  mime_type?: string
  is_animated?: boolean
  is_video?: boolean
  emoji?: string
  sticker: TdFile
}

export interface TdPollOption {
  text: string
  voter_count?: number
}

export interface TdPoll {
  question: string
  options: TdPollOption[]
  type?: { _: string; allow_multiple_answers?: boolean }
  is_closed?: boolean
}

export interface TdLocation {
  latitude: number
  longitude: number
}

export interface TdVenue {
  location: TdLocation
  title: string
  address?: string
}

export interface TdContact {
  phone_number: string
  first_name: string
  last_name?: string
  user_id?: number
  vcard?: string
}

export type TdMessageContent =
  | { _: 'messageText'; text: TdFormattedText }
  | { _: 'messagePhoto'; photo: { sizes: TdPhotoSize[] }; caption?: TdFormattedText }
  | { _: 'messageVideo'; video: TdVideo; caption?: TdFormattedText }
  | { _: 'messageAnimation'; animation: TdAnimation; caption?: TdFormattedText }
  | { _: 'messageDocument'; document: TdDocument; caption?: TdFormattedText }
  | { _: 'messageAudio'; audio: TdAudio; caption?: TdFormattedText }
  | { _: 'messageVoiceNote'; voice_note: TdVoiceNote; caption?: TdFormattedText }
  | { _: 'messageVideoNote'; video_note: TdVideoNote }
  | { _: 'messageSticker'; sticker: TdSticker }
  | { _: 'messagePoll'; poll: TdPoll }
  | { _: 'messageLocation'; location: TdLocation }
  | { _: 'messageVenue'; venue: TdVenue }
  | { _: 'messageContact'; contact: TdContact }

export type TdMessageSender =
  | { _: 'messageSenderUser'; user_id: number }
  | { _: 'messageSenderChat'; chat_id: number }

export type TdMessageOrigin =
  | { _: 'messageOriginUser'; sender_user_id: number }
  | { _: 'messageOriginHiddenUser'; sender_user_name: string }
  | { _: 'messageOriginChat'; sender_chat_id: number; author_signature?: string }
  | { _: 'messageOriginChannel'; chat_id: number; message_id: number; author_signature?: string }

export interface TdMessage {
  id: number
  chat_id: number
  date: number
  edit_date?: number
  is_channel_post?: boolean
  is_outgoing?: boolean
  media_album_id?: number
  author_signature?: string
  forward_info?: { origin?: TdMessageOrigin }
  sender_id?: TdMessageSender
  content: TdMessageContent
}

export interface TdChat {
  id: number
  title?: string
  type?: { _: string }
}

export interface TdUser {
  id: number
  username?: string
  first_name?: string
  last_name?: string
}

export interface TdUpdate {
  _: string
  [key: string]: unknown
}

/** The subset of the tdl Client API the relay depends on. */
export interface TdClient {
  invoke<T = unknown>(query: Record<string, unknown>): Promise<T>
  on(event: 'update', listener: (update: TdUpdate) => void): unknown
  on(event: 'error', listener: (error: unknown) => void): unknown
  loginAsBot(token: string | (() => string | Promise<string>)): Promise<void>
  close(): Promise<void>
}
