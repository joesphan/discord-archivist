import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './env.js';
import type { ArchiveService } from './service.js';
import type { Syncer } from './sync.js';
import type { DiscordApi } from './discord.js';
import { SendError, type SendGate } from './send.js';
import { AdminError, type AdminGate } from './admin.js';

export interface ApiDeps {
  cfg: Config;
  service: ArchiveService;
  syncer: Syncer;
  api: DiscordApi;
  sendGate: SendGate;
  adminGate: AdminGate;
}

const adminCreateChannel = z.object({
  guild_id: z.string().regex(/^\d+$/),
  name: z.string().min(1).max(100),
  type: z.number().int().min(0).max(16).optional(),
  parent_id: z.string().regex(/^\d+$/).nullable().optional(),
  topic: z.string().max(1024).nullable().optional(),
  position: z.number().int().min(0).optional(),
  confirm: z.literal(true),
});

const adminEditChannel = z.object({
  guild_id: z.string().regex(/^\d+$/),
  name: z.string().min(1).max(100).optional(),
  topic: z.string().max(1024).nullable().optional(),
  position: z.number().int().min(0).optional(),
  parent_id: z.string().regex(/^\d+$/).nullable().optional(),
  nsfw: z.boolean().optional(),
  rate_limit_per_user: z.number().int().min(0).max(21_600).optional(),
  confirm: z.literal(true),
});

const adminDeleteChannel = z.object({
  guild_id: z.string().regex(/^\d+$/),
  confirm: z.literal(true),
});

const adminPermission = z.object({
  guild_id: z.string().regex(/^\d+$/),
  allow: z.string().regex(/^\d+$/),
  deny: z.string().regex(/^\d+$/),
  type: z.union([z.literal(0), z.literal(1)]),
  confirm: z.literal(true),
});

const adminDeletePermission = z.object({
  guild_id: z.string().regex(/^\d+$/),
  confirm: z.literal(true),
});

export interface ApiServer {
  server: Server;
  listen: (port?: number, host?: string) => Promise<number>;
  close: () => Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(text);
}

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function tokenMatches(expected: string, provided: string | null): boolean {
  if (!expected) return true;
  if (!provided) return false;
  const a = hash(expected);
  const b = hash(provided);
  return timingSafeEqual(a, b);
}

interface SendBody {
  channel_id: string;
  content: string;
  reply_to: string | undefined;
  file_path: string | undefined;
  confirm: boolean;
}

function readSendBody(value: unknown): SendBody | null {
  if (!value || typeof value !== 'object') return null;
  if (!('channel_id' in value) || typeof value.channel_id !== 'string') return null;
  if (!('content' in value) || typeof value.content !== 'string') return null;
  const reply =
    'reply_to' in value && typeof value.reply_to === 'string' ? value.reply_to : undefined;
  const file =
    'file_path' in value && typeof value.file_path === 'string' ? value.file_path : undefined;
  const confirm = 'confirm' in value && value.confirm === true;
  return {
    channel_id: value.channel_id,
    content: value.content,
    reply_to: reply,
    file_path: file,
    confirm,
  };
}

function bearer(req: IncomingMessage, url: URL): string | null {
  const header = req.headers.authorization;
  if (header?.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return url.searchParams.get('token');
}

function numberParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function readBody(req: IncomingMessage, limit = 1_000_000): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let size = 0;
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > limit) {
      reject(new Error('body too large'));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
  return promise;
}

function markdown(messages: Array<Record<string, unknown>>): string {
  const out: string[] = [];
  for (const m of messages) {
    const author = m.author as { name?: string } | undefined;
    const ts = String(m.created_at ?? '');
    out.push(`### ${author?.name ?? 'unknown'} — ${ts}`);
    out.push(String(m.content ?? ''));
    const atts = m.attachments as Array<Record<string, unknown>> | undefined;
    for (const a of atts ?? []) {
      out.push(`- file: [${a.filename}](${a.download_url ?? a.url}) (${a.size ?? '?'} bytes)`);
    }
    out.push(`- source: ${m.url}`);
    out.push('');
  }
  return out.join('\n');
}

