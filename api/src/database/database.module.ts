import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

/**
 * Provides the Prisma client application-wide.
 *
 * The module is global because nearly every feature module needs database
 * access, and threading the provider through each module's import list adds
 * noise without adding isolation. Feature modules still keep their queries in
 * their own repositories, so the schema is not reachable "by accident" from an
 * unrelated service.
 */
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class DatabaseModule {}
