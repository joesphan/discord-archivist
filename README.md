# discord-archivist

A local service that mirrors every Discord message and file a bot can see into
SQLite, then serves that archive to other agents over **HTTP**, **SSH** and
**MCP**. Agents can search chat history and pull the exact file bytes without
touching Discord or holding a bot token.

```
                      ┌──────────────────────────────┐
 Discord REST  ──────▶│  indexer (poll + backfill)   │
 (bot token)          │  cursors per channel         │
                      └──────────────┬───────────────┘
                                     │
                           ┌─────────▼─────────┐
                           │ SQLite + FTS5     │
                           │ data/files/<sha>  │
                           └────┬──────┬───────┘
                                │      │
             HTTP :8787 ◀───────┘      └────────▶ SSH :2222/2223
             (JSON, files, export)                (key-only command API)
                                │
                          MCP stdio (discord_* tools)
```

## What it indexes

- Every guild channel the bot can read: text, announcement, forum/media threads,
  active and archived public threads.
- DM/group-DM channels **the bot itself** participates in.
- Message text, author, timestamps, replies, mentions, pins, embeds (raw JSON),
  edits (on re-fetch), and attachments.
- Attachment **metadata always**; bytes are downloaded content-addressed when
  below `MAX_ATTACH_MB` (default 100 MB).

Deleted messages are kept (this is an archive). With `ENABLE_GATEWAY=1` and the
Message Content intent enabled in the developer portal, edits/deletes are
captured live too.

### User-account mode (optional, read-only by default)

A bot cannot see your DMs or servers it was never invited to. If you set
`DISCORD_USER_TOKEN`, the service switches to that account over **REST only**:

- It sees exactly what you see: every guild/channel/thread and every DM/group DM.
- No gateway connection, so there is no online presence, no member-list entry,
  no typing indicator, and it never reacts to Discord events.
- Sending is off unless `ALLOW_SEND=1`, and every send must carry
  `"confirm": true` from a local agent. There is no path from a Discord message
  to an outbound message; responses only happen when an agent explicitly asks.
- Sends are rate-limited (`SEND_RATE_PER_MIN`) and appended to
  `data/send-audit.jsonl` (hash, channel, message id).

**Risk:** Discord's Terms prohibit automating normal user accounts ("self-bots").
Using this mode can get the account terminated. There is no technical
"invisibility": REST traffic still originates from the account. This project
does not extract tokens from the Discord client; you supply the token in `.env`
and accept the risk. If that trade is unacceptable, use bot mode or import an
official data export instead.

