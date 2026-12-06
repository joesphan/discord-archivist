import { existsSync } from 'node:fs';
import {
  ArchiveDb,
  messageLink,
  type AttachmentRow,
  type AttachmentQuery,
  type ChannelRow,
  type DiscordMessage,
  type ListOptions,
  type MessageRow,
  type SearchOptions,
} from './db.js';
import type { DiscordApi } from './discord.js';
import { normalizeAttachment, TEXT_CHANNEL_TYPES } from './discord.js';
import type { Config } from './env.js';
import { downloadToStore } from './files.js';

export interface HydratedAttachment {
  id: string;
  message_id: string;
  channel_id: string;
  filename: string;
  content_type: string | null;
  size: number | null;
  sha256: string | null;
  downloaded: boolean;
  local_path: string | null;
  url: string;
}

export interface HydratedMessage {
  id: string;
  channel_id: string;
  channel_name: string | null;
  guild_id: string | null;
  guild_name: string | null;
  author: { id: string | null; name: string | null; bot: boolean };
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  content: string;
  url: string;
  reply_to_id: string | null;
  attachments: HydratedAttachment[];
  snippet?: string;
  rank?: number;
}

export interface FileMatch {
  attachment_id: string;
  message_id: string;
  channel_id: string;
  channel_name: string | null;
  guild_id: string | null;
  filename: string;
  size: number | null;
  sha256: string | null;
  local_path: string | null;
  url: string;
  download_url: string;
}

function hydrateAttachment(a: AttachmentRow): HydratedAttachment {
  const downloaded = Boolean(a.path && existsSync(a.path));
  return {
    id: a.id,
    message_id: a.message_id,
    channel_id: a.channel_id,
    filename: a.filename,
    content_type: a.content_type,
    size: a.size,
    sha256: a.sha256,
    downloaded,
    local_path: downloaded ? a.path : null,
    url: a.url,
  };
}

function hydrateMessage(m: MessageRow, attachments: AttachmentRow[]): HydratedMessage {
  const extras = m as MessageRow & { channel_name?: string | null; guild_name?: string | null; snippet?: string; rank?: number };
  return {
    id: m.id,
    channel_id: m.channel_id,
    channel_name: extras.channel_name ?? null,
    guild_id: m.guild_id,
    guild_name: extras.guild_name ?? null,
    author: { id: m.author_id, name: m.author_name, bot: Boolean(m.author_bot) },
    created_at: m.created_at,
    edited_at: m.edited_at,
    deleted_at: m.deleted_at,
    content: m.content,
    url: messageLink(m),
    reply_to_id: m.reply_to_id,
    attachments: attachments.map(hydrateAttachment),
    ...(extras.snippet !== undefined ? { snippet: extras.snippet } : {}),
    ...(extras.rank !== undefined ? { rank: Number(extras.rank) } : {}),
  };
}

export class ArchiveService {
  constructor(
    readonly db: ArchiveDb,
    private readonly api?: DiscordApi,
    private readonly cfg?: Config,
  ) {}

  search(opts: SearchOptions): { total: number; messages: HydratedMessage[] } {
    const { total, messages } = this.db.search(opts);
    const atts = this.db.getAttachmentsForMessages(messages.map((m) => m.id));
    const byMessage = new Map<string, AttachmentRow[]>();
    for (const a of atts) {
      const list = byMessage.get(a.message_id) ?? [];
      list.push(a);
      byMessage.set(a.message_id, list);
    }
    return {
      total,
      messages: messages.map((m) => hydrateMessage(m, byMessage.get(m.id) ?? [])),
    };
  }

  list(opts: ListOptions): { total: number; messages: HydratedMessage[] } {
    const { total, messages } = this.db.listMessages(opts);
    const atts = this.db.getAttachmentsForMessages(messages.map((m) => m.id));
    const byMessage = new Map<string, AttachmentRow[]>();
    for (const a of atts) {
      const list = byMessage.get(a.message_id) ?? [];
      list.push(a);
      byMessage.set(a.message_id, list);
    }
    return { total, messages: messages.map((m) => hydrateMessage(m, byMessage.get(m.id) ?? [])) };
  }

