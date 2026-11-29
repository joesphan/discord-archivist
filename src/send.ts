import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
  ): Promise<{ id: string; channel_id: string }> {
    if (!this.cfg.allowSend) {
      throw new SendError(403, 'send disabled: set ALLOW_SEND=1 and restart');
    }
    if (content.length === 0 || content.length > 2000) {
      throw new SendError(400, 'content must be 1..2000 characters');
    }
    if (this.cfg.sendAllowlist.length > 0 && !this.cfg.sendAllowlist.includes(channelId)) {
      throw new SendError(403, 'channel not in SEND_ALLOWLIST');
    }

    const now = Date.now();
    while (this.sentAt.length > 0 && now - this.sentAt[0]! > 60_000) this.sentAt.shift();
    if (this.sentAt.length >= this.cfg.sendRatePerMin) {
      throw new SendError(429, `send rate limit: ${this.cfg.sendRatePerMin}/min`);
    }

    const sent = await this.api.sendMessage(channelId, { content, replyTo });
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
      })}\n`,
    );
    return sent;
  }
}