**Providing the token** (never paste it into chat or a commit):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\set-user-token.ps1 -Restart
```

The script hides input, calls `/users/@me` to verify the token, refuses bot
tokens, and writes `DISCORD_USER_TOKEN=` into the gitignored `.env`. Add
`-FromClipboard` to read the token from the clipboard instead of prompting
(useful when an agent runs it); the token is still never echoed. The token
itself is whatever `authorization` header your logged-in Discord session sends
(DevTools → Network → any `discord.com/api` request) — it grants full account
access, so treat it as a password. Editing `.env` by hand works too; restart the
scheduled task afterwards.

`GET /health` reports `mode` (`bot`/`user`) and `send_enabled`.

### On-demand mode (`ONDEMAND=1`)

No backfill and no background poller. Search is performed against Discord when
an agent asks:

- `GET /messages?q=...&channel_id=...` searches that DM/group DM or guild
  channel/thread.
- `GET /messages?q=...&guild_id=...` searches one guild.
- `GET /messages?q=...` searches every guild (up to 25 hits each) and merges
  cached DM hits.
- `GET /messages?channel_id=...` lists the latest live messages in a channel.

Results are cached as metadata only. Attachments are downloaded on first
request (`/attachments/<id>/content`, `pull`, `cat`), not during search.
`POST /sync` and the SSH `sync` command return `409` in this mode.
`ONDEMAND_SCAN_MESSAGES` bounds the recent-message scan used when Discord's
exact `attachment_filename` search misses.

Trade-offs: each query spends Discord search rate limit; a global query is one
request per guild; only 25 hits per guild are fetched per call; thread listing
is still the bot-only endpoint, so only known threads are searched by id.

### Honest limits

- A bot only sees servers it was invited to and channels it has permission for.
  Your **personal DMs are invisible** to a bot. User-account mode above can see
  them, at the cost of a ToS/ban risk; this project never extracts the token.
- Without the privileged Message Content intent, live gateway events arrive with
  empty content. REST backfill/polling is unaffected, which is why polling is
  the default.
- In user-account mode Discord answers the thread-listing REST routes with
  `403 Only bots can use this endpoint`. Threads already known from an earlier
  bot pass keep syncing by id, and a newly seen parent message that carries a
  `thread` object registers it, but forum posts with no such reference are not
  discovered until a bot pass runs.
- No self-hosted OCR/transcription: images, audio and video are stored and
  served as files, not interpreted.

## Quick start

```bash
npm install
npm run build
# put DISCORD_TOKEN in .env, or let the sibling clankerchat/.env supply it
node dist/index.js
```

On first start it:

1. verifies the bot token and lists guilds,
2. creates `data/archive.db`, `data/files/`, `data/api-token`,
   `data/authorized_keys`, `data/ssh_host_ed25519_key`,
3. starts backfilling, then polls every `POLL_MS` — unless `ONDEMAND=1`, in
   which case it serves live Discord searches and never backfills.

The bot must already be invited to the servers you want. Invite URL:

```
https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot&permissions=66560
```

`66560` = View Channels + Read Message History. Add Attach Files only if the bot
will post. **No privileged intents are required.**

## Access for agents

### 1. HTTP (LAN)

Bind is `0.0.0.0:8787`. When `API_TOKEN` is unset and the bind is not loopback,
a token is generated once into `data/api-token`.

```bash
TOKEN=$(cat data/api-token)
curl -H "Authorization: Bearer $TOKEN" \
  "http://192.168.0.12:8787/messages?q=fuel%20pump&limit=10"
```

| Endpoint | Purpose |
| --- | --- |
| `GET /messages?q=&channel_id=&author_id=&after=&before=&around=&limit=&offset=` | FTS search; `format=md\|jsonl` |
| `GET /messages?channel_id=<id>&around=<message_id>` | Read messages around an id (DM/guild) |
| `GET /messages?channel_id=<id>&limit=50` | List without search |
| `GET /messages/<id>` | One message + attachments |
| `GET /channels` / `GET /guilds` | Visibility map |
| `GET /attachments?q=<filename>` | Find files |
| `GET /attachments/resolve?chat=<chat>&file=<name>` | "the file from that chat" |
| `GET /attachments/<id>/content` | Raw bytes |
| `GET /files/<sha256>` | Raw bytes by hash |
| `GET /export?channel_id=<id>` | NDJSON channel dump |
| `POST /sync` `{"channel_id":"..."}` | Trigger indexing |
| `POST /send` `{channel_id,content,reply_to?,confirm:true}` | Agent-initiated send (off by default) |
| `GET /stats`, `GET /sync/status`, `GET /health` | Health/counters |
| `GET /openapi.json` | Machine-readable surface |

`GET /health` is unauthenticated. Everything else needs the bearer token (or
`?token=`). CORS is open for GET so a browser dashboard can read it.

Windows Firewall: an inbound allow rule for `C:\Program Files\nodejs\node.exe`
already covers both ports. If a machine has no such rule, add one from an
**elevated** PowerShell:

```powershell
New-NetFirewallRule -DisplayName "discord-archivist" -Direction Inbound `
  -Protocol TCP -LocalPort 8787,2223 -Action Allow -Profile Private
```

Then from another host: `curl http://<lan-ip>:8787/health`.

### Asking another box on the LAN