  getMessage(id: string): HydratedMessage | null {
    const m = this.db.getMessage(id);
    if (!m) return null;
    return hydrateMessage(m, this.db.getAttachmentsForMessages([id]));
  }

  listAttachments(q: AttachmentQuery): { total: number; attachments: FileMatch[] } {
    const { total, attachments } = this.db.listAttachments(q);
    return {
      total,
      attachments: attachments.map((a) => ({
        attachment_id: a.id,
        message_id: a.message_id,
        channel_id: a.channel_id,
        channel_name: (this.db.getChannel(a.channel_id)?.name ?? null),
        guild_id: this.db.getChannel(a.channel_id)?.guild_id ?? null,
        filename: a.filename,
        size: a.size,
        sha256: a.sha256,
        local_path: a.path && existsSync(a.path) ? a.path : null,
        url: a.url,
        download_url: `/attachments/${a.id}/content`,
      })),
    };
  }

  /**
   * Resolve "pull the <file> from the <chat> chat" over the whole archive.
   * Chat matches channel/thread name (or exact channel id); file matches the
   * attachment filename. Returns every candidate so the caller can disambiguate.
   */
  resolveFiles(chat: string | undefined, file: string, limit = 25): FileMatch[] {
    return this.db.resolveFileMatches(chat, file, limit).map((a) => ({
      attachment_id: a.id,
      message_id: a.message_id,
      channel_id: a.channel_id,
      channel_name: a.channel_name,
      guild_id: a.channel_guild_id,
      filename: a.filename,
      size: a.size,
      sha256: a.sha256,
      local_path: a.path && existsSync(a.path) ? a.path : null,
      url: a.url,
      download_url: `/attachments/${a.id}/content`,
    }));
  }

  listChannels(guildId?: string): unknown[] {
    return this.db.listChannels(guildId);
  }

  listGuilds(): unknown[] {
    return this.db.listGuilds();
  }

  private live(): { api: DiscordApi; cfg: Config } {
    if (!this.api || !this.cfg) throw new Error('on-demand search is not configured');
    return { api: this.api, cfg: this.cfg };
  }

  private cacheDiscord(messages: DiscordMessage[], guildId: string | null): void {
    this.db.transaction(() => {
      for (const m of messages) {
        this.db.insertMessage({ ...m, guild_id: m.guild_id ?? guildId });
        for (const a of m.attachments ?? []) {
          this.db.insertAttachment(normalizeAttachment(a), m.id, m.channel_id);
        }
      }
    });
  }

  private hydrateDiscord(
    m: DiscordMessage,
    guildId: string | null,
    channelName: string | null,
  ): HydratedMessage {
    return {
      id: m.id,
      channel_id: m.channel_id,
      channel_name: channelName ?? this.db.getChannel(m.channel_id)?.name ?? null,
      guild_id: m.guild_id ?? guildId,
      guild_name: null,
      author: {
        id: m.author.id,
        name: m.author.global_name || m.author.username || m.author.id,
        bot: Boolean(m.author.bot),
      },
      created_at: m.timestamp,
      edited_at: m.edited_timestamp ?? null,
      deleted_at: null,
      content: m.content ?? '',
      url: messageLink({ id: m.id, channel_id: m.channel_id, guild_id: m.guild_id ?? guildId }),
      reply_to_id: m.referenced_message?.id ?? m.message_reference?.message_id ?? null,
      attachments: (m.attachments ?? []).map((a) => ({
        id: a.id,
        message_id: m.id,
        channel_id: m.channel_id,
        filename: a.filename,
        content_type: a.content_type ?? null,
        size: a.size ?? null,
        sha256: null,
        downloaded: false,
        local_path: null,
        url: a.url,
      })),
      snippet: (m.content ?? '').slice(0, 240),
    };
  }

