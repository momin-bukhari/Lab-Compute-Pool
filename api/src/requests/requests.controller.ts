import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import { UserRole } from '@prisma/client';
import {
  CreateImageRequestDto,
  CreateMachineAssociationRequestDto,
  DecideRequestDto,
} from './dto/request.dto';
import { RequestsService } from './requests.service';

@Controller()
@UseGuards(JwtAuthGuard)
export class RequestsController {
  constructor(private readonly service: RequestsService) {}

  @Post('requests/images')
  @HttpCode(HttpStatus.CREATED)
  createImage(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateImageRequestDto,
  ) {
    return this.service.createImageRequest(user.id, dto.image);
  }

  @Post('requests/machines')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  createMachine(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateMachineAssociationRequestDto,
  ) {
    return this.service.createMachineRequest(user.id, dto.hostname);
  }

  @Get('requests/mine')
  mine(@CurrentUser() user: AuthenticatedUser) {
    return this.service.listMine(user.id);
  }

  @Get('admin/requests/pending')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  pending() {
    return this.service.listPending();
  }

  @Post('admin/requests/images/:id/decision')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  decideImage(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: DecideRequestDto,
  ) {
    return this.service.decideImage(id, user.id, dto);
  }

  @Post('admin/requests/machines/:id/decision')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  decideMachine(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: DecideRequestDto,
  ) {
    return this.service.decideMachine(id, user.id, dto);
  }
}
