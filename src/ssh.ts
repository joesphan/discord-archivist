import { createHash } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import ssh2 from 'ssh2';
import type { ParsedKey, ServerChannel } from 'ssh2';
import type { Config } from './env.js';
import type { ArchiveService } from './service.js';
import type { Syncer } from './sync.js';
import { SendError, type SendGate } from './send.js';
import { AdminError, type AdminGate } from './admin.js';

const { Server, utils } = ssh2;

interface Deps {
  cfg: Config;
  service: ArchiveService;
  syncer: Syncer;
  sendGate: SendGate;
  adminGate: AdminGate;
}

export interface SshServer {
  port: number;
  close: () => Promise<void>;
}

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string>;
}

function splitArgs(input: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (const ch of input) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(arg.slice(2), next);
          i += 1;
        } else {
          flags.set(arg.slice(2), 'true');
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function ensureHostKey(path: string): Buffer {
  if (existsSync(path)) return readFileSync(path);
  mkdirSync(dirname(path), { recursive: true });
  const pair = utils.generateKeyPairSync('ed25519');
  writeFileSync(path, pair.private, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows ACLs; mode is best-effort */
  }
  return readFileSync(path);
}

function loadAuthorizedKeys(path: string): ParsedKey[] {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      '# Add one SSH public key per line. Example:\n# ssh-ed25519 AAAA... agent@laptop\n',
      { mode: 0o600 },
    );
    return [];
  }
  const keys: ParsedKey[] = [];
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parsed = utils.parseKey(trimmed);
    if (parsed instanceof Error) continue;
    if (Array.isArray(parsed)) keys.push(...parsed);
    else keys.push(parsed);
  }
  return keys;
}

function keyLineFingerprint(key: ParsedKey): string {
  return createHash('sha256').update(key.getPublicSSH()).digest('base64');
}

function jsonOut(stream: ServerChannel, value: unknown): void {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(stream: ServerChannel, status: number, message: string): void {
  stream.stderr.write(`${message}\n`);
  stream.exit(status);
  stream.end();
}

export async function startSshServer({ cfg, service, syncer, sendGate, adminGate }: Deps): Promise<SshServer> {
  const hostKey = ensureHostKey(cfg.sshHostKeyFile);
  const authorized = loadAuthorizedKeys(cfg.sshAuthorizedKeysFile);
  console.log(
    `[ssh] key auth: ${authorized.length} authorized key(s) from ${cfg.sshAuthorizedKeysFile}`,
  );
  for (const key of authorized) console.log(`[ssh] authorized ${key.type} sha256:${keyLineFingerprint(key)}`);

  let active = 0;
  const server = new Server({ hostKeys: [hostKey], ident: 'discord-archivist' }, (client) => {
    active += 1;
    client.on('close', () => {
      active -= 1;
    });

    client.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey') {
        ctx.reject(['publickey']);
        return;
      }
      const keys = loadAuthorizedKeys(cfg.sshAuthorizedKeysFile);
      const match = keys.find((k) => k.getPublicSSH().equals(ctx.key.data));
      if (!match) {
        ctx.reject();
        return;
      }
      if (ctx.signature) {
        const blob = ctx.blob;
        if (!blob) {
          ctx.reject();
          return;
        }
        let ok = false;
        try {
          ok = match.verify(blob, ctx.signature, ctx.hashAlgo);
        } catch {
          ok = false;
        }
        if (!ok) {
          ctx.reject();
          return;
        }
      }
      ctx.accept();
    });

    client.on('ready', () => {
      client.on('session', (acceptSession) => {
        const session = acceptSession();
        session.on('exec', (acceptExec, _rejectExec, info) => {
          const stream = acceptExec();
          if (active > 16) {
            fail(stream, 1, 'too many concurrent sessions');
            return;
          }
          const argv = splitArgs(info.command);
          void runCommand(argv, stream, { cfg, service, syncer, sendGate, adminGate }).catch((err: unknown) => {
            const message = err instanceof Error ? err.stack ?? err.message : String(err);
            fail(stream, 1, `error: ${message}`);
          });
        });
      });
    });

    client.on('error', (err: Error) => {
      console.error(`[ssh] client error: ${err.message}`);
    });
  });

  const { promise, resolve, reject } = Promise.withResolvers<SshServer>();
  server.once('error', reject);
  server.listen(cfg.sshPort, cfg.sshHost, () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : cfg.sshPort;
    console.log(`[ssh] listening on ${cfg.sshHost}:${port} (user: any, key-only)`);
    resolve({
      port,
      close: () =>
        new Promise<void>((done) => {
          server.close(() => done());
        }),
    });
  });
  return promise;
}

