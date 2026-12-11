import { describe, expect, it } from 'vitest'
import { normalizeTdMessage } from '../src/telegram/normalize'
import type { TdFile, TdMessage, TdMessageContent } from '../src/telegram/tdlib'

const CHAT_ID = -1004457544765

function file(id: number, size = 1000): TdFile {
  return { id, size }
}

function message(content: TdMessageContent, overrides: Partial<TdMessage> = {}): TdMessage {
  return {
    id: 10,
    chat_id: CHAT_ID,
    date: 1_700_000_000,
    is_channel_post: true,
    content,
    ...overrides
  }
}

describe('normalizeTdMessage', () => {
  it('normalizes a text post', () => {
    const normalized = normalizeTdMessage(
      message({ _: 'messageText', text: { text: 'Hello world' } })
    )
    expect(normalized).toMatchObject({
      sourceChatId: String(CHAT_ID),
      sourceMessageId: 10,
      kind: 'text',
      text: 'Hello world'
    })
  })

  it('picks the largest photo and keeps the caption', () => {
    const normalized = normalizeTdMessage(
      message({
        _: 'messagePhoto',
        photo: {
          sizes: [
            { width: 100, height: 100, photo: file(1) },
            { width: 1280, height: 720, photo: file(2) }
          ]
        },
        caption: { text: 'Launch' }
      })
    )
    expect(normalized?.kind).toBe('photo')
    expect(normalized?.media?.fileId).toBe(2)
    expect(normalized?.caption).toBe('Launch')
  })

  it('keeps the media album id for album buffering', () => {
    const normalized = normalizeTdMessage(
      message(
        {
          _: 'messagePhoto',
          photo: { sizes: [{ width: 1, height: 1, photo: file(1) }] }
        },
        { media_album_id: 987654321 }
      )
    )
    expect(normalized?.mediaGroupId).toBe('987654321')
  })

  it('extracts forwarded-from and author signature', () => {
    const normalized = normalizeTdMessage(
      message(
        { _: 'messageText', text: { text: 'Forwarded body' } },
        {
          author_signature: 'Newsroom',
          forward_info: {
            origin: {
              _: 'messageOriginChannel',
              chat_id: -1001,
              message_id: 5,
              author_signature: 'Origin Channel'
            }
          }
        }
      )
    )
    expect(normalized?.forwardedFrom).toBe('Origin Channel')
    expect(normalized?.authorSignature).toBe('Newsroom')
  })

  it('normalizes polls, capping selectableCount', () => {
    const normalized = normalizeTdMessage(
      message({
        _: 'messagePoll',
        poll: {
          question: 'Pick one',
          options: [{ text: 'A' }, { text: 'B' }, { text: 'C' }],
          type: { _: 'pollTypeRegular', allow_multiple_answers: true }
        }
      })
    )
    expect(normalized?.kind).toBe('poll')
    expect(normalized?.poll).toEqual({
      question: 'Pick one',
      options: ['A', 'B', 'C'],
      selectableCount: 3
    })
  })

  it('normalizes venues to location plus venue text', () => {
    const normalized = normalizeTdMessage(
      message({
        _: 'messageVenue',
        venue: { location: { latitude: 48.8, longitude: 2.3 }, title: 'Cafe', address: 'Paris' }
      })
    )
    expect(normalized?.kind).toBe('location')
    expect(normalized?.location).toEqual({
      latitude: 48.8,
      longitude: 2.3,
      venueText: 'Cafe — Paris'
    })
  })

  it('builds a vCard for contacts', () => {
    const normalized = normalizeTdMessage(
      message({
        _: 'messageContact',
        contact: { phone_number: '+33 6 12 34 56 78', first_name: 'Alex', last_name: 'Doe' }
      })
    )
    expect(normalized?.contact?.displayName).toBe('Alex Doe')
    expect(normalized?.contact?.vcard).toContain('waid=33612345678:+33 6 12 34 56 78')
  })

  it('marks unknown payloads as unsupported', () => {
    const normalized = normalizeTdMessage(
      message({ _: 'messageDice' } as unknown as TdMessageContent)
    )
    expect(normalized?.kind).toBe('unsupported')
  })

  it('treats empty text as relayable-nothing', () => {
    expect(
      normalizeTdMessage(message({ _: 'messageText', text: { text: '   ' } }))
    ).toBeNull()
  })
})