Add the other machine's public key once (hot-reloaded, no restart):

```bash
# on the other box
ssh-keygen -t ed25519 -C agent@box     # if it has no key yet
cat ~/.ssh/id_ed25519.pub
```

Append that line to `data/authorized_keys` on this machine. Then the other
agent can run, with no token and no local install:

```bash
ssh -p 2223 archivist@192.168.0.12 stats
ssh -p 2223 archivist@192.168.0.12 channels | jq
ssh -p 2223 archivist@192.168.0.12 search "fuel pump" --limit 5
ssh -p 2223 archivist@192.168.0.12 messages <channel_id> --limit 20
ssh -p 2223 archivist@192.168.0.12 pull "FightinJack" "images.png" > images.png
ssh -p 2223 archivist@192.168.0.12 cat <attachment_id> > file.bin
```

For HTTP instead, copy `data/api-token` to the other box and use the
single-file CLI (no npm install):

```bash
export ARCHIVIST_URL=http://192.168.0.12:8787
export ARCHIVIST_TOKEN=<token from data/api-token>
node archivist.mjs search "fuel pump" --limit 5
node archivist.mjs pull "FightinJack" "images.png" --out images.png
```

`channels` resolves and caches guild/channel/DM **metadata** on first call
(about 15 seconds once, then five-minute cache); no messages are fetched. Tell
the agent explicitly: `ssh -p 2223 archivist@192.168.0.12` is the archive API;
`search` needs a channel id for DM speed, `pull` takes chat name + filename.

### 2. SSH (no token, key-only)

Add agent public keys to `data/authorized_keys` (one per line; hot-reloaded):

```bash
cat ~/.ssh/id_ed25519.pub >> data/authorized_keys
```

The SSH server never gives a shell. It only runs archive commands:

```bash
ssh -p 2223 archivist@192.168.0.12 stats
ssh -p 2223 archivist@192.168.0.12 search "fuel pump" --limit 5
ssh -p 2223 archivist@192.168.0.12 pull "general" "KLEpic.rar" > KLEpic.rar
ssh -p 2223 archivist@192.168.0.12 cat <attachment_id> > file.bin
ssh -p 2223 archivist@192.168.0.12 export 1356732771325968630 > channel.jsonl
ssh -p 2223 archivist@192.168.0.12 send <channel_id> "message" --yes
```

`pull <chat> <file>` resolves by channel/thread name + filename substring. If it
is ambiguous it prints every candidate on stderr and exits 2; no silent guessing.
Bytes stream on stdout, so a plain redirect works and the SHA-256 can be verified
against the candidate metadata.

Port 2222 is the default; this machine uses **2223** because 2222 is taken.

### 3. CLI (single file, zero deps)

`bin/archivist.mjs` only needs Node 18+ and network access to the service:

```bash
node bin/archivist.mjs search "igniter" --limit 10
node bin/archivist.mjs pull "general" "KLEpic.rar" --out ./KLEpic.rar
node bin/archivist.mjs export 1356732771325968630 --out channel.jsonl
node bin/archivist.mjs send <channel_id> "message" --yes
```

Configuration: `ARCHIVIST_URL` (default `http://127.0.0.1:8787`),
`ARCHIVIST_TOKEN` or `data/api-token`.

### 4. MCP

```bash
claude mcp add --scope user discord-archivist -- node "<ABS>/dist/mcp.js"
```

Tools: `discord_search`, `discord_list_messages`, `discord_get_message`,
`discord_list_channels`, `discord_list_attachments`, `discord_resolve_file`,
`discord_fetch_attachment`, `discord_stats`, `discord_sync`,
`discord_send_message` (requires `ALLOW_SEND=1` + `confirm:true`).

`discord_fetch_attachment` writes the file locally and returns its path, so the
calling agent can read it with its normal file tools. Set `ARCHIVIST_URL` for a
remote service; the token is read from `data/api-token`.

## Configuration

