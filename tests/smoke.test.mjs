import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.HOST = '127.0.0.1';
process.env.PORT = '0';
process.env.ARCHIVIST_OFFLINE = '1';
process.env.API_TOKEN = '';
process.env.ONDEMAND = '0';
process.env.ALLOW_SEND = '0';
process.env.SEND_ALLOWLIST = '';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'discord-archivist-test-'));

const { loadConfig } = await import('../dist/env.js');
const { ArchiveDb, toFtsQuery } = await import('../dist/db.js');
const { ArchiveService } = await import('../dist/service.js');
const { DiscordApi } = await import('../dist/discord.js');
const { Syncer } = await import('../dist/sync.js');
const { SendGate } = await import('../dist/send.js');
const { createApiServer } = await import('../dist/server.js');

function fixture() {
  const db = new ArchiveDb(':memory:');
  db.upsertGuild({ id: '100', name: 'epicEFI' });
  db.upsertChannel({
    id: '200',
    guild_id: '100',
    type: 0,
    name: 'general',
    last_message_id: '3002',
  });
  db.upsertChannel({ id: '201', guild_id: '100', type: 0, name: 'tuning-chat' });
  db.insertMessage({
    id: '3001',
    channel_id: '200',
    guild_id: '100',
    author: { id: '400', username: 'joe', global_name: 'Joe', bot: false },
    content: 'fuel pump wiring notes for the MR2',
    timestamp: '2026-11-01T10:00:00.000Z',
    attachments: [
      {
        id: 'a1',
        filename: 'fuel-pump-log.txt',
        content_type: 'text/plain',
        size: 12,
        url: 'https://cdn.example/expired',
      },
    ],
  });
  db.insertAttachment(
    {
      id: 'a1',
      filename: 'fuel-pump-log.txt',
      content_type: 'text/plain',
      size: 12,
      url: 'https://cdn.example/expired',
    },
    '3001',
    '200',
  );
  db.insertMessage({
    id: '3002',
    channel_id: '201',
    guild_id: '100',
    author: { id: '401', username: 'agent', bot: true },
    content: 'unrelated message about igniters',
    timestamp: '2026-11-02T10:00:00.000Z',
  });
  return db;
}

test('FTS query escaping never throws on operator characters', () => {
  assert.equal(toFtsQuery('fuel pump'), '"fuel" AND "pump"');
  assert.equal(toFtsQuery('"fuel pump"'), '"fuel pump"');
  assert.equal(toFtsQuery('fuel*'), '"fuel"*');
  assert.equal(toFtsQuery('a-b (c)'), '"a-b" AND "(c)"');
  assert.equal(toFtsQuery('   '), '');
});

test('search, list, resolve and hydration', () => {
  const db = fixture();
  const service = new ArchiveService(db);

  const found = service.search({ query: 'fuel pump' });
  assert.equal(found.total, 1);
  assert.equal(found.messages[0].id, '3001');
  assert.equal(found.messages[0].channel_name, 'general');
  assert.equal(found.messages[0].attachments[0].filename, 'fuel-pump-log.txt');
  assert.match(found.messages[0].url, /discord\.com\/channels\/100\/200\/3001/);

  const phrase = service.search({ query: '"fuel pump wiring"' });
  assert.equal(phrase.total, 1);

  const listed = service.list({ channelId: '200' });
  assert.equal(listed.total, 1);

  const resolved = service.resolveFiles('general', 'pump');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].channel_name, 'general');

  const none = service.resolveFiles('tuning-chat', 'pump');
  assert.equal(none.length, 0);

  db.close();
});

test('HTTP API: auth, search, resolve, file bytes', async () => {
  const cfg = loadConfig();
  cfg.apiToken = 'test-token';
  cfg.port = 0;
  const db = fixture();
  const service = new ArchiveService(db);
  const api = new DiscordApi('offline', 'bot');
  const syncer = new Syncer(cfg, db, api);
  const sendGate = new SendGate(cfg, api);

  const dir = mkdtempSync(join(tmpdir(), 'discord-archivist-file-'));
  const filePath = join(dir, 'fuel-pump-log.txt');
  writeFileSync(filePath, 'hello world\n');
  db.completeAttachment('a1', { sha256: 'a'.repeat(64), path: filePath });

  const http = createApiServer({ cfg, service, syncer, api, sendGate });
  const port = await http.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const denied = await fetch(`${base}/messages?q=fuel`);
    assert.equal(denied.status, 401);

    const headers = { authorization: 'Bearer test-token' };
    const sendOff = await fetch(`${base}/send`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ channel_id: '200', content: 'hello', confirm: true }),
    });
    assert.equal(sendOff.status, 403);

    cfg.allowSend = true;
    const noConfirm = await fetch(`${base}/send`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ channel_id: '200', content: 'hello', confirm: false }),
    });
    assert.equal(noConfirm.status, 400);
    cfg.allowSend = false;

    const stats = await fetch(`${base}/stats`, { headers });
    assert.equal(stats.status, 200);
    const statsBody = await stats.json();
    assert.equal(statsBody.messages, 2);
    assert.equal(statsBody.attachments, 1);

    const search = await fetch(`${base}/messages?q=fuel&limit=5`, { headers });
    assert.equal(search.status, 200);
    const searchBody = await search.json();
    assert.equal(searchBody.total, 1);
    assert.equal(searchBody.messages[0].id, '3001');

    const resolved = await fetch(`${base}/attachments/resolve?chat=general&file=pump`, { headers });
    assert.equal(resolved.status, 200);
    const resolvedBody = await resolved.json();
    assert.equal(resolvedBody.count, 1);

    const content = await fetch(`${base}/attachments/a1/content?token=test-token`);
    assert.equal(content.status, 200);
    assert.equal(await content.text(), 'hello world\n');

    const missing = await fetch(`${base}/attachments/nope/content`, { headers });
    assert.equal(missing.status, 404);

    const md = await fetch(`${base}/messages?q=fuel&format=md`, { headers });
    assert.match(await md.text(), /fuel pump wiring/);
  } finally {
    await http.close();
    db.close();
  }
});
