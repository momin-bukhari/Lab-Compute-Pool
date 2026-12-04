import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AdminRepository } from './admin.repository';

/**
 * Administrative operations: worker approval and revocation, image allow-list.
 *
 * Separate from the workers module because the actor is different. The workers
 * module serves unauthenticated-by-session machines; this module serves a human
 * operator and aggregates across every machine and image.
 */
@Module({
  controllers: [AdminController],
  providers: [AdminService, AdminRepository],
})
export class AdminModule {}