async function runCommand(argv: string[], stream: ServerChannel, deps: Deps): Promise<void> {
  const [command = 'help', ...rest] = argv;
  const args = parseArgs(rest);
  const { service, syncer, cfg } = deps;
  const limit = Number(args.flags.get('limit') ?? 20);

  switch (command) {
    case 'help':
      stream.end(`discord-archivist SSH API

  stats
  channels [--guild <id>]
  search "<text>" [--channel <id>] [--limit N]
  messages <channel_id> [--limit N] [--before <id>] [--after <id>]
  get <message_id>
  resolve <chat> <file>
  pull <chat> <file>            # writes raw bytes to stdout
  cat <attachment_id|sha256>    # writes raw bytes to stdout
  export <channel_id>           # NDJSON to stdout
  sync [channel_id]
  send <channel_id> "<text>" [--file <path>] --yes [--reply <message_id>]
  admin-status
  create-channel <guild_id> <name> [--type N] [--parent id] [--topic text] --yes
  edit-channel <guild_id> <channel_id> [--name x] [--topic x] [--position N] [--parent id] [--nsfw true] [--slowmode N] --yes
  delete-channel <guild_id> <channel_id> --yes
  set-perm <guild_id> <channel_id> <overwrite_id> --allow <bits> --deny <bits> --type 0|1 --yes
  delete-perm <guild_id> <channel_id> <overwrite_id> --yes

Examples:
  ssh -p ${cfg.sshPort} archivist@host search "fuel pump" --limit 5
  ssh -p ${cfg.sshPort} archivist@host pull "epictuner" "log.txt" > log.txt
  ssh -p ${cfg.sshPort} archivist@host create-channel 123 new-chat --yes
`);
      return;

    case 'stats':
      jsonOut(stream, { ok: true, ...service.stats(), sync: syncer.getStatus() });
      stream.exit(0);
      stream.end();
      return;

    case 'channels': {
      const guildId = args.flags.get('guild');
      const force = args.flags.get('refresh') === 'true';
      const channels = cfg.onDemand
        ? await service.listChannelsLive(guildId, force)
        : service.listChannels(guildId);
      jsonOut(stream, { ok: true, channels });
      stream.exit(0);
      stream.end();
      return;
    }

    case 'search': {
      const query = args.positional.join(' ');
      if (!query) return fail(stream, 2, 'usage: search "<text>" [--channel id] [--limit N]');
      const result = cfg.onDemand
        ? await service.searchLive({
            query,
            channelId: args.flags.get('channel'),
            authorId: args.flags.get('author'),
            after: args.flags.get('after'),
            before: args.flags.get('before'),
            limit: Number.isFinite(limit) ? limit : 20,
          })
        : service.search({
            query,
            channelId: args.flags.get('channel'),
            authorId: args.flags.get('author'),
            after: args.flags.get('after'),
            before: args.flags.get('before'),
            limit: Number.isFinite(limit) ? limit : 20,
          });
      jsonOut(stream, { ok: true, ...result });
      stream.exit(0);
      stream.end();
      return;
    }

    case 'messages': {
      const channelId = args.positional[0] ?? args.flags.get('channel');
      if (!channelId) return fail(stream, 2, 'usage: messages <channel_id> [--limit N]');
      const result = cfg.onDemand
        ? await service.listLive(channelId, {
            before: args.flags.get('before'),
            after: args.flags.get('after'),
            around: args.flags.get('around'),
            limit: Number.isFinite(limit) ? limit : 50,
          })
        : service.list({
            channelId,
            before: args.flags.get('before'),
            after: args.flags.get('after'),
            limit: Number.isFinite(limit) ? limit : 50,
            order: 'desc',
          });
      jsonOut(stream, { ok: true, ...result });
      stream.exit(0);
      stream.end();
      return;
    }

    case 'get': {
      const id = args.positional[0];
      if (!id) return fail(stream, 2, 'usage: get <message_id>');
      const message = service.getMessage(id);
      if (!message) return fail(stream, 1, `message not found: ${id}`);
      jsonOut(stream, { ok: true, message });
      stream.exit(0);
      stream.end();
      return;
    }

    case 'resolve': {
      const [chat, file] = args.positional;
      if (!file) return fail(stream, 2, 'usage: resolve <chat> <file>');
      const matches = cfg.onDemand
        ? await service.resolveFilesLive(chat, file, Number.isFinite(limit) ? limit : 25)
        : service.resolveFiles(chat, file, Number.isFinite(limit) ? limit : 25);
      jsonOut(stream, {
        ok: true,
        count: matches.length,
        matches,
        note:
          matches.length === 1
            ? 'single match'
            : matches.length === 0
              ? 'no attachment matched; check the channel name and that the bot is invited'
              : 'multiple matches; pass a narrower chat/file or cat an attachment_id',
      });
      stream.exit(0);
      stream.end();
      return;
    }

    case 'pull': {
      const [chat, file] = args.positional;
      if (!chat || !file) return fail(stream, 2, 'usage: pull <chat> <file>');
      const matches = cfg.onDemand
        ? await service.resolveFilesLive(chat, file, 25)
        : service.resolveFiles(chat, file, 25);
      if (matches.length === 0) {
        return fail(
          stream,
          1,
          `no file matching "${file}" in chat "${chat}". The bot only sees channels it is invited to.`,
        );
      }
      if (matches.length > 1) {
        return fail(
          stream,
          2,
          `ambiguous: ${matches.length} matches. Narrow the query or cat an id:\n${JSON.stringify(matches, null, 2)}`,
        );
      }
      const match = matches[0]!;
      let filePath = match.local_path;
      if ((!filePath || !existsSync(filePath)) && cfg.onDemand) {
        try {
          filePath = await service.ensureAttachment(match.attachment_id);
        } catch (err) {
          return fail(stream, 1, `download failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (!filePath || !existsSync(filePath)) {
        return fail(
          stream,
          1,
          `file metadata exists but bytes are not cached (${match.sha256 ?? 'no sha'}). Re-sync or fetch from ${match.url}`,
        );
      }
      streamFile(stream, filePath);
      return;
    }

    case 'cat': {
      const idOrSha = args.positional[0];
      if (!idOrSha) return fail(stream, 2, 'usage: cat <attachment_id|sha256>');
      const row = /^[a-f0-9]{64}$/.test(idOrSha)
        ? service.db.getAttachmentBySha(idOrSha)
        : service.db.getAttachment(idOrSha);
      if (!row) return fail(stream, 1, `attachment not found: ${idOrSha}`);
      let filePath = row.path;
      if ((!filePath || !existsSync(filePath)) && cfg.onDemand) {
        try {
          filePath = await service.ensureAttachment(row.id);
        } catch (err) {
          return fail(stream, 1, `download failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (!filePath || !existsSync(filePath)) {
        return fail(stream, 1, `bytes not cached: ${row.error ?? 'download failed or too large'}`);
      }
      streamFile(stream, filePath);
      return;
    }

    case 'export': {
      const channelId = args.positional[0];
      if (!channelId) return fail(stream, 2, 'usage: export <channel_id>');
      const rows = service.db.exportChannel(channelId);
      const attachments = service.db.getAttachmentsForMessages(rows.map((m) => m.id));
      const byMessage = new Map<string, typeof attachments>();
      for (const a of attachments) {
        const list = byMessage.get(a.message_id) ?? [];
        list.push(a);
        byMessage.set(a.message_id, list);
      }
      for (const m of rows) {
        stream.write(`${JSON.stringify({ ...m, attachments: byMessage.get(m.id) ?? [] })}\n`);
      }
      stream.exit(0);
      stream.end();
      return;
    }

    case 'send': {
      const [channel, ...words] = args.positional;
      const content = words.join(' ').trim();
      const filePath = args.flags.get('file') ?? undefined;
      if (!channel || (!content && !filePath)) {
        return fail(stream, 2, 'usage: send <channel_id> "<text>" [--file <path>] --yes [--reply <message_id>]');
      }
      if (args.flags.get('yes') !== 'true') {
        return fail(stream, 2, 'refusing to send without --yes (explicit human confirmation)');
      }
      try {
        const sent = await deps.sendGate.send(channel, content, args.flags.get('reply'), filePath);
        jsonOut(stream, { ok: true, sent });
        stream.exit(0);
        stream.end();
      } catch (err) {
        if (err instanceof SendError) return fail(stream, err.status, err.message);
        throw err;
      }
      return;
    }

    case 'admin-status':
      jsonOut(stream, {
        ok: true,
        enabled: cfg.allowAdmin,
        guilds: cfg.adminGuilds,
        allow_delete: cfg.adminAllowDelete,
      });
      stream.exit(0);
      stream.end();
      return;

    case 'create-channel': {
      const [guildId, name] = args.positional;
      if (!guildId || !name) {
        return fail(stream, 2, 'usage: create-channel <guild_id> <name> [--type N] [--parent id] [--topic text] --yes');
      }
      if (args.flags.get('yes') !== 'true') {
        return fail(stream, 2, 'refusing to mutate without --yes (explicit confirmation)');
      }
      try {
        const channel = await deps.adminGate.createChannel(guildId, {
          name,
          type: Number(args.flags.get('type') ?? 0),
          parent_id: args.flags.get('parent') ?? null,
          topic: args.flags.get('topic') ?? null,
          position: args.flags.has('position') ? Number(args.flags.get('position')) : undefined,
        });
        jsonOut(stream, { ok: true, channel });
        stream.exit(0);
        stream.end();
      } catch (err) {
        if (err instanceof AdminError) return fail(stream, err.status, err.message);
        throw err;
      }
      return;
    }

    case 'edit-channel': {
      const [guildId, channelId] = args.positional;
      if (!guildId || !channelId) {
        return fail(stream, 2, 'usage: edit-channel <guild_id> <channel_id> [fields] --yes');
      }
      if (args.flags.get('yes') !== 'true') {
        return fail(stream, 2, 'refusing to mutate without --yes (explicit confirmation)');
      }
      try {
        const channel = await deps.adminGate.editChannel(guildId, channelId, {
          name: args.flags.get('name'),
          topic: args.flags.has('topic') ? (args.flags.get('topic') ?? '') : undefined,
          position: args.flags.has('position') ? Number(args.flags.get('position')) : undefined,
          parent_id: args.flags.has('parent') ? (args.flags.get('parent') ?? null) : undefined,
          nsfw: args.flags.has('nsfw') ? args.flags.get('nsfw') === 'true' : undefined,
          rate_limit_per_user: args.flags.has('slowmode')
            ? Number(args.flags.get('slowmode'))
            : undefined,
        });
        jsonOut(stream, { ok: true, channel });
        stream.exit(0);
        stream.end();
      } catch (err) {
        if (err instanceof AdminError) return fail(stream, err.status, err.message);
        throw err;
      }
      return;
    }

    case 'delete-channel': {
      const [guildId, channelId] = args.positional;
      if (!guildId || !channelId) return fail(stream, 2, 'usage: delete-channel <guild_id> <channel_id> --yes');
      if (args.flags.get('yes') !== 'true') {
        return fail(stream, 2, 'refusing to delete without --yes (explicit confirmation)');
      }
      try {
        await deps.adminGate.deleteChannel(guildId, channelId);
        jsonOut(stream, { ok: true, deleted: channelId });
        stream.exit(0);
        stream.end();
      } catch (err) {
        if (err instanceof AdminError) return fail(stream, err.status, err.message);
        throw err;
      }
      return;
    }

    case 'set-perm': {
      const [guildId, channelId, overwriteId] = args.positional;
      if (!guildId || !channelId || !overwriteId) {
        return fail(stream, 2, 'usage: set-perm <guild> <channel> <overwrite> --allow <bits> --deny <bits> --type 0|1 --yes');
      }
      if (args.flags.get('yes') !== 'true') {
        return fail(stream, 2, 'refusing to mutate without --yes (explicit confirmation)');
      }
      try {
        await deps.adminGate.setPermission(guildId, channelId, overwriteId, {
          allow: args.flags.get('allow') ?? '0',
          deny: args.flags.get('deny') ?? '0',
          type: Number(args.flags.get('type') ?? 0),
        });
        jsonOut(stream, { ok: true, channel_id: channelId, overwrite_id: overwriteId });
        stream.exit(0);
        stream.end();
      } catch (err) {
        if (err instanceof AdminError) return fail(stream, err.status, err.message);
        throw err;
      }
      return;
    }

    case 'delete-perm': {
      const [guildId, channelId, overwriteId] = args.positional;
      if (!guildId || !channelId || !overwriteId) {
        return fail(stream, 2, 'usage: delete-perm <guild> <channel> <overwrite> --yes');
      }
      if (args.flags.get('yes') !== 'true') {
        return fail(stream, 2, 'refusing to mutate without --yes (explicit confirmation)');
      }
      try {
        await deps.adminGate.deletePermission(guildId, channelId, overwriteId);
        jsonOut(stream, { ok: true, channel_id: channelId, overwrite_id: overwriteId });
        stream.exit(0);
        stream.end();
      } catch (err) {
        if (err instanceof AdminError) return fail(stream, err.status, err.message);
        throw err;
      }
      return;
    }

    case 'sync': {
      if (cfg.onDemand) return fail(stream, 409, 'on-demand mode: backfill and polling are disabled');
      const channelId = args.positional[0];
      jsonOut(stream, {
        ok: true,
        note: channelId ? `syncing ${channelId}` : 'full pass started',
      });
      void (channelId ? syncer.syncChannel(channelId) : syncer.runPass(true)).catch((err: unknown) => {
        console.error(`[ssh] sync failed: ${String(err)}`);
      });
      stream.exit(0);
      stream.end();
      return;
    }

    default:
      return fail(stream, 2, `unknown command: ${command}\nrun "help"`);
  }
}

function streamFile(stream: ServerChannel, path: string): void {
  const source = createReadStream(path);
  source.on('error', (err) => fail(stream, 1, `read failed: ${err.message}`));
  source.on('end', () => {
    stream.exit(0);
    stream.end();
  });
  source.pipe(stream, { end: false });
}
