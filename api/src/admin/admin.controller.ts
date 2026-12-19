import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import { AdminService } from './admin.service';
import { ImagePublicRow, WorkerPublicRow } from './admin.repository';
import {
  CreateImageDto,
  ListImagesQueryDto,
  ListWorkersQueryDto,
  UpdateImageStatusDto,
} from './dto/admin.dto';

/**
 * Administrative endpoints.
 *
 * Every route requires both a valid session and the ADMIN role. The two guards run
 * in order: authentication first, then authorisation, so an unauthenticated caller
 * receives 401 (not 403) and learns nothing about which routes are privileged.
 *
 * Route summary:
 *   GET   /workers                    - list registered workers
 *   POST  /workers/:id/approve        - approve a pending worker
 *   POST  /workers/:id/revoke         - revoke a worker
 *   GET   /images                     - list the allow-list
 *   POST  /images                     - add an approved image
 *   PATCH /images/:id                 - change an image's allow-list status
 */
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  /**
   * Lists registered workers.
   *
   * The response never contains a token hash or a raw token, by construction in the
   * repository's column list.
   */
  @Get('workers')
  async listWorkers(@Query() query: ListWorkersQueryDto): Promise<{
    items: WorkerPublicRow[];
    total: number;
    limit: number;
    offset: number;
  }> {
    return this.adminService.listWorkers({
      approvalStatus: query.approval_status,
      limit: query.limit,
      offset: query.offset,
    });
  }

  @Get('admin/machines')
  async machineInventory() {
    const result = await this.adminService.listWorkers({ limit: 100, offset: 0 });
    return {
      items: result.items.map((worker) => ({
        hostname: worker.hostname,
        worker_id: worker.id,
        capacity: { cpu: worker.cpuTotal, mem_mb: worker.memTotal },
        last_heartbeat: worker.lastSeen,
      })),
      total: result.total,
    };
  }

  /**
   * Approves a pending worker.
   *
   * 204 on success and also when the worker was already approved, so the call is
   * safe to repeat.
   */
  @Post('workers/:id/approve')
  @HttpCode(HttpStatus.NO_CONTENT)
  async approveWorker(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
  ): Promise<void> {
    await this.adminService.approveWorker(workerId, user.id);
  }

  @Post('workers/:id/block')
  @HttpCode(HttpStatus.NO_CONTENT)
  async blockWorker(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
  ): Promise<void> {
    await this.adminService.blockWorker(workerId, user.id);
  }

  /**
   * Revokes a worker.
   *
   * 204 on success and when already revoked. The machine's leases are removed, so
   * its next claim or heartbeat is refused.
   */
  @Post('workers/:id/revoke')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revokeWorker(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe({ version: '4' })) workerId: string,
  ): Promise<void> {
    await this.adminService.revokeWorker(workerId, user.id);
  }

  /** Lists the image allow-list, including blocked entries. */
  @Get('images')
  async listImages(@Query() query: ListImagesQueryDto): Promise<{
    items: ImagePublicRow[];
    total: number;
    limit: number;
    offset: number;
  }> {
    return this.adminService.listImages({
      status: query.status,
      limit: query.limit,
      offset: query.offset,
    });
  }

  /**
   * Adds an image to the allow-list.
   *
   * 201 with the created row, so the caller learns the generated id without a
   * follow-up request.
   */
  @Post('images')
  @HttpCode(HttpStatus.CREATED)
  async createImage(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateImageDto,
  ): Promise<ImagePublicRow> {
    return this.adminService.createImage(user.id, dto);
  }

  /**
   * Changes an existing image's allow-list status.
   *
   * 200 with the updated row. Blocking an image stops new submissions and makes
   * the claim query skip queued jobs that use it; unblocking restores both.
   * `PATCH` rather than `POST` because this modifies the resource in place, and
   * only the status is mutable.
   */
  @Patch('images/:id')
  @HttpCode(HttpStatus.OK)
  async updateImageStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe({ version: '4' })) imageId: string,
    @Body() dto: UpdateImageStatusDto,
  ): Promise<ImagePublicRow> {
    return this.adminService.updateImageStatus(imageId, dto, user.id);
  }
}
