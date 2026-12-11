/**
 * The admin-facing Telegram operations the relay needs. Implemented by
 * `TelegramClient` over TDLib so `PairingService` and the log sink do not depend
 * on any particular Telegram transport library.
 */
export interface TelegramTransport {
  sendText(chatId: number, text: string): Promise<number>
  sendPhoto(chatId: number, png: Buffer, caption: string, fileName?: string): Promise<number>
  deleteMessages(chatId: number, messageIds: number[]): Promise<void>
  /** Resolve the admin's private chat, creating it on first use. Throws if unknown. */
  adminChatId(): Promise<number>
  /** Send a one-off message to the admin, resolving the chat lazily. */
  sendTextToAdmin(text: string): Promise<void>
}
