import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Post,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { BlockProfileInput } from './safety.dto';
import { UserBlocksService } from './user-blocks.service';

type Request = { user: { $id: string } };

/** Bloqueios da própria sessão. Ninguém consulta quem bloqueou outra pessoa. */
@Controller('blocks')
@UseGuards(AppwriteSessionGuard)
@UsePipes(
  new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
)
export class UserBlocksController {
  constructor(private readonly blocks: UserBlocksService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Req() req: Request) {
    return this.blocks.list(req.user.$id);
  }

  @Post()
  block(@Req() req: Request, @Body() body: BlockProfileInput) {
    return this.blocks.block(req.user.$id, body.profileId);
  }

  @Delete(':profileId')
  unblock(@Req() req: Request, @Param('profileId') profileId: string) {
    return this.blocks.unblock(req.user.$id, profileId);
  }
}
