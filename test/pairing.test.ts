import { describe, expect, it, vi } from 'vitest'
import { PairingService } from '../src/telegram/pairing'
import type { TelegramTransport } from '../src/telegram/transport'

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {}
} as never

function makeService(adminUserId: number | undefined = 42) {
  const transport: TelegramTransport = {
    sendText: vi.fn(async () => 10),
    sendPhoto: vi.fn(async () => 20),
    deleteMessages: vi.fn(async () => {}),
    adminChatId: vi.fn(async () => 42),
    sendTextToAdmin: vi.fn(async () => {})
  }
  const service = new PairingService({
    transport,
    logger,
    getAdminUserId: () => adminUserId
  })
  return { service, transport }
}

describe('PairingService', () => {
  it('replaces the previous pairing code message', async () => {
    const { service, transport } = makeService()

    await service.sendCode('ABCDEFGH')
    await service.sendCode('IJKLMNOP')

    expect(transport.deleteMessages).toHaveBeenCalledWith(42, [10])
    expect(transport.sendText).toHaveBeenCalledTimes(2)
    expect((transport.sendText as ReturnType<typeof vi.fn>).mock.calls[1]?.[1]).toContain(
      'IJKLMNOP'
    )
  })

  it('renders the QR as a PNG photo and replaces the previous one', async () => {
    const { service, transport } = makeService()

    await service.sendQr('https://wa.me/settings/linked_devices#ref,noise,identity,adv,1')
    expect(transport.sendPhoto).toHaveBeenCalledTimes(1)

    const [chatId, png, caption, fileName] = (
      transport.sendPhoto as ReturnType<typeof vi.fn>
    ).mock.calls[0] as [number, Buffer, string, string]
    expect(chatId).toBe(42)
    expect(fileName).toBe('whatsapp-qr.png')
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    )
    expect(caption).toContain('Linked devices')

    await service.sendQr('https://wa.me/settings/linked_devices#next')
    expect(transport.deleteMessages).toHaveBeenCalledWith(42, [20])
  })
})
