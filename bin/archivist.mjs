#!/usr/bin/env node
// discord-archivist CLI — zero dependencies, Node 18+.
// Talks to the local/LAN HTTP service. Copy this single file to any agent host.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parse(argv) {
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
        flags.set(arg.slice(2), argv[i + 1]);
        i += 1;
      } else flags.set(arg.slice(2), 'true');
    } else positional.push(arg);
  }
  return { positional, flags };
}

function token() {
  if (process.env.ARCHIVIST_TOKEN) return process.env.ARCHIVIST_TOKEN.trim();
  const file = process.env.API_TOKEN_FILE || join(ROOT, 'data', 'api-token');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  return '';
}

const BASE = (process.env.ARCHIVIST_URL || `http://127.0.0.1:${process.env.PORT || 8787}`).replace(/\/$/, '');
const TOKEN = token();

async function call(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status} ${res.statusText}: ${body.slice(0, 800)}`);
  }
  return res;
}

async function callJson(path, options) {
  return (await call(path, options)).json();
}

function qs(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

function printMessages(payload) {
  for (const m of payload.messages ?? []) {
    const where = m.channel_name ? `#${m.channel_name}` : m.channel_id;
    console.log(`[${m.created_at}] ${where} <${m.author?.name ?? '?'}> ${m.content ?? ''}`);
    for (const a of m.attachments ?? []) {
      console.log(`  file: ${a.filename} (${a.size ?? '?'} bytes) id=${a.id} sha=${a.sha256 ?? 'pending'}`);
    }
    console.log(`  source: ${m.url}`);
  }
  console.log(`-- ${payload.count ?? payload.messages?.length ?? 0}/${payload.total ?? '?'} messages`);
}

async function pull(chat, file, out) {
  const resolved = await callJson(`/attachments/resolve${qs({ chat, file, limit: 25 })}`);
  const matches = resolved.matches ?? [];
  if (matches.length === 0) {
    throw new Error(
      `no file matching "${file}" in chat "${chat}". The bot only sees channels it was invited to.`,
    );
  }
  if (matches.length > 1) {
    console.error(`ambiguous: ${matches.length} matches`);
    console.error(JSON.stringify(matches, null, 2));
    process.exitCode = 2;
    return;
  }
  const match = matches[0];
  const res = await call(match.download_url);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, bytes);
    console.log(`wrote ${bytes.length} bytes -> ${out}`);
    console.log(`source: ${match.url}`);
    console.log(`channel: ${match.channel_name} (${match.channel_id})`);
  } else {
    process.stdout.write(bytes);
  }
}

