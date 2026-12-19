import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { ArchivesService } from '../../src/archives/archives.service';

describe('archive upload validation', () => {
  let directory: string;
  let repository: { createReady: jest.Mock };
  let service: ArchivesService;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'archive-test-'));
    repository = { createReady: jest.fn(async (row) => ({ id: 'archive-id', ...row })) };
    service = new ArchivesService(repository as never, { getOrThrow: () => directory } as never);
  });

  afterEach(async () => rm(directory, { recursive: true, force: true }));

  async function upload(bytes: Buffer) {
    const file = join(directory, 'source.upload');
    await writeFile(file, bytes);
    return service.upload('owner-id', file);
  }

  it('stores a valid ZIP with its digest and expiry', async () => {
    const bytes = makeZip([{ name: 'main.py', data: Buffer.from('print(1)') }]);
    const response = await upload(bytes);
    expect(response).toMatchObject({ archive_id: 'archive-id', size_bytes: bytes.length, sha256: expect.any(String) });
    expect(new Date(response.expires_at).getTime()).toBeGreaterThan(Date.now());
    expect(repository.createReady).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'owner-id', storageKey: expect.any(String) }));
  });

  it('rejects non ZIP data and removes it', async () => {
    await expect(upload(Buffer.from('no zip'))).rejects.toMatchObject({ response: expect.objectContaining({ details: [expect.objectContaining({ code: 'ARCHIVE_INVALID_ZIP' })] }) });
  });

  it('rejects compressed uploads over 10 MiB', async () => {
    await expect(upload(Buffer.alloc(10 * 1024 * 1024 + 1))).rejects.toMatchObject({ status: 413 });
  });

  it('rejects more than 500 entries', async () => {
    const files = Array.from({ length: 501 }, (_, i) => ({ name: `f${i}`, data: Buffer.alloc(0) }));
    await expect(upload(makeZip(files))).rejects.toMatchObject({ response: expect.objectContaining({ details: [expect.objectContaining({ code: 'ARCHIVE_TOO_MANY_ENTRIES' })] }) });
  });

  it('rejects zip slip paths', async () => {
    await expect(upload(makeZip([{ name: '../escape', data: Buffer.from('x') }]))).rejects.toMatchObject({ response: expect.objectContaining({ details: [expect.objectContaining({ code: 'ARCHIVE_UNSAFE_PATH' })] }) });
  });

  it('rejects declared expanded size above the per file cap', async () => {
    await expect(upload(makeZip([{ name: 'big', data: Buffer.alloc(20 * 1024 * 1024 + 1) }]))).rejects.toMatchObject({ response: expect.objectContaining({ details: [expect.objectContaining({ code: 'ARCHIVE_TOO_LARGE_EXPANDED' })] }) });
  });
});

function makeZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const compressed = deflateRawSync(file.data);
    const crc = crc32(file.data);
    const local = Buffer.alloc(30 + name.length + compressed.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(file.data.length, 22); local.writeUInt16LE(name.length, 26);
    name.copy(local, 30); compressed.copy(local, 30 + name.length); locals.push(local);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42); name.copy(central, 46); centrals.push(central);
    offset += local.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
