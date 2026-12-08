import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { statSync } from 'node:fs';
import type { Config } from './env.js';
import type { AuthMode, DiscordApi } from './discord.js';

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

    const sent = await this.api.sendMessage(channelId, { content, replyTo, filePath: resolvedFile });
    this.sentAt.push(now);
    appendFileSync(
      this.cfg.sendAuditFile,
      `${JSON.stringify({
        ts: new Date(now).toISOString(),
        mode: this.api.mode,
        channel_id: channelId,
        message_id: sent.id,
        reply_to: replyTo ?? null,
        chars: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        file: resolvedFile ? basename(resolvedFile) : null,
      })}\n`,
    );
    return sent;
  }
}
