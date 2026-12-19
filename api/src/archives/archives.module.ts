import { Module } from '@nestjs/common';
import { ArchivesController } from './archives.controller';
import { ArchivesService } from './archives.service';
import { ArchivesRepository } from './archives.repository';
import { MulterLimitInterceptor } from './archives.controller';

@Module({ controllers: [ArchivesController], providers: [ArchivesService, ArchivesRepository, MulterLimitInterceptor] })
export class ArchivesModule {}
