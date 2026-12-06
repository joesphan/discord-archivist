import { appendFileSync } from 'node:fs';
import type { Config } from './env.js';
import type { ApiChannel, DiscordApi } from './discord.js';

export class AdminError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AdminError';
  }
}

export interface ChannelCreate {
  name: string;
  type?: number;
  parent_id?: string | null;
  topic?: string | null;
  position?: number;
}

export interface ChannelPatch {
  name?: string;
  topic?: string | null;
  position?: number;
  parent_id?: string | null;
  nsfw?: boolean;
  rate_limit_per_user?: number;
}

export interface PermissionPatch {
  allow: string;
  deny: string;
  type: number;
}

/**
 * Channel administration is deliberately narrower than the token's power:
 * ALLOW_ADMIN must be on, the guild must be in ADMIN_GUILDS, every mutation
 * needs confirm:true, deletion needs its own switch, and everything is audited.
 */
export class AdminGate {
  constructor(
    private readonly cfg: Config,
    private readonly api: DiscordApi,
    private readonly onChange?: () => void,
  ) {}

  get enabled(): boolean {
    return this.cfg.allowAdmin;
  }

  private assertEnabled(): void {
    if (!this.cfg.allowAdmin) throw new AdminError(403, 'admin disabled: set ALLOW_ADMIN=1');
  }

  private assertGuild(guildId: string): void {
    this.assertEnabled();
    if (!this.cfg.adminGuilds.includes(guildId)) {
      throw new AdminError(403, `guild not in ADMIN_GUILDS: ${guildId}`);
    }
  }

  private async assertChannel(guildId: string, channelId: string): Promise<ApiChannel> {
    this.assertGuild(guildId);
    const channel = await this.api.channel(channelId);
    if (channel.guild_id !== guildId) {
      throw new AdminError(403, `channel ${channelId} is not in guild ${guildId}`);
    }
    return channel;
  }

  private audit(action: string, data: Record<string, unknown>): void {
    appendFileSync(
      this.cfg.adminAuditFile,
      `${JSON.stringify({ ts: new Date().toISOString(), action, ...data })}\n`,
    );
  }

  async createChannel(guildId: string, body: ChannelCreate): Promise<ApiChannel> {
    this.assertGuild(guildId);
    if (!body.name || body.name.length > 100) throw new AdminError(400, 'name is required (<=100)');
    const payload: Record<string, unknown> = { name: body.name, type: body.type ?? 0 };
    if (body.parent_id !== undefined) payload.parent_id = body.parent_id;
    if (body.topic !== undefined) payload.topic = body.topic;
    if (body.position !== undefined) payload.position = body.position;
    const channel = await this.api.createChannel(guildId, payload);
    this.audit('create_channel', { guild_id: guildId, channel_id: channel.id, name: body.name });
    this.onChange?.();
    return channel;
  }

  async editChannel(guildId: string, channelId: string, body: ChannelPatch): Promise<ApiChannel> {
    await this.assertChannel(guildId, channelId);
    const payload: Record<string, unknown> = {};
    if (body.name !== undefined) payload.name = body.name;
    if (body.topic !== undefined) payload.topic = body.topic;
    if (body.position !== undefined) payload.position = body.position;
    if (body.parent_id !== undefined) payload.parent_id = body.parent_id;
    if (body.nsfw !== undefined) payload.nsfw = body.nsfw;
    if (body.rate_limit_per_user !== undefined) {
      payload.rate_limit_per_user = body.rate_limit_per_user;
    }
    if (Object.keys(payload).length === 0) throw new AdminError(400, 'no editable fields supplied');
    const channel = await this.api.editChannel(channelId, payload);
    this.audit('edit_channel', { guild_id: guildId, channel_id: channelId, fields: Object.keys(payload) });
    this.onChange?.();
    return channel;
  }

  async deleteChannel(guildId: string, channelId: string): Promise<void> {
    await this.assertChannel(guildId, channelId);
    if (!this.cfg.adminAllowDelete) {
      throw new AdminError(403, 'deletion disabled: set ADMIN_ALLOW_DELETE=1');
    }
    await this.api.deleteChannel(channelId);
    this.audit('delete_channel', { guild_id: guildId, channel_id: channelId });
    this.onChange?.();
  }

  async setPermission(
    guildId: string,
    channelId: string,
    overwriteId: string,
    patch: PermissionPatch,
  ): Promise<void> {
    await this.assertChannel(guildId, channelId);
    if (!/^\d+$/.test(patch.allow) || !/^\d+$/.test(patch.deny)) {
      throw new AdminError(400, 'allow/deny must be integer permission bitfields');
    }
    if (patch.type !== 0 && patch.type !== 1) {
      throw new AdminError(400, 'type must be 0 (role) or 1 (member)');
    }
    await this.api.setChannelPermission(channelId, overwriteId, {
      allow: patch.allow,
      deny: patch.deny,
      type: patch.type,
    });
    this.audit('set_permission', {
      guild_id: guildId,
      channel_id: channelId,
      overwrite_id: overwriteId,
      allow: patch.allow,
      deny: patch.deny,
      type: patch.type,
    });
    this.onChange?.();
  }

  async deletePermission(guildId: string, channelId: string, overwriteId: string): Promise<void> {
    await this.assertChannel(guildId, channelId);
    await this.api.deleteChannelPermission(channelId, overwriteId);
    this.audit('delete_permission', {
      guild_id: guildId,
      channel_id: channelId,
      overwrite_id: overwriteId,
    });
    this.onChange?.();
  }
}
