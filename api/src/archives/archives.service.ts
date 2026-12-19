import { BadRequestException, Injectable, PayloadTooLargeException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, rm, rename } from 'node:fs/promises';
import { join } from 'node:path';
import yauzl from 'yauzl';
import { ArchivesRepository } from './archives.repository';
import { ArchiveUploadResponse } from './dto/archive-upload.dto';
import { ensureArchiveStorageDirectory } from './archive-storage';

export const ARCHIVE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_ENTRIES = 500;
const MAX_EXPANDED_BYTES = 50 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

@Injectable()
export class ArchivesService {
  constructor(private readonly repository: ArchivesRepository, private readonly config: ConfigService) {}

  async upload(ownerId: string, sourcePath: string): Promise<ArchiveUploadResponse> {
    const directory = await ensureArchiveStorageDirectory(this.config);
    const storageKey = randomUUID();
    const storedPath = join(directory, storageKey);
    const hash = createHash('sha256');
    let sizeBytes = 0;
    try {
      for await (const chunk of createReadStream(sourcePath)) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        sizeBytes += buffer.length;
        if (sizeBytes > ARCHIVE_MAX_BYTES) throw new PayloadTooLargeException();
        hash.update(buffer);
      }
      await validateZip(sourcePath);
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
      try {
        await rename(sourcePath, storedPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        await copyFile(sourcePath, storedPath);
        await rm(sourcePath, { force: true });
      }
      const archive = await this.repository.createReady({
        ownerId, sizeBytes, sha256: hash.digest('hex'), storageKey, expiresAt,
      });
      return { archive_id: archive.id, size_bytes: sizeBytes, sha256: archive.sha256, expires_at: expiresAt };
    } catch (error) {
      await rm(sourcePath, { force: true });
      await rm(storedPath, { force: true });
      throw error;
    }
  }
}

function validateZip(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true, decodeStrings: false, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip) return reject(invalidZip());
      let entries = 0;
      let expanded = 0;
      let failed = false;
      const fail = (exception: Error) => {
        if (failed) return;
        failed = true;
        zip.close();
        reject(exception);
      };
      zip.on('error', (zipError: Error) => fail(zipError.message.toLowerCase().includes('path')
        ? validationError('ARCHIVE_UNSAFE_PATH')
        : invalidZip()));
      zip.on('entry', (entry) => {
        entries += 1;
        if (entries > MAX_ENTRIES) return fail(validationError('ARCHIVE_TOO_MANY_ENTRIES'));
        const name = Buffer.isBuffer(entry.fileName) ? entry.fileName.toString('utf8') : entry.fileName;
        const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
        const fileType = unixMode & 0o170000;
        if (name.startsWith('/') || name.startsWith('\\\\') || name.includes('\\') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..') || fileType === 0o120000) {
          return fail(validationError('ARCHIVE_UNSAFE_PATH'));
        }
        if (entry.uncompressedSize > MAX_FILE_BYTES) return fail(validationError('ARCHIVE_TOO_LARGE_EXPANDED'));
        expanded += entry.uncompressedSize;
        if (expanded > MAX_EXPANDED_BYTES) return fail(validationError('ARCHIVE_TOO_LARGE_EXPANDED'));
        zip.readEntry();
      });
      zip.on('end', () => { if (!failed) resolve(); });
      zip.readEntry();
    });
  });
}

function validationError(code: string): BadRequestException {
  return new BadRequestException({ statusCode: 400, code: 'VALIDATION_ERROR', message: code, details: [{ code }] });
}

function invalidZip(): BadRequestException {
  return validationError('ARCHIVE_INVALID_ZIP');
}
