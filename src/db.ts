import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { maxId } from './snowflake.js';

export interface DiscordAttachment {
  id: string;
  filename: string;
  description?: string | null;
  content_type?: string | null;
  size?: number;
  url: string;
  proxy_url?: string;
  height?: number | null;
  width?: number | null;
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string | null;
  author: {
    id: string;
    username: string;
    global_name?: string | null;
    discriminator?: string;
    bot?: boolean;
    avatar?: string | null;
  };
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  type?: number;
  pinned?: boolean;
  mentions?: Array<{ id: string }>;
  attachments?: DiscordAttachment[];
  referenced_message?: { id: string } | null;
  thread?: {
    id: string;
    type?: number;
    name?: string | null;
    parent_id?: string | null;
    thread_metadata?: { archived?: boolean };
  } | null;
  message_reference?: { message_id?: string; channel_id?: string; guild_id?: string } | null;
}

export interface ChannelRow {
  id: string;
  guild_id: string | null;
  parent_id: string | null;
  type: number;
  name: string | null;
  topic: string | null;
  archived: number;
  accessible: number;
  last_message_id: string | null;
  updated_at: string | null;
}

export interface MessageRow {
  rowid: number;
  id: string;
  channel_id: string;
  guild_id: string | null;
  author_id: string | null;
  author_name: string | null;
  author_bot: number;
  content: string;
  created_at: string;
  edited_at: string | null;
  reply_to_id: string | null;
  thread_id: string | null;
  pinned: number;
  attachment_count: number;
  mentions: string | null;
  raw: string | null;
  deleted_at: string | null;
}

export interface AttachmentRow {
  id: string;
  message_id: string;
  channel_id: string;
  filename: string;
  content_type: string | null;
  size: number | null;
  url: string;
  proxy_url: string | null;
  width: number | null;
  height: number | null;
  sha256: string | null;
  path: string | null;
  downloaded_at: string | null;
  error: string | null;
}

export interface FileMatchRow extends AttachmentRow {
  channel_name: string | null;
  channel_guild_id: string | null;
  guild_name: string | null;
}

export interface SearchOptions {
  query: string;
  channelId?: string;
  guildId?: string;
  authorId?: string;
  after?: string;
  before?: string;
  limit?: number;
  offset?: number;
}

export interface ListOptions {
  channelId?: string;
  guildId?: string;
  authorId?: string;
  after?: string;
  before?: string;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface AttachmentQuery {
  query?: string;
  channelId?: string;
  messageId?: string;
  limit?: number;
  offset?: number;
}

/**
 * Escape free text into a safe FTS5 MATCH expression.
 * Plain whitespace-separated terms are quoted and AND-ed; `"a phrase"` stays a
 * phrase; a trailing `*` becomes a prefix term.
 */
export function toFtsQuery(input: string): string {
  const parts = input.match(/"[^"]*"|\S+/g) ?? [];
  const out: string[] = [];
  for (const part of parts) {
    if (part.startsWith('"')) {
      if (part.length > 2) out.push(part);
      continue;
    }
    const prefix = part.endsWith('*') && part.length > 1;
    const term = prefix ? part.slice(0, -1) : part;
    if (!term) continue;
    out.push(`"${term.replace(/"/g, '""')}"${prefix ? '*' : ''}`);
  }
  return out.join(' AND ');
}

export class ArchiveDb {
  readonly db: DatabaseSync;
  private stmts = new Map<string, StatementSync>();

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = OFF;

      CREATE TABLE IF NOT EXISTS guilds (
        id TEXT PRIMARY KEY,
        name TEXT,
        icon TEXT
      );

      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        guild_id TEXT,
        parent_id TEXT,
        type INTEGER NOT NULL,
        name TEXT,
        topic TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        accessible INTEGER NOT NULL DEFAULT 1,
        last_message_id TEXT,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS channels_guild ON channels(guild_id);

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT,
        global_name TEXT,
        bot INTEGER NOT NULL DEFAULT 0,
        avatar TEXT
      );

