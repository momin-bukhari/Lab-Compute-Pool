import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export class CreateImageRequestDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  image!: string;
}

export class CreateMachineAssociationRequestDto {
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  hostname!: string;
}

export class DecideRequestDto {
  @IsIn(['APPROVED', 'REJECTED'])
  decision!: 'APPROVED' | 'REJECTED';

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  decision_note?: string;
}

export class EnrollWorkerDto {
  @IsString()
  @MinLength(20)
  @MaxLength(200)
  enrollment_code!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  hostname!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  agent_version?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1024)
  cpu_total?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(2_000_000)
  mem_total?: number;
}