  private directoryAt = 0;

  /**
   * Fetch guild/channel/DM metadata only. No messages, no attachments.
   * This is what makes name-based search and pull usable when the archive is
   * empty; it is not a backfill. Refreshes at most every five minutes.
   */
  async refreshDirectory(force = false): Promise<void> {
    if (!force && Date.now() - this.directoryAt < 5 * 60_000) return;
    const { api, cfg } = this.live();
    const guilds = (await api.guilds()).filter(
      (g) => cfg.guildAllowlist.length === 0 || cfg.guildAllowlist.includes(g.id),
    );
    for (const guild of guilds) {
      this.db.upsertGuild(guild);
      try {
        const seen = new Set<string>();
        for (const ch of await api.guildChannels(guild.id)) {
          if (!TEXT_CHANNEL_TYPES.has(ch.type)) continue;
          seen.add(ch.id);
          this.db.upsertChannel({
            id: ch.id,
            guild_id: guild.id,
            parent_id: ch.parent_id ?? null,
            type: ch.type,
            name: ch.name ?? null,
            topic: ch.topic ?? null,
            archived: ch.thread_metadata?.archived ?? false,
            last_message_id: ch.last_message_id ?? null,
          });
        }
        this.db.pruneChannels(guild.id, [...seen]);
      } catch {
        /* one guild's channel listing failure must not kill the directory */
      }
    }
    try {
      const seen = new Set<string>();
      for (const dm of await api.dmChannels()) {
        if (dm.type !== 1 && dm.type !== 3) continue;
        seen.add(dm.id);
        const who = dm.recipients?.map((r) => r.global_name || r.username).filter(Boolean).join(', ');
        this.db.upsertChannel({
          id: dm.id,
          guild_id: null,
          parent_id: null,
          type: dm.type,
          name: dm.name ?? (who ? `DM: ${who}` : `DM ${dm.id}`),
          topic: null,
          archived: false,
          last_message_id: dm.last_message_id ?? null,
        });
      }
      this.db.pruneChannels(null, [...seen]);
    } catch {
      /* DMs unavailable; guild directory still useful */
    }
    this.directoryAt = Date.now();
  }

  /** Force the next /channels call to re-read Discord after an admin mutation. */
  invalidateDirectory(): void {
    this.directoryAt = 0;
  }

  async listChannelsLive(guildId?: string, force = false): Promise<unknown[]> {
    await this.refreshDirectory(force);
    return this.db.listChannels(guildId);
  }

  async listGuildsLive(): Promise<unknown[]> {
    await this.refreshDirectory();
    return this.db.listGuilds();
  }

  private async channelBy(idOrName: string): Promise<ChannelRow | null> {
    const direct = this.db.getChannel(idOrName);
    if (direct) return direct;
    const find = (): ChannelRow | null => {
      const named = this.db.findChannelsByName(idOrName);
      return named.find((c) => (c.name ?? '').toLowerCase() === idOrName.toLowerCase()) ?? named[0] ?? null;
    };
    const cached = find();
    if (cached) return cached;
    await this.refreshDirectory().catch(() => undefined);
    const refreshed = find();
    if (refreshed) return refreshed;
    try {
      const { api } = this.live();
      const ch = await api.channel(idOrName);
      this.db.upsertChannel({
        id: ch.id,
        guild_id: ch.guild_id ?? null,
        parent_id: ch.parent_id ?? null,
        type: ch.type,
        name: ch.name ?? null,
        topic: ch.topic ?? null,
        archived: ch.thread_metadata?.archived ?? false,
        last_message_id: ch.last_message_id ?? null,
      });
      return this.db.getChannel(ch.id);
    } catch {
      return null;
    }
  }

