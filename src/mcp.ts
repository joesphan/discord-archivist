import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ROOT } from './env.js';

const baseUrl = (process.env.ARCHIVIST_URL || `http://127.0.0.1:${process.env.PORT || 8787}`).replace(
  /\/$/,
  '',
);

function readToken(): string {
  if (process.env.ARCHIVIST_TOKEN) return process.env.ARCHIVIST_TOKEN.trim();
  for (const candidate of [
    process.env.API_TOKEN_FILE,
    join(ROOT, 'data', 'api-token'),
  ]) {
    if (candidate && existsSync(candidate)) {
      const value = readFileSync(candidate, 'utf8').trim();
      if (value) return value;
    }
  }
  return '';
}

const token = readToken();

async function call(path: string): Promise<unknown> {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
  return JSON.parse(text) as unknown;
}

async function mutate(path: string, method: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
  return JSON.parse(text) as unknown;
}

async function fetchBytes(path: string): Promise<Buffer> {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${(await res.text()).slice(0, 500)}`);
  return Buffer.from(await res.arrayBuffer());
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

function text(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function attachmentFilename(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('attachment' in value)) return undefined;
  const attachment = value.attachment;
  if (!attachment || typeof attachment !== 'object' || !('filename' in attachment)) return undefined;
  return typeof attachment.filename === 'string' ? attachment.filename : undefined;
}

const server = new McpServer({ name: 'discord-archivist', version: '0.1.0' });

server.tool(
  'discord_search',
  'Full-text search across every archived Discord message the bot can see. Returns messages with channel, author, timestamp, content and attachment metadata.',
  {
    query: z.string().describe('FTS query: words are AND-ed; "a phrase" and prefix* are supported'),
    channel_id: z.string().optional().describe('Restrict to one channel/thread id'),
    author_id: z.string().optional().describe('Restrict to one Discord user id'),
    after: z.string().optional().describe('Only message ids greater than this snowflake'),
    before: z.string().optional().describe('Only message ids less than this snowflake'),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
  },
  async (args) => text(await call(`/messages${query({ q: args.query, ...args })}`)),
);

server.tool(
  'discord_list_messages',
  'List archived messages in one channel/thread (newest first unless order=asc).',
  {
    channel_id: z.string().describe('Channel or thread id'),
    limit: z.number().int().min(1).max(500).optional(),
    before: z.string().optional(),
    after: z.string().optional(),
    order: z.enum(['asc', 'desc']).optional(),
  },
  async (args) => text(await call(`/messages${query({ ...args })}`)),
);

server.tool(
  'discord_get_message',
  'Fetch one archived message by id, including its attachments and Discord source URL.',
  { message_id: z.string() },
  async ({ message_id }) => text(await call(`/messages/${encodeURIComponent(message_id)}`)),
);

server.tool(
  'discord_list_channels',
  'List every guild channel and thread the bot can see, with ids and guild ids.',
  { guild_id: z.string().optional() },
  async ({ guild_id }) => text(await call(`/channels${query({ guild_id })}`)),
);

server.tool(
  'discord_list_attachments',
  'List archived file attachments by filename, channel, or message id.',
  {
    query: z.string().optional().describe('Filename substring'),
    channel_id: z.string().optional(),
    message_id: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
  },
  async (args) => text(await call(`/attachments${query({ ...args })}`)),
);

server.tool(
  'discord_resolve_file',
  'Resolve "the <file> from the <chat> chat" into attachment candidates. Use when you know a chat name and filename but not ids.',
  {
    chat: z.string().optional().describe('Channel/thread name or exact id'),
    file: z.string().describe('Attachment filename substring'),
    limit: z.number().int().min(1).max(100).optional(),
  },
  async (args) => text(await call(`/attachments/resolve${query({ ...args })}`)),
);

server.tool(
  'discord_fetch_attachment',
  'Download an archived attachment to local disk and return the path. Pass attachment_id (preferred) or sha256.',
  {
    attachment_id: z.string().optional(),
    sha256: z.string().optional(),
    out_path: z.string().optional().describe('Absolute destination path; default temp dir'),
  },
  async ({ attachment_id, sha256, out_path }) => {
    const meta = attachment_id
      ? await call(`/attachments/${encodeURIComponent(attachment_id)}`)
      : null;
    const filename = attachmentFilename(meta) ?? (sha256 ? `${sha256.slice(0, 12)}.bin` : 'attachment.bin');
    const target =
      out_path ??
      join(tmpdir(), 'discord-archivist', `${Date.now()}-${basename(filename)}`);
    const bytes = await fetchBytes(
      attachment_id
        ? `/attachments/${encodeURIComponent(attachment_id)}/content`
        : `/files/${encodeURIComponent(sha256 ?? '')}`,
    );
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    return text({ ok: true, path: target, bytes: bytes.length, filename });
  },
);

server.tool(
  'discord_send_message',
  'Send a message and/or local file as the authenticated account. Use ONLY when the human explicitly asked you to send this exact content to this channel. Requires ALLOW_SEND=1 on the service and confirm:true; the service audits every send. file_path must be inside SEND_FILE_ROOTS.',
  {
    channel_id: z.string().describe('DM or channel id'),
    content: z.string().max(2000).optional().describe('Message text; may be empty when sending a file'),
    reply_to: z.string().optional().describe('Message id to reply to'),
    file_path: z.string().optional().describe('Absolute local path inside SEND_FILE_ROOTS'),
    confirm: z.boolean().describe('Must be true; the service rejects anything else'),
  },
  async ({ channel_id, content, reply_to, file_path, confirm }) => {
    const res = await fetch(`${baseUrl}/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ channel_id, content: content ?? '', reply_to, file_path, confirm }),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`${res.status}: ${body.slice(0, 500)}`);
    return text(JSON.parse(body) as unknown);
  },
);

