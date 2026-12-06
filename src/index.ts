import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './env.js';
import { ArchiveDb } from './db.js';
import { ArchiveService } from './service.js';
import { DiscordApi } from './discord.js';
import { Syncer } from './sync.js';
import { createApiServer } from './server.js';
import { startSshServer, type SshServer } from './ssh.js';
import { SendGate } from './send.js';
import { AdminGate } from './admin.js';

const LOOPBACK: Record<string, true> = { '127.0.0.1': true, '::1': true, localhost: true };

function acquireLock(dataDir: string): void {
  const lockPath = join(dataDir, 'service.lock');
  if (existsSync(lockPath)) {
    const pid = Number(readFileSync(lockPath, 'utf8').trim());
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    if (alive && pid !== process.pid) {
      console.error(`[main] another archivist is already running (pid ${pid}); refusing to double-index.`);
      process.exit(1);
    }
  }
  writeFileSync(lockPath, String(process.pid));
}

function ensureApiToken(cfg: ReturnType<typeof loadConfig>): void {
  if (cfg.apiToken) return;
  if (existsSync(cfg.autoTokenFile)) {
    const stored = readFileSync(cfg.autoTokenFile, 'utf8').trim();
    if (stored) {
      cfg.apiToken = stored;
      return;
    }
  }
  if (LOOPBACK[cfg.host]) return;
  cfg.apiToken = randomBytes(24).toString('base64url');
  writeFileSync(cfg.autoTokenFile, `${cfg.apiToken}\n`, { mode: 0o600 });
}

function lanUrls(port: number): string[] {
  const out: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(`http://${entry.address}:${port}`);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  mkdirSync(cfg.dataDir, { recursive: true });
  acquireLock(cfg.dataDir);
  ensureApiToken(cfg);

  const db = new ArchiveDb(cfg.dbPath);
  const mode = cfg.userToken ? 'user' : 'bot';
  const token = mode === 'user' ? cfg.userToken : cfg.discordToken;
  const api = new DiscordApi(token || 'offline', mode);
  const service = new ArchiveService(db, api, cfg);
  const syncer = new Syncer(cfg, db, api);
  const sendGate = new SendGate(cfg, api);
  const adminGate = new AdminGate(cfg, api, () => service.invalidateDirectory());

  const offline = cfg.offline || !token;
  if (offline) {
    console.warn(
      cfg.discordToken
        ? '[main] ARCHIVIST_OFFLINE=1 — serving the existing archive without polling Discord'
        : '[main] DISCORD_TOKEN missing — serving the existing archive without polling Discord',
    );
  } else {
    const me = await api.me();
    if (mode === 'user' && me.bot) {
      throw new Error('DISCORD_USER_TOKEN is a bot token; put a user account token or unset it');
    }
    console.log(`[discord] mode=${mode} as ${me.username} (${me.id})`);
    const guilds = await api.guilds();
    console.log(`[discord] guilds: ${guilds.map((g) => g.name).join(', ') || '(none)'}`);
    if (mode === 'user') {
      console.warn(
        '[discord] user-token mode: REST only, no gateway/presence. Automated user accounts violate Discord ToS; ban risk is yours.',
      );
    }
    if (guilds.length === 0) {
      console.warn('[discord] account is in no guilds; DMs alone will still be indexed');
    }
  }

  const http = createApiServer({ cfg, service, syncer, api, sendGate, adminGate });
  const port = await http.listen();
  console.log(`[api] listening on ${cfg.host}:${port}`);
  for (const url of lanUrls(port)) console.log(`[api] LAN: ${url}`);
  if (cfg.apiToken) {
    console.log(`[api] bearer token file: ${cfg.autoTokenFile}`);
  } else {
    console.log('[api] no token (loopback only)');
  }

  let ssh: SshServer | null = null;
  if (cfg.sshEnabled) {
    ssh = await startSshServer({ cfg, service, syncer, sendGate, adminGate });
    console.log(`[ssh] command example: ssh -p ${ssh.port} archivist@<this-host> stats`);
  }

  if (cfg.onDemand) {
    console.log('[sync] on-demand mode: no backfill, no polling; /messages queries Discord live');
  } else if (!offline) {
    console.log(
      `[sync] backfill starts now (poll ${cfg.pollMs}ms, backfillDays=${cfg.backfillDays || 'all'})`,
    );
    await syncer.start();
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[main] ${signal} — shutting down`);
    syncer.stop();
    await ssh?.close().catch(() => undefined);
    await http.close().catch(() => undefined);
    db.close();
    rmSync(join(cfg.dataDir, 'service.lock'), { force: true });
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error(`[main] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
