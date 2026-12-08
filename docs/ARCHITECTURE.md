# discord-archivist — architecture skeleton

## Purpose

A local Discord data plane for agents. It authenticates as one Discord identity
(bot or user), answers read/search/file requests, and exposes narrowly gated
write surfaces. Agents never need the Discord token.

## Processes

```
Windows scheduled task "discord-archivist"
        │
        ▼
 node dist/index.js
   ├── HTTP API        :8787   (JSON, files, export, send, admin)
   ├── SSH command API :2223   (key-only; no shell)
   └── MCP stdio               (separate `npm run mcp` process)
```

## Runtime modes

| Mode | Meaning |
| --- | --- |
| bot | `DISCORD_TOKEN`; sees only guilds/channels the bot was invited to |
| user | `DISCORD_USER_TOKEN`; REST-only, sees every guild/DM the account sees, no gateway presence |
| backfill | periodic REST polling + full-history crawl |
| on-demand (`ONDEMAND=1`) | no poller; each query searches Discord live and caches only results |

Current deployment: **user + on-demand**.

## Source map

| File | Responsibility |
| --- | --- |
| `src/env.ts` | env/.env parsing, paths, flags |
| `src/db.ts` | SQLite schema, FTS5, cursors, metadata, prune |
| `src/discord.ts` | Discord REST client; bot or user auth; search/messages |
| `src/service.ts` | hydration, live search, directory refresh, attachment fetch |
| `src/server.ts` | HTTP routes, auth, JSON/markdown/NDJSON, admin routes |
| `src/ssh.ts` | restricted SSH command interpreter over the same service |
| `src/mcp.ts` | MCP stdio tools that call the HTTP API |
| `src/send.ts` | one outbound-message gate: allowlist, rate, audit |
| `src/admin.ts` | channel create/edit/delete + permission overwrites, audited |
| `src/sync.ts` | optional poller/backfiller (disabled on-demand) |

## Query flow

```
agent ──HTTP/SSH/MCP──▶ service
                         ├─ resolve channel by id/name (directory cache)
                         ├─ Discord search (channel, guild, or all guilds)
                         ├─ cache result metadata in SQLite
                         └─ return messages + attachment metadata
```

- Global search: one request per guild, up to 25 hits each, plus cached DMs.
- DM search: pass the DM/group id.
- Channel list: live guild + DM metadata, five-minute cache; `refresh=1`
  forces a re-read and prunes deleted channels.

## File flow

```
agent asks for attachment
   └─ cached bytes? serve
   └─ else download from Discord URL
        └─ URL expired? re-resolve via live attachment_filename search
```

No bulk attachment mirroring on-demand. `pull` streams bytes to stdout.

## Send flow

```
agent ──▶ SendGate
           ├─ ALLOW_SEND
           ├─ SEND_ALLOWLIST (empty = all)
           ├─ SEND_RATE_PER_MIN
           ├─ confirm:true / --yes
           └─ audit JSONL
```

The service never reacts to Discord events for commands. Sends happen only when
an agent explicitly asks.

## Admin flow

```
agent ──▶ AdminGate
           ├─ ALLOW_ADMIN
           ├─ guild in ADMIN_GUILDS
           ├─ confirm:true / --yes
           ├─ delete also needs ADMIN_ALLOW_DELETE
           └─ audit JSONL
```

Operations: create channel, edit channel, delete channel, set/delete channel
permission overwrite. Channel edits invalidate the directory cache.

## Data layout

```
data/
  archive.db          SQLite + FTS5 (query cache; may be empty)
  files/<sha>         content-addressed attachment bytes
  api-token           HTTP bearer token (0600)
  authorized_keys     SSH public keys (hot-reloaded)
  ssh_host_ed25519_key
  send-audit.jsonl
  admin-audit.jsonl
```

## Security boundaries

- Discord token stays in `.env`; never returned by any API.
- HTTP requires bearer token; `/health` is open.
- SSH is public-key only, no shell; only the command set is exposed.
- Send/admin are separate gates with explicit confirmation and audit.
- User mode is a self-bot: Discord ToS risk and possible account termination.
