import os from 'node:os'
import path from 'node:path'
import dotenv from 'dotenv'
import { z } from 'zod'

const boolFromEnv = (fallback: boolean) =>
  z
    .preprocess(value => {
      if (typeof value === 'boolean') return value
      if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())
      return value
    }, z.boolean())
    .default(fallback)

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value

const optionalString = z.preprocess(emptyToUndefined, z.string().min(1).optional())

function isTdlibKey(value: string): boolean {
  const decoded = Buffer.from(value, 'base64')
  return (
    decoded.length === 32 &&
    decoded.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')
  )
}

const envSchema = z
  .object({
    // The bot token can be supplied under either name; TG_BOT_TOKEN wins only
    // when TELEGRAM_BOT_TOKEN is absent.
    TG_BOT_TOKEN: optionalString,
    TELEGRAM_BOT_TOKEN: optionalString,

    // TDLib application credentials from https://my.telegram.org
    TELEGRAM_API_ID: z.coerce.number().int().positive(),
    TELEGRAM_API_HASH: z.string().min(1),
    TDLIB_ENCRYPTION_KEY: z
      .string()
      .refine(
        isTdlibKey,
        'TDLIB_ENCRYPTION_KEY must be a 32-byte base64 key (e.g. openssl rand -base64 32)'
      ),
    TDLIB_DATABASE_DIR: z.string().min(1).default('./data/database'),
    TDLIB_FILES_DIR: z.string().min(1).default('./data/files'),
    TDLIB_DOWNLOAD_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),

    // Source channel: numeric only, e.g. -1001234567890.
    TG_SOURCE_CHAT_ID: z
      .string()
      .regex(/^-?\d+$/, 'TG_SOURCE_CHAT_ID must be a numeric channel id (e.g. -1001234567890)'),
    TG_ADMIN_USER_ID: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().positive().optional()
    ),
    // First run only: replay what TDLib still holds instead of starting from now.
    TG_BACKFILL: boolFromEnv(false),

    WA_CHANNEL_INVITE: optionalString,
    WA_CHANNEL_JID: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^\d+@newsletter$/, 'WA_CHANNEL_JID must look like <id>@newsletter')
        .optional()
    ),
    WA_PHONE_NUMBER: z
      .string()
      .regex(/^[1-9]\d{6,14}$/, 'WA_PHONE_NUMBER must be E.164 digits without "+" (e.g. 33612345678)'),

    // How the device is linked on first run. Both methods can be started at
    // runtime with /login (code) and /qr (photo); this is the default.
    WA_LOGIN_METHOD: z.enum(['pairing_code', 'qr']).default('pairing_code'),

    WA_AUTH_DIR: z.string().min(1).default('./data/wa-auth'),
    WA_DB_PATH: z.string().min(1).default('./data/relay.db'),

    RELAY_EDITS: boolFromEnv(false),
    // PDFs are posted page-by-page as images; cap the number of pages per post.
    PDF_MAX_PAGES: z.coerce.number().int().min(1).max(200).default(30),
    SEND_DELAY_MS: z.coerce.number().int().min(0).default(1000),
    DRY_RUN: boolFromEnv(false),

    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    LOG_CONSOLE: z.enum(['auto', 'json', 'pretty']).default('auto'),
    LOG_DIGEST_MS: z.coerce.number().int().min(1000).default(300_000),
    LOG_RING_SIZE: z.coerce.number().int().min(50).default(1000),

    HEALTH_PORT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(65535).optional()
    )
  })
  .superRefine((value, ctx) => {
    if (!value.TG_BOT_TOKEN && !value.TELEGRAM_BOT_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        message: 'Set TG_BOT_TOKEN (or TELEGRAM_BOT_TOKEN)',
        path: ['TG_BOT_TOKEN']
      })
    }
    if (!value.WA_CHANNEL_INVITE && !value.WA_CHANNEL_JID) {
      ctx.addIssue({
        code: 'custom',
        message: 'Set WA_CHANNEL_INVITE or WA_CHANNEL_JID',
        path: ['WA_CHANNEL_INVITE']
      })
    }
  })
  .transform(value => ({
    ...value,
    TG_BOT_TOKEN: (value.TELEGRAM_BOT_TOKEN ?? value.TG_BOT_TOKEN) as string
  }))

export type Config = z.infer<typeof envSchema>

export const DEFAULT_ENV_FILE = path.join(
  os.homedir(),
  'dev',
  'secrets',
  'telegram-to-wa-channel',
  '.env'
)

/**
 * Load the secrets file into process.env. Real process env wins because dotenv
 * never overwrites variables that are already set.
 */
export function bootstrapEnv(envFile = process.env.ENV_FILE ?? DEFAULT_ENV_FILE): string {
  const result = dotenv.config({ path: envFile, quiet: true })
  if (result.error && !process.env.TG_BOT_TOKEN && !process.env.TELEGRAM_BOT_TOKEN) {
    throw new Error(
      `No config: set ENV_FILE or create ${envFile} (chmod 600), see .env.example`
    )
  }
  return envFile
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const details = parsed.error.issues
      .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new Error(`Invalid configuration: ${details}`)
  }
  return parsed.data
}

export function resolveLogConsole(value: Config['LOG_CONSOLE']): 'json' | 'pretty' {
  return value === 'auto' ? (process.stdout.isTTY ? 'pretty' : 'json') : value
}
