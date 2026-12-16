import { REST, Routes } from 'discord.js';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { RESTGetAPIGuildChannelsResult, RESTGetAPIGuildThreadsResult } from 'discord-api-types/v10';
import type { DiscordAttachment, DiscordMessage } from './db.js';

export type AuthMode = 'bot' | 'user';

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

export interface ApiGuildMember {
  user: ApiUser;
  nick?: string | null;
}

export interface ApiChannel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string | null;
  topic?: string | null;
  parent_id?: string | null;
  last_message_id?: string | null;
  recipients?: Array<{ id: string; username?: string; global_name?: string }>;
  thread_metadata?: { archived?: boolean; archive_timestamp?: string };
}

export interface ApiThreadsPage {
  threads: ApiChannel[];
  has_more?: boolean;
}

export interface DiscordSearchResponse {
  total_results: number;
  messages: DiscordMessage[][];
}

export interface DiscordSearchQuery {
  content?: string;
  channel_id?: string;
  author_id?: string;
  after?: string;
  before?: string;
  attachment_filename?: string;
  has?: string;
  limit?: number;
  offset?: number;
}

function routePath(path: string): `/${string}` {
  return path as `/${string}`;
}

/** Channel types worth indexing. Forum/media parents hold threads, not messages. */
export const TEXT_CHANNEL_TYPES = new Set([0, 1, 3, 5, 10, 11, 12, 15, 16]);
export const FORUM_CHANNEL_TYPES = new Set([15, 16]);
export const THREAD_TYPES = new Set([10, 11, 12]);

interface RequestOptions {
  query?: Record<string, string | number | boolean>;
  body?: unknown;
}

// discord.js returns `unknown` for generic routes. One boundary, one assertion.
function as<T>(value: unknown): T {
  return value as T;
}

class DiscordHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DiscordHttpError';
  }
}

export function httpStatus(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'status' in err && typeof err.status === 'number') {
    return err.status;
  }
  return undefined;
}

async function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * Discord REST client with two auth modes.
 *
 * `bot`  — normal bot token, discord.js handles rate limits.
 * `user` — a user account token over plain REST. No gateway connection means
 *          no presence/member entry; requests still come from the account and
 *          Discord's ToS does not permit automated user accounts. Read-only
 *          unless the caller explicitly asks to send.
 */
export class DiscordApi {
  readonly mode: AuthMode;
  private readonly rest: REST | null;
  private readonly token: string;

