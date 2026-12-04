import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';

/**
 * Container and load-balancer probes.
 *
 * The controller depends on `PrismaService`, which is provided globally by
 * `DatabaseModule`, so no import list is needed here.
 */
@Module({
  controllers: [HealthController],
})
export class HealthModule {}
