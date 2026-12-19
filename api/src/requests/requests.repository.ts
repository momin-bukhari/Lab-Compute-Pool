import { Injectable } from '@nestjs/common';
import { RequestStatus } from '@prisma/client';
import { StateConflictException } from '../common/exceptions/domain.exceptions';
import { PrismaService } from '../database/prisma.service';

@Injectable()
export class RequestsRepository {
  constructor(private readonly prisma: PrismaService) {}

  createImageRequest(requesterId: string, image: string) {
    return this.prisma.imageRequest.create({ data: { requesterId, image } });
  }

  createMachineRequest(input: {
    requesterId: string;
    hostname: string;
    codeHash: string;
    expiresAt: Date;
  }) {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.machineAssociationRequest.create({
        data: {
          requesterId: input.requesterId,
          hostname: input.hostname,
          status: 'APPROVED',
          decidedBy: input.requesterId,
          decidedAt: new Date(),
          enrollmentCodeHash: input.codeHash,
          enrollmentExpiresAt: input.expiresAt,
        },
      });
      await tx.adminAction.create({
        data: {
          actorId: input.requesterId,
          action: 'MACHINE_REQUEST_DECISION',
          targetType: 'MACHINE_ASSOCIATION_REQUEST',
          targetId: row.id,
          decision: 'APPROVED',
        },
      });
      return row;
    });
  }

  listMine(userId: string) {
    return this.prisma.$transaction([
      this.prisma.imageRequest.findMany({
        where: { requesterId: userId },
        include: { decider: { select: { id: true, displayName: true, email: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.machineAssociationRequest.findMany({
        where: { requesterId: userId },
        include: {
          decider: { select: { id: true, displayName: true, email: true } },
          worker: { select: { id: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
  }

  listPending() {
    return this.prisma.$transaction([
      this.prisma.imageRequest.findMany({
        where: { status: 'PENDING' },
        include: { requester: { select: { id: true, displayName: true, email: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.machineAssociationRequest.findMany({
        where: {
          OR: [
            { status: 'PENDING' },
            { status: 'APPROVED', enrollmentUsedAt: null, enrollmentExpiresAt: { gt: new Date() }, workerId: null },
          ],
        },
        include: {
          requester: { select: { id: true, displayName: true, email: true } },
          worker: { select: { id: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
  }


  decideImage(input: { id: string; actorId: string; decision: RequestStatus; note: string | null }) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM image_requests WHERE id = ${input.id}::uuid FOR UPDATE`;
      const row = await tx.imageRequest.findUnique({ where: { id: input.id } });
      if (!row) return false;
      if (row.status !== 'PENDING') return false;
      await tx.imageRequest.update({
        where: { id: input.id },
        data: {
          status: input.decision,
          decidedBy: input.actorId,
          decidedAt: new Date(),
          decisionNote: input.note,
        },
      });
      await tx.adminAction.create({
        data: {
          actorId: input.actorId,
          action: 'IMAGE_REQUEST_DECISION',
          targetType: 'IMAGE_REQUEST',
          targetId: input.id,
          decision: input.decision,
        },
      });
      if (input.decision === 'APPROVED') {
        await tx.image.upsert({
          where: { name: row.image },
          create: { name: row.image, status: 'ALLOWLISTED', addedBy: input.actorId },
          update: { status: 'ALLOWLISTED' },
        });
      }
      return true;
    });
  }

  decideMachine(input: {
    id: string;
    actorId: string;
    decision: RequestStatus;
    note: string | null;
  }) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM machine_association_requests WHERE id = ${input.id}::uuid FOR UPDATE`;
      const row = await tx.machineAssociationRequest.findUnique({ where: { id: input.id } });
      if (!row) return false;
      const cancelAuthorization =
        row.status === 'APPROVED' && !row.enrollmentUsedAt && !row.workerId &&
        input.decision === 'REJECTED';
      if (row.status !== 'PENDING' && !cancelAuthorization) return false;
      if (!row.workerId && input.decision === 'APPROVED') {
        throw new StateConflictException('Enroll the machine before approving it');
      }
      if (row.workerId) {
        const approved = input.decision === 'APPROVED';
        const result = await tx.worker.updateMany({
          where: {
            id: row.workerId,
            approvalStatus: { in: ['PENDING', approved ? 'APPROVED' : 'REVOKED'] },
          },
          data: approved
            ? { approvalStatus: 'APPROVED' }
            : { approvalStatus: 'REVOKED', runtimeStatus: 'OFFLINE', isIdle: false, revokedAt: new Date() },
        });
        if (!result.count) {
          throw new StateConflictException('The worker status conflicts with this decision');
        }
      }
      await tx.machineAssociationRequest.update({
        where: { id: input.id },
        data: {
          status: input.decision,
          decidedBy: input.actorId,
          decidedAt: new Date(),
          decisionNote: input.note,
        },
      });
      await tx.adminAction.create({
        data: {
          actorId: input.actorId,
          action: 'MACHINE_REQUEST_DECISION',
          targetType: 'MACHINE_ASSOCIATION_REQUEST',
          targetId: input.id,
          decision: input.decision,
        },
      });
      return true;
    });
  }

  async requestExists(kind: 'image' | 'machine', id: string): Promise<boolean> {
    if (kind === 'image') {
      return (await this.prisma.imageRequest.findUnique({ where: { id }, select: { id: true } })) !== null;
    }
    return (await this.prisma.machineAssociationRequest.findUnique({ where: { id }, select: { id: true } })) !== null;
  }

  async enroll(
    codeHash: string,
    hostname: string,
    agentVersion: string | null,
    cpuTotal: number,
    memTotal: number,
    tokenHash: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const request = await tx.machineAssociationRequest.findFirst({
        where: {
          enrollmentCodeHash: codeHash,
          enrollmentUsedAt: null,
          enrollmentExpiresAt: { gt: new Date() },
          status: { in: ['PENDING', 'APPROVED'] },
          hostname,
        },
      });
      if (!request) return null;
      await tx.$queryRaw`SELECT id FROM machine_association_requests WHERE id = ${request.id}::uuid FOR UPDATE`;
      const fresh = await tx.machineAssociationRequest.findUniqueOrThrow({ where: { id: request.id } });
      if (
        fresh.enrollmentUsedAt ||
        !fresh.enrollmentExpiresAt ||
        fresh.enrollmentExpiresAt <= new Date() ||
        (fresh.status !== 'PENDING' && fresh.status !== 'APPROVED')
      ) {
        return null;
      }
      const used = await tx.machineAssociationRequest.updateMany({
        where: {
          id: request.id,
          enrollmentUsedAt: null,
          enrollmentExpiresAt: { gt: new Date() },
          // Codes from legacy student requests cannot enroll new workers.
          requester: { role: 'ADMIN' },
        },
        data: { enrollmentUsedAt: new Date() },
      });
      if (used.count !== 1) return null;
      const worker = await tx.worker.create({
        data: {
          hostname,
          tokenHash,
          approvalStatus: fresh.status,
          runtimeStatus: 'OFFLINE',
          isIdle: true,
          agentVersion,
          cpuTotal,
          memTotal,
        },
      });
      await tx.machineAssociationRequest.update({
        where: { id: request.id },
        data: { workerId: worker.id },
      });
      return { requestId: request.id, workerId: worker.id };
    });
  }
}