  constructor(token: string, mode: AuthMode = 'bot') {
    this.mode = mode;
    this.token = token;
    this.rest = mode === 'bot' ? new REST({ version: '10', retries: 3 }).setToken(token) : null;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    route: `/${string}`,
    opts: RequestOptions = {},
  ): Promise<T> {
    if (this.rest) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(opts.query ?? {})) {
        query.set(key, String(value));
      }
      const hasQuery = query.size > 0;
      const requestOptions = { body: opts.body, ...(hasQuery ? { query } : {}) };
      const data =
        method === 'GET'
          ? await this.rest.get(route, hasQuery ? { query } : {})
          : method === 'POST'
            ? await this.rest.post(route, requestOptions)
            : method === 'PATCH'
              ? await this.rest.patch(route, requestOptions)
              : method === 'PUT'
                ? await this.rest.put(route, requestOptions)
                : await this.rest.delete(route, requestOptions);
      return as<T>(data);
    }
    return this.userRequest<T>(method, route, opts);
  }

  private async userRequest<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    route: `/${string}`,
    opts: RequestOptions,
  ): Promise<T> {
    const url = new URL(`https://discord.com/api/v10${route}`);
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      url.searchParams.set(key, String(value));
    }

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const isForm = opts.body instanceof FormData;
      const res = await fetch(url, {
        method,
        headers: {
          authorization: this.token,
          ...(opts.body === undefined || isForm ? {} : { 'content-type': 'application/json' }),
        },
        body: isForm
          ? (opts.body as FormData)
          : opts.body === undefined
            ? undefined
            : JSON.stringify(opts.body),
      });

      if (res.status === 429) {
        const retry = as<{ retry_after?: number }>(await res.json().catch(() => ({})));
        await delay(Math.max(0.2, retry.retry_after ?? 1) * 1000 + 100);
        continue;
      }
      if (res.status >= 500 && attempt < 3) {
        await delay(500 * 2 ** attempt);
        continue;
      }
      if (!res.ok) {
        const text = await res.text();
        throw new DiscordHttpError(res.status, `${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
      }
      if (res.status === 204) return undefined as T;
      return as<T>(await res.json());
    }
    throw new DiscordHttpError(429, 'rate limited: retries exhausted');
  }

  async me(): Promise<ApiUser> {
    return this.request<ApiUser>('GET', Routes.user());
  }

  async guilds(): Promise<ApiGuild[]> {
    return this.request<ApiGuild[]>('GET', Routes.userGuilds());
  }

  async guildChannels(guildId: string): Promise<ApiChannel[]> {
    return this.request<RESTGetAPIGuildChannelsResult>('GET', Routes.guildChannels(guildId));
  }

  async activeThreads(guildId: string): Promise<ApiChannel[]> {
    const page = await this.request<RESTGetAPIGuildThreadsResult>('GET', Routes.guildActiveThreads(guildId));
    return page.threads as ApiChannel[];
  }

  async archivedThreads(channelId: string, kind: 'public' | 'private'): Promise<ApiChannel[]> {
    const out: ApiChannel[] = [];
    let before: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const query: Record<string, string> = {};
      if (before) query.before = before;
      const data = await this.request<ApiThreadsPage>('GET', Routes.channelThreads(channelId, kind), {
        query,
      });
      out.push(...(data.threads ?? []));
      if (!data.has_more || !data.threads?.length) break;
      const last = data.threads[data.threads.length - 1];
      before = last?.thread_metadata?.archive_timestamp;
      if (!before) break;
    }
    return out;
  }

  async dmChannels(): Promise<ApiChannel[]> {
    return this.request<ApiChannel[]>('GET', Routes.userChannels());
  }

  async channel(channelId: string): Promise<ApiChannel> {
    return this.request<ApiChannel>('GET', Routes.channel(channelId));
  }

  async searchGuildMembers(guildId: string, query: string, limit = 10): Promise<ApiGuildMember[]> {
    return this.request<ApiGuildMember[]>(
      'GET',
      routePath(`/guilds/${guildId}/members/search`),
      { query: { query, limit } },
    );
  }

  async messages(
    channelId: string,
    opts: { before?: string; after?: string; around?: string; limit?: number } = {},
  ): Promise<DiscordMessage[]> {
    const query: Record<string, string | number> = { limit: opts.limit ?? 100 };
    if (opts.before) query.before = opts.before;
    if (opts.after) query.after = opts.after;
    if (opts.around) query.around = opts.around;
    return this.request<DiscordMessage[]>('GET', Routes.channelMessages(channelId), { query });
  }

  private searchQuery(q: DiscordSearchQuery): Record<string, string | number> {
    const query: Record<string, string | number> = {
      limit: Math.min(Math.max(q.limit ?? 25, 1), 25),
      sort_by: 'timestamp',
      sort_order: 'desc',
    };
    if (q.content) query.content = q.content;
    if (q.channel_id) query.channel_id = q.channel_id;
    if (q.author_id) query.author_id = q.author_id;
    if (q.after) query.after = q.after;
    if (q.before) query.before = q.before;
    if (q.attachment_filename) query.attachment_filename = q.attachment_filename;
    if (q.has) query.has = q.has;
    if (q.offset) query.offset = q.offset;
    return query;
  }

  async searchGuild(guildId: string, q: DiscordSearchQuery): Promise<DiscordSearchResponse> {
    return this.request<DiscordSearchResponse>('GET', Routes.guildMessagesSearch(guildId), {
      query: this.searchQuery(q),
    });
  }

  async searchChannel(channelId: string, q: DiscordSearchQuery): Promise<DiscordSearchResponse> {
    return this.request<DiscordSearchResponse>(
      'GET',
      routePath(`/channels/${channelId}/messages/search`),
      { query: this.searchQuery(q) },
    );
  }

  /** Explicit send. The caller must already have passed the local send gates. */
  async sendMessage(
    channelId: string,
    payload: {
      content?: string;
      replyTo?: string;
      filePath?: string;
      allowedMentions?: Record<string, unknown>;
    },
  ): Promise<{ id: string; channel_id: string }> {
    const body: Record<string, unknown> = { content: payload.content ?? '' };
    if (payload.allowedMentions) body.allowed_mentions = payload.allowedMentions;
    if (payload.replyTo) {
      body.message_reference = { message_id: payload.replyTo, fail_if_not_exists: false };
    }
    if (payload.filePath) {
      if (this.mode !== 'user') throw new Error('file uploads require user-account mode');
      const form = new FormData();
      form.set('payload_json', JSON.stringify(body));
      form.append('files[0]', new Blob([readFileSync(payload.filePath)]), basename(payload.filePath));
      return this.userRequest<{ id: string; channel_id: string }>(
        'POST',
        Routes.channelMessages(channelId),
        { body: form },
      );
    }
    return this.request<{ id: string; channel_id: string }>(
      'POST',
      Routes.channelMessages(channelId),
      { body },
    );
  }

  async createChannel(guildId: string, body: Record<string, unknown>): Promise<ApiChannel> {
    return this.request<ApiChannel>('POST', Routes.guildChannels(guildId), { body });
  }

  async editChannel(channelId: string, body: Record<string, unknown>): Promise<ApiChannel> {
    return this.request<ApiChannel>('PATCH', Routes.channel(channelId), { body });
  }

  async deleteChannel(channelId: string): Promise<void> {
    await this.request<void>('DELETE', Routes.channel(channelId));
  }

  async setChannelPermission(
    channelId: string,
    overwriteId: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    await this.request<void>('PUT', Routes.channelPermission(channelId, overwriteId), { body });
  }

  async deleteChannelPermission(channelId: string, overwriteId: string): Promise<void> {
    await this.request<void>('DELETE', Routes.channelPermission(channelId, overwriteId));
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
