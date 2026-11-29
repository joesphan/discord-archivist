import { REST, Routes } from 'discord.js';
import type { RESTGetAPIGuildChannelsResult, RESTGetAPIGuildThreadsResult } from 'discord-api-types/v10';
import type { DiscordAttachment, DiscordMessage } from './db.js';

export interface ApiUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
  avatar?: string | null;
}

export interface ApiGuild {
  id: string;
  name: string;
  icon?: string | null;
}

export interface ApiChannel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string | null;
  topic?: string | null;
  parent_id?: string | null;
  last_message_id?: string | null;
  thread_metadata?: { archived?: boolean; archive_timestamp?: string };
}

export interface ApiThreadsPage {
  threads: ApiChannel[];
  has_more?: boolean;
}

/** Channel types worth indexing. Forum/media parents hold threads, not messages. */
export const TEXT_CHANNEL_TYPES = new Set([0, 1, 3, 5, 10, 11, 12, 15, 16]);
export const FORUM_CHANNEL_TYPES = new Set([15, 16]);
export const THREAD_TYPES = new Set([10, 11, 12]);

// discord.js returns `unknown` for generic routes. One boundary, one assertion.
function as<T>(value: unknown): T {
  return value as T;
}

export function httpStatus(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'status' in err && typeof err.status === 'number') {
    return err.status;
  }
  return undefined;
}

export class DiscordApi {
  readonly rest: REST;

  constructor(token: string) {
    this.rest = new REST({ version: '10', retries: 3 }).setToken(token);
  }

  async me(): Promise<ApiUser> {
    return as<ApiUser>(await this.rest.get(Routes.user()));
  }

  async guilds(): Promise<ApiGuild[]> {
    return as<ApiGuild[]>(await this.rest.get(Routes.userGuilds()));
  }

  async guildChannels(guildId: string): Promise<ApiChannel[]> {
    return as<RESTGetAPIGuildChannelsResult>(await this.rest.get(Routes.guildChannels(guildId)));
  }

  async activeThreads(guildId: string): Promise<ApiChannel[]> {
    const page = as<RESTGetAPIGuildThreadsResult>(await this.rest.get(Routes.guildActiveThreads(guildId)));
    return page.threads as ApiChannel[];
  }

  async archivedThreads(channelId: string, kind: 'public' | 'private'): Promise<ApiChannel[]> {
    const out: ApiChannel[] = [];
    let before: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const query = new URLSearchParams();
      if (before) query.set('before', before);
      const data = as<ApiThreadsPage>(
        await this.rest.get(Routes.channelThreads(channelId, kind), { query }),
      );
      out.push(...(data.threads ?? []));
      if (!data.has_more || !data.threads?.length) break;
      const last = data.threads[data.threads.length - 1];
      before = last?.thread_metadata?.archive_timestamp;
      if (!before) break;
    }
    return out;
  }

  async dmChannels(): Promise<ApiChannel[]> {
    return as<ApiChannel[]>(await this.rest.get(Routes.userChannels()));
  }

  async channel(channelId: string): Promise<ApiChannel> {
    return as<ApiChannel>(await this.rest.get(Routes.channel(channelId)));
  }

  async messages(
    channelId: string,
    opts: { before?: string; after?: string; limit?: number } = {},
  ): Promise<DiscordMessage[]> {
    const query = new URLSearchParams({ limit: String(opts.limit ?? 100) });
    if (opts.before) query.set('before', opts.before);
    if (opts.after) query.set('after', opts.after);
    return as<DiscordMessage[]>(await this.rest.get(Routes.channelMessages(channelId), { query }));
  }
}

export function normalizeAttachment(a: {
  id: string;
  filename: string;
  description?: string | null;
  content_type?: string | null;
  size?: number;
  url: string;
  proxy_url?: string;
  height?: number | null;
  width?: number | null;
}): DiscordAttachment {
  return {
    id: a.id,
    filename: a.filename,
    description: a.description ?? null,
    content_type: a.content_type ?? null,
    size: a.size ?? 0,
    url: a.url,
    proxy_url: a.proxy_url,
    height: a.height ?? null,
    width: a.width ?? null,
  };
}
