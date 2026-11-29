import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../../infrastructure/common/guards/admin.guard';
import { JwtAuthGuard } from '../../infrastructure/common/guards/jwt-auth.guard';
import { GetCurrentUser } from '../../infrastructure/common/decorators/get-current-user.decorator';
import { AdminUsersService } from './admin-users.service';

/**
 * Admin user approval and roles. Full API only (registered in ApiModule,
 * not SetupModule); every route needs login plus the admin role.
 */
@Controller('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
export class AdminUsersController {
  constructor(private readonly adminUsersService: AdminUsersService) {}

  @Get('users')
  listUsers() {
    return this.adminUsersService.listUsers();
  }

  @Post('users/:id/approve')
  approveUser(@Param('id', ParseUUIDPipe) id: string) {
    return this.adminUsersService.approveUser(id);
  }

  @Post('users/:id/reject')
  rejectUser(@Param('id', ParseUUIDPipe) id: string) {
    return this.adminUsersService.rejectUser(id);
  }

  @Post('users/:id/make-admin')
  makeAdmin(@Param('id', ParseUUIDPipe) id: string) {
    return this.adminUsersService.makeAdmin(id);
  }

  @Post('users/:id/remove-admin')
  removeAdmin(
    @Param('id', ParseUUIDPipe) id: string,
    @GetCurrentUser() user: { id: string },
  ) {
    return this.adminUsersService.removeAdmin(id, user.id);
  }
}
