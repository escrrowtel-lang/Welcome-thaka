# Welcome Thaka

A Telegram bot that sends a private "request received" message to people who ask to join a group or channel. It manages up to **five** destinations, each with its own welcome text, optional welcome image, optional link button, enabled/disabled state, and statistics. An administrator controls everything from an inline admin panel (`/admin`).

**The bot never declines a join request, and by default never approves one either.** The welcome message says the request is *pending*, and administrators approve requests in Telegram as usual. A destination can opt in to **"Auto-accept if DM fails"** (per-destination toggle in the admin panel): if the welcome DM still cannot be delivered after one retry (~30 seconds later), the bot approves that request itself rather than leaving the person stuck outside the chat. This is off by default and only ever affects requests whose DM genuinely could not be delivered. Turning it on for a destination also queues any of that destination's *existing* pending requests whose DM already failed (its own "Process N pending request(s) now" button does the same thing on demand) — otherwise old backlog from before the toggle was on would sit untouched.

## Features

- Detects `chat_join_request` updates for configured destinations and DMs the requester.
- Per-destination welcome text with placeholders (`{first_name}`, `{last_name}`, `{full_name}`, `{username}`, `{chat_title}`, `{chat_username}`), plain text only.
- Optional welcome photo, with an optional copy in a private backup channel. Only Telegram file IDs and message references are stored, never image bytes.
- Optional https link with a button label per destination.
- Enable, disable, and remove destinations. Removing archives a destination, so its statistics are kept and its slot frees up.
- Request history and statistics for today, yesterday, the last 7 days, and lifetime, using **Asia/Kolkata** days. Shown overall and per destination, with successful and failed DM counts.
- Broadcasts (text or photo) to every reachable user: anyone who has messaged the bot directly, plus anyone whose welcome DM after a join request was actually delivered. Each one shows a preview, requires confirmation, can be cancelled, sends in paced batches, and reports real success and failure counts.
- Idempotent processing: a repeated Telegram update is not counted or DM'd twice.
- Failed DMs are recorded with a reason. The bot never reports a DM as sent unless Telegram confirmed it.
- Optional per-destination "Auto-accept if DM fails": retries the welcome DM once (~30s later) and, if it still fails, approves the join request automatically. Off by default; see above.

## Architecture

| Area | Choice | Why |
|---|---|---|
| Runtime | Node.js 22.13+ (ES modules) | Built-in `fetch` and `node:sqlite`. |
| Telegram | Direct Bot API over HTTPS (`src/telegram/client.js`) | No third-party framework to keep up to date. |
| Database | SQLite file via `node:sqlite` | One file on the VPS, no external service, no credentials to manage, no native compilation. |
| Migrations | Versioned, append-only (`src/db/migrations.js`) | Upgrades keep existing records. An automatic backup is written before a real upgrade. |
| Updates | Long polling (`getUpdates`) | Works on a VPS without a public HTTPS endpoint. |
| Process manager | systemd (`deploy/welcome-thaka.service`) | Restarts after crashes and reboots. |
| Dependencies | None (`"dependencies": {}`) | Nothing to install beyond Node. There is no lockfile because there are no packages to lock. |

Layout:

```
src/
  index.js              entry point (config, DB, migrations, polling, shutdown)
  app.js                assembles the pipeline; deduplicates updates
  config.js             environment validation
  bootstrap.js          loads .env, silences the node:sqlite experimental warning
  health.js             127.0.0.1 health endpoint
  logger.js             JSON logs with token redaction
  time.js               Asia/Kolkata day boundaries
  telegram/             Bot API client and error classification
  db/                   connection, migrations, repositories (SQL lives here)
  services/             welcome/join-request, statistics, media, broadcast, validation
  bot/                  update router, long-polling loop, admin panel
  scripts/migrate.js    applies migrations without starting the bot
test/                   node:test suite
deploy/                 systemd unit and environment template
```

## Requirements

