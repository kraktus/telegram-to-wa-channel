import QRCode from 'qrcode'
import type { AppLogger } from '../logger.js'
import type { TelegramTransport } from './transport.js'

/**
 * Delivers WhatsApp login material to the admin's DM — an 8-character pairing
 * code or a scannable QR photo — and removes the previous message so only the
 * current (short-lived) credential is visible.
 */
export class PairingService {
  private readonly transport: TelegramTransport
  private readonly logger: AppLogger
  private readonly getAdminUserId: () => number | undefined
  private lastMessageId: number | undefined

  constructor(options: {
    transport: TelegramTransport
    logger: AppLogger
    getAdminUserId: () => number | undefined
  }) {
    this.transport = options.transport
    this.logger = options.logger
    this.getAdminUserId = options.getAdminUserId
  }

  async sendCode(code: string): Promise<void> {
    if (!this.getAdminUserId()) {
      throw new Error('admin user id unknown; send /start to the bot first')
    }

    await this.clear()
    const chatId = await this.transport.adminChatId()
    const messageId = await this.transport.sendText(
      chatId,
      `WhatsApp pairing code: ${code}\n\n` +
        'Open WhatsApp → Settings → Linked devices → Link a device → ' +
        '"Link with phone number instead" and enter it.\n' +
        'If it expires, send /login for a new code, or /qr to scan instead.'
    )
    this.lastMessageId = messageId
    this.logger.info('pairing code sent to admin DM')
  }

  /**
   * Renders a fresh Baileys QR payload as a PNG and DMs it. Baileys rotates the
   * payload every ~20-60 s, so the previous photo is deleted before sending the
   * next one; only the newest photo is valid.
   */
  async sendQr(qr: string): Promise<void> {
    if (!this.getAdminUserId()) {
      throw new Error('admin user id unknown; send /start to the bot first')
    }

    const png = await QRCode.toBuffer(qr, {
      type: 'png',
      width: 720,
      margin: 2,
      errorCorrectionLevel: 'M'
    })

    await this.clear()
    const chatId = await this.transport.adminChatId()
    const messageId = await this.transport.sendPhoto(
      chatId,
      png,
      'Scan this with WhatsApp on the phone that owns the number:\n' +
        'Settings → Linked devices → Link a device.\n\n' +
        'Open this photo on another screen — a phone cannot scan its own screen. ' +
        'The code refreshes every ~20 seconds; only the newest photo works. ' +
        'Send /login to switch to an 8-character pairing code instead.',
      'whatsapp-qr.png'
    )
    this.lastMessageId = messageId
    this.logger.info('whatsapp QR code sent to admin DM')
  }

  async clear(): Promise<void> {
    if (this.lastMessageId === undefined) return
    const messageId = this.lastMessageId
    this.lastMessageId = undefined
    try {
      const chatId = await this.transport.adminChatId()
      await this.transport.deleteMessages(chatId, [messageId])
    } catch {
      // Expired/deleted messages are not fatal.
    }
  }

  /** One-off operational message (logout warning, relay alarm...). */
  async notify(text: string): Promise<void> {
    if (!this.getAdminUserId()) return
    try {
      await this.transport.sendTextToAdmin(text)
    } catch {
      // Logging is rate-limited elsewhere; never block the relay on a DM failure.
    }
  }
}