  /**
   * Live Discord search. Guild searches are used for guild/thread channels;
   * DM/group-DM search uses the channel endpoint. With no channel/guild, every
   * guild is searched and cached DM hits are merged in.
   */
  async searchLive(opts: SearchOptions): Promise<{
    total: number;
    messages: HydratedMessage[];
    live: true;
  }> {
    const { api, cfg } = this.live();
    const limit = Math.min(Math.max(opts.limit ?? 25, 1), 25);
    const offset = Math.max(opts.offset ?? 0, 0);
    const out = new Map<string, HydratedMessage>();
    let total = 0;

    if (opts.channelId) {
      const channel = await this.channelBy(opts.channelId);
      if (!channel) return { total: 0, messages: [], live: true };
      const query = {
        content: opts.query,
        author_id: opts.authorId,
        after: opts.after,
        before: opts.before,
        limit,
        offset,
      };
      const resp = channel.guild_id
        ? await api.searchGuild(channel.guild_id, { ...query, channel_id: channel.id })
        : await api.searchChannel(channel.id, query);
      const flat = resp.messages.flat().filter(Boolean);
      total = Number(resp.total_results ?? flat.length);
      this.cacheDiscord(flat, channel.guild_id);
      for (const m of flat) out.set(m.id, this.hydrateDiscord(m, channel.guild_id, channel.name));
      return { total, messages: [...out.values()], live: true };
    }

    if (opts.guildId) {
      const resp = await api.searchGuild(opts.guildId, {
        content: opts.query,
        author_id: opts.authorId,
        after: opts.after,
        before: opts.before,
        limit,
        offset,
      });
      const flat = resp.messages.flat().filter(Boolean);
      this.cacheDiscord(flat, opts.guildId);
      for (const m of flat) out.set(m.id, this.hydrateDiscord(m, opts.guildId, null));
      return { total: Number(resp.total_results ?? flat.length), messages: [...out.values()], live: true };
    }

    const guilds = (await api.guilds()).filter(
      (g) => cfg.guildAllowlist.length === 0 || cfg.guildAllowlist.includes(g.id),
    );
    await pool(guilds, 3, async (g) => {
      try {
        const resp = await api.searchGuild(g.id, {
          content: opts.query,
          author_id: opts.authorId,
          after: opts.after,
          before: opts.before,
          limit: 25,
          offset: 0,
        });
        const flat = resp.messages.flat().filter(Boolean);
        total += Number(resp.total_results ?? flat.length);
        this.cacheDiscord(flat, g.id);
        for (const m of flat) out.set(m.id, this.hydrateDiscord(m, g.id, null));
      } catch {
        /* one guild's search failure must not kill the request */
      }
    });

    // Cached DMs are not covered by guild search; merge them from the local FTS.
    const local = this.search({ query: opts.query, limit: 50 });
    for (const m of local.messages) {
      if (m.guild_id === null && !out.has(m.id)) {
        out.set(m.id, m);
        total += 1;
      }
    }

    const messages = [...out.values()]
      .sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1))
      .slice(offset, offset + limit);
    return { total, messages, live: true };
  }

  async listLive(
    channelId: string,
    opts: { limit?: number; before?: string; after?: string; around?: string } = {},
  ): Promise<{ total: number; messages: HydratedMessage[]; live: true }> {
    const { api } = this.live();
    const channel = await this.channelBy(channelId);
    if (!channel) return { total: 0, messages: [], live: true };
    const messages = await api.messages(channel.id, {
      limit: Math.min(Math.max(opts.limit ?? 50, 1), 100),
      before: opts.before,
      after: opts.after,
      around: opts.around,
    });
    this.cacheDiscord(messages, channel.guild_id);
    return {
      total: messages.length,
      messages: messages.map((m) => this.hydrateDiscord(m, channel.guild_id, channel.name)),
      live: true,
    };
  }

  async resolveFilesLive(chat: string | undefined, file: string, limit = 25): Promise<FileMatch[]> {
    const { api, cfg } = this.live();
    const out = new Map<string, FileMatch>();

    const addMessages = (messages: DiscordMessage[], guildId: string | null): void => {
      this.cacheDiscord(messages, guildId);
      for (const m of messages) {
        for (const a of m.attachments ?? []) {
          if (!a.filename.toLowerCase().includes(file.toLowerCase())) continue;
          out.set(a.id, {
            attachment_id: a.id,
            message_id: m.id,
            channel_id: m.channel_id,
            channel_name: this.db.getChannel(m.channel_id)?.name ?? null,
            guild_id: m.guild_id ?? guildId,
            filename: a.filename,
            size: a.size ?? null,
            sha256: null,
            local_path: null,
            url: a.url,
            download_url: `/attachments/${a.id}/content`,
          });
        }
      }
    };

    for (const row of this.db.resolveFileMatches(chat, file, limit)) {
      out.set(row.id, {
        attachment_id: row.id,
        message_id: row.message_id,
        channel_id: row.channel_id,
        channel_name: row.channel_name,
        guild_id: row.channel_guild_id,
        filename: row.filename,
        size: row.size,
        sha256: row.sha256,
        local_path: row.path && existsSync(row.path) ? row.path : null,
        url: row.url,
        download_url: `/attachments/${row.id}/content`,
      });
    }

    if (chat) {
      const channel = await this.channelBy(chat);
      if (channel) {
        const resp = channel.guild_id
          ? await api.searchGuild(channel.guild_id, {
              attachment_filename: file,
              channel_id: channel.id,
              limit: 25,
            })
          : await api.searchChannel(channel.id, { attachment_filename: file, limit: 25 });
        addMessages(resp.messages.flat().filter(Boolean), channel.guild_id);

        if (out.size === 0 && cfg.onDemandScan > 0) {
          let before: string | undefined;
          let scanned = 0;
          while (scanned < cfg.onDemandScan) {
            const batch = await api.messages(channel.id, { limit: 100, before });
            if (batch.length === 0) break;
            addMessages(batch, channel.guild_id);
            scanned += batch.length;
            if (out.size > 0) break;
            before = batch[batch.length - 1]?.id;
            if (!before) break;
          }
        }
      }
    } else {
      const guilds = await api.guilds();
      await pool(guilds, 3, async (g) => {
        try {
          const resp = await api.searchGuild(g.id, { attachment_filename: file, limit: 25 });
          addMessages(resp.messages.flat().filter(Boolean), g.id);
        } catch {
          /* ignore one guild */
        }
      });
    }

    return [...out.values()].slice(0, Math.min(Math.max(limit, 1), 100));
  }

  /** Download an attachment only when a caller actually asks for its bytes. */
  async ensureAttachment(id: string): Promise<string> {
    const { cfg } = this.live();
    const row = this.db.getAttachment(id);
    if (!row) throw new Error('attachment not found');
    if (row.path && existsSync(row.path)) return row.path;

    const download = async (url: string): Promise<string> => {
      const file = await downloadToStore(
        url,
        cfg.filesDir,
        row.filename,
        row.content_type,
        cfg.maxAttachBytes,
      );
      this.db.completeAttachment(id, { sha256: file.sha256, path: file.path });
      return file.path;
    };

    try {
      return await download(row.url);
    } catch (first) {
      const matches = await this.resolveFilesLive(row.channel_id, row.filename, 10);
      const fresh = matches.find((m) => m.attachment_id === id);
      if (fresh) {
        try {
          return await download(fresh.url);
        } catch {
          /* fall through with the original error */
        }
      }
      throw first;
    }
  }

  stats(): Record<string, unknown> {
    return this.db.stats();
  }
}

async function pool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (true) {
      const i = index++;
      if (i >= items.length) return;
      await fn(items[i]!);
    }
  });
  await Promise.all(workers);
}
