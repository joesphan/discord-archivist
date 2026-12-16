import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { statSync } from 'node:fs';
import type { Config } from './env.js';
import type { ApiChannel, AuthMode, DiscordApi } from './discord.js';

const PLAIN_MENTION = /(^|[\s(])@([A-Za-z0-9_.-]{2,32})(?![\w.-])/g;
const EXPLICIT_MENTION = /<@(\d+)>/g;

export class SendError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SendError';
  }
}

/**
 * The only path to an outbound Discord message. Every surface (HTTP, SSH)
 * goes through here so allowlist, rate limit and the audit log cannot drift.
 * Confirmation is enforced by each caller before it reaches this point.
 */
export class SendGate {
  private readonly sentAt: number[] = [];

  constructor(
    private readonly cfg: Config,
    private readonly api: DiscordApi,
  ) {}

  get mode(): AuthMode {
    return this.api.mode;
  }

  get enabled(): boolean {
    return this.cfg.allowSend;
  }

  async send(
    channelId: string,
    content: string,
    replyTo?: string,
    filePath?: string,
  ): Promise<{ id: string; channel_id: string }> {
    if (!this.cfg.allowSend) {
      throw new SendError(403, 'send disabled: set ALLOW_SEND=1 and restart');
    }
    if (content.length > 2000) {
      throw new SendError(400, 'content must be <=2000 characters');
    }
    if (!content && !filePath) throw new SendError(400, 'content or file_path is required');
    if (this.cfg.sendAllowlist.length > 0 && !this.cfg.sendAllowlist.includes(channelId)) {
      throw new SendError(403, 'channel not in SEND_ALLOWLIST');
    }

    let resolvedFile: string | undefined;
    if (filePath) {
      resolvedFile = resolve(filePath);
      const root = this.cfg.sendFileRoots.find((r) =>
        resolvedFile!.toLowerCase().startsWith(r.toLowerCase()),
      );
      if (!root) throw new SendError(403, 'file_path is outside SEND_FILE_ROOTS');
      try {
        if (!statSync(resolvedFile).isFile()) throw new Error('not a file');
      } catch {
        throw new SendError(400, 'file_path does not exist or is not a file');
      }
    }

    const now = Date.now();
    while (this.sentAt.length > 0 && now - this.sentAt[0]! > 60_000) this.sentAt.shift();
    if (this.sentAt.length >= this.cfg.sendRatePerMin) {
      throw new SendError(429, `send rate limit: ${this.cfg.sendRatePerMin}/min`);
    }

    const prepared = await this.prepareMentions(channelId, content);
    const sent = await this.api.sendMessage(channelId, {
      content: prepared.content,
      replyTo,
      filePath: resolvedFile,
      allowedMentions: prepared.allowedMentions,
    });
    this.sentAt.push(now);
    appendFileSync(
      this.cfg.sendAuditFile,
      `${JSON.stringify({
        ts: new Date(now).toISOString(),
        mode: this.api.mode,
        channel_id: channelId,
        message_id: sent.id,
        reply_to: replyTo ?? null,
        chars: prepared.content.length,
        sha256: createHash('sha256').update(prepared.content).digest('hex'),
        file: resolvedFile ? basename(resolvedFile) : null,
      })}\n`,
    );
    return sent;
  }

  /**
   * Discord only renders a user tag from `<@id>`, never from `@name`. Agents
   * routinely write the latter. Resolve plain handles against channel
   * recipients or guild members, normalize `<@!id>` to `<@id>`, and explicitly
   * allow only the user ids that ended up in the final content.
   */
  private async prepareMentions(
    channelId: string,
    content: string,
  ): Promise<{ content: string; allowedMentions: Record<string, unknown> }> {
    let text = content.replace(/<@!(\d+)>/g, '<@$1>');

    const handles = new Set<string>();
    for (const match of text.matchAll(PLAIN_MENTION)) {
      const handle = match[2]!;
      const lower = handle.toLowerCase();
      if (lower === 'everyone' || lower === 'here') continue;
      handles.add(handle);
    }

    if (handles.size > 0) {
      let channel: ApiChannel | undefined;
      try {
        channel = await this.api.channel(channelId);
      } catch {
        // Best effort: a failed lookup must not block the send.
      }

      if (channel) {
        const resolved = new Map<string, string>();
        for (const handle of handles) {
          const id = await this.resolveHandle(channel, handle);
          if (id) resolved.set(handle.toLowerCase(), id);
        }

        if (resolved.size > 0) {
          text = text.replace(PLAIN_MENTION, (full, prefix: string, handle: string) => {
            const id = resolved.get(handle.toLowerCase());
            return id ? `${prefix}<@${id}>` : full;
          });
        }
      }
    }

    const users = new Set<string>();
    for (const match of text.matchAll(EXPLICIT_MENTION)) users.add(match[1]!);
    const allowedMentions =
      users.size > 0
        ? { parse: [], users: [...users], replied_user: false }
        : { parse: [] };
    return { content: text, allowedMentions };
  }

  private async resolveHandle(channel: ApiChannel, handle: string): Promise<string | null> {
    const lower = handle.toLowerCase();

    const pick = (
      users: Array<{
        id: string;
        username?: string | null;
        global_name?: string | null;
        nick?: string | null;
      }>,
    ): string | null => {
      const byUsername = users.filter((u) => (u.username ?? '').toLowerCase() === lower);
      if (byUsername.length === 1) return byUsername[0]!.id;
      const byName = users.filter(
        (u) =>
          (u.global_name ?? '').toLowerCase() === lower ||
          (u.nick ?? '').toLowerCase() === lower,
      );
      return byName.length === 1 ? byName[0]!.id : null;
    };

    if (channel.recipients?.length) {
      const found = pick(
        channel.recipients.map((r) => ({
          id: r.id,
          username: r.username,
          global_name: r.global_name,
          nick: null,
        })),
      );
      if (found) return found;
    }

    if (channel.guild_id) {
      try {
        const members = await this.api.searchGuildMembers(channel.guild_id, handle, 10);
        return pick(
          members.map((m) => ({
            id: m.user.id,
            username: m.user.username,
            global_name: m.user.global_name,
            nick: m.nick,
          })),
        );
      } catch {
        return null;
      }
    }

    return null;
  }
}
