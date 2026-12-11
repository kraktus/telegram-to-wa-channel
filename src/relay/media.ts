import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileTypeFromBuffer } from 'file-type'
import { PermanentError } from '../errors.js'
import type { AppLogger } from '../logger.js'
import type { MediaHandle, NormalizedPost } from '../types.js'
import type { TdClient, TdFile, TdMessage } from '../telegram/tdlib.js'
import { fileFromContent } from '../telegram/normalize.js'

let ffmpegChecked = false
let ffmpegPresent = false

export function hasFfmpeg(): boolean {
  if (!ffmpegChecked) {
    ffmpegChecked = true
    try {
      const result = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' })
      ffmpegPresent = result.status === 0
    } catch {
      ffmpegPresent = false
    }
  }
  return ffmpegPresent
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function fetchFile(client: TdClient, fileId: number, timeoutMs: number): Promise<TdFile> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`TDLib download timed out after ${timeoutMs}ms`)),
      timeoutMs
    )
  })

  try {
    return await Promise.race([
      client.invoke<TdFile>({
        _: 'downloadFile',
        file_id: fileId,
        priority: 32,
        offset: 0,
        limit: 0,
        synchronous: true
      }),
      timeout
    ])
  } catch (error) {
    void client
      .invoke({ _: 'cancelDownloadFile', file_id: fileId, only_if_pending: true })
      .catch(() => {})
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function resolveFileFromMessage(
  client: TdClient,
  post: NormalizedPost
): Promise<TdFile | undefined> {
  const chatId = Number(post.sourceChatId)
  if (!Number.isFinite(chatId)) return undefined
  try {
    const message = await client.invoke<TdMessage>({
      _: 'getMessage',
      chat_id: chatId,
      message_id: post.sourceMessageId
    })
    return fileFromContent(message.content)
  } catch {
    return undefined
  }
}

/**
 * Download a post's media through TDLib. File ids live in the TDLib database,
 * so a stale id falls back to re-reading the source message and retrying.
 * No relay-side size cap: WhatsApp enforces its own media limits.
 */
export async function downloadTdMedia(
  client: TdClient,
  post: NormalizedPost,
  timeoutMs: number,
  logger: AppLogger
): Promise<MediaHandle> {
  const media = post.media
  if (!media) throw new PermanentError('post has no media')

  let file: TdFile
  try {
    file = await fetchFile(client, media.fileId, timeoutMs)
  } catch (error) {
    const fallback = await resolveFileFromMessage(client, post)
    if (!fallback) {
      throw new Error(`TDLib could not download file ${media.fileId}: ${errorMessage(error)}`)
    }
    file = await fetchFile(client, fallback.id, timeoutMs)
  }

  const filePath = file.local?.path
  if (!filePath || file.local?.is_downloading_completed === false) {
    throw new Error('TDLib did not finish downloading the file')
  }

  logger.debug({ bytes: file.size, path: filePath }, 'TDLib media downloaded')
  return {
    kind: 'file',
    path: filePath,
    size: file.size,
    mime: file.mime_type ?? media.mimeType
  }
}

export async function detectMime(buffer: Buffer): Promise<string | undefined> {
  try {
    return (await fileTypeFromBuffer(buffer))?.mime
  } catch {
    return undefined
  }
}

/** Sniff a file's MIME type from its first bytes without reading it whole. */
export async function detectMimeFromFile(filePath: string): Promise<string | undefined> {
  const handle = await fs.open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(4100)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return await detectMime(buffer.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}

/** Transcode any audio/video input to mono Ogg/Opus, which WhatsApp plays as a voice note. */
export async function transcodeToOpusOgg(input: Buffer): Promise<Buffer> {
  if (!hasFfmpeg()) {
    throw new PermanentError('ffmpeg is not installed; cannot build a WhatsApp voice note')
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-audio-'))
  const inputPath = path.join(directory, 'input')
  const outputPath = path.join(directory, 'output.ogg')

  try {
    await fs.writeFile(inputPath, input)
    await new Promise<void>((resolve, reject) => {
      const child = spawn('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        inputPath,
        '-vn',
        '-ac',
        '1',
        '-c:a',
        'libopus',
        '-b:a',
        '64k',
        '-f',
        'ogg',
        outputPath
      ])
      const errors: Buffer[] = []
      child.stderr.on('data', chunk => errors.push(Buffer.from(chunk)))
      child.on('error', reject)
      child.on('close', code => {
        if (code === 0) resolve()
        else reject(new Error(`ffmpeg exited with ${code}: ${Buffer.concat(errors).toString().slice(0, 300)}`))
      })
    })
    return await fs.readFile(outputPath)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}
