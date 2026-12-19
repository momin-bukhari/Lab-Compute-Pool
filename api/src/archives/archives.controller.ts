import { Controller, Post, UploadedFile, UseGuards, UseInterceptors, HttpCode, HttpStatus, BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { catchError, Observable, throwError } from 'rxjs';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import { ArchivesService, ARCHIVE_MAX_BYTES } from './archives.service';

@Injectable()
export class MulterLimitInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(catchError((error: { code?: string }) =>
      throwError(() => error.code === 'LIMIT_FILE_SIZE' ? new PayloadTooLargeException() : error),
    ));
  }
}

@Controller('jobs/archives')
@UseGuards(JwtAuthGuard)
export class ArchivesController {
  constructor(private readonly service: ArchivesService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(FileInterceptor('archive', {
    storage: diskStorage({
      destination: (_req, _file, callback) => {
        const directory = process.env.ARCHIVE_STORAGE_DIR || './storage/archives';
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        callback(null, directory);
      },
      filename: (_req, _file, callback) => callback(null, `${randomUUID()}.upload`),
    }),
    limits: { fileSize: ARCHIVE_MAX_BYTES, files: 1 },
  }), MulterLimitInterceptor)
  async upload(@CurrentUser() user: AuthenticatedUser, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException({ statusCode: 400, code: 'VALIDATION_ERROR', message: 'archive file is required' });
    return this.service.upload(user.id, file.path);
  }
}

