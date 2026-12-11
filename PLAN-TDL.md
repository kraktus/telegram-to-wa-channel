# Full TDLib Migration Plan — One Bot, No Bot API

Status: draft · Owner: TBD · Supersedes the hybrid `tdl` downloader plan

## 1. Decision

Replace the **entire Telegram layer** with TDLib, using the existing single bot token:

- No Grammy / Bot API polling.
- No second bot.
- No user account, phone number, OTP, or 2FA.
- No separate `telegram-bot-api` daemon.

TDLib handles **all** Telegram I/O for the relay:

1. receiving channel posts and edits,
2. downloading media of any size (up to Telegram's file limit),
3. receiving admin commands in the bot DM,
4. sending pairing codes, QR photos, log digests, and status replies to the admin.

WhatsApp still goes through Baileys. Only the Telegram side changes.

Authentication is exactly:

```ts
import * as tdl from 'tdl'
import { getTdjson } from 'prebuilt-tdlib'

tdl.configure({ tdjson: getTdjson() })

const client = tdl.createClient({
  apiId: Number(process.env.TELEGRAM_API_ID),
  apiHash: process.env.TELEGRAM_API_HASH!,
  databaseDirectory: process.env.TDLIB_DATABASE_DIR ?? './data/database',
  filesDirectory: process.env.TDLIB_FILES_DIR ?? './data/files',
  databaseEncryptionKey: process.env.TDLIB_ENCRYPTION_KEY!,
})

client.on('error', console.error)

await client.loginAsBot(process.env.TELEGRAM_BOT_TOKEN!)
```

Why this is safe with one bot: there is only one Telegram client. The previous concern
about Grammy polling and TDLib stealing each other's updates disappears because Grammy is
removed.

## 2. Current Telegram surface being replaced

| Current file | Uses | TDLib replacement |
|---|---|---|
| `src/index.ts` | `new Bot(token)`, `bot.init()`, `bot.api.sendMessage` | one `tdl` client |
| `src/telegram/client.ts` | `getUpdates` loop, offset, `bot.handleUpdate`, `channel_post`/`edited_channel_post`, command handlers | `updateNewMessage`, `updateMessageContent`, `updateDeleteMessages`, event router |
| `src/telegram/normalize.ts` | Bot API `channel_post` shape | TDLib `message` shape |
| `src/telegram/pairing.ts` | `bot.api.sendMessage/sendPhoto/deleteMessage` | `sendMessage` / `inputMessagePhoto` / `deleteMessages` |
| `src/telegram/log-sink.ts` | already transport-agnostic (`Sender`) | no change; wire to TDLib |
| `src/relay/media.ts` | `getFile` + HTTP download, 20 MiB cap | `downloadFile` on a TDLib `file.id` |
| `src/whatsapp/send.ts` | `download(fileId, fileSize)` | `download(post)` returning buffer or file path |
| `src/config.ts` | `TG_BOT_TOKEN`, `TG_BACKFILL`, `TG_API_ROOT/LOCAL` | TDLib credentials + session dirs; remove local-server options |
| `package.json` | `grammy` | remove; add `tdl`, `prebuilt-tdlib` |

## 3. Target architecture

```
                 ┌────────────────────────── TDLib client (bot token) ─────────────────────────┐
                 │  loginAsBot · update router · file downloads · admin DMs                     │
                 └───────────────┬──────────────────────────────┬────────────────────────────┘
                                 │                              │
                    channel updates (post/edit)          private messages (admin)
                                 │                              │
                                 ▼                              ▼
                        PostNormalizer                 CommandRouter (/start, /login, …)
                                 │                              │
                                 ▼                              ▼
                          MediaGroupBuffer              PairingService / Controller
                                 │                              │
                                 ▼                              ▼
                          Store(jobs, sqlite)            replies via sendMessage
                                 │
                                 ▼
                          RelayWorker ──▶ WhatsAppClient (Baileys)
                                 │
                                 └── download(file.id) ──▶ TDLib downloadFile ──▶ Buffer | temp file
```

There is no polling loop. TDLib pushes updates; the process stays alive on the client
connection and the existing worker loop.

## 4. Ingestion: updates instead of `getUpdates`

### 4.1 Client startup

`TdlTelegramClient.start()`:

1. `tdl.configure({ tdjson: getTdjson() })` once per process.
2. Create the client with the project paths and encryption key.
3. Attach `client.on('update', ...)` **before** login, so no channel post is missed.
4. `await client.loginAsBot(botToken)`.
5. `getMe()` → log the bot username/id (never the token).
6. Resolve the source channel (see §4.2) and cache its `chat_id`.
7. Resolve the admin DM chat (see §6).
8. Stay alive until the abort signal; `client.close()` on shutdown.

Reconnect/auth:

- TDLib reconnects internally; surface `updateConnectionState` in `/status`.
- On `updateAuthorizationState`:
  - `authorizationStateReady` → ready.
  - `authorizationStateClosed` → re-create the client and `loginAsBot` again (bot auth is
    non-interactive). Backoff on repeated failures.
  - Any wait-for-phone/code state is a bug in bot auth; log loudly, never prompt.
- A failed TDLib startup now means **no ingestion**. Retry with backoff and expose the state
  on the health endpoint; do not crash-loop the WhatsApp side.

### 4.2 Source channel resolution

`TG_SOURCE_CHAT_ID` is **numeric only** (e.g. `-1001234567890`); `@username` is not
supported.

- Validate at config load: reject anything that is not an integer channel id. A username
  fails fast with a clear error instead of silently resolving to the wrong chat.
- Resolve with `getChat({ chat_id })`.
- Cache the resolved id/title in `state` under `tdl_chat_id`; invalidate on `getChat`
  failure.
- The bot must be an **admin** of the channel. Telegram does not deliver channel posts to
  non-admin bots, and bots cannot fetch posts from before they were added. Document this
  as an operational prerequisite.

### 4.3 Update router

Handle these TDLib updates:

| Update | Action |
|---|---|
| `updateNewMessage` | if `message.is_channel_post` and source chat → normalize/enqueue; if private chat → command router |
| `updateMessageContent` | replace cached message content; if `RELAY_EDITS` → enqueue edit |
| `updateMessageEdited` | update cached `edit_date`; content update carries the actual change |
| `updateDeleteMessages` | optional phase: map source message ids to WhatsApp message ids and delete |
| `updateNewChat` | maintain a small chat cache (private vs channel) |
| `updateAuthorizationState` | readiness/re-login |
| `updateConnectionState` | status/health |

Deduplication: the existing `UNIQUE(source_chat_id, source_message_id)` index remains the
idempotency guard. TDLib can replay updates after a restart; the store absorbs duplicates.

### 4.4 Albums

TDLib sets `message.media_album_id` (int53, `0` when not an album). Map it to
`NormalizedPost.mediaGroupId = String(message.media_album_id)` and reuse the existing
`MediaGroupBuffer` debounce + caption-on-first behaviour.

### 4.5 Edits

Maintain a message cache `(chat_id, message_id) → Td.message` populated from
`updateNewMessage`. On `updateMessageContent`, replace `message.content`, re-normalize, and
enqueue an edit. This preserves the existing rules in `RelayWorker.processEdit`:

- only `RELAY_EDITS=true`,
- only text/photo/video/animation,
- media replacement without a caption change is skipped.

### 4.6 Backfill / startup replay

The Bot API offset (`tg_offset`) and `drainBacklog()` disappear. TDLib keeps its own update
state in `databaseDirectory` and resumes on restart.

- `TG_BACKFILL` (existing env) maps to tdl's `skipOldUpdates`:
  - `TG_BACKFILL=false` → `skipOldUpdates: true` (start from now; current default),
  - `TG_BACKFILL=true` → `skipOldUpdates: false` (replay what TDLib still has).
- This is **not** arbitrary channel history. A bot cannot read messages from before it was
  added/admin. If old posts must be backfilled, that is a separate feature requiring a
  user client, which is explicitly out of scope.
- Remove `OFFSET_STATE_KEY`; keep a `tg_last_update_at` timestamp for `/status`.

## 5. Normalization: Bot API shape → TDLib shape

Rewrite `src/telegram/normalize.ts` around `Td.message` (from `tdlib-types`). Keep the
public `NormalizedPost` shape so the worker/WhatsApp side does not change.

### 5.1 Message-level fields

| `NormalizedPost` | TDLib source |
|---|---|
| `sourceChatId` | `String(message.chat_id)` |
| `sourceMessageId` | `message.id` |
| `mediaGroupId` | `message.media_album_id ? String(...) : undefined` |
| `date` | `message.date` |
| `authorSignature` | `message.author_signature` |
| `forwardedFrom` | `message.forward_info.origin` (`messageOriginChannel` / `messageOriginChat` / `messageOriginUser` / `messageOriginHiddenUser`) |
| `isChannelPost` | `message.is_channel_post` |

### 5.2 Content mapping

| TDLib content | Kind | Extra |
|---|---|---|
| `messageText` | `text` | `content.text.text` |
| `messagePhoto` | `photo` | largest `content.photo.sizes[]` by area; `caption` |
| `messageVideo` | `video` | `content.video.video`; `caption` |
| `messageAnimation` | `animation` | `content.animation.animation`; `caption` |
| `messageDocument` | `document` | `content.document.document`; `caption` |
| `messageAudio` | `audio` | `content.audio.audio`; `caption` |
| `messageVoiceNote` | `voice` | `content.voice_note.voice`; `caption` |
| `messageVideoNote` | `video_note` | `content.video_note.video` |
| `messageSticker` | `sticker` | `content.sticker.sticker` |
| `messagePoll` | `poll` | `question`, `options[].text`, `selectableCount` from `allow_multiple_answers` |
| `messageLocation` | `location` | `location.latitude/longitude` |
| `messageVenue` | `location` | venue location + `title`/`address` as `venueText` |
| `messageContact` | `contact` | `contact` → vCard |
| `messageUnsupported` / others | `unsupported` | log + skip |

### 5.3 `PostMedia`

Change `fileId` from Bot API string to TDLib's numeric file id:

```ts
export interface PostMedia {
  fileId: number          // TDLib file.id
  fileSize?: number       // file.size
  fileName?: string       // document.file_name
  mimeType?: string       // file.mime_type
}
```

- File ids are local to the TDLib database. Pending jobs in the relay SQLite may outlive a
  TDLib database reset, so `download(post)` must be able to re-resolve via
  `getMessage(chat_id, message_id)` when `downloadFile(file_id)` fails with "file not found".
- No schema migration is required for `jobs.payload` (JSON), but **drain or skip pending
  jobs before switching**, because old payloads carry Bot API string file ids. Recommended:
  finish the queue, stop the relay, then migrate.

## 6. Admin features over TDLib

### 6.1 Transport abstraction

Introduce a small interface so `PairingService`, `TelegramLogSink`, and `Controller` do not
depend on grammy:

```ts
// src/telegram/transport.ts
export interface TelegramTransport {
  sendText(chatId: number, text: string): Promise<number>
  sendPhoto(chatId: number, filePath: string, caption: string): Promise<number>
  deleteMessages(chatId: number, messageIds: number[]): Promise<void>
  adminChatId(): number | undefined
}
```

`TdlTelegramClient` implements it:

- `sendText` → `sendMessage` + `inputMessageText`.
- `sendPhoto` → write the PNG to a temp file, `sendMessage` + `inputMessagePhoto` with
  `photo: { _: 'inputFileLocal', path }`, then unlink the temp file.
- `deleteMessages` → `deleteMessages({ chat_id, message_ids, revoke: true })`.
- `adminChatId` → cached from `/start` (see below) or `createPrivateChat({ user_id, force: true })`.

### 6.2 Admin DM and commands

TDLib does not have Grammy contexts. Implement a small router:

1. On `updateNewMessage` in a private chat, extract `content.text.text`.
2. Identify the sender: `message.sender_id._ === 'messageSenderUser'` → `user_id`.
3. Ignore `message.is_outgoing` and non-text messages.
4. Commands: `/start`, `/login`, `/qr`, `/status`, `/logs [n]`, `/debug on|off`,
   `/logout confirm` — same behaviour and access checks as today.
5. `/start` registers `admin_user_id`; also store `admin_chat_id` from `message.chat_id`.
6. Replies use `sendText(message.chat_id, ...)`.
7. For proactive messages, resolve the chat with `createPrivateChat(adminUserId, true)`.
   Bots can only do this for users who have started the bot; document that `/start` is
   required after a bot migration.

### 6.3 Pairing code and QR

`PairingService` keeps its logic but swaps `bot.api` for `TelegramTransport`:

- code → `sendText`.
- QR → `QRCode.toBuffer` → temp PNG → `sendPhoto`.
- clearing the old message → `deleteMessages`.

### 6.4 Log sink and alarms

`TelegramLogSink.attach(sender)` already accepts `(text: string) => Promise<void>`. Wire it
to:

```ts
sink.attach(async text => {
  const chatId = telegram.adminChatId()
  if (!chatId) throw new Error('admin chat id unknown')
  await telegram.sendText(chatId, text)
})
```

Rate limiting, chunking, digesting, and redaction stay unchanged.

## 7. Media download with TDLib

### 7.1 Download contract

Since TDLib is now the only Telegram client, `downloadTelegramFile`, `getFile`, HTTP file
URLs, `apiRoot`, and the 20 MiB cloud limit are all removed.

```ts
// src/whatsapp/send.ts
export interface MediaHandle {
  kind: 'buffer' | 'file'
  buffer?: Buffer
  path?: string
  size: number
  mime?: string
}

export interface SendDeps {
  download(post: NormalizedPost): Promise<MediaHandle>
  logger: AppLogger
}
```

`TdlMediaDownloader.download(post)`:

1. If `post.media` is missing → let the existing text fallback handle it.
2. Check `post.media.fileSize > MAX_MEDIA_MB` → permanent "media too large" notice.
3. Try `downloadFile({ file_id: post.media.fileId, priority: 32, offset: 0, limit: 0,
   synchronous: true })`.
4. If the file id is stale (TDLib DB reset), `getMessage({ chat_id, message_id })` and pull
   the file from the content, then retry.
5. `downloadFile` returns a `file`; use `local.path` if
   `local.is_downloading_completed`, otherwise wait for `updateFile` progress.
6. Return `MediaHandle{ kind: 'file', path, size, mime }` for files above a small in-memory
   threshold; return `{ kind: 'buffer' }` for small ones (e.g. stickers, QR-sized images).

### 7.2 Streaming to WhatsApp

- `send.ts` passes `{ stream: createReadStream(handle.path) }` to Baileys for video/document
  (Baileys `WAMediaUpload` supports `{ stream: Readable }`).
- Delete the temp file in a `finally` after the send succeeds or fails.
- Startup sweep removes leftovers in `TDLIB_FILES_DIR`.
- Optionally call TDLib `deleteFile` after sending to free the TDLib cache.

### 7.3 Timeouts and cancellation

- `TDLIB_DOWNLOAD_TIMEOUT_MS` (default 10 min).
- On timeout/abort, `cancelDownloadFile({ file_id, only_if_pending: true })` and classify as
  retryable.
- The worker is single-consumer, so downloads are naturally serialized; no extra lock is
  required. Keep it that way.

## 8. Error handling

| Failure | Class | Action |
|---|---|---|
| `message not found` / stale file id | permanent after fallback | fallback notice |
| file > `MAX_MEDIA_MB` | permanent | "media too large" notice |
| 420 `FLOOD_WAIT_<n>` | retryable | wait `n` s, re-queue with existing backoff |
| 401/403, bot removed from channel | permanent for run | degrade, alert admin, no tight retry |
| network / `500` / connection state | retryable | TDLib reconnect + worker backoff |
| auth state closed | recoverable | re-create client, `loginAsBot` with backoff |
| WhatsApp failure | existing | unchanged |

Log one event per download:

```
tdl media downloaded { messageId, kind, bytes, ms, source: 'fileId'|'getMessage'|'cache' }
tdl media skipped    { messageId, kind, reason }
```

Never log the bot token, api_hash, encryption key, session contents, or admin OTPs.

## 9. Config changes

### 9.1 Add

```env
# --- TDLib (the only Telegram client) ---
TELEGRAM_API_ID=
TELEGRAM_API_HASH=
TDLIB_ENCRYPTION_KEY=
TDLIB_DATABASE_DIR=./data/database
TDLIB_FILES_DIR=./data/files
TDLIB_DOWNLOAD_TIMEOUT_MS=600000

# Overall media ceiling for Telegram files.
MAX_MEDIA_MB=256
# WhatsApp's own video ceiling; above this needs compression.
WA_MAX_VIDEO_MB=64
```

`TELEGRAM_BOT_TOKEN` is optional and defaults to the existing `TG_BOT_TOKEN`; keep
`TG_BOT_TOKEN` as the canonical name so the single bot does not need a second secret.

### 9.2 Remove / repurpose

- Remove `TG_API_ROOT`, `TG_API_LOCAL` (local Bot API server).
- `TG_BACKFILL` → maps to `skipOldUpdates` (see §4.6); rename to `TDLIB_BACKFILL` in docs
  and keep `TG_BACKFILL` as a deprecated alias for one release.
- Remove Bot API offset state (`tg_offset`); keep `tg_last_update_at`.
- `TG_SOURCE_CHAT_ID`, `TG_ADMIN_USER_ID`, `RELAY_EDITS`, `SEND_DELAY_MS`, `DRY_RUN`,
  logging, and WhatsApp settings are unchanged.

### 9.3 Validation

- TDLib enabled by default (there is no other Telegram client). Fail startup if
  `TELEGRAM_API_ID`/`TELEGRAM_API_HASH`/`TDLIB_ENCRYPTION_KEY`/bot token are missing.
- `TG_SOURCE_CHAT_ID` must be a numeric channel id (e.g. `-100…`); reject `@username`.
- Create `TDLIB_DATABASE_DIR` and `TDLIB_FILES_DIR` with `700`.
- Warn if `MAX_MEDIA_MB <= 20` (TDLib can do better) or `WA_MAX_VIDEO_MB` is above the
  WhatsApp experiment ceiling.
- Warn if `TG_ADMIN_USER_ID` is unset until `/start` registers it.

## 10. Dependencies & build

```bash
pnpm add tdl prebuilt-tdlib
pnpm remove grammy
# optional types if the bundled ones are insufficient:
npx tdl-install-types prebuilt-tdlib
```

`pnpm-workspace.yaml`:

```yaml
allowBuilds:
  tdl: true
  prebuilt-tdlib: true
```

Operational notes:

- Verify the native library: `node -e "console.log(require('prebuilt-tdlib').getTdjson())"`.
- Pin `tdl`/`prebuilt-tdlib`; keep them in lockstep.
- tdl's new tdjson interface is single-threaded; keep the client in the main thread.
- `prebuilt-tdlib` statically links OpenSSL, avoiding Node's symbol conflicts.
- Remove the previously installed `/usr/local/bin/telegram-bot-api`, its launcher
  (`telegram-bot-api-local`), and `~/telegram-bot-api-data` during cleanup.

## 11. Migration phases

Each phase must be independently testable. A temporary
`TELEGRAM_IMPL=tdlib|botapi` switch is optional but recommended for Phases 1–3 so the old
path can be restored without a revert; delete it in Phase 5.

### Phase 0 — spike (0.5 day)

- Install `tdl` + `prebuilt-tdlib`; confirm `getTdjson()`.
- `loginAsBot` with the existing token; `getMe`.
- Add the bot as admin of a scratch channel; post a >20 MiB video.
- Confirm `updateNewMessage` delivers the channel post and `downloadFile` retrieves the
  full file.
- Send a text DM and a photo DM to the admin; delete a message.
- **Gate:** if bot TDLib cannot receive channel posts or download large files, stop and
  revisit (there is no user-account fallback in scope).

### Phase 1 — transport & client skeleton (1 day)

- `src/telegram/tdl-client.ts`: create/login/close, update emitter, `getMe`, source chat
  resolution, admin chat resolution.
- `TelegramTransport` implementation (`sendText`, `sendPhoto`, `deleteMessages`).
- Health/status exposes TDLib connection + authorization state.

### Phase 2 — ingestion & normalization (1–2 days)

- Replace `normalizeChannelPost` with `normalizeTdMessage`.
- Update cache, album debounce, edits, dedupe.
- Remove the `getUpdates` loop, offset handling, and `drainBacklog`.
- Verify text, photo, video, document, audio, voice, video note, sticker, poll, location,
  venue, contact against a real channel.

### Phase 3 — media download (0.5–1 day)

- Replace `src/relay/media.ts` with the TDLib downloader.
- Update `SendDeps.download(post)` and the PDF path.
- Stream large files through Baileys; cleanup + startup sweep.
- Raise `MAX_MEDIA_MB`; enforce `WA_MAX_VIDEO_MB` with a fallback notice.

### Phase 4 — admin surface (0.5–1 day)

- Port `/start`, `/login`, `/qr`, `/status`, `/logs`, `/debug`, `/logout` to the TDLib
  command router.
- Port `PairingService` to `TelegramTransport`.
- Wire `TelegramLogSink` to TDLib.
- Re-test QR photo delivery and old-message cleanup.

### Phase 5 — remove Bot API code (0.5 day)

- Delete `grammy` imports, `Bot` construction, `getUpdates`/`handleUpdate`, Bot API
  normalizer types, `TG_API_ROOT`/`TG_API_LOCAL`, `downloadTelegramFile`, and the local
  Bot API server code/paths.
- Remove `grammy` from `package.json` and the lockfile.
- Update README, `.env.example`, and `PLAN.md` limits/caveats.
- Uninstall the local Bot API server binary/data dir.

### Phase 6 — optional capabilities (later)

- Relay deletions (TDLib provides `updateDeleteMessages`; WhatsApp can delete via Baileys).
- Video compression with ffmpeg to fit `WA_MAX_VIDEO_MB`.
- Full-history backfill is **not** possible with a bot; do not promise it.

## 12. Test plan

Unit (vitest):

- `normalizeTdMessage`: every content type, caption, author signature, forward origin,
  album id, poll multiple-answers, venue, contact, unsupported.
- update router: channel post → enqueue; private command → router; outgoing ignored;
  non-admin ignored; edit → `enqueueEdit`; duplicate → ignored.
- album debounce with `media_album_id`.
- media routing: stale file id falls back to `getMessage`; >`MAX_MEDIA_MB` permanent;
  timeout → cancel + retryable; successful path returns a file handle and cleans up.
- admin transport: `sendText`, `sendPhoto` temp file cleanup, `deleteMessages`.
- pairing code/QR/clear with a fake transport.
- log sink still chunks/redacts when wired to TDLib.
- config validation.

Integration (opt-in, `TDL_INTEGRATION=1`, scratch bot/channel):

- empty session → `loginAsBot` → `getMe`; restart → session reused, no login.
- channel post >20 MiB downloads fully.
- `/start`, `/status`, `/login` round-trip in the admin DM.
- kill the connection mid-download; relay recovers.
- bot removed from channel → clear permanent error and admin alert.

Regression:

- `pnpm typecheck`, `pnpm test`, `pnpm build`.
- `DRY_RUN=true` works without WhatsApp.
- Pending old Bot API jobs are drained before the switch (no string file ids in the new
  downloader).

## 13. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| TDLib bot cannot fetch a channel post/file | migration blocked | Phase 0 gate before building further; no user-account fallback in scope |
| Bot loses channel admin rights | no posts/files | startup/admin alert, permanent error, documented prerequisite |
| TDLib update gap after long downtime | missed posts | TDLib update state in `databaseDirectory`; bot history is not guaranteed; status shows last update |
| Single point of failure: TDLib crash/close | no Telegram I/O | auto re-create + `loginAsBot`, health endpoint, loud admin alert |
| Native addon/prebuilt mismatch on arm64 | startup failure | pin versions, verify `getTdjson()`, CI on arm64 |
| Large file OOM | relay crash | stream/path handle, disk guard, `WA_MAX_VIDEO_MB`, ffmpeg compression |
| Disk growth (TDLib files) | disk full | cleanup after send, startup sweep, `deleteFile`, monitor |
| Stale TDLib file ids in queued jobs | download failures | re-resolve via `getMessage`; drain old queue before switch |
| Admin DM features regress in the rewrite | cannot pair/recover | port tests first; temporary `TELEGRAM_IMPL` rollback switch |
| Secrets (bot token, api_hash, encryption key) leak | bot/session takeover | secrets file 600, redaction in logs, never log session contents |
| Flood waits | delayed posts | single worker, respect `retry_after`, backoff |

## 14. Open decisions

1. **Backfill**: accept "new posts only" after migration (TDLib `skipOldUpdates: true`), or
   attempt `getChatHistory` for a bounded recent window? Bots cannot read pre-admin history.
2. **Deletions**: include `updateDeleteMessages` → WhatsApp delete in this migration, or
   defer?
3. **Video ceiling**: what `WA_MAX_VIDEO_MB` is acceptable before compression is required?
4. **Rollback window**: keep `TELEGRAM_IMPL=botapi` for one release, or delete Grammy
   immediately after Phase 0 proves the bot works?
5. **Encryption key backup**: where is `TDLIB_ENCRYPTION_KEY` stored/backed up? Losing it
   means re-creating the TDLib session (bot login is easy, but cached metadata is lost).

## 15. Success criteria

- The relay runs with **one bot token**, no Grammy, no Bot API daemon, and no user account.
- A >20 MiB channel video relays end-to-end; a 200 MiB video relays subject to
  `WA_MAX_VIDEO_MB`/compression.
- Admin DM commands, pairing code, QR photo, log digests, and `/status` work over TDLib.
- Killing/restarting the process resumes ingestion from TDLib's persisted state without
  duplicating posts.
- A stale/closed TDLib session recovers automatically via `loginAsBot`; failures never
  crash the WhatsApp side.
- No secrets appear in logs or admin DMs.
- `pnpm typecheck && pnpm test && pnpm build` pass; the old Bot API code is fully removed.
