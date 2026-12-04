import { Injectable, Logger } from '@nestjs/common';
import { ImageStatus } from '@prisma/client';
import {
  ResourceNotFoundException,
  StateConflictException,
} from '../common/exceptions/domain.exceptions';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../config/job-limits';
import { AdminRepository, ImagePublicRow, WorkerPublicRow } from './admin.repository';
import { CreateImageDto, UpdateImageStatusDto } from './dto/admin.dto';

/**
 * Administrative operations.
 *
 * Everything here is guarded by the ADMIN role at the controller. The service
 * focuses on the state rules: what may be approved, what may be revoked, which
 * image references are acceptable.
 */
@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(private readonly repository: AdminRepository) {}

  /**
   * Lists workers with their approval and runtime state.
   *
   * Token hashes are excluded by the repository's explicit column list, so a raw
   * worker token can never appear in an administrative response.
   */
  async listWorkers(options: {
    approvalStatus?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: WorkerPublicRow[]; total: number; limit: number; offset: number }> {
    const limit = clampLimit(options.limit);
    const offset = Math.max(0, options.offset ?? 0);
    const { items, total } = await this.repository.listWorkers({
      approvalStatus: options.approvalStatus,
      limit,
      offset,
    });
    return { items, total, limit, offset };
  }

  /**
   * Approves a pending worker so it may claim jobs.
   *
   * Returns 404 for an unknown worker and 409 when the transition is not legal
   * (already approved, or revoked). Being explicit about why avoids an operator
   * wondering whether the action worked.
   */
  async approveWorker(workerId: string): Promise<void> {
    const worker = await this.repository.findWorkerById(workerId);
    if (!worker) {
      throw new ResourceNotFoundException('Worker not found');
    }
    if (worker.approvalStatus === 'REVOKED') {
      throw new StateConflictException(
        'A revoked worker cannot be approved again. The machine must be re-enrolled.',
      );
    }
    if (worker.approvalStatus === 'APPROVED') {
      // Idempotent: approving twice is not an error for an operator clicking twice.
      return;
    }

    const approved = await this.repository.approveWorker(workerId);
    if (!approved) {
      throw new StateConflictException('The worker state changed while it was being approved');
    }

    this.logger.log(`Worker ${worker.hostname} (${workerId}) approved`);
  }

  /**
   * Revokes a worker so it can no longer poll for or report on work.
   *
   * Revocation is idempotent. The lease the machine holds is removed, so it cannot
   * renew it; the in-flight attempt is left for the reaper to reconcile (M2), which
   * is documented in docs/API_CONTRACT.md rather than silently marked failed here.
   */
  async revokeWorker(workerId: string): Promise<void> {
    const worker = await this.repository.findWorkerById(workerId);
    if (!worker) {
      throw new ResourceNotFoundException('Worker not found');
    }
    if (worker.approvalStatus === 'REVOKED') {
      return;
    }

    const revoked = await this.repository.revokeWorker(workerId);
    if (!revoked) {
      throw new StateConflictException('The worker state changed while it was being revoked');
    }

    this.logger.warn(`Worker ${worker.hostname} (${workerId}) revoked`);
  }

  /** Lists the image allow-list, including blocked entries. */
  async listImages(options: {
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: ImagePublicRow[]; total: number; limit: number; offset: number }> {
    const limit = clampLimit(options.limit);
    const offset = Math.max(0, options.offset ?? 0);
    const { items, total } = await this.repository.listImages({
      status: options.status,
      limit,
      offset,
    });
    return { items, total, limit, offset };
  }

  /**
   * Adds an approved image.
   *
   * Only the shape of the reference is validated here. Whether the image is safe to
   * run is the operator's decision, which is why the route requires ADMIN.
   *
   * A duplicate name is a 409 from the unique constraint rather than a pre-check,
   * so two concurrent administrators cannot both add the same image.
   */
  async createImage(adminId: string, dto: CreateImageDto): Promise<ImagePublicRow> {
    const image = await this.repository.createImage({
      name: dto.name.trim(),
      digest: dto.digest ?? null,
      status: dto.status === 'BLOCKED' ? ImageStatus.BLOCKED : ImageStatus.ALLOWLISTED,
      addedBy: adminId,
    });

    this.logger.log(`Image ${image.name} added by ${adminId} with status ${image.status}`);

    return {
      id: image.id,
      name: image.name,
      digest: image.digest,
      status: image.status,
      addedBy: image.addedBy,
      addedAt: image.addedAt,
      updatedAt: image.updatedAt,
    };
  }

  /**
   * Changes an existing image's allow-list status.
   *
   * Blocking an image stops new submissions from using it; jobs already queued
   * with it are excluded by the claim query, which reads the image status at claim
   * time. Unblocking restores it. An unknown id is a 404, and re-applying the
   * current status is a successful no-op so an operator can click twice.
   */
  async updateImageStatus(imageId: string, dto: UpdateImageStatusDto): Promise<ImagePublicRow> {
    const status = dto.status === 'BLOCKED' ? ImageStatus.BLOCKED : ImageStatus.ALLOWLISTED;

    const image = await this.repository.updateImageStatus(imageId, status);
    if (!image) {
      throw new ResourceNotFoundException('Image not found');
    }

    this.logger.log(`Image ${image.name} (${imageId}) set to ${image.status}`);

    return {
      id: image.id,
      name: image.name,
      digest: image.digest,
      status: image.status,
      addedBy: image.addedBy,
      addedAt: image.addedAt,
      updatedAt: image.updatedAt,
    };
  }
}

/** Central page-size rule, shared with the jobs module's behaviour. */
function clampLimit(requested: number | undefined): number {
  if (!requested || requested <= 0) {
    return DEFAULT_PAGE_SIZE;
  }
  return Math.min(requested, MAX_PAGE_SIZE);
}