Copy `.env.example` to `.env`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DISCORD_TOKEN` | — | Bot token; falls back to `../clankerchat/.env` |
| `DISCORD_USER_TOKEN` | — | User-account mode (see ToS warning); wins over bot token |
| `ALLOW_SEND` | `0` | Enables agent-initiated sends |
| `SEND_ALLOWLIST` | — | Comma-separated channel ids allowed for sends |
| `SEND_RATE_PER_MIN` | `5` | Send rate limit |
| `ONDEMAND` | `0` | `1` = no backfill/poll; search Discord live per request |
| `ONDEMAND_SCAN_MESSAGES` | `500` | Recent-message scan cap for filename resolution |
| `DATA_DIR` | `./data` | SQLite + attachment store |
| `HOST` / `PORT` | `0.0.0.0` / `8787` | HTTP bind |
| `API_TOKEN` | auto | Bearer token; generated for non-loopback binds |
| `SSH_ENABLED` | `1` | Embedded key-only SSH API |
| `SSH_HOST` / `SSH_PORT` | `0.0.0.0` / `2222` | SSH bind |
| `SSH_AUTHORIZED_KEYS` | `data/authorized_keys` | Public keys, hot-reloaded |
| `POLL_MS` | `15000` | Incremental poll cadence |
| `BACKFILL_DAYS` | `0` | `0` = full history; else recent N days on fresh cursors |
| `BACKFILL_MAX_MESSAGES` | `0` | Per-channel cap per pass |
| `MAX_ATTACH_MB` | `100` | Per-file download cap; metadata always stored |
| `MAX_CACHE_GB` | `25` | Total attachment budget; `0` = unlimited |
| `GUILD_ALLOWLIST` | — | Comma-separated guild ids |
| `CHANNEL_DENYLIST` | — | Comma-separated channel ids |
| `ENABLE_GATEWAY` | `0` | Live gateway (needs Message Content intent) |
| `ARCHIVIST_OFFLINE` | `0` | Serve an existing archive without polling |

## Running as a service

```powershell
# elevated PowerShell (S4U scheduled task, no console window)
powershell -ExecutionPolicy Bypass -File scripts\install-task.ps1
Start-ScheduledTask -TaskName discord-archivist
```

`scripts\uninstall-task.ps1` removes it. Logs stay with the task; run once in a
terminal first to confirm the token and guild list.

### Tray supervisor

`scripts\install-tray.ps1` builds a small WinForms tray app (stock .NET
Framework `csc.exe`, no SDK), adds it to the per-user Startup folder, and
starts it. The icon is green when `/health` is up and red when down. Right-click
for health, data folder, restart, auto-restart toggle, and the tray log.

It supervises the scheduled task, not a second copy of the service: after two
failed health checks it runs `schtasks /end` and `/run`, so an accidental kill
or crash is recovered without touching the token or archive. Exiting the tray
leaves the service running.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-tray.ps1
```

`scripts\uninstall-tray.ps1` removes the Startup shortcut and stops the tray;
the service task is unchanged. Tray log: `data\tray.log`.

## Security

- Token and archive stay local; never commit `.env` or `data/`.
- HTTP uses a bearer token; SSH is Ed25519 key-only, no shell, no forwarding.
- Every command is read-only except `sync`, which only fetches from Discord.
- Both listeners are on `0.0.0.0` for LAN use. Restrict with Windows Firewall
  to your subnet; do not expose either port to the internet without a tunnel.

## Development

```bash
npm run build
npm test          # node:test smoke: DB, FTS, HTTP auth/search/file
```

Layout: `src/env.ts` config, `src/db.ts` SQLite/FTS, `src/discord.ts` REST,
`src/sync.ts` enumerator/backfiller, `src/service.ts` hydration/resolve,
`src/server.ts` HTTP, `src/ssh.ts` command API, `src/mcp.ts` MCP tools,
`bin/archivist.mjs` standalone CLI.
