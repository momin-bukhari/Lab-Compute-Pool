import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { RequestStatus } from '@prisma/client';
import {
  ResourceNotFoundException,
  StateConflictException,
} from '../common/exceptions/domain.exceptions';
import { generateWorkerToken, hashWorkerToken } from '../common/security/worker-token';
import { RequestsRepository } from './requests.repository';
import { DecideRequestDto, EnrollWorkerDto } from './dto/request.dto';

const ENROLLMENT_TTL_MS = 30 * 60 * 1000;

@Injectable()
export class RequestsService {
  constructor(private readonly repository: RequestsRepository) {}

  async createImageRequest(userId: string, image: string) {
    return this.repository.createImageRequest(userId, image.trim());
  }

  async createMachineRequest(userId: string, hostname: string) {
    const code = randomBytes(32).toString('base64url');
    const row = await this.repository.createMachineRequest({
      requesterId: userId,
      hostname: hostname.trim(),
      codeHash: hashEnrollmentCode(code),
      expiresAt: new Date(Date.now() + ENROLLMENT_TTL_MS),
    });
    return {
      request: {
        id: row.id,
        requester_id: row.requesterId,
        hostname: row.hostname,
        status: row.status,
        created_at: row.createdAt,
      },
      enrollment_code: code,
      enrollment_expires_at: row.enrollmentExpiresAt,
    };
  }

  async listMine(userId: string) {
    const [imageRequests, machineAssociationRequests] = await this.repository.listMine(userId);
    return {
      image_requests: imageRequests.map((row) => ({
        id: row.id,
        requester_id: row.requesterId,
        image: row.image,
        status: row.status,
        decided_by: row.decidedBy,
        decided_at: row.decidedAt,
        decision_note: row.decisionNote,
        created_at: row.createdAt,
        decider: row.decider,
      })),
      machine_association_requests: machineAssociationRequests.map((row) => ({
        id: row.id,
        requester_id: row.requesterId,
        hostname: row.hostname,
        status: row.status,
        worker_id: row.workerId,
        decided_by: row.decidedBy,
        decided_at: row.decidedAt,
        decision_note: row.decisionNote,
        created_at: row.createdAt,
        decider: row.decider,
      })),
    };
  }

  async listPending() {
    const [imageRequests, machineAssociationRequests] = await this.repository.listPending();
    return {
      image_requests: imageRequests.map((row) => ({
        id: row.id,
        image: row.image,
        status: row.status,
        requester: row.requester,
        created_at: row.createdAt,
      })),
      machine_association_requests: machineAssociationRequests.map((row) => ({
        id: row.id,
        hostname: row.hostname,
        status: row.status,
        requester: row.requester,
        worker_id: row.workerId,
        created_at: row.createdAt,
      })),
    };
  }

  async decideImage(id: string, actorId: string, dto: DecideRequestDto) {
    const ok = await this.repository.decideImage({
      id,
      actorId,
      decision: dto.decision as RequestStatus,
      note: dto.decision_note ?? null,
    });
    if (!ok) {
      if (!(await this.repository.requestExists('image', id))) {
        throw new ResourceNotFoundException('Image request not found');
      }
      throw new StateConflictException('Image request was already decided');
    }
    return { status: dto.decision };
  }

  async decideMachine(id: string, actorId: string, dto: DecideRequestDto) {
    const ok = await this.repository.decideMachine({
      id,
      actorId,
      decision: dto.decision as RequestStatus,
      note: dto.decision_note ?? null,
    });
    if (!ok) {
      if (!(await this.repository.requestExists('machine', id))) {
        throw new ResourceNotFoundException('Machine association request not found');
      }
      throw new StateConflictException('Machine association request was already decided');
    }
    return { status: dto.decision };
  }

  async enroll(dto: EnrollWorkerDto, pepper: string) {
    const token = generateWorkerToken();
    const enrolled = await this.repository.enroll(
      hashEnrollmentCode(dto.enrollment_code),
      dto.hostname.trim(),
      dto.agent_version ?? null,
      dto.cpu_total ?? 0,
      dto.mem_total ?? 0,
      hashWorkerToken(token, pepper),
    );
    if (!enrolled) {
      throw new ResourceNotFoundException(
        'Enrollment code is invalid, expired, used, or does not match this hostname',
      );
    }
    return { worker_id: enrolled.workerId, worker_token: token };
  }
}

function hashEnrollmentCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}