- Node.js **22.13 or newer** (check with `node -v`).
- A Telegram bot token from [@BotFather](https://t.me/BotFather).
- Your numeric Telegram user ID for `ADMIN_ID`. Get it from a bot such as @userinfobot. This is a number, not a username.
- Optional: a private channel for the image backup.

## Configuration

Copy `.env.example` to `.env` for local use (never commit it). On a server, use the systemd environment file described below.

| Variable | Required | Description |
|---|---|---|
| `BOT_TOKEN` | yes | Bot token from BotFather. |
| `ADMIN_ID` | yes | Numeric Telegram user ID. Only this account can use `/admin`. |
| `BACKUP_CHANNEL_ID` | no | Numeric ID (`-100…`) or `@username` of a private channel. The bot must be an admin there with permission to post. |
| `DATABASE_PATH` | no | SQLite file. Default `./data/bot.sqlite`. |
| `HEALTH_PORT` | no | Local health endpoint port. Default `8787`. `0` disables it. |
| `BROADCAST_PER_SECOND` | no | Broadcast pacing, 1–30. Default `20`. |
| `LOG_LEVEL` | no | `debug`, `info`, `warn`, or `error`. Default `info`. |
| `BOT_SECRET_KEY` | for helper bots | At least 32 characters. Encrypts helper-bot tokens. Generate with `openssl rand -hex 32`. |

Startup fails with a clear list of problems if a required value is missing or malformed.

## Telegram setup

For **each** group or channel (up to five):

1. **Add the bot** to the group or channel.
2. **Make the bot an administrator** and grant **Invite Users via Link** (`can_invite_users`). The bot checks this permission before it will add a destination.
3. **Turn on "Request admin approval"** on the invite link you share. Join requests only exist when this is on.
4. In the bot's admin panel, tap **Add destination**, then send `@username` (public chats), the numeric chat ID, or forward a message from the chat.

Optional backup channel: create a private channel, add the bot as an administrator with permission to post, then set `BACKUP_CHANNEL_ID`.

The bot never needs to approve or decline anything, so it does not need approval-related rights beyond the one above.

## Helper bots (up to five)

Your groups can have their own helper bots. Each helper bot receives the join requests for the groups where it is an administrator, and sends the welcome DM from its own account.

**Setup**

1. Create each helper bot with @BotFather and copy its token.
2. In each group, make that helper bot an administrator with **Invite Users via Link**.
3. On the server, set `BOT_SECRET_KEY` (at least 32 characters, see `.env.example`) and restart the bot.
4. In `/admin`, open **🤖 Helper bots** → **➕ Add helper bot**, then send the token.

**Security**

- Tokens are encrypted in the database with `BOT_SECRET_KEY`. The panel shows only the last four characters.
- Do not reuse `BOT_SECRET_KEY` across projects. If you change it, stored helper tokens can no longer be decrypted and must be added again.
- Telegram keeps the messages you send to the bot. After adding a token or setting the password, delete those messages in the chat yourself. A bot cannot delete a private message you sent.
- If a helper bot token is leaked, revoke it in @BotFather (`/revoke`), then remove the bot in the panel and add the new token.

**Removing or replacing a bot.** Remove it in the panel. Its token is erased and polling stops. Add the bot again with a new token whenever you need.

**Duplicate groups.** If two helper bots are administrators of the same group, Telegram sends the join request to both. The bot records it once and sends one DM only.

## Admin password

The admin panel is locked behind a password in addition to `ADMIN_ID`.

- The first time you open `/admin`, you set the password (at least 8 characters). It is stored as a salted scrypt hash.
- After 30 minutes without activity the panel locks again. Send `/admin` and enter the password.
- Five wrong passwords lock the prompt for 15 minutes.
- To change the password, open the panel and use **🔐 Change password**.
- To lock immediately, use **🔒 Lock panel**.

If you forget the password, there is no reset from the bot. Stop the service and clear the stored hash with the sqlite3 command on the database file: `DELETE FROM settings WHERE key = 'admin_password_hash';`. The next `/admin` will ask you to set a new password. Back up the database first.

## Using the admin panel

Send `/admin` to the bot from the `ADMIN_ID` account. Other accounts get no access. Every action is checked on the server against `ADMIN_ID`.

- **Statistics**: today, yesterday, last 7 days, lifetime, and per destination.
- **Recent requests**: the latest 15 join requests with DM outcome.
- **Destinations**: enable or disable, set welcome text (`-` restores the default), set or clear the welcome image, set the link and button (`https://… | Label`, or `-` to remove), preview the DM to yourself, view stats, remove.
- **Broadcast**: send text or a photo, review the preview, then confirm or cancel. Recipients are anyone who has messaged the bot directly, plus anyone whose welcome DM after a join request was actually delivered (Telegram still only allows messaging users the bot has an open chat with — it never messages arbitrary IDs).
- **Start message**: the text users receive when they send `/start` to the bot. Supports `{first_name}`, `{last_name}`, `{full_name}`, `{username}`. Send `-` to restore the default.
- **Status & setup**: bot identity, destination count, schema version, and setup reminders.

`/cancel` leaves any input step.

## Local development

```bash
npm test                  # run the test suite
cp .env.example .env      # then fill in BOT_TOKEN and ADMIN_ID
npm run migrate:status    # show database schema status
npm run migrate           # apply migrations (also applied automatically on start)
npm start                 # run the bot (long polling)
curl -s http://127.0.0.1:8787/health
```

## Database and upgrades

- The schema is defined by numbered migrations in `src/db/migrations.js`. They are append-only: never edit a migration that has shipped; add a new one with the next number.
- Migrations never drop tables or delete rows. Removed destinations are archived.
- Before upgrading an existing database, the app copies it to `bot.sqlite.bak-<timestamp>` in the same directory. Keep that copy until you have checked the upgraded bot.
- To roll back an upgrade, stop the service, restore the backup over the database file, and start the previous version.

## Deploy on a Linux VPS

These steps assume Ubuntu or Debian with systemd. Adjust paths if you prefer another layout. Nothing here touches other services on the server.

1. **Install Node.js 22.13+** (for example via NodeSource, or your distribution's package if it is new enough). Confirm with `node -v`, and note the path with `which node`.

2. **Create a service user and directories**:
   ```bash
   sudo useradd --system --home /var/lib/welcome-thaka --shell /usr/sbin/nologin welcome-bot
   sudo mkdir -p /opt/welcome-thaka /etc/welcome-thaka
   ```

3. **Put the code on the server** (clone or copy the repository into `/opt/welcome-thaka`):
   ```bash
   sudo git clone https://github.com/escrrowtel-lang/Welcome-thaka.git /opt/welcome-thaka
   ```
   Do not put a real `.env` in the repository directory.

4. **Create the environment file** from the template and fill in real values:
   ```bash
   sudo cp /opt/welcome-thaka/deploy/bot.env.example /etc/welcome-thaka/bot.env
   sudo chown root:welcome-bot /etc/welcome-thaka/bot.env
   sudo chmod 0640 /etc/welcome-thaka/bot.env
   sudo nano /etc/welcome-thaka/bot.env
   ```

5. **Check the code and the database before starting.** The tests need no token, and the migrate script only needs `DATABASE_PATH`:
   ```bash
   cd /opt/welcome-thaka
   node --test test/*.test.js
   sudo -u welcome-bot DATABASE_PATH=/var/lib/welcome-thaka/bot.sqlite node src/scripts/migrate.js --status
   ```

6. **Install and start the service**. If `which node` is not `/usr/bin/node`, edit `ExecStart` in the unit file first.
   ```bash
   sudo cp /opt/welcome-thaka/deploy/welcome-thaka.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now welcome-thaka
   ```

7. **Check it is running and receiving updates**:
   ```bash
   systemctl status welcome-thaka --no-pager
   journalctl -u welcome-thaka -f                  # live logs
   curl -s http://127.0.0.1:8787/health            # local health check
   ```
   Then send `/admin` to the bot from the admin account.

**Routine commands**

| Task | Command |
|---|---|
| Restart | `sudo systemctl restart welcome-thaka` |
| Stop | `sudo systemctl stop welcome-thaka` |
| Logs | `journalctl -u welcome-thaka -n 200 --no-pager` |
| Update code | `cd /opt/welcome-thaka && sudo git pull && sudo systemctl restart welcome-thaka` |
| Migrate manually | `sudo -u welcome-bot DATABASE_PATH=/var/lib/welcome-thaka/bot.sqlite node /opt/welcome-thaka/src/scripts/migrate.js` |

Running `git pull` and restarting applies any new migrations at startup and writes a backup first.

**Running a single instance.** Telegram allows only one client to poll a token at a time. If you see "Conflict: terminated by other getUpdates request" in the logs, another copy of the bot is running. Stop it.

**Webhooks.** This version uses long polling and calls `deleteWebhook` at startup. Do not point a webhook at the same token.

## Health and logs

- `GET http://127.0.0.1:8787/health` (bound to localhost only) returns status, database check, polling status, last successful poll, and whether a broadcast is running. It never includes the token or user data. It returns `503` when degraded.
- Logs are JSON lines to the systemd journal. Bot tokens are redacted from output.

## Security notes

- Secrets live only in `/etc/welcome-thaka/bot.env` (mode `0640`, owned by root, readable by the service group). They are never written to the database or logs.
- The admin check is an exact comparison against `ADMIN_ID` on every message and callback.
- Admin text is stored and sent as plain text, so it cannot inject formatting or links into messages.
- Links must be `https://` with a real host and no embedded credentials.
- Broadcasts only go to users the bot has an open private chat with: anyone who has started a conversation with the bot, plus anyone whose welcome DM after a join request was actually delivered. The bot does not message arbitrary IDs.
- The systemd unit runs as a non-root user with a read-only system and write access only to its state directory.

## Known limitations

Read these before relying on the bot in production.

1. **DM delivery depends on Telegram's rules.** A welcome DM goes to the requester's private chat using the `user_chat_id` in the join-request update. Telegram limits how long and under what conditions a bot can message a user this way. The exact window and error texts are defined in Telegram's documentation at <https://core.telegram.org/bots/api>, which I have **not re-verified** for this release. The bot records every failure with its reason, but a user who never started the bot may not receive the DM. Check the current rules before promising delivery.
2. **Broadcast reach is limited.** A user is eligible once the bot has an open private chat with them: they messaged the bot directly, or their welcome DM after a join request was actually delivered. A join request whose DM failed (and was not later delivered, with or without auto-accept) is not in the broadcast list.
3. **Admin input state is in memory.** If the service restarts while you are in the middle of a multi-step input (for example, typing welcome text), press the button again. Nothing already saved is lost.
4. **Broadcasts are not resumed after a restart.** A broadcast interrupted by a restart is marked `interrupted`, and its progress counts are kept. Start a new broadcast if needed.
5. **Stopping during a broadcast waits for it.** Shutdown waits for the current broadcast to finish. `TimeoutStopSec=120` in the unit limits how long systemd waits before forcing a stop.
6. **Single process only.** SQLite is used by one bot process. Do not run two copies.
7. **Welcome images use Telegram file IDs.** If Telegram stops accepting a stored file ID, the DM falls back to text and the failure is logged. Keep the backup channel configured so the image can be re-uploaded from it.
8. **No automatic retries for DMs.** A failed DM is recorded, not retried. This avoids loops and rate-limit penalties.
9. **Removed destinations keep their history.** Archived rows are not deleted, so the database grows slowly over time. Remove old backups yourself when they are no longer needed.
10. **Not yet tested against live Telegram.** The test suite uses a fake Telegram API. Before relying on the bot, run the manual checklist below in a test group.

## Manual test checklist

1. Add the bot as administrator with **Invite Users via Link** to a test group, and enable **Request admin approval** on an invite link.
2. In `/admin`, add the group as a destination. Confirm it appears with the correct title.
3. Set welcome text and a link button. Use **Preview DM** and check the message arrives.
4. From an account that has never started the bot, request to join. Check whether the DM arrives and note the time. Confirm the request is still **pending** in Telegram's join-request list.
5. Send a second request from the same account after declining or leaving. Confirm a new DM is sent only for the new request.
6. Check `/admin` → Statistics, and confirm counts match.
7. Start a test broadcast to yourself after messaging the bot from a second test account. Confirm the preview, the confirm step, and the final counts.
8. Restart the service (`sudo systemctl restart welcome-thaka`) and confirm the bot resumes and no join request is counted twice.
