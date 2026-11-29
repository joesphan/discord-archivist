import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { extname, join, basename } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
};

export function safeFilename(name: string): string {
  const base = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return (base || 'file').slice(0, 180);
}

function extensionFor(filename: string, contentType?: string | null): string {
  const fromName = extname(filename).slice(0, 12).replace(/[^a-zA-Z0-9.]/g, '');
  if (fromName && fromName.length > 1) return fromName.toLowerCase();
  const fromType = contentType ? MIME_EXT[contentType.split(';')[0]!.trim().toLowerCase()] : undefined;
  return fromType ?? '.bin';
}

export interface DownloadedFile {
  sha256: string;
  path: string;
  bytes: number;
}

/**
 * Stream a URL to a content-addressed file under filesDir/<aa>/<bb>/<sha><ext>.
 * Enforces a hard byte cap while streaming; returns the absolute path.
 */
export async function downloadToStore(
  url: string,
  filesDir: string,
  filename: string,
  contentType: string | null | undefined,
  maxBytes: number,
): Promise<DownloadedFile> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url.slice(0, 120)}`);
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (maxBytes > 0 && declared > maxBytes) {
    throw new Error(`too large (${declared} > ${maxBytes})`);
  }

  const tmpDir = join(filesDir, '.tmp');
  mkdirSync(tmpDir, { recursive: true });
  const tmpPath = join(tmpDir, `${randomUUID()}.part`);
  const hash = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (maxBytes > 0 && bytes > maxBytes) {
        cb(new Error(`too large (> ${maxBytes})`));
        return;
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(res.body as never), meter, createWriteStream(tmpPath));
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }

  const sha = hash.digest('hex');
  const ext = extensionFor(filename, contentType);
  const dir = join(filesDir, sha.slice(0, 2), sha.slice(2, 4));
  mkdirSync(dir, { recursive: true });
  const finalPath = join(dir, `${sha}${ext}`);
  if (!existsSync(finalPath)) renameSync(tmpPath, finalPath);
  else rmSync(tmpPath, { force: true });

  return { sha256: sha, path: finalPath, bytes };
}

export function fileSize(path: string | null): number {
  if (!path) return 0;
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function readIfExists(path: string | null): Buffer | null {
  if (!path) return null;
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}
