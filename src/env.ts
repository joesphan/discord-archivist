import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface Config {
  discordToken: string;
  userToken: string;
  dataDir: string;
  dbPath: string;
  filesDir: string;
  host: string;
  port: number;
  apiToken: string;
  autoTokenFile: string;
  sshEnabled: boolean;
  sshHost: string;
  sshPort: number;
  sshAuthorizedKeysFile: string;
  sshHostKeyFile: string;
  allowSend: boolean;
  sendAllowlist: string[];
  sendRatePerMin: number;
  sendAuditFile: string;
  sendFileRoots: string[];
  allowAdmin: boolean;
  adminGuilds: string[];
  adminAllowDelete: boolean;
  adminAuditFile: string;
  onDemand: boolean;
  onDemandScan: number;
  pollMs: number;
  backfillDays: number;
  backfillMaxMessages: number;
  maxAttachBytes: number;
  maxCacheBytes: number;
  guildAllowlist: string[];
  channelDenylist: string[];
  enableGateway: boolean;
  offline: boolean;
  version: string;
}

function parseEnvFile(file: string): Map<string, string> {
  const out = new Map<string, string>();
  const text = readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out.set(key, value);
  }
  return out;
}

function applyEnvFile(file: string): void {
  if (!existsSync(file)) return;
  for (const [key, value] of parseEnvFile(file)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function list(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(): Config {
  // Local .env wins, then the clankerchat token fallback. An empty
  // DISCORD_TOKEN= line must still count as missing.
  applyEnvFile(join(ROOT, '.env'));
  if (process.env.CLANKERCHAT_ENV_FALLBACK !== '0' && !process.env.DISCORD_TOKEN) {
    const fallback = join(ROOT, '..', 'clankerchat', '.env');
    if (existsSync(fallback)) {
      const token = parseEnvFile(fallback).get('DISCORD_TOKEN');
      if (token) process.env.DISCORD_TOKEN = token;
    }
  }

  const dataDir = resolve(ROOT, process.env.DATA_DIR || 'data');
  const offline = process.env.ARCHIVIST_OFFLINE === '1';
  const userToken = (process.env.DISCORD_USER_TOKEN ?? '').trim();
  return {
    discordToken: (process.env.DISCORD_TOKEN ?? '').trim(),
    userToken,
    dataDir,
    dbPath: join(dataDir, 'archive.db'),
    filesDir: join(dataDir, 'files'),
    host: process.env.HOST || '0.0.0.0',
    port: int('PORT', 8787),
    apiToken: (process.env.API_TOKEN ?? '').trim(),
    autoTokenFile: process.env.API_TOKEN_FILE || join(dataDir, 'api-token'),
    sshEnabled: process.env.SSH_ENABLED !== '0',
    sshHost: process.env.SSH_HOST || '0.0.0.0',
    sshPort: int('SSH_PORT', 2222),
    sshAuthorizedKeysFile:
      process.env.SSH_AUTHORIZED_KEYS || join(dataDir, 'authorized_keys'),
    sshHostKeyFile: process.env.SSH_HOST_KEY || join(dataDir, 'ssh_host_ed25519_key'),
    allowSend: process.env.ALLOW_SEND === '1',
    sendAllowlist: list('SEND_ALLOWLIST'),
    sendRatePerMin: Math.max(1, int('SEND_RATE_PER_MIN', 5)),
    sendAuditFile: join(dataDir, 'send-audit.jsonl'),
    sendFileRoots: (() => {
      const roots = list('SEND_FILE_ROOTS');
      return roots.length > 0 ? roots.map((r) => resolve(r)) : [dataDir];
    })(),
    allowAdmin: process.env.ALLOW_ADMIN === '1',
    adminGuilds: list('ADMIN_GUILDS'),
    adminAllowDelete: process.env.ADMIN_ALLOW_DELETE === '1',
    adminAuditFile: join(dataDir, 'admin-audit.jsonl'),
    onDemand: process.env.ONDEMAND === '1',
    onDemandScan: Math.max(0, int('ONDEMAND_SCAN_MESSAGES', 500)),
    pollMs: Math.max(2000, int('POLL_MS', userToken ? 30_000 : 15_000)),
    backfillDays: Math.max(0, int('BACKFILL_DAYS', 0)),
    backfillMaxMessages: Math.max(0, int('BACKFILL_MAX_MESSAGES', 0)),
    maxAttachBytes: Math.max(0, int('MAX_ATTACH_MB', 100)) * 1024 * 1024,
    maxCacheBytes: Math.max(0, int('MAX_CACHE_GB', 25)) * 1024 * 1024 * 1024,
    guildAllowlist: list('GUILD_ALLOWLIST'),
    channelDenylist: list('CHANNEL_DENYLIST'),
    enableGateway: process.env.ENABLE_GATEWAY === '1',
    offline,
    version: '0.1.0',
  };
}