export function createApiServer({ cfg, service, syncer, api, sendGate, adminGate }: ApiDeps): ApiServer {
  const startedAt = Date.now();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;

    try {
      if (req.method === 'GET' && path === '/health') {
        json(res, 200, {
          ok: true,
          service: 'discord-archivist',
          version: cfg.version,
          uptime_s: Math.round((Date.now() - startedAt) / 1000),
          auth_required: Boolean(cfg.apiToken),
          mode: api.mode,
          send_enabled: cfg.allowSend,
          on_demand: cfg.onDemand,
        });
        return;
      }

      if (!tokenMatches(cfg.apiToken, bearer(req, url))) {
        json(res, 401, { ok: false, error: 'unauthorized: send Authorization: Bearer <token> or ?token=' });
        return;
      }

      if (req.method === 'GET' && path === '/') {
        json(res, 200, {
          service: 'discord-archivist',
          version: cfg.version,
          on_demand: cfg.onDemand,
          endpoints: {
            search: '/messages?q=<text>&limit=20',
            list: '/messages?channel_id=<id>&limit=50',
            message: '/messages/<id>',
            channels: '/channels',
            stats: '/stats',
            attachments: '/attachments?q=<filename>',
            resolve: '/attachments/resolve?chat=<chat>&file=<filename>',
            file: '/attachments/<id>/content',
            file_by_sha: '/files/<sha256>',
            export: '/export?channel_id=<id>&format=jsonl',
            sync: 'POST /sync',
            send: 'POST /send {channel_id, content, reply_to?, confirm:true}',
          },
          ssh: {
            enabled: cfg.sshEnabled,
            port: cfg.sshPort,
            example: `ssh -p ${cfg.sshPort} archivist@<host> pull "<chat>" "<file>" > <file>`,
          },
        });
        return;
      }

      if (req.method === 'GET' && path === '/openapi.json') {
        json(res, 200, openApi(cfg));
        return;
      }

      if (req.method === 'POST' && path === '/send') {
        if (!cfg.allowSend) {
          json(res, 403, {
            ok: false,
            error: 'send disabled: set ALLOW_SEND=1 and restart',
          });
          return;
        }
        const raw = await readBody(req);
        let parsed: unknown;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          json(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const body = readSendBody(parsed);
        if (!body) {
          json(res, 400, { ok: false, error: 'channel_id and content are required' });
          return;
        }
        if (!body.confirm) {
          json(res, 400, {
            ok: false,
            error: 'explicit confirmation required: pass "confirm": true',
          });
          return;
        }
        try {
          const sent = await sendGate.send(
            body.channel_id,
            body.content,
            body.reply_to,
            body.file_path,
          );
          json(res, 200, { ok: true, sent });
        } catch (err) {
          if (err instanceof SendError) {
            json(res, err.status, { ok: false, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (req.method === 'GET' && path === '/admin/status') {
        json(res, 200, {
          ok: true,
          enabled: cfg.allowAdmin,
          guilds: cfg.adminGuilds,
          allow_delete: cfg.adminAllowDelete,
        });
        return;
      }

      if (req.method === 'POST' && path === '/admin/channels') {
        const raw = await readBody(req);
        let body: unknown;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          json(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const parsed = adminCreateChannel.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { ok: false, error: 'invalid body', issues: parsed.error.issues });
          return;
        }
        try {
          const { guild_id, confirm: _confirm, ...create } = parsed.data;
          const channel = await adminGate.createChannel(guild_id, create);
          json(res, 200, { ok: true, channel });
        } catch (err) {
          if (err instanceof AdminError) {
            json(res, err.status, { ok: false, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      const adminChannelMatch = /^\/admin\/channels\/(\d+)$/.exec(path);
      if (adminChannelMatch && req.method === 'PATCH') {
        const channelId = adminChannelMatch[1]!;
        const raw = await readBody(req);
        let body: unknown;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          json(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const parsed = adminEditChannel.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { ok: false, error: 'invalid body', issues: parsed.error.issues });
          return;
        }
        try {
          const { guild_id, confirm: _confirm, ...patch } = parsed.data;
          const channel = await adminGate.editChannel(guild_id, channelId, patch);
          json(res, 200, { ok: true, channel });
        } catch (err) {
          if (err instanceof AdminError) {
            json(res, err.status, { ok: false, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (adminChannelMatch && req.method === 'DELETE') {
        const channelId = adminChannelMatch[1]!;
        const raw = await readBody(req);
        let body: unknown;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          json(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const parsed = adminDeleteChannel.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { ok: false, error: 'invalid body', issues: parsed.error.issues });
          return;
        }
        try {
          await adminGate.deleteChannel(parsed.data.guild_id, channelId);
          json(res, 200, { ok: true, deleted: channelId });
        } catch (err) {
          if (err instanceof AdminError) {
            json(res, err.status, { ok: false, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      const adminPermissionMatch = /^\/admin\/channels\/(\d+)\/permissions\/(\d+)$/.exec(path);
      if (adminPermissionMatch && req.method === 'PUT') {
        const channelId = adminPermissionMatch[1]!;
        const overwriteId = adminPermissionMatch[2]!;
        const raw = await readBody(req);
        let body: unknown;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          json(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const parsed = adminPermission.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { ok: false, error: 'invalid body', issues: parsed.error.issues });
          return;
        }
        try {
          const { guild_id, confirm: _confirm, ...patch } = parsed.data;
          await adminGate.setPermission(guild_id, channelId, overwriteId, patch);
          json(res, 200, { ok: true, channel_id: channelId, overwrite_id: overwriteId });
        } catch (err) {
          if (err instanceof AdminError) {
            json(res, err.status, { ok: false, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (adminPermissionMatch && req.method === 'DELETE') {
        const channelId = adminPermissionMatch[1]!;
        const overwriteId = adminPermissionMatch[2]!;
        const raw = await readBody(req);
        let body: unknown;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch {
          json(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const parsed = adminDeletePermission.safeParse(body);
        if (!parsed.success) {
          json(res, 400, { ok: false, error: 'invalid body', issues: parsed.error.issues });
          return;
        }
        try {
          await adminGate.deletePermission(parsed.data.guild_id, channelId, overwriteId);
          json(res, 200, { ok: true, channel_id: channelId, overwrite_id: overwriteId });
        } catch (err) {
          if (err instanceof AdminError) {
            json(res, err.status, { ok: false, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (req.method === 'GET' && path === '/stats') {
        json(res, 200, {
          ok: true,
          mode: api.mode,
          send_enabled: cfg.allowSend,
          on_demand: cfg.onDemand,
          ...service.stats(),
          sync: syncer.getStatus(),
        });
        return;
      }

      if (req.method === 'GET' && path === '/sync/status') {
        json(res, 200, { ok: true, ...syncer.getStatus() });
        return;
      }

      if (req.method === 'POST' && path === '/sync') {
        if (cfg.onDemand) {
          json(res, 409, {
            ok: false,
            error: 'on-demand mode: backfill and polling are disabled; use /messages to query Discord',
          });
          return;
        }
        let body: { channel_id?: string } = {};
        const raw = await readBody(req).catch(() => '');
        if (raw) {
          try {
            body = JSON.parse(raw) as { channel_id?: string };
          } catch {
            json(res, 400, { ok: false, error: 'invalid JSON body' });
            return;
          }
        }
        const channelId = body.channel_id;
        void (channelId ? syncer.syncChannel(channelId) : syncer.runPass(true))
          .then(() => console.log(`[sync] manual ${channelId ?? 'pass'} finished`))
          .catch((err: unknown) => console.error(`[sync] manual failed: ${String(err)}`));
        json(res, 202, { ok: true, started: true, channel_id: channelId ?? null });
        return;
      }

      if (req.method === 'GET' && path === '/guilds') {
        const guilds = cfg.onDemand ? await service.listGuildsLive() : service.listGuilds();
        json(res, 200, { ok: true, guilds });
        return;
      }

      if (req.method === 'GET' && path === '/channels') {
        const guildId = url.searchParams.get('guild_id') ?? undefined;
        const force = url.searchParams.get('refresh') === '1';
        const channels = cfg.onDemand
          ? await service.listChannelsLive(guildId, force)
          : service.listChannels(guildId);
        json(res, 200, { ok: true, channels });
        return;
      }

      if (req.method === 'GET' && path === '/messages') {
        const q = url.searchParams.get('q');
        const limit = Math.min(Math.max(numberParam(url, 'limit', 50), 1), 500);
        const offset = Math.max(numberParam(url, 'offset', 0), 0);
        const channelId = url.searchParams.get('channel_id') ?? undefined;
        const useLive = cfg.onDemand && (Boolean(q) || Boolean(channelId));
        const result = useLive
          ? q
            ? await service.searchLive({
                query: q,
                channelId,
                guildId: url.searchParams.get('guild_id') ?? undefined,
                authorId: url.searchParams.get('author_id') ?? undefined,
                after: url.searchParams.get('after') ?? undefined,
                before: url.searchParams.get('before') ?? undefined,
                limit,
                offset,
              })
            : await service.listLive(channelId!, {
                limit,
                before: url.searchParams.get('before') ?? undefined,
                after: url.searchParams.get('after') ?? undefined,
                around: url.searchParams.get('around') ?? undefined,
              })
          : q
            ? service.search({
                query: q,
                channelId,
                guildId: url.searchParams.get('guild_id') ?? undefined,
                authorId: url.searchParams.get('author_id') ?? undefined,
                after: url.searchParams.get('after') ?? undefined,
                before: url.searchParams.get('before') ?? undefined,
                limit,
                offset,
              })
            : service.list({
                channelId,
                guildId: url.searchParams.get('guild_id') ?? undefined,
                authorId: url.searchParams.get('author_id') ?? undefined,
                after: url.searchParams.get('after') ?? undefined,
                before: url.searchParams.get('before') ?? undefined,
                order: url.searchParams.get('order') === 'asc' ? 'asc' : 'desc',
                limit,
                offset,
              });

        const format = url.searchParams.get('format');
        if (format === 'md') {
          const text = markdown(result.messages as unknown as Array<Record<string, unknown>>);
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'access-control-allow-origin': '*' });
          res.end(text);
          return;
        }
        if (format === 'jsonl') {
          res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'access-control-allow-origin': '*' });
          for (const m of result.messages) res.write(`${JSON.stringify(m)}\n`);
          res.end();
          return;
        }
        json(res, 200, { ok: true, total: result.total, count: result.messages.length, messages: result.messages });
        return;
      }

      const messageMatch = /^\/messages\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && messageMatch) {
        const message = service.getMessage(decodeURIComponent(messageMatch[1]!));
        if (!message) {
          json(res, 404, { ok: false, error: 'message not found' });
          return;
        }
        json(res, 200, { ok: true, message });
        return;
      }

      if (req.method === 'GET' && path === '/attachments') {
        const result = service.listAttachments({
          query: url.searchParams.get('q') ?? undefined,
          channelId: url.searchParams.get('channel_id') ?? undefined,
          messageId: url.searchParams.get('message_id') ?? undefined,
          limit: numberParam(url, 'limit', 50),
          offset: numberParam(url, 'offset', 0),
        });
        json(res, 200, { ok: true, total: result.total, attachments: result.attachments });
        return;
      }

      if (req.method === 'GET' && path === '/attachments/resolve') {
        const file = url.searchParams.get('file');
        if (!file) {
          json(res, 400, { ok: false, error: 'file= is required' });
          return;
        }
        const chat = url.searchParams.get('chat') ?? undefined;
        const matches = cfg.onDemand
          ? await service.resolveFilesLive(chat, file, numberParam(url, 'limit', 25))
          : service.resolveFiles(chat, file, numberParam(url, 'limit', 25));
        json(res, 200, {
          ok: true,
          count: matches.length,
          matches,
          note:
            matches.length === 1
              ? 'single match'
              : matches.length === 0
                ? 'no attachment matched; the bot only sees channels it is invited to'
                : 'multiple matches; narrow with chat or use an attachment_id',
        });
        return;
      }

      const attContentMatch = /^\/attachments\/([^/]+)\/content$/.exec(path);
      if (req.method === 'GET' && attContentMatch) {
        const id = decodeURIComponent(attContentMatch[1]!);
        if (cfg.onDemand) {
          try {
            await service.ensureAttachment(id);
          } catch (err) {
            json(res, 410, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              attachment_id: id,
              detail: 'on-demand download failed; the Discord URL may have expired',
            });
            return;
          }
        }
        const row = service.db.getAttachment(id);
        if (!row) {
          json(res, 404, { ok: false, error: 'attachment not found' });
          return;
        }
        if (!row.path || !existsSync(row.path)) {
          json(res, 410, {
            ok: false,
            error: 'file not cached locally',
            detail: row.error ?? 'attachment download failed or exceeded MAX_ATTACH_MB',
            source_url: row.url,
            filename: row.filename,
          });
          return;
        }
        streamFile(res, row.path, row.filename, row.content_type, row.size);
        return;
      }

      const attMatch = /^\/attachments\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && attMatch) {
        const id = decodeURIComponent(attMatch[1]!);
        const row = service.db.getAttachment(id);
        if (!row) {
          json(res, 404, { ok: false, error: 'attachment not found' });
          return;
        }
        json(res, 200, {
          ok: true,
          attachment: {
            ...row,
            downloaded: Boolean(row.path && existsSync(row.path)),
            download_url: `/attachments/${row.id}/content`,
          },
        });
        return;
      }

      const fileMatch = /^\/files\/([a-f0-9]{64})$/.exec(path);
      if (req.method === 'GET' && fileMatch) {
        const row = service.db.getAttachmentBySha(fileMatch[1]!);
        if (!row?.path || !existsSync(row.path)) {
          json(res, 404, { ok: false, error: 'file not found by sha256' });
          return;
        }
        streamFile(res, row.path, row.filename, row.content_type, row.size);
        return;
      }

      if (req.method === 'GET' && path === '/export') {
        const channelId = url.searchParams.get('channel_id');
        if (!channelId) {
          json(res, 400, { ok: false, error: 'channel_id= is required' });
          return;
        }
        const rows = service.db.exportChannel(channelId);
        const attachments = service.db.getAttachmentsForMessages(rows.map((m) => m.id));
        const byMessage = new Map<string, typeof attachments>();
        for (const a of attachments) {
          const list = byMessage.get(a.message_id) ?? [];
          list.push(a);
          byMessage.set(a.message_id, list);
        }
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'access-control-allow-origin': '*',
          'content-disposition': `attachment; filename="discord-${channelId}.jsonl"`,
        });
        for (const m of rows) {
          res.write(`${JSON.stringify({ ...m, attachments: byMessage.get(m.id) ?? [] })}\n`);
        }
        res.end();
        return;
      }

      json(res, 404, { ok: false, error: 'not found', path });
    } catch (err) {
      console.error(`[api] ${req.method} ${path}: ${err instanceof Error ? err.stack : String(err)}`);
      if (!res.headersSent) json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      else res.end();
    }
  });

  return {
    server,
    listen(port = cfg.port, host = cfg.host): Promise<number> {
      const { promise, resolve, reject } = Promise.withResolvers<number>();
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : port);
      });
      return promise;
    },
    close(): Promise<void> {
      const { promise, resolve } = Promise.withResolvers<void>();
      server.close(() => resolve());
      return promise;
    },
  };
}

function streamFile(
  res: ServerResponse,
  path: string,
  filename: string,
  contentType: string | null,
  size: number | null,
): void {
  const length = size ?? statSync(path).size;
  const encoded = encodeURIComponent(filename).replace(/'/g, '%27');
  res.writeHead(200, {
    'content-type': contentType || 'application/octet-stream',
    'content-length': length,
    'content-disposition': `inline; filename*=UTF-8''${encoded}`,
    'cache-control': 'private, max-age=300',
    'access-control-allow-origin': '*',
  });
  createReadStream(path).pipe(res);
}

function openApi(cfg: Config): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: { title: 'discord-archivist', version: cfg.version },
    servers: [{ url: `http://localhost:${cfg.port}` }],
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer' },
      },
    },
    security: cfg.apiToken ? [{ bearer: [] }] : [],
    paths: {
      '/messages': {
        get: {
          summary: 'Search (q) or list messages. format=md|jsonl is supported.',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' } },
            { name: 'channel_id', in: 'query', schema: { type: 'string' } },
            { name: 'author_id', in: 'query', schema: { type: 'string' } },
            { name: 'after', in: 'query', schema: { type: 'string' } },
            { name: 'before', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 200 } },
            { name: 'offset', in: 'query', schema: { type: 'integer' } },
          ],
        },
      },
      '/messages/{id}': { get: { summary: 'One message with attachments' } },
      '/channels': { get: { summary: 'Channels/threads the bot can see' } },
      '/stats': { get: { summary: 'Archive counters and sync status' } },
      '/attachments': { get: { summary: 'List attachments by filename/channel/message' } },
      '/attachments/resolve': {
        get: { summary: 'Resolve chat + filename to attachment candidates' },
      },
      '/attachments/{id}/content': { get: { summary: 'Raw attachment bytes' } },
      '/files/{sha256}': { get: { summary: 'Raw bytes by content hash' } },
      '/export': { get: { summary: 'NDJSON export of one channel' } },
      '/sync': { post: { summary: 'Trigger a sync pass (optionally one channel)' } },
      '/send': {
        post: {
          summary:
            'Send one message as the authenticated account; requires ALLOW_SEND=1 and confirm:true',
        },
      },
    },
  };
}
