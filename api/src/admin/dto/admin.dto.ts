import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * Request body for adding an image to the allow-list.
 *
 * `name` is a Docker reference such as "alpine:3" or a registry path. It is
 * validated only for shape here; whether it is genuinely an image the pool should
 * run is an operator decision, which is why this endpoint is ADMIN-only.
 */
export class CreateImageDto {
  @IsString()
  @MinLength(1, { message: 'name must not be empty' })
  @MaxLength(512, { message: 'name must not exceed 512 characters' })
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/, {
    message:
      'name must be a valid Docker image reference (letters, digits, and . _ / : @ - characters)',
  })
  name!: string;

  /**
   * Optional content digest, for example "sha256:0123...". When supplied it is
   * stored so claims can hand the worker a digest-pinned reference. Nullable
   * during M0, when images are approved by tag before the private registry exists.
   */
  @IsOptional()
  @IsString()
  @Matches(/^sha256:[a-f0-9]{64}$/, {
    message: 'digest must be a sha256 content digest such as sha256:<64 hex characters>',
  })
  digest?: string;

  /**
   * Optional initial status. Defaults to ALLOWLISTED. BLOCKED exists so an operator
   * can pre-register an image in a blocked state, and so a previously approved
   * image can be re-added without a second row.
   */
  @IsOptional()
  @IsIn(['ALLOWLISTED', 'BLOCKED'], { message: 'status must be ALLOWLISTED or BLOCKED' })
  status?: 'ALLOWLISTED' | 'BLOCKED';
}

/**
 * Query parameters for listing workers.
 *
 * Both filters are optional; the endpoint always paginates.
 */
export class ListWorkersQueryDto {
  @IsOptional()
  @IsIn(['PENDING', 'APPROVED', 'REVOKED'], {
    message: 'approval_status must be one of PENDING, APPROVED, REVOKED',
  })
  approval_status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit must be an integer' })
  @Min(1)
  @Max(100, { message: 'limit must not exceed 100' })
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'offset must be an integer' })
  @Min(0)
  offset?: number;
}

/**
 * Request body for changing an existing image's allow-list status.
 *
 * Only the status is settable here. The name and digest identify the image and
 * are immutable through this endpoint: changing the reference would silently
 * re-point every historical job that used it.
 */
export class UpdateImageStatusDto {
  @IsIn(['ALLOWLISTED', 'BLOCKED'], { message: 'status must be ALLOWLISTED or BLOCKED' })
  status!: 'ALLOWLISTED' | 'BLOCKED';
}

/** Query parameters for listing images. */
export class ListImagesQueryDto {
  @IsOptional()
  @IsIn(['ALLOWLISTED', 'BLOCKED'], { message: 'status must be ALLOWLISTED or BLOCKED' })
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
