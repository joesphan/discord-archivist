import { existsSync } from 'node:fs';
import {
  ArchiveDb,
  messageLink,
  type AttachmentRow,
  type AttachmentQuery,
  type ListOptions,
  type MessageRow,
  type SearchOptions,
} from './db.js';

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

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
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
  constructor(readonly db: ArchiveDb) {}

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

  stats(): Record<string, unknown> {
    return this.db.stats();
  }
}
