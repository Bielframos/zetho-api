import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { PushSubscriptionInput, PushUnsubscribeInput } from './push.dto';
import { PushSubscriptionsService } from './push-subscriptions.service';

type Request = { user: { $id: string } };

/**
 * Inscrição de push por aparelho, da própria sessão. Rotas com dois
 * segmentos para não colidir com `DELETE api/notifications/:id`.
 */
@Controller('api/notifications/push')
@UseGuards(AppwriteSessionGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class PushController {
  constructor(private readonly subscriptions: PushSubscriptionsService) {}

  @Post('subscriptions')
  @HttpCode(200)
  subscribe(
    @Req() req: Request,
    @Body() body: PushSubscriptionInput,
    @Headers('user-agent') userAgent?: string,
  ) {
    return this.subscriptions.subscribe(req.user.$id, body, userAgent);
  }

  @Post('subscriptions/remove')
  @HttpCode(200)
  unsubscribe(@Req() req: Request, @Body() body: PushUnsubscribeInput) {
    return this.subscriptions.unsubscribe(req.user.$id, body.endpoint);
  }
}