async function main() {
  const { positional, flags } = parse(process.argv.slice(2));
  const command = positional.shift() || 'help';
  const limit = Number(flags.get('limit') ?? 20) || 20;
  const asJson = flags.has('json');

  switch (command) {
    case 'search': {
      const query = positional.join(' ');
      if (!query) throw new Error('usage: archivist search "<text>" [--channel id] [--limit N] [--json]');
      const payload = await callJson(
        `/messages${qs({
          q: query,
          channel_id: flags.get('channel'),
          author_id: flags.get('author'),
          after: flags.get('after'),
          before: flags.get('before'),
          limit,
          offset: flags.get('offset'),
        })}`,
      );
      if (asJson) console.log(JSON.stringify(payload, null, 2));
      else printMessages(payload);
      return;
    }

    case 'messages': {
      const channel = positional[0] || flags.get('channel');
      if (!channel) throw new Error('usage: archivist messages <channel_id> [--limit N] [--json]');
      const payload = await callJson(
        `/messages${qs({
          channel_id: channel,
          before: flags.get('before'),
          after: flags.get('after'),
          order: flags.get('order') || 'desc',
          limit,
        })}`,
      );
      if (asJson) console.log(JSON.stringify(payload, null, 2));
      else printMessages(payload);
      return;
    }

    case 'get': {
      const id = positional[0];
      if (!id) throw new Error('usage: archivist get <message_id>');
      const payload = await callJson(`/messages/${encodeURIComponent(id)}`);
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    case 'channels': {
      const payload = await callJson(`/channels${qs({ guild_id: flags.get('guild') })}`);
      if (asJson) console.log(JSON.stringify(payload, null, 2));
      else {
        for (const c of payload.channels ?? []) {
          console.log(`${c.id}\t${c.guild_id ?? 'dm'}\t${c.name ?? '(unnamed)'}\ttype=${c.type}${c.accessible === 0 ? ' [inaccessible]' : ''}`);
        }
      }
      return;
    }

    case 'stats': {
      const payload = await callJson('/stats');
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    case 'resolve': {
      const [chat, file] = positional;
      if (!file) throw new Error('usage: archivist resolve <chat> <file>');
      const payload = await callJson(`/attachments/resolve${qs({ chat, file, limit })}`);
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    case 'pull': {
      const [chat, file] = positional;
      if (!chat || !file) throw new Error('usage: archivist pull <chat> <file> [--out path]');
      await pull(chat, file, flags.get('out'));
      return;
    }

    case 'cat': {
      const id = positional[0];
      if (!id) throw new Error('usage: archivist cat <attachment_id|sha256> [--out path]');
      const path = /^[a-f0-9]{64}$/.test(id) ? `/files/${id}` : `/attachments/${encodeURIComponent(id)}/content`;
      const res = await call(path);
      const bytes = Buffer.from(await res.arrayBuffer());
      const out = flags.get('out');
      if (out) {
        writeFileSync(out, bytes);
        console.log(`wrote ${bytes.length} bytes -> ${out}`);
      } else process.stdout.write(bytes);
      return;
    }

    case 'export': {
      const channel = positional[0];
      if (!channel) throw new Error('usage: archivist export <channel_id> [--out file]');
      const res = await call(`/export${qs({ channel_id: channel })}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const out = flags.get('out');
      if (out) {
        writeFileSync(out, bytes);
        console.log(`wrote ${bytes.length} bytes -> ${out}`);
      } else process.stdout.write(bytes);
      return;
    }

    case 'send': {
      const [channel, ...words] = positional;
      const content = words.join(' ').trim();
      if (!channel || !content) {
        throw new Error('usage: archivist send <channel_id> "<text>" [--reply <message_id>] --yes');
      }
      if (!flags.has('yes')) {
        console.error('refusing to send without --yes (explicit human confirmation)');
        process.exitCode = 2;
        return;
      }
      const payload = await callJson('/send', {
        method: 'POST',
        body: JSON.stringify({
          channel_id: channel,
          content,
          reply_to: flags.get('reply'),
          confirm: true,
        }),
      });
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    case 'sync': {
      const channel = positional[0];
      const payload = await callJson('/sync', {
        method: 'POST',
        body: JSON.stringify(channel ? { channel_id: channel } : {}),
      });
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    case 'help':
    default:
      console.log(`discord-archivist CLI -> ${BASE}

  archivist search "<text>" [--channel <id>] [--limit N] [--json]
  archivist messages <channel_id> [--limit N] [--json]
  archivist get <message_id>
  archivist channels [--guild <id>] [--json]
  archivist stats
  archivist resolve <chat> <file>
  archivist pull <chat> <file> [--out path]
  archivist cat <attachment_id|sha256> [--out path]
  archivist export <channel_id> [--out file]
  archivist send <channel_id> "<text>" [--reply <message_id>] --yes
  archivist sync [channel_id]

Env: ARCHIVIST_URL (default ${BASE}), ARCHIVIST_TOKEN or data/api-token.

Over SSH (no token needed):
  ssh -p 2222 archivist@<host> pull "<chat>" "<file>" > <file>
`);
      if (command !== 'help') process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(`archivist: ${err.message}`);
  process.exitCode = 1;
});
