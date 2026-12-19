import { ConfigService } from '@nestjs/config';
import { mkdirSync } from 'node:fs';
import { mkdir as mkdirAsync } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Resolve the configured archive directory at the point each operation runs. */
export function archiveStorageDirectory(config?: ConfigService): string {
  const configured = process.env.ARCHIVE_STORAGE_DIR ??
    (typeof config?.get === 'function' ? config.get<string>('ARCHIVE_STORAGE_DIR') : undefined) ??
    (typeof config?.getOrThrow === 'function' ? config.getOrThrow<string>('ARCHIVE_STORAGE_DIR') : undefined) ?? './storage/archives';
  return resolve(configured);
}

export async function ensureArchiveStorageDirectory(config?: ConfigService): Promise<string> {
  const directory = archiveStorageDirectory(config);
  await mkdirAsync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function ensureArchiveStorageDirectorySync(): string {
  const directory = archiveStorageDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function ensureArchiveIncomingDirectorySync(): string {
  const directory = resolve(archiveStorageDirectory(), '.incoming');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}