      CREATE TABLE IF NOT EXISTS messages (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        guild_id TEXT,
        author_id TEXT,
        author_name TEXT,
        author_bot INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        edited_at TEXT,
        reply_to_id TEXT,
        thread_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        attachment_count INTEGER NOT NULL DEFAULT 0,
        mentions TEXT,
        raw TEXT,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel_id, id);
      CREATE INDEX IF NOT EXISTS messages_created ON messages(created_at);
      CREATE INDEX IF NOT EXISTS messages_author ON messages(author_id);

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT,
        size INTEGER,
        url TEXT NOT NULL,
        proxy_url TEXT,
        width INTEGER,
        height INTEGER,
        sha256 TEXT,
        path TEXT,
        downloaded_at TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);
      CREATE INDEX IF NOT EXISTS attachments_channel ON attachments(channel_id);
      CREATE INDEX IF NOT EXISTS attachments_sha ON attachments(sha256);

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        author_name,
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `);
    this.setMeta('schema_version', '1');
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  // node:sqlite returns `unknown` rows. The SQL itself is the schema contract;
  // callers name the shape. Keep the assertion at this single boundary.
  private one<T>(sql: string, params: Array<string | number | null> = []): T | undefined {
    const row = this.stmt(sql).get(...params);
    return row as T | undefined;
  }

  private all<T>(sql: string, params: Array<string | number | null> = []): T[] {
    return this.stmt(sql).all(...params) as T[];
  }

  private oneSql<T>(sql: string, params: Array<string | number>): T | undefined {
    const row = this.db.prepare(sql).get(...params);
    return row as T | undefined;
  }

  private allSql<T>(sql: string, params: Array<string | number>): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw err;
    }
  }

  getMeta(key: string): string | null {
    const row = this.one<{ value: string }>('SELECT value FROM meta WHERE key = ?', [key]);
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.stmt(
      'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }

  getCursor(channelId: string): string | null {
    return this.getMeta(`cursor:${channelId}`);
  }

  setCursor(channelId: string, messageId: string): void {
    const current = this.getCursor(channelId);
    const next = maxId(current, messageId);
    if (next && next !== current) this.setMeta(`cursor:${channelId}`, next);
  }

  upsertGuild(g: { id: string; name?: string | null; icon?: string | null }): void {
    this.stmt(
      `INSERT INTO guilds(id, name, icon) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, icon = excluded.icon`,
    ).run(g.id, g.name ?? null, g.icon ?? null);
  }

  upsertChannel(c: {
    id: string;
    guild_id?: string | null;
    parent_id?: string | null;
    type: number;
    name?: string | null;
    topic?: string | null;
    archived?: boolean;
    last_message_id?: string | null;
  }): void {
    this.stmt(
      `INSERT INTO channels(id, guild_id, parent_id, type, name, topic, archived, last_message_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         guild_id = excluded.guild_id,
         parent_id = excluded.parent_id,
         type = excluded.type,
         name = excluded.name,
         topic = excluded.topic,
         archived = excluded.archived,
         last_message_id = COALESCE(excluded.last_message_id, channels.last_message_id),
         updated_at = excluded.updated_at`,
    ).run(
      c.id,
      c.guild_id ?? null,
      c.parent_id ?? null,
      c.type,
      c.name ?? null,
      c.topic ?? null,
      c.archived ? 1 : 0,
      c.last_message_id ?? null,
    );
  }

  setChannelAccessible(channelId: string, accessible: boolean): void {
    this.stmt('UPDATE channels SET accessible = ?, updated_at = datetime(\'now\') WHERE id = ?').run(
      accessible ? 1 : 0,
      channelId,
    );
  }

  upsertUser(u: {
    id: string;
    username?: string | null;
    global_name?: string | null;
    bot?: boolean;
    avatar?: string | null;
  }): void {
    this.stmt(
      `INSERT INTO users(id, username, global_name, bot, avatar) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         username = excluded.username,
         global_name = excluded.global_name,
         bot = excluded.bot,
         avatar = excluded.avatar`,
    ).run(u.id, u.username ?? null, u.global_name ?? null, u.bot ? 1 : 0, u.avatar ?? null);
  }

  insertMessage(m: DiscordMessage): { inserted: boolean; rowid: number } {
    this.upsertUser(m.author);
    const authorName = m.author.global_name || m.author.username || m.author.id;
    const replyTo =
      m.referenced_message?.id ?? m.message_reference?.message_id ?? null;
    const attachments = m.attachments ?? [];
    const mentions = m.mentions?.map((u) => u.id) ?? [];

    const existing = this.one<{ rowid: number }>('SELECT rowid FROM messages WHERE id = ?', [m.id]);

    if (existing) {
      this.stmt(
        `UPDATE messages SET
           content = ?, edited_at = ?, pinned = ?, attachment_count = ?,
           mentions = ?, raw = ?, deleted_at = NULL
         WHERE rowid = ?`,
      ).run(
        m.content ?? '',
        m.edited_timestamp ?? null,
        m.pinned ? 1 : 0,
        attachments.length,
        JSON.stringify(mentions),
        JSON.stringify(m),
        existing.rowid,
      );
      this.reindexFts(existing.rowid, m.content ?? '', authorName);
      return { inserted: false, rowid: Number(existing.rowid) };
    }

    const result = this.stmt(
      `INSERT INTO messages(
         id, channel_id, guild_id, author_id, author_name, author_bot, content,
         created_at, edited_at, reply_to_id, thread_id, pinned, attachment_count, mentions, raw
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      m.id,
      m.channel_id,
      m.guild_id ?? null,
      m.author.id,
      authorName,
      m.author.bot ? 1 : 0,
      m.content ?? '',
      m.timestamp,
      m.edited_timestamp ?? null,
      replyTo,
      m.thread?.id ?? null,
      m.pinned ? 1 : 0,
      attachments.length,
      JSON.stringify(mentions),
      JSON.stringify(m),
    );
    const rowid = Number(result.lastInsertRowid);
    this.reindexFts(rowid, m.content ?? '', authorName);
    return { inserted: true, rowid };
  }

  private reindexFts(rowid: number, content: string, authorName: string): void {
    this.stmt('DELETE FROM messages_fts WHERE rowid = ?').run(rowid);
    this.stmt('INSERT INTO messages_fts(rowid, content, author_name) VALUES (?, ?, ?)').run(
      rowid,
      content,
      authorName,
    );
  }

  markDeleted(messageId: string): boolean {
    const result = this.stmt(
      "UPDATE messages SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL",
    ).run(messageId);
    return Number(result.changes) > 0;
  }

  insertAttachment(a: DiscordAttachment, messageId: string, channelId: string): void {
    this.stmt(
      `INSERT INTO attachments(id, message_id, channel_id, filename, content_type, size, url, proxy_url, width, height)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         filename = excluded.filename,
         content_type = excluded.content_type,
         size = excluded.size,
         url = excluded.url,
         proxy_url = excluded.proxy_url,
         width = excluded.width,
         height = excluded.height`,
    ).run(
      a.id,
      messageId,
      channelId,
      a.filename,
      a.content_type ?? null,
      a.size ?? null,
      a.url,
      a.proxy_url ?? null,
      a.width ?? null,
      a.height ?? null,
    );
  }

  completeAttachment(
    id: string,
    data: { sha256?: string; path?: string; error?: string | null },
  ): void {
    this.stmt(
      `UPDATE attachments SET sha256 = ?, path = ?, error = ?, downloaded_at = datetime('now')
       WHERE id = ?`,
    ).run(data.sha256 ?? null, data.path ?? null, data.error ?? null, id);
  }

  listGuilds(): unknown[] {
    return this.stmt('SELECT * FROM guilds ORDER BY name').all();
  }

  listChannels(guildId?: string): unknown[] {
    if (guildId) {
      return this.stmt('SELECT * FROM channels WHERE guild_id = ? ORDER BY name').all(guildId);
    }
    return this.stmt('SELECT * FROM channels ORDER BY guild_id, name').all();
  }

  listThreadChannels(): ChannelRow[] {
    return this.all<ChannelRow>('SELECT * FROM channels WHERE type IN (10, 11, 12) ORDER BY id');
  }

  findChannelsByName(name: string, limit = 5): ChannelRow[] {
    return this.all<ChannelRow>(
      `SELECT * FROM channels
       WHERE name = ? COLLATE NOCASE OR name LIKE ? COLLATE NOCASE
       ORDER BY (name = ? COLLATE NOCASE) DESC, updated_at DESC
       LIMIT ?`,
      [name, `%${name.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, name, limit],
    );
  }

  /**
   * Remove directory rows that Discord no longer returns. Threads (10/11/12)
   * are preserved because guild channel listing never includes them.
   */
  pruneChannels(guildId: string | null, keepIds: string[]): number {
    const base = guildId
      ? "DELETE FROM channels WHERE guild_id = ? AND type NOT IN (10, 11, 12)"
      : 'DELETE FROM channels WHERE guild_id IS NULL AND type IN (1, 3)';
    const placeholders = keepIds.map(() => '?').join(',');
    const sql = keepIds.length > 0 ? `${base} AND id NOT IN (${placeholders})` : base;
    const params: string[] = guildId ? [guildId, ...keepIds] : [...keepIds];
    const result = this.db.prepare(sql).run(...params);
    return Number(result.changes);
  }

  getChannel(channelId: string): ChannelRow | null {
    return this.one<ChannelRow>('SELECT * FROM channels WHERE id = ?', [channelId]) ?? null;
  }

  search(opts: SearchOptions): {
    messages: Array<MessageRow & Record<string, unknown>>;
    total: number;
  } {
    const fts = toFtsQuery(opts.query);
    if (!fts) return { messages: [], total: 0 };
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);

    const where: string[] = ['messages_fts MATCH ?'];
    const params: Array<string | number> = [fts];
    if (opts.channelId) {
      where.push('m.channel_id = ?');
      params.push(opts.channelId);
    }
    if (opts.guildId) {
      where.push('m.guild_id = ?');
      params.push(opts.guildId);
    }
    if (opts.authorId) {
      where.push('m.author_id = ?');
      params.push(opts.authorId);
    }
    if (opts.after) {
      where.push('CAST(m.id AS INTEGER) > CAST(? AS INTEGER)');
      params.push(opts.after);
    }
    if (opts.before) {
      where.push('CAST(m.id AS INTEGER) < CAST(? AS INTEGER)');
      params.push(opts.before);
    }

    const base = `
      FROM messages_fts
      JOIN messages m ON m.rowid = messages_fts.rowid
      LEFT JOIN channels c ON c.id = m.channel_id
      LEFT JOIN guilds g ON g.id = m.guild_id
      WHERE ${where.join(' AND ')}`;

    const totalRow = this.oneSql<{ n: number }>(`SELECT COUNT(*) AS n ${base}`, params);

    const rows = this.allSql<MessageRow & Record<string, unknown>>(
      `SELECT m.*, c.name AS channel_name, COALESCE(m.guild_id, c.guild_id) AS guild_id_resolved,
              g.name AS guild_name,
              snippet(messages_fts, 0, '[', ']', '…', 24) AS snippet,
              bm25(messages_fts) AS rank
       ${base}
       ORDER BY rank, m.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );

    return { messages: rows, total: Number(totalRow?.n ?? 0) };
  }

  listMessages(opts: ListOptions): { messages: MessageRow[]; total: number } {
    const where: string[] = ['1 = 1'];
    const params: Array<string | number> = [];
    if (opts.channelId) {
      where.push('channel_id = ?');
      params.push(opts.channelId);
    }
    if (opts.guildId) {
      where.push('guild_id = ?');
      params.push(opts.guildId);
    }
    if (opts.authorId) {
      where.push('author_id = ?');
      params.push(opts.authorId);
    }
    if (opts.after) {
      where.push('CAST(id AS INTEGER) > CAST(? AS INTEGER)');
      params.push(opts.after);
    }
    if (opts.before) {
      where.push('CAST(id AS INTEGER) < CAST(? AS INTEGER)');
      params.push(opts.before);
    }
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const offset = Math.max(opts.offset ?? 0, 0);
    const order = opts.order === 'asc' ? 'ASC' : 'DESC';
    const clause = where.join(' AND ');
    const totalRow = this.oneSql<{ n: number }>(
      `SELECT COUNT(*) AS n FROM messages WHERE ${clause}`,
      params,
    );
    const messages = this.allSql<MessageRow>(
      `SELECT * FROM messages WHERE ${clause} ORDER BY id ${order} LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    return { messages, total: Number(totalRow?.n ?? 0) };
  }

  getMessage(messageId: string): MessageRow | null {
    return this.one<MessageRow>('SELECT * FROM messages WHERE id = ?', [messageId]) ?? null;
  }

  listAttachments(q: AttachmentQuery): { attachments: AttachmentRow[]; total: number } {
    const where: string[] = ['1 = 1'];
    const params: Array<string | number> = [];
    if (q.channelId) {
      where.push('channel_id = ?');
      params.push(q.channelId);
    }
    if (q.messageId) {
      where.push('message_id = ?');
      params.push(q.messageId);
    }
    if (q.query) {
      where.push('filename LIKE ?');
      params.push(`%${q.query.replace(/[%_]/g, (c) => `\\${c}`)}%`);
    }
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const offset = Math.max(q.offset ?? 0, 0);
    const clause = where.join(' AND ');
    const totalRow = this.oneSql<{ n: number }>(
      `SELECT COUNT(*) AS n FROM attachments WHERE ${clause}`,
      params,
    );
    const attachments = this.allSql<AttachmentRow>(
      `SELECT * FROM attachments WHERE ${clause} ORDER BY message_id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    return { attachments, total: Number(totalRow?.n ?? 0) };
  }

  getAttachment(id: string): AttachmentRow | null {
    return this.one<AttachmentRow>('SELECT * FROM attachments WHERE id = ?', [id]) ?? null;
  }

  getAttachmentBySha(sha: string): AttachmentRow | null {
    return (
      this.one<AttachmentRow>(
        'SELECT * FROM attachments WHERE sha256 = ? ORDER BY downloaded_at DESC LIMIT 1',
        [sha],
      ) ?? null
    );
  }

  resolveFileMatches(chat: string | undefined, file: string, limit: number): FileMatchRow[] {
    const where: string[] = ["a.filename LIKE ? ESCAPE '\\'"];
    const params: Array<string | number> = [`%${file.replace(/[\\%_]/g, (c) => `\\${c}`)}%`];
    if (chat) {
      where.push("(c.id = ? OR c.name LIKE ? ESCAPE '\\' COLLATE NOCASE)");
      params.push(chat, `%${chat.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    return this.allSql<FileMatchRow>(
      `SELECT a.*, c.name AS channel_name, c.guild_id AS channel_guild_id, g.name AS guild_name
       FROM attachments a
       JOIN channels c ON c.id = a.channel_id
       LEFT JOIN guilds g ON g.id = c.guild_id
       WHERE ${where.join(' AND ')}
       ORDER BY a.message_id DESC
       LIMIT ?`,
      [...params, Math.min(Math.max(limit, 1), 100)],
    );
  }

  getAttachmentsForMessages(messageIds: string[]): AttachmentRow[] {
    if (messageIds.length === 0) return [];
    const placeholders = messageIds.map(() => '?').join(',');
    return this.all<AttachmentRow>(
      `SELECT * FROM attachments WHERE message_id IN (${placeholders})`,
      messageIds,
    );
  }

  stats(): Record<string, unknown> {
    const total = this.one<{ n: number }>('SELECT COUNT(*) AS n FROM messages');
    const range = this.one<{ oldest: string | null; newest: string | null }>(
      'SELECT MIN(created_at) AS oldest, MAX(created_at) AS newest FROM messages',
    );
    const attachments = this.one<{ n: number; downloaded: number | null; bytes: number | null }>(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN path IS NOT NULL THEN 1 ELSE 0 END) AS downloaded,
              SUM(CASE WHEN path IS NOT NULL THEN size ELSE 0 END) AS bytes
       FROM attachments`,
    );
    const channels = this.one<{ n: number; inaccessible: number | null }>(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN accessible = 0 THEN 1 ELSE 0 END) AS inaccessible
       FROM channels`,
    );
    const guilds = this.one<{ n: number }>('SELECT COUNT(*) AS n FROM guilds');
    return {
      messages: Number(total?.n ?? 0),
      oldest: range?.oldest ?? null,
      newest: range?.newest ?? null,
      attachments: Number(attachments?.n ?? 0),
      attachments_downloaded: Number(attachments?.downloaded ?? 0),
      attachment_bytes: Number(attachments?.bytes ?? 0),
      channels: Number(channels?.n ?? 0),
      channels_inaccessible: Number(channels?.inaccessible ?? 0),
      guilds: Number(guilds?.n ?? 0),
      cursor_channels: Number(
        this.one<{ n: number }>("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'cursor:%'")?.n ?? 0,
      ),
      last_pass: this.getMeta('last_pass'),
      last_error: this.getMeta('last_error'),
    };
  }

  exportChannel(channelId: string): MessageRow[] {
    return this.all<MessageRow>(
      'SELECT * FROM messages WHERE channel_id = ? ORDER BY id ASC',
      [channelId],
    );
  }

  recentMessageId(channelId: string): string | null {
    return (
      this.one<{ id: string }>('SELECT id FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1', [
        channelId,
      ])?.id ?? null
    );
  }
}

export function messageLink(m: { id: string; channel_id: string; guild_id?: string | null }): string {
  return m.guild_id
    ? `https://discord.com/channels/${m.guild_id}/${m.channel_id}/${m.id}`
    : `https://discord.com/channels/@me/${m.channel_id}/${m.id}`;
}
