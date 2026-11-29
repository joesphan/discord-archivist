import { existsSync } from 'node:fs';
import { DiscordApi, FORUM_CHANNEL_TYPES, TEXT_CHANNEL_TYPES, httpStatus, type ApiChannel } from './discord.js';
import { normalizeAttachment } from './discord.js';
import type { ArchiveDb, DiscordAttachment, DiscordMessage } from './db.js';
import { downloadToStore } from './files.js';
import { idGt } from './snowflake.js';
import type { Config } from './env.js';

interface Target {
  channel: ApiChannel;
  guildId: string | null;
}

export interface SyncStatus {
  running: boolean;
  lastPassAt: string | null;
  lastPassMs: number | null;
  lastError: string | null;
  targets: number;
  channelsSynced: number;
  messagesSeen: number;
  messagesInserted: number;
  attachmentsDownloaded: number;
  attachmentErrors: number;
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

export class Syncer {
  private timer: NodeJS.Timeout | null = null;
  private enumeration: { at: number; targets: Target[] } | null = null;
  private cachedBytes: number;
  private status: SyncStatus = {
    running: false,
    lastPassAt: null,
    lastPassMs: null,
    lastError: null,
    targets: 0,
    channelsSynced: 0,
    messagesSeen: 0,
    messagesInserted: 0,
    attachmentsDownloaded: 0,
    attachmentErrors: 0,
  };

  constructor(
    private readonly cfg: Config,
    private readonly db: ArchiveDb,
    private readonly api: DiscordApi,
  ) {
    this.cachedBytes = Number(db.stats().attachment_bytes ?? 0);
  }

