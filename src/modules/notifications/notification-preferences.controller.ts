import {
  Body,
  Controller,
  Get,
  Header,
  Patch,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { UpdateNotificationPreferencesDto } from './notification-preferences.dto';
import { NotificationPreferencesService } from './notification-preferences.service';

type Request = { user: { $id: string } };

/** Preferências de notificação da própria sessão. */
@Controller('api/notifications/preferences')
@UseGuards(AppwriteSessionGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class NotificationPreferencesController {
  constructor(private readonly preferences: NotificationPreferencesService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  get(@Req() req: Request) {
    return this.preferences.get(req.user.$id);
  }

  @Patch()
  @Header('Cache-Control', 'private, no-store')
  update(@Req() req: Request, @Body() body: UpdateNotificationPreferencesDto) {
    return this.preferences.update(req.user.$id, body);
  }
}
