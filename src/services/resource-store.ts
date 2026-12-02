import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import { WebFetchError } from './errors.js';

/** A resourceId is always a sha256 hex digest. Nothing else may reach the filesystem. */
const RESOURCE_ID_PATTERN = /^[a-f0-9]{64}$/;
const TEMP_PREFIX = '.tmp-';

export interface ResourceMetadata {
  readonly resourceId: string;
  readonly sha256: string;
  readonly size: number;
  readonly contentType: string;
  readonly filename?: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly storedAt: string;
  readonly expiresAt: string;
}

export interface StoreInput {
  readonly contentType: string;
  readonly filename?: string;
  readonly finalUrl: string;
  readonly status: number;
}

export interface ResourceStoreOptions {
  readonly directory: string;
  readonly ttlMs: number;
  readonly maxBytes: number;
}

export interface LocatedResource {
  readonly metadata: ResourceMetadata;
  readonly path: string;
}

export interface ResourceStore {
  store(body: Readable, input: StoreInput): Promise<ResourceMetadata>;
  getMetadata(resourceId: string): Promise<ResourceMetadata>;
  readBytes(resourceId: string, offset: number, length: number): Promise<Buffer>;
  locate(resourceId: string): Promise<LocatedResource>;
  sweep(): Promise<number>;
}

/**
 * Rejects anything that is not a sha256 hex digest *before* it can reach a
 * path join. resourceId is the only user-controlled input in this module that
 * touches the filesystem, so this is the entire path-traversal defence.
 */
export function assertResourceId(resourceId: string): void {
  if (!RESOURCE_ID_PATTERN.test(resourceId)) {
    throw new WebFetchError('PARSE_ERROR', 'resourceId must be a 64-character sha256 hex digest');
  }
}

export function createResourceStore(options: ResourceStoreOptions): ResourceStore {
  const dataPath = (resourceId: string) => path.join(options.directory, `${resourceId}.bin`);
  const metaPath = (resourceId: string) => path.join(options.directory, `${resourceId}.meta.json`);

  async function ensureDirectory(): Promise<void> {
    await fs.mkdir(options.directory, { recursive: true });
  }

  async function readMetadata(resourceId: string): Promise<ResourceMetadata> {
    assertResourceId(resourceId);

    let raw: string;
    try {
      raw = await fs.readFile(metaPath(resourceId), 'utf-8');
    } catch {
      throw new WebFetchError(
        'RESOURCE_NOT_FOUND',
        `No stored resource for id ${resourceId}. It may have expired; call web_download again for the URL.`
      );
    }

    const metadata = JSON.parse(raw) as ResourceMetadata;
    if (Date.parse(metadata.expiresAt) <= Date.now()) {
      await remove(resourceId);
      throw new WebFetchError(
        'RESOURCE_NOT_FOUND',
        `Stored resource ${resourceId} has expired. Call web_download again for the URL.`
      );
    }

    return metadata;
  }

  async function remove(resourceId: string): Promise<void> {
    await Promise.allSettled([fs.rm(dataPath(resourceId), { force: true }), fs.rm(metaPath(resourceId), { force: true })]);
  }

  /**
   * A temp file is only orphaned if nothing has written to it for a whole TTL:
   * a live download appends continuously, and a stalled one is aborted by the
   * downloader's idle watchdog long before then. That makes this safe to run
   * while downloads are in flight.
   */
  async function removeStaleTemp(entry: string, now: number): Promise<boolean> {
    const tempPath = path.join(options.directory, entry);
    try {
      const stats = await fs.stat(tempPath);
      if (now - stats.mtimeMs < options.ttlMs) {
        return false;
      }

      await fs.rm(tempPath, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  async function sweep(): Promise<number> {
    let entries: string[];
    try {
      entries = await fs.readdir(options.directory);
    } catch {
      return 0;
    }

    const now = Date.now();
    let removed = 0;

    for (const entry of entries) {
      if (entry.startsWith(TEMP_PREFIX)) {
        if (await removeStaleTemp(entry, now)) {
          removed += 1;
        }

        continue;
      }

      if (!entry.endsWith('.meta.json')) {
        continue;
      }

      const resourceId = entry.slice(0, -'.meta.json'.length);
      if (!RESOURCE_ID_PATTERN.test(resourceId)) {
        continue;
      }

      try {
        const raw = await fs.readFile(path.join(options.directory, entry), 'utf-8');
        const metadata = JSON.parse(raw) as ResourceMetadata;
        if (Date.parse(metadata.expiresAt) > now) {
          continue;
        }
      } catch {
        // Unreadable or malformed metadata is itself garbage worth collecting.
      }

      await remove(resourceId);
      removed += 1;
    }

    return removed;
  }

  return {
    async store(body, input) {
      await ensureDirectory();

      const tempPath = path.join(options.directory, `${TEMP_PREFIX}${randomUUID()}`);
      const hash = createHash('sha256');
      let size = 0;

      try {
        const handle = await fs.open(tempPath, 'w');
        try {
          for await (const chunk of body) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            size += buffer.byteLength;
            if (size > options.maxBytes) {
              throw new WebFetchError(
                'SIZE_LIMIT',
                `Response exceeds the maximum download size of ${options.maxBytes} bytes`
              );
            }

            hash.update(buffer);
            await handle.write(buffer);
          }
        } finally {
          await handle.close();
        }
      } catch (error) {
        await fs.rm(tempPath, { force: true });
        throw error;
      }

      const sha256 = hash.digest('hex');
      const storedAt = new Date();
      const metadata: ResourceMetadata = {
        resourceId: sha256,
        sha256,
        size,
        contentType: input.contentType,
        ...(input.filename ? { filename: input.filename } : {}),
        finalUrl: input.finalUrl,
        status: input.status,
        storedAt: storedAt.toISOString(),
        expiresAt: new Date(storedAt.getTime() + options.ttlMs).toISOString()
      };

      // Content-addressed: identical bytes collapse onto one entry, and the
      // newest fetch refreshes the URL and the TTL.
      await fs.rename(tempPath, dataPath(sha256));
      await fs.writeFile(metaPath(sha256), JSON.stringify(metadata, null, 2), 'utf-8');

      // Opportunistic cleanup; startup runs a full sweep.
      void sweep().catch(() => undefined);

      return metadata;
    },

    getMetadata: readMetadata,

    async readBytes(resourceId, offset, length) {
      const metadata = await readMetadata(resourceId);
      if (offset >= metadata.size) {
        return Buffer.alloc(0);
      }

      const end = Math.min(offset + length, metadata.size) - 1;
      const chunks: Buffer[] = [];
      for await (const chunk of createReadStream(dataPath(resourceId), { start: offset, end })) {
        chunks.push(chunk as Buffer);
      }

      return Buffer.concat(chunks);
    },

    async locate(resourceId) {
      const metadata = await readMetadata(resourceId);
      return { metadata, path: path.resolve(dataPath(resourceId)) };
    },

    sweep
  };
}
