import { createHash } from 'node:crypto';
import { RequestsService } from '../../src/requests/requests.service';

describe('RequestsService enrollment credentials', () => {
  it('stores only a hash of the enrollment code and returns the raw code once', async () => {
    const repository = {
      createMachineRequest: jest.fn(async (input: { expiresAt: Date }) => ({
        id: 'request-id',
        requesterId: 'user-id',
        hostname: 'lab-pc-07',
        status: 'PENDING',
        createdAt: new Date(),
        enrollmentExpiresAt: input.expiresAt,
      })),
    };
    const service = new RequestsService(repository as never);

    const result = await service.createMachineRequest('user-id', 'lab-pc-07');

    expect(result.enrollment_code).toHaveLength(43);
    expect(repository.createMachineRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: 'user-id',
        hostname: 'lab-pc-07',
        codeHash: createHash('sha256').update(result.enrollment_code).digest('hex'),
      }),
    );
    expect(JSON.stringify(repository.createMachineRequest.mock.calls)).not.toContain(result.enrollment_code);
  });
});
