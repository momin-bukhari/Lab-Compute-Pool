import { JobsRepository } from '../../src/jobs/jobs.repository';
import { JobsService } from '../../src/jobs/jobs.service';

describe('job input mode', () => {
  const repository = {
    findImageByName: jest.fn(),
    findImageByDigest: jest.fn(),
    createQueuedJob: jest.fn(),
  } as unknown as JobsRepository;
  const service = new JobsService(repository);
  const common = { image: 'alpine:3', cpu: 1, memory_mb: 512, timeout_s: 300 };

  beforeEach(() => jest.clearAllMocks());

  it('rejects an inline command combined with archive_id', async () => {
    await expect(service.submitJob('owner', {
      ...common, command: ['sh', '-c', 'echo hello'],
      archive_id: '550e8400-e29b-41d4-a716-446655440000',
    })).rejects.toMatchObject({ status: 400 });
    expect(repository.findImageByName).not.toHaveBeenCalled();
  });

  it('requires archive_id for an entry command', async () => {
    await expect(service.submitJob('owner', {
      ...common, command: ['python', 'main.py'],
    })).rejects.toMatchObject({ status: 400 });
    expect(repository.findImageByName).not.toHaveBeenCalled();
  });
});