server.tool(
  'discord_admin_status',
  'Report whether channel administration is enabled, which guilds are allowed, and whether deletion is enabled.',
  {},
  async () => text(await call('/admin/status')),
);

server.tool(
  'discord_create_channel',
  'Create a channel in an allowlisted guild. Requires ALLOW_ADMIN=1 and confirm:true. Audited.',
  {
    guild_id: z.string().regex(/^\d+$/),
    name: z.string().min(1).max(100),
    type: z.number().int().min(0).max(16).optional().describe('0 text, 2 voice, 4 category, 5 announcement, 15 forum'),
    parent_id: z.string().regex(/^\d+$/).nullable().optional(),
    topic: z.string().max(1024).nullable().optional(),
    position: z.number().int().min(0).optional(),
    confirm: z.literal(true),
  },
  async (args) => text(await mutate('/admin/channels', 'POST', args)),
);

server.tool(
  'discord_edit_channel',
  'Edit a channel name/topic/position/parent/nsfw/slowmode. Requires ALLOW_ADMIN=1 and confirm:true. Audited.',
  {
    guild_id: z.string().regex(/^\d+$/),
    channel_id: z.string().regex(/^\d+$/),
    name: z.string().min(1).max(100).optional(),
    topic: z.string().max(1024).nullable().optional(),
    position: z.number().int().min(0).optional(),
    parent_id: z.string().regex(/^\d+$/).nullable().optional(),
    nsfw: z.boolean().optional(),
    rate_limit_per_user: z.number().int().min(0).max(21_600).optional(),
    confirm: z.literal(true),
  },
  async ({ guild_id, channel_id, ...patch }) =>
    text(await mutate(`/admin/channels/${channel_id}`, 'PATCH', { guild_id, ...patch })),
);

server.tool(
  'discord_delete_channel',
  'Delete a channel. Requires ALLOW_ADMIN=1, ADMIN_ALLOW_DELETE=1 and confirm:true. Audited and irreversible.',
  {
    guild_id: z.string().regex(/^\d+$/),
    channel_id: z.string().regex(/^\d+$/),
    confirm: z.literal(true),
  },
  async ({ guild_id, channel_id }) =>
    text(await mutate(`/admin/channels/${channel_id}`, 'DELETE', { guild_id, confirm: true })),
);

server.tool(
  'discord_set_channel_permission',
  'Set a channel permission overwrite. Requires ALLOW_ADMIN=1 and confirm:true. type 0=role, 1=member; allow/deny are permission bitfields as decimal strings.',
  {
    guild_id: z.string().regex(/^\d+$/),
    channel_id: z.string().regex(/^\d+$/),
    overwrite_id: z.string().regex(/^\d+$/),
    allow: z.string().regex(/^\d+$/),
    deny: z.string().regex(/^\d+$/),
    type: z.union([z.literal(0), z.literal(1)]),
    confirm: z.literal(true),
  },
  async ({ guild_id, channel_id, overwrite_id, allow, deny, type }) =>
    text(
      await mutate(`/admin/channels/${channel_id}/permissions/${overwrite_id}`, 'PUT', {
        guild_id,
        allow,
        deny,
        type,
        confirm: true,
      }),
    ),
);

server.tool(
  'discord_delete_channel_permission',
  'Delete a channel permission overwrite. Requires ALLOW_ADMIN=1 and confirm:true. Audited.',
  {
    guild_id: z.string().regex(/^\d+$/),
    channel_id: z.string().regex(/^\d+$/),
    overwrite_id: z.string().regex(/^\d+$/),
    confirm: z.literal(true),
  },
  async ({ guild_id, channel_id, overwrite_id }) =>
    text(
      await mutate(`/admin/channels/${channel_id}/permissions/${overwrite_id}`, 'DELETE', {
        guild_id,
        confirm: true,
      }),
    ),
);

server.tool(
  'discord_stats',
  'Archive counters (messages, files, channels, date range) and live sync status.',
  {},
  async () => text(await call('/stats')),
);

server.tool(
  'discord_sync',
  'Trigger an immediate sync pass, or one channel by id. Disabled (409) when the service runs in on-demand mode; poll discord_stats for progress otherwise.',
  { channel_id: z.string().optional() },
  async ({ channel_id }) => {
    const res = await fetch(`${baseUrl}/sync`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(channel_id ? { channel_id } : {}),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`${res.status}: ${body.slice(0, 500)}`);
    return text(JSON.parse(body) as unknown);
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[mcp] discord-archivist -> ${baseUrl} (token ${token ? 'set' : 'none'})`);