  getStatus(): SyncStatus {
    return { ...this.status };
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runPass().catch((err) => {
        this.status.lastError = errorText(err);
        console.error(`[sync] pass failed: ${this.status.lastError}`);
      });
    }, this.cfg.pollMs);
    await this.runPass().catch((err) => {
      this.status.lastError = errorText(err);
      console.error(`[sync] initial pass failed: ${this.status.lastError}`);
    });
  }

  stop(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  async runPass(force = false): Promise<SyncStatus> {
    if (this.status.running) return this.getStatus();
    this.status.running = true;
    const started = Date.now();
    try {
      const targets = await this.targets(force);
      this.status.targets = targets.length;
      this.status.messagesSeen = 0;
      this.status.messagesInserted = 0;
      this.status.attachmentsDownloaded = 0;
      this.status.attachmentErrors = 0;
      this.status.channelsSynced = 0;

      await pool(targets, 3, async (t) => {
        try {
          await this.syncTarget(t);
          this.status.channelsSynced += 1;
        } catch (err) {
          this.status.lastError = `${t.channel.id} ${t.channel.name ?? ''}: ${errorText(err)}`;
          console.error(`[sync] ${this.status.lastError}`);
        }
      });
      this.db.setMeta('last_pass', new Date().toISOString());
      this.db.setMeta('last_error', this.status.lastError ?? '');
    } catch (err) {
      this.status.lastError = errorText(err);
      this.db.setMeta('last_error', this.status.lastError);
      throw err;
    } finally {
      this.status.running = false;
      this.status.lastPassAt = new Date().toISOString();
      this.status.lastPassMs = Date.now() - started;
    }
    return this.getStatus();
  }

  async syncChannel(channelId: string): Promise<SyncStatus> {
    const channel = await this.api.channel(channelId);
    const target: Target = { channel, guildId: channel.guild_id ?? null };
    if (channel.guild_id) {
      const guilds = await this.api.guilds();
      const g = guilds.find((x) => x.id === channel.guild_id);
      if (g) this.db.upsertGuild(g);
    }
    this.upsertChannels([target]);
    await this.syncTarget(target);
    return this.getStatus();
  }

  private async targets(force: boolean): Promise<Target[]> {
    const ttl = 10 * 60 * 1000;
    if (!force && this.enumeration && Date.now() - this.enumeration.at < ttl) {
      return this.enumeration.targets;
    }
    const out = new Map<string, Target>();
    const add = (channel: ApiChannel, guildId: string | null): void => {
      if (this.cfg.channelDenylist.includes(channel.id)) return;
      if (!out.has(channel.id)) out.set(channel.id, { channel, guildId });
    };

    const guilds = await this.api.guilds();
    for (const guild of guilds) {
      if (this.cfg.guildAllowlist.length > 0 && !this.cfg.guildAllowlist.includes(guild.id)) {
        continue;
      }
      this.db.upsertGuild(guild);
      let channels: ApiChannel[] = [];
      try {
        channels = await this.api.guildChannels(guild.id);
      } catch (err) {
        console.error(`[sync] cannot list channels for ${guild.name}: ${errorText(err)}`);
        continue;
      }
      for (const ch of channels) {
        if (!TEXT_CHANNEL_TYPES.has(ch.type)) continue;
        add(ch, guild.id);
      }
      if (this.api.mode === 'bot') {
        try {
          for (const t of await this.api.activeThreads(guild.id)) add(t, guild.id);
        } catch (err) {
          console.error(`[sync] active threads ${guild.name}: ${errorText(err)}`);
        }
        for (const ch of channels) {
          if (ch.type !== 0 && !FORUM_CHANNEL_TYPES.has(ch.type)) continue;
          try {
            for (const t of await this.api.archivedThreads(ch.id, 'public')) add(t, guild.id);
          } catch (err) {
            const st = httpStatus(err);
            if (st !== 403 && st !== 404) {
              console.error(`[sync] archived threads ${ch.name}: ${errorText(err)}`);
            }
          }
        }
      } else {
        // User tokens get 403 "Only bots can use this endpoint" on the thread
        // listing routes. Keep every thread already discovered (by the bot
        // pass or a message's `thread` field) and sync it by id.
        for (const row of this.db.listThreadChannels()) {
          if (this.cfg.guildAllowlist.length > 0 && (!row.guild_id || !this.cfg.guildAllowlist.includes(row.guild_id))) {
            continue;
          }
          add(
            {
              id: row.id,
              type: row.type,
              guild_id: row.guild_id ?? undefined,
              name: row.name,
              parent_id: row.parent_id,
              thread_metadata: { archived: Boolean(row.archived) },
            },
            row.guild_id,
          );
        }
      }
    }

    try {
      for (const dm of await this.api.dmChannels()) {
        if (dm.type !== 1 && dm.type !== 3) continue;
        add(dm, null);
      }
    } catch (err) {
      console.error(`[sync] dm channels: ${errorText(err)}`);
    }

    this.upsertChannels([...out.values()]);
    this.enumeration = { at: Date.now(), targets: [...out.values()] };
    return this.enumeration.targets;
  }

  private upsertChannels(targets: Target[]): void {
    for (const { channel, guildId } of targets) {
      let name = channel.name ?? null;
      if (!name && (channel.type === 1 || channel.type === 3)) {
        const dm = channel as ApiChannel & { recipients?: Array<{ username?: string; global_name?: string }> };
        const who = dm.recipients?.map((r) => r.global_name || r.username).filter(Boolean).join(', ');
        name = who ? `DM: ${who}` : `DM ${channel.id}`;
      }
      this.db.upsertChannel({
        id: channel.id,
        guild_id: guildId,
        parent_id: channel.parent_id ?? null,
        type: channel.type,
        name,
        topic: channel.topic ?? null,
        archived: channel.thread_metadata?.archived ?? false,
        last_message_id: channel.last_message_id ?? null,
      });
    }
  }

  private async syncTarget({ channel, guildId }: Target): Promise<void> {
    // A forum/media channel is only a container; its messages are threads.
    if (FORUM_CHANNEL_TYPES.has(channel.type)) return;

    const cursor = this.db.getCursor(channel.id);
    const cutoff = this.cfg.backfillDays > 0 ? Date.now() - this.cfg.backfillDays * 86_400_000 : 0;
    let before: string | undefined;
    let fetched = 0;
    let stop = false;

    while (!stop) {
      let batch: DiscordMessage[];
      try {
        batch = await this.api.messages(channel.id, { limit: 100, before });
      } catch (err) {
        const st = httpStatus(err);
        if (st === 403 || st === 404) this.db.setChannelAccessible(channel.id, false);
        throw err;
      }
      if (batch.length === 0) break;
      fetched += batch.length;
      this.status.messagesSeen += batch.length;

      const fresh: DiscordMessage[] = [];
      for (const m of batch) {
        if (cursor && !idGt(m.id, cursor)) {
          stop = true;
          break;
        }
        if (cutoff && Date.parse(m.timestamp) < cutoff) {
          stop = true;
          break;
        }
        fresh.push(m);
      }

      if (fresh.length > 0) {
        this.status.messagesInserted += await this.storeBatch(fresh, guildId);
      }
      const newest = batch[0]?.id;
      if (newest) this.db.setCursor(channel.id, newest);
      if (!stop && batch.length < 100) break;
      if (this.cfg.backfillMaxMessages > 0 && fetched >= this.cfg.backfillMaxMessages) break;
      before = batch[batch.length - 1]?.id;
      if (!before) break;
    }

    this.db.setChannelAccessible(channel.id, true);
  }

  private async storeBatch(messages: DiscordMessage[], guildId: string | null): Promise<number> {
    const pending: Array<{ attachment: DiscordAttachment; messageId: string }> = [];
    let inserted = 0;

    this.db.transaction(() => {
      for (const raw of messages) {
        const m = { ...raw, guild_id: raw.guild_id ?? guildId };
        const result = this.db.insertMessage(m);
        if (result.inserted) inserted += 1;
        if (m.thread?.id) {
          this.db.upsertChannel({
            id: m.thread.id,
            guild_id: m.guild_id ?? guildId,
            parent_id: m.channel_id,
            type: m.thread.type ?? 11,
            name: m.thread.name ?? null,
            archived: m.thread.thread_metadata?.archived ?? false,
          });
        }
        for (const att of m.attachments ?? []) {
          const normalized = normalizeAttachment(att);
          this.db.insertAttachment(normalized, m.id, m.channel_id);
          pending.push({ attachment: normalized, messageId: m.id });
        }
      }
    });

    await pool(pending, 3, async ({ attachment }) => {
      await this.downloadAttachment(attachment);
    });
    return inserted;
  }

  private async downloadAttachment(a: DiscordAttachment): Promise<void> {
    const existing = this.db.getAttachment(a.id);
    if (existing?.path && existsSync(existing.path)) return;
    if (existing?.error?.startsWith('too large') || existing?.error?.startsWith('cache limit')) return;

    const declared = a.size ?? 0;
    if (this.cfg.maxCacheBytes > 0 && this.cachedBytes + declared > this.cfg.maxCacheBytes) {
      this.db.completeAttachment(a.id, { error: 'cache limit reached (MAX_CACHE_GB)' });
      return;
    }

    try {
      const file = await downloadToStore(
        a.url,
        this.cfg.filesDir,
        a.filename,
        a.content_type,
        this.cfg.maxAttachBytes,
      );
      this.db.completeAttachment(a.id, { sha256: file.sha256, path: file.path });
      this.cachedBytes += file.bytes;
      this.status.attachmentsDownloaded += 1;
    } catch (err) {
      const text = errorText(err).slice(0, 300);
      this.db.completeAttachment(a.id, { error: text });
      this.status.attachmentErrors += 1;
      console.error(`[files] ${a.filename} (${a.id}): ${text}`);
    }
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
