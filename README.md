<p align="center"><img src="public/brand/rafd-lockup.svg" alt="رفد RAFD" width="220"></p>

# RAFD · رَفْد: Telegram-to-web support desk on Cloudflare

[![CI / Deploy](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)

Students write to a Telegram bot. Group admins answer from a web dashboard and only see the groups they are assigned to. Everything runs on the Cloudflare free plan: one Worker, one D1 database, and one Durable Object class.

## Features

- **Groups by deep link**: students join with `https://t.me/<bot>?start=<code>` or `/group <code>`, and can switch between groups they joined.
- **Per-group isolation**: admins see only their groups; the superadmin sees all. Enforced on the server (403/404), not just hidden in the UI.
- **Every common Telegram message type, both ways**: text, photo, video, GIF, audio, voice, video note, document, sticker, location, contact, poll and dice (venues are receive-only). Edits sync.
- **Voice messages from the browser**: record with the microphone button and send as a real Telegram voice note.
- **Images sent "as a file"** (uncompressed PNG/JPEG/GIF/WebP) show as pictures in the dashboard.
- **Realtime**: new messages appear instantly over a WebSocket per group (Durable Objects), with unread counts.
- **Sender attribution**: every admin sees which admin sent each reply.
- **Superadmin tools**: create and deactivate users, create/rename/delete groups, assign admins.
- **Bilingual**: Arabic-first bot replies, and a dashboard where each message picks its own text direction.
- **Security**: PBKDF2 passwords, hashed session tokens, CSRF protection, login rate limiting, strict CSP, sandboxed media.

## Project structure

```
src/
  index.ts            router
  api/                auth, group (students, messages, uploads, media) and admin routes
  auth/               passwords, sessions, rate limit
  durable/group-hub.ts  realtime WebSocket hub, one per group
  telegram/           Bot API client, webhook, update parsing, sending
public/               dashboard (HTML, CSS, JS), RAFD brand assets and self-hosted fonts
migrations/           D1 schema
scripts/              create-superadmin, set-webhook, mock Telegram API, PBKDF2 benchmark
tests/                vitest suites running inside workerd
.github/workflows/    CI and deploy
```

## Design

- **Worker** (`src/index.ts`): a hand-written router. Static dashboard files in `public/` are served by Workers Static Assets.
- **Webhook** `POST /telegram/webhook`:
  1. Checks `X-Telegram-Bot-Api-Secret-Token` in constant time. Anything else gets 401.
  2. Parses the update and stores metadata in D1.
  3. Returns 200.
  Bot replies and realtime pushes run in `ctx.waitUntil` after the response, so Telegram gets its answer quickly. Retried updates are deduplicated by a unique index on `(telegram_id, telegram_message_id)`.
- **Auth** (`src/auth/*`):
  - Passwords: PBKDF2-SHA256 through Web Crypto, with a 16-byte random salt per user.
  - Sessions: a 256-bit random token in the `__Host-session` cookie (`HttpOnly; Secure; SameSite=Strict`, 7 days). D1 stores only the SHA-256 of the token, with an expiry.
  - Rate limit: login attempts are counted in D1, at most 5 per username and 30 per IP in each 15-minute window.
  - CSRF: SameSite=Strict, an exact `Origin` match on every non-GET request and on WebSocket upgrades, and JSON bodies only. A form post gets 415.
- **Isolation**: all group data lives under `/api/groups/:gid/...`. The router calls `requireGroup()` (`src/auth/session.ts`) before any such handler. It returns 403 unless the user is in `group_members` for that group or is superadmin. Every message query also filters on `group_id`, so a message id from another group returns 404 even inside a group you belong to.
- **Realtime** (`src/durable/group-hub.ts`): one `GroupHub` Durable Object per group, using the WebSocket Hibernation API.
  - The Worker authenticates the user and checks membership, then forwards the upgrade. It pushes events with RPC (`stub.broadcast()`).
  - Sockets are tagged `u:<userId>`. Removing an admin from a group, or deactivating them, closes their sockets.
  - `ping`/`pong` is answered by `setWebSocketAutoResponse`, so idle dashboards do not wake the object.
  - Nothing polls D1.
- **Unread counts without scans**: `student_groups.in_count` is incremented on each incoming message. `admin_reads.read_count` records what each admin has seen. Unread = `in_count - read_count`, so the conversation list is one indexed query.
- **Media**: only `file_id`, `file_unique_id`, type, caption and file name are stored. `GET /api/groups/:gid/media/:id` checks membership, calls `getFile`, and streams the file from Telegram (2 subrequests).
  - Photos, stickers, voice, video and animations are served inline with a fixed content type.
  - Documents and audio are always served as `application/octet-stream` attachments.
  - Every media response carries `nosniff` and `CSP: sandbox`, so an uploaded HTML or SVG file can never run in the dashboard's origin.
- **Message types**: students can send, and admins can send and read, text, photo, video, GIF/animation, audio, voice, video note, document, sticker, location, venue (receive only), contact, poll and dice. File types store `file_id`. Location, venue, contact, poll and dice are stored as JSON in `messages.extra`, with a readable summary in `text`.
- **Sending files**: the dashboard posts the raw file to `POST /api/groups/:gid/students/:tid/upload?type=&filename=&caption=&reply_to=`. The Worker streams it to Telegram as multipart through a `FixedLengthStream`, without buffering or parsing it, so a 50 MB upload costs almost no CPU. Telegram's answer is parsed like an incoming message, so the sent file is stored and viewable like any other.
- **Who sent it**: every outgoing message stores `sender_user_id`. History and live events carry `sender_name`, so all admins of a group, and the superadmin, see which admin answered.
- **Superadmin**: sees and answers in every group, has full CRUD on groups (create, rename or change code, delete), creates and deactivates users, and assigns admins to groups.
- **Voice recording** (`public/webm-to-ogg.js`): Telegram voice notes must be Ogg/Opus, MP3 or M4A. Firefox records Ogg/Opus directly and Safari records M4A. Chrome can only record WebM/Opus, so the browser repackages those Opus packets into Ogg pages (copying them, not re-encoding) before upload. It is checked against ffmpeg and covered by `tests/webm-to-ogg.test.ts`.
- **Images sent as files** arrive as documents. Documents named `.png`, `.jpg`/`.jpeg`, `.gif` or `.webp` are served inline with the matching image type and shown as pictures. SVG and everything else stays a sandboxed download.
- **Brand**: the RAFD identity (deep teal `#0B2D2B`, sage `#3E7366` for outgoing messages, warm sand `#D4A373` for unread badges). Plus Jakarta Sans and IBM Plex Sans Arabic are self-hosted in `public/fonts/` (SIL OFL), so the CSP needs no third-party origins.
- **Dashboard** (`public/`): plain HTML and JS with no framework. All user text is inserted with `textContent`. `_headers` sets a strict CSP (`script-src 'self'`, no inline script).

### Additions to the requested data model

- `student_groups.last_message_at`, `student_groups.in_count`: denormalized for the conversation list.
- `admin_reads(user_id, group_id, telegram_id, read_count)`: per-admin unread tracking.
- `login_attempts(key, count, window_start)`: login rate limit.
- `messages.extra` (migration `0002`): JSON for location, venue, contact, poll and dice.
- `messages.reply_to_id` holds the **Telegram** `message_id` being replied to, for both directions.
- A partial unique index `messages(telegram_id, telegram_message_id) WHERE direction='in'` deduplicates webhook retries and finds the row for `edited_message`.

### Cloudflare APIs used (checked against the docs on 2026-12-16)

- **Durable Objects**:
  - `class GroupHub extends DurableObject` from `cloudflare:workers`.
  - WebSocket methods: `ctx.acceptWebSocket(ws, tags)`, `ctx.getWebSockets(tag)`, `ctx.setWebSocketAutoResponse(...)`, and the `webSocketMessage`/`webSocketClose` handlers.
  - Stubs come from `env.GROUP_HUB.getByName(...)` and are called with RPC.
  - The class is declared with `new_sqlite_classes`. The free plan only offers SQLite-backed Durable Objects.
- **D1**: `prepare().bind().first()/all()/run()`, `batch()` (one implicit transaction), and `meta.changes`. Every query uses bound parameters.
- **Web Crypto**: `crypto.subtle.importKey("raw", …, "PBKDF2")` plus `deriveBits({ name: "PBKDF2", hash: "SHA-256", … })`. Workers documents no PBKDF2 iteration cap, so CPU time is the only limit (see below).
- **Free-plan limits**:
  - Workers: 10 ms CPU per request, 50 subrequests per request, 100k requests per day.
  - D1: daily row read and write limits.
- **Tests**: `@cloudflare/vitest-plugin` (the successor of `@cloudflare/vitest-pool-workers`), with `readD1Migrations` and `applyD1Migrations`.

### Password hashing: iteration count

The Workers runtime cannot measure its own CPU time, because timers are frozen during execution. So the cost was measured with Node's WebCrypto using `npm run bench-pbkdf2`:

| iterations | ms per verify |
|-----------:|--------------:|
| 5,000      | 2.9 |
| 10,000     | 5.1 |
| 20,000     | 10.2 |
| 100,000    | 49.6 |

**Chosen: 10,000** (`PBKDF2_ITERATIONS` in `src/auth/password.ts`). It keeps a login request at about half of the 10 ms budget. This is well below OWASP's recommendation for PBKDF2-SHA256, so the other defences matter: long passwords (10+ characters, enforced), rate-limited login, and hashes that never leave D1.

The count is stored inside each hash (`<iterations>$<hash>`), so it can be raised later without breaking existing users. On the Workers Paid plan (30 s CPU), raise it to 100,000, the maximum `verifyPassword` accepts. After deploying, check real CPU time per login under **Workers → Metrics → CPU time**.

## Setup and deploy

The steps must run in this order.

```bash
npm install
```

1. **Create the D1 database.** Copy the printed `database_id` into `wrangler.toml`.
   ```bash
   npx wrangler d1 create bot-manager
   ```
2. **Apply migrations.** Run this again whenever a new file appears in `migrations/`.
   ```bash
   npm run migrate:remote
   ```
3. **Set the secrets.** The webhook secret may only use `A-Z a-z 0-9 _ -`, 1–256 characters. Generate it, for example, with `openssl rand -hex 32`.
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   ```
4. **Create the first superadmin.** The password is prompted for, or read from `SUPERADMIN_PASSWORD`. Only the PBKDF2 hash is sent to D1. Running the command again for the same username resets its password.
   ```bash
   npm run create-superadmin -- you@example.com --remote
   ```
5. **Deploy.**
   ```bash
   npx wrangler deploy
   ```
6. **Set the Telegram webhook.** Use the same secret as in step 3.
   ```bash
   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... npm run set-webhook -- https://bot-manager.<your-subdomain>.workers.dev
   ```
7. **Create the first group.**
   1. Sign in at the Worker URL.
   2. Click **Users & groups** in the sidebar.
   3. Under **Create group**, enter a name and a code, for example `math101`.
   4. Create admin users and add them to the group in the users table.
   5. Give students the link `https://t.me/<your_bot>?start=math101`.

## CI/CD with GitHub Actions

`.github/workflows/ci.yml` runs typecheck and tests on every push and pull request. Pushes to `main` then apply D1 migrations and deploy.

1. Create a Cloudflare API token from the **Edit Cloudflare Workers** template, and add **Account › D1 › Edit**.
2. In the GitHub repository, open **Settings › Secrets and variables › Actions** and add:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID` (shown on the Workers & Pages overview page)
3. Optionally add protection rules to the `production` environment the deploy job uses.

The Telegram token and webhook secret stay in Cloudflare (`wrangler secret put`), never in GitHub. The `database_id` in `wrangler.toml` is not a secret: it is useless without an API token for your account.

## Troubleshooting

- **Messages from Telegram do not appear, but replies from the website work.** Telegram's deliveries are failing. Check them:
  ```bash
  TELEGRAM_BOT_TOKEN=... npm run set-webhook -- --info
  ```
  `last_error_message: 401 Unauthorized` means the Worker's `TELEGRAM_WEBHOOK_SECRET` and the secret given to Telegram differ. Set one new secret on both sides (setup steps 3 and 6). Telegram retries pending updates for up to 24 hours, so they arrive once it is fixed.
- **Old files show a 502 after changing the bot token.** A Telegram `file_id` only works for the bot that received it. Files received under an old token cannot be downloaded any more.
- **The microphone button says access was blocked.** Allow the microphone for the site in the browser's site settings. Recording needs HTTPS, or `localhost`.

## Local development (no real Telegram)

```bash
cp .dev.vars.example .dev.vars
npm run migrate:local
SUPERADMIN_PASSWORD='local-dev-password-1' npm run create-superadmin -- root@local
npm run mock-telegram
npm run dev
```

- `.dev.vars.example` points `TELEGRAM_API_BASE` at the mock.
- `npm run mock-telegram` starts a fake Bot API on port 8790. It logs every call and returns `ok`.
- `npm run dev` starts the Worker on `http://localhost:8787`.

Simulate a student by posting updates to the webhook:

```bash
curl -X POST http://localhost:8787/telegram/webhook \
  -H 'X-Telegram-Bot-Api-Secret-Token: local-dev-secret' -H 'Content-Type: application/json' \
  -d '{"update_id":1,"message":{"message_id":1,"date":0,"chat":{"id":42,"type":"private"},"from":{"id":42,"is_bot":false,"first_name":"Ann"},"text":"/start math101"}}'
```

Checks:

```bash
npx tsc --noEmit
npm test
```

The tests run inside workerd with a local D1. Telegram is mocked with `vi.spyOn(globalThis, "fetch")`. They cover:

- Password hashing, sessions, the rate limit and CSRF.
- Group isolation: an admin of group A gets 403 on every group B route, including the media and WebSocket routes.
- Superadmin-only actions, including group rename, code change and delete (with cascade).
- Sending every type from the dashboard (JSON kinds and streamed file uploads) and showing the sending admin's name to other admins.
- Webhook secret rejection.
- Voice recording conversion (WebM to Ogg): page structure, CRC and sample counts.
- Images sent as files are served inline; SVG never is.
- Storage of each incoming message type: text, photo, document, voice, audio, video, animation, sticker, video note, location, venue, contact, poll and dice.
- Edits, retries, and group selection.

### Testing with a real bot later

1. Create a test bot with @BotFather.
2. Deploy the Worker as above, with that bot's token. Telegram needs a public HTTPS URL, so `wrangler dev` alone will not receive updates. Use a deployed Worker, or `cloudflared tunnel --url http://localhost:8787` with real secrets in `.dev.vars` and `TELEGRAM_API_BASE=https://api.telegram.org`.
3. Run `npm run set-webhook` against that URL.
4. Open `https://t.me/<bot>?start=<code>` and send each message type.
5. Check the result with `TELEGRAM_BOT_TOKEN=... npm run set-webhook -- --info`. It shows `last_error_message` if Telegram's deliveries fail, for example with 401 for a wrong secret.

## Telegram behaviour

- `/start <code>` and `/group <code>` join a group and make it the current one.
- `/start` or `/group` without a code shows an inline keyboard of the groups the student has already joined. If they have none, it asks for the link.
- An invalid code gets the same prompt.
- New messages go to the group selected most recently. A student without a group is prompted, and the message is not stored.
- Callback buttons only switch between groups the student already joined, so a forged callback cannot join a group.
- Only `first_name` and `last_name` are stored. The username is never stored.

## Known limitations (v1)

- Bots cannot detect when a student deletes a message, so deletions are not synced.
- Reactions, stories, games, invoices, giveaways and paid media get a "not supported" reply and are not stored.
- Poll results are a snapshot from when the poll was sent or received. Later votes are not tracked.
- Live location updates update the stored data, but an open chat shows the new position only after reopening it.
- The dashboard cannot send venues, and it cannot send albums: each file is sent as its own message.
- Deleting a group deletes all of its messages permanently. Changing a group's code breaks the old deep link; students who already joined stay in the group.
- Bots can only download files up to 20 MB through `getFile`. Larger files show an error in the dashboard.
- Sticker media is served as `image/webp`. Animated (`.tgs`) and video (`.webm`) stickers do not render inline.
- Dashboard replies are not tagged with the group name. A student in several groups sees all replies in one chat.
- Messages the bot sends automatically (welcome text, prompts) are not stored in history.
- Expired sessions are only deleted when that user logs in again, and old `login_attempts` rows are only reset when reused. Add a Cron Trigger if these tables grow.
- PBKDF2 uses 10,000 iterations because of the free-plan CPU limit (see above).
- A WebSocket that disconnects misses events until it reconnects. The client then reloads the conversation list once, but not an open chat's history.
- Sticker emoji are stored in `text`, because stickers have no caption.
- Sending: Telegram allows bots to upload files up to 50 MB (photos 10 MB). Stickers must be `.webp`/`.tgs`/`.webm`, and video notes square MP4s up to 1 minute, or Telegram rejects them.
